#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  VALID_HARNESSES,
  VALID_PROVIDERS,
  VALID_SANDBOXES,
  VALID_STRATEGIES,
  loadConfig,
  resolveApiKey,
} from "../src/config.mjs";
import { classifyTask, pingDecisionsApi } from "../src/decisions.mjs";
import { computeStats, readRouteHistory, recordRouteEvent } from "../src/history.mjs";
import { evaluateHookPayload } from "../src/hook.mjs";
import { inspectInstallStatus, installTargets, uninstallTargets } from "../src/installer.mjs";
import { startMcpStdioServer } from "../src/mcp.mjs";
import { selectRoute } from "../src/router.mjs";
import { detectInstalledProviders, runRoutedSubagent } from "../src/runner.mjs";
import { runBenchmark } from "../src/benchmark.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8"));

function printHelp() {
  console.log(`@malsa-dev/subagent-router v${PKG.version}

Multi-harness subagent router powered by Google Gemini Decision 2
(zero output tokens, ~200ms) with 0ms offline heuristic fallback across
Claude Code, OpenAI Codex CLI, and Google Gemini CLI.

USAGE
  subagent-router <command> [options] [task]

COMMANDS
  route [task]       Classify a task and recommend provider, model, and reasoning effort
  run [task]         Route a task and execute it via the chosen CLI (claude | codex | gemini)
  mcp                Start the zero-dependency stdio MCP server
  hook               Run as a Claude Code PreToolUse or Gemini CLI BeforeTool hook (reads stdin JSON)
  init               Install SKILL.md (and optional hooks / MCP config) for Claude, Codex, Gemini
  uninstall          Remove installed skill, hook, and MCP entries cleanly
  doctor             Verify API key, Decisions API ping, installed CLIs, and harness setup
  stats              Show cumulative routing distribution and estimated savings
  bench              Run the built-in 40-task coding subagent routing benchmark

COMMON OPTIONS
  --harness <mode>        auto | multi | claude | codex | gemini (default: auto)
  --providers <list>      Comma-separated provider allowlist (e.g. claude,codex,gemini)
  --strategy <name>       balanced | cost-saver | quality-first (default: balanced)
  --prefer <provider>     Small tie-breaking preference bonus for a provider
  --role <role>           Hint: implementation | debug | review | design | research | writing | ops
  --title <text>          Optional short task title
  --task <text>           Task prompt (alternative to positional argument or stdin)
  --offline               Skip Gemini Decisions API and use 0ms heuristic classifier
  --no-cache              Bypass classification TTL cache
  --config <path>         Explicit path to config JSON
  --state-dir <path>      Override state directory (default: ~/.subagent-router)
  --api-key-file <path>   Read GEMINI_API_KEY from a file instead of env
  --json                  Output machine-readable JSON
  -h, --help              Show this help
  -v, --version           Show package version

RUN OPTIONS
  --sandbox <mode>        read-only (default) | workspace-write
  --cwd <dir>             Working directory for the child CLI
  --timeout <ms>          Execution timeout in milliseconds (default: 180000)
  --dry-run               Print the chosen CLI command and args without executing

INIT / UNINSTALL OPTIONS
  --target <list>         all (default) | claude | codex | gemini (comma-separated)
  --scope <scope>         user (default) | project
  --with-hook             Also install PreToolUse (Claude) / BeforeTool (Gemini) hook
  --hook-mode <mode>      enforce (default) | advisory
  --with-mcp              Also register the MCP server in harness config
  --dry-run               Show planned changes without modifying files

HOOK OPTIONS
  --harness <name>        claude (default) | gemini
  --mode <mode>           enforce | advisory | off
  --cross-provider        Allow cross-provider recommendations inside hook

DOCTOR / BENCH OPTIONS
  --ping                  (doctor) Send a live ping to Gemini Decision 2 API
  --limit <n>             (bench) Number of tasks to run (1..40, default: 40)
  --concurrency <n>       (bench) Parallel Decisions API requests (default: 4)
`);
}

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  const valueFlags = new Set([
    "--harness",
    "--providers",
    "--strategy",
    "--prefer",
    "--role",
    "--title",
    "--task",
    "--config",
    "--state-dir",
    "--api-key-file",
    "--sandbox",
    "--cwd",
    "--timeout",
    "--target",
    "--scope",
    "--hook-mode",
    "--mode",
    "--limit",
    "--concurrency",
    "--home-dir",
  ]);
  const boolFlags = new Set([
    "--offline",
    "--no-cache",
    "--json",
    "--dry-run",
    "--with-hook",
    "--with-mcp",
    "--cross-provider",
    "--ping",
    "-h",
    "--help",
    "-v",
    "--version",
  ]);

  let i = 0;
  let stopParsing = false;
  while (i < argv.length) {
    const token = argv[i];
    if (!stopParsing && token === "--") {
      stopParsing = true;
      i++;
      continue;
    }
    if (!stopParsing && token.startsWith("-") && token !== "-") {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const key = token.slice(0, eqIdx);
        const val = token.slice(eqIdx + 1);
        if (!valueFlags.has(key)) {
          throw new Error(`Unknown option: ${key}`);
        }
        flags[key] = val;
        i++;
        continue;
      }
      if (boolFlags.has(token)) {
        flags[token] = true;
        i++;
        continue;
      }
      if (valueFlags.has(token)) {
        if (i + 1 >= argv.length) {
          throw new Error(`Missing value for option: ${token}`);
        }
        flags[token] = argv[i + 1];
        i += 2;
        continue;
      }
      throw new Error(`Unknown option: ${token}`);
    }
    positionals.push(token);
    i++;
  }
  return { flags, positionals };
}

async function readStdinText() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseProviderList(raw, flagName = "--providers") {
  if (raw === undefined) return undefined;
  const list = String(raw)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (list.length === 0) {
    throw new Error(`Invalid ${flagName} value '${raw}'. Specify at least one of: ${VALID_PROVIDERS.join(", ")}`);
  }
  const unique = [];
  for (const p of list) {
    if (!VALID_PROVIDERS.includes(p)) {
      throw new Error(`Invalid provider '${p}'. Valid providers: ${VALID_PROVIDERS.join(", ")}`);
    }
    if (!unique.includes(p)) unique.push(p);
  }
  return unique;
}

function parseTargets(raw) {
  if (raw === undefined) {
    return [...VALID_PROVIDERS];
  }
  if (String(raw).trim().toLowerCase() === "all") {
    return [...VALID_PROVIDERS];
  }
  return parseProviderList(raw, "--target");
}

function formatRouteText(route) {
  const c = route.classification;
  const sourceLabel =
    c.source === "decisions"
      ? `${c.model || "gemini-decision-2"} (${c.latencyMs}ms, ${c.inputTokens} in / 0 out tokens)`
      : c.source === "cache"
        ? "cache (0ms)"
        : `heuristic (${c.fallbackReason || "offline"}, 0ms)`;
  const lines = [
    `Selected : ${route.provider}/${route.model}${route.effort ? ` (effort: ${route.effort})` : ""}`,
    `Tier     : ${route.tier} (score: ${route.score}, est. ${route.estimatedSavingsPercent}% savings vs frontier)`,
    `Task     : difficulty=${c.difficulty}, kind=${c.taskKind}, deep=${c.needsDeepReasoning}`,
    `Engine   : ${sourceLabel}`,
    `Strategy : ${route.strategy} | providers=[${route.allowedProviders.join(", ")}]`,
  ];
  if (route.alternatives && route.alternatives.length > 0) {
    const alts = route.alternatives
      .map((a) => `${a.provider}/${a.model}${a.effort ? `(${a.effort})` : ""}:${a.score}`)
      .join(", ");
    lines.push(`Alts     : ${alts}`);
  }
  return lines.join("\n");
}

async function resolveTaskText(flags, restArgs) {
  if (flags["--task"]) return String(flags["--task"]).trim();
  if (restArgs.length === 1 && restArgs[0] === "-") {
    return (await readStdinText()).trim();
  }
  if (restArgs.length > 0) {
    return restArgs.join(" ").trim();
  }
  return (await readStdinText()).trim();
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  if (flags["-v"] || flags["--version"]) {
    console.log(PKG.version);
    return;
  }

  const command = positionals[0];
  if (!command || flags["-h"] || flags["--help"] || command === "help") {
    printHelp();
    return;
  }

  const { config, stateDir, loadedFrom } = loadConfig({
    configPath: flags["--config"],
    stateDir: flags["--state-dir"],
    homeDir: flags["--home-dir"],
    cwd: flags["--cwd"] || process.cwd(),
  });

  if (flags["--harness"] && !VALID_HARNESSES.includes(flags["--harness"])) {
    throw new Error(`Invalid --harness '${flags["--harness"]}'. Expected: ${VALID_HARNESSES.join(", ")}`);
  }
  if (flags["--strategy"] && !VALID_STRATEGIES.includes(flags["--strategy"])) {
    throw new Error(`Invalid --strategy '${flags["--strategy"]}'. Expected: ${VALID_STRATEGIES.join(", ")}`);
  }
  if (flags["--sandbox"] && !VALID_SANDBOXES.includes(flags["--sandbox"])) {
    throw new Error(`Invalid --sandbox '${flags["--sandbox"]}'. Expected: ${VALID_SANDBOXES.join(", ")}`);
  }

  const rest = positionals.slice(1);

  if (command === "route") {
    const task = await resolveTaskText(flags, rest);
    if (!task) {
      throw new Error("No task prompt provided. Pass a task string, --task <text>, or pipe via stdin.");
    }
    const detected = detectInstalledProviders(config);
    const availableProviders = Object.entries(detected)
      .filter(([, info]) => info.installed)
      .map(([name]) => name);

    const classification = await classifyTask(
      { task, title: flags["--title"], role: flags["--role"] },
      {
        config,
        stateDir,
        offline: Boolean(flags["--offline"]),
        noCache: Boolean(flags["--no-cache"]),
        apiKeyFile: flags["--api-key-file"],
      },
    );

    const route = selectRoute({
      classification,
      config,
      harness: flags["--harness"] || config.defaultHarness,
      providers: parseProviderList(flags["--providers"]),
      availableProviders,
      strategy: flags["--strategy"] || config.strategy,
      preferProvider: flags["--prefer"],
    });

    recordRouteEvent(stateDir, route, { mode: "cli:route", task });

    if (flags["--json"]) {
      console.log(JSON.stringify(route, null, 2));
    } else {
      console.log(formatRouteText(route));
    }
    return;
  }

  if (command === "run") {
    const task = await resolveTaskText(flags, rest);
    if (!task) {
      throw new Error("No task prompt provided. Pass a task string, --task <text>, or pipe via stdin.");
    }
    const detected = detectInstalledProviders(config);
    const availableProviders = Object.entries(detected)
      .filter(([, info]) => info.installed)
      .map(([name]) => name);

    const classification = await classifyTask(
      { task, title: flags["--title"], role: flags["--role"] },
      {
        config,
        stateDir,
        offline: Boolean(flags["--offline"]),
        noCache: Boolean(flags["--no-cache"]),
        apiKeyFile: flags["--api-key-file"],
      },
    );

    const route = selectRoute({
      classification,
      config,
      harness: flags["--harness"] || config.defaultHarness,
      providers: parseProviderList(flags["--providers"]),
      availableProviders,
      preferInstalled: true,
      strategy: flags["--strategy"] || config.strategy,
      preferProvider: flags["--prefer"],
    });

    const timeoutMs = flags["--timeout"] ? Number.parseInt(flags["--timeout"], 10) : undefined;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 1000)) {
      throw new Error("--timeout must be a number >= 1000 (ms)");
    }

    const execution = await runRoutedSubagent({
      route,
      task,
      config,
      cwd: flags["--cwd"] || process.cwd(),
      sandbox: flags["--sandbox"],
      timeoutMs,
      dryRun: Boolean(flags["--dry-run"]),
    });

    recordRouteEvent(stateDir, route, {
      mode: "cli:run",
      task,
      executed: execution.executed,
      exitCode: execution.exitCode,
    });

    if (flags["--json"]) {
      console.log(JSON.stringify({ route, execution }, null, 2));
    } else if (execution.dryRun) {
      console.log(formatRouteText(route));
      console.log(`Command  : ${execution.command} ${execution.args.join(" ")}`);
      console.log(`Sandbox  : ${execution.sandbox} | installed=${execution.installed}`);
    } else {
      console.error(`[subagent-router] ${route.reason} (${execution.durationMs}ms, exit=${execution.exitCode})`);
      if (execution.stdout) console.log(execution.stdout);
      if (execution.stderr && execution.exitCode !== 0) console.error(execution.stderr);
    }

    if (!execution.dryRun && execution.exitCode !== 0) {
      process.exitCode = execution.exitCode;
    }
    return;
  }

  if (command === "mcp") {
    await startMcpStdioServer({
      config,
      stateDir,
      version: PKG.version,
      offline: Boolean(flags["--offline"]),
      noCache: Boolean(flags["--no-cache"]),
      apiKeyFile: flags["--api-key-file"],
    });
    return;
  }

  if (command === "hook") {
    const rawStdin = (await readStdinText()).trim();
    if (!rawStdin) return;
    let payload;
    try {
      payload = JSON.parse(rawStdin);
    } catch {
      // Fail-open on unparseable hook stdin so host CLI is never broken.
      return;
    }
    const result = await evaluateHookPayload(payload, {
      config,
      stateDir,
      harness: flags["--harness"] || config.hook.harness,
      mode: flags["--mode"] || config.hook.mode,
      crossProvider: flags["--cross-provider"] ? true : undefined,
      strategy: flags["--strategy"] || config.strategy,
      offline: Boolean(flags["--offline"]),
      noCache: Boolean(flags["--no-cache"]),
      apiKeyFile: flags["--api-key-file"],
    });
    if (result.output) {
      console.log(JSON.stringify(result.output));
    }
    if (result.exitCode && result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
    return;
  }

  if (command === "init") {
    const scope = flags["--scope"] || "user";
    if (scope !== "user" && scope !== "project") {
      throw new Error("--scope must be 'user' or 'project'");
    }
    const hookMode = flags["--hook-mode"] || "enforce";
    if (hookMode !== "enforce" && hookMode !== "advisory") {
      throw new Error("--hook-mode must be 'enforce' or 'advisory'");
    }
    const result = installTargets({
      targets: parseTargets(flags["--target"]),
      scope,
      withHook: Boolean(flags["--with-hook"]),
      withMcp: Boolean(flags["--with-mcp"]),
      hookMode,
      dryRun: Boolean(flags["--dry-run"]),
      homeDir: flags["--home-dir"],
      cwd: flags["--cwd"] || process.cwd(),
    });
    if (flags["--json"]) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Installed @malsa-dev/subagent-router (${result.scope} scope${result.dryRun ? ", dry-run" : ""}):`);
      for (const act of result.actions) {
        console.log(`  - [${act.target}] ${act.kind}: ${act.path}`);
      }
    }
    return;
  }

  if (command === "uninstall") {
    const scope = flags["--scope"] || "user";
    if (scope !== "user" && scope !== "project") {
      throw new Error("--scope must be 'user' or 'project'");
    }
    const result = uninstallTargets({
      targets: parseTargets(flags["--target"]),
      scope,
      dryRun: Boolean(flags["--dry-run"]),
      homeDir: flags["--home-dir"],
      cwd: flags["--cwd"] || process.cwd(),
    });
    if (flags["--json"]) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.actions.length === 0) {
      console.log("Nothing to remove.");
    } else {
      console.log(`Removed @malsa-dev/subagent-router (${result.scope} scope${result.dryRun ? ", dry-run" : ""}):`);
      for (const act of result.actions) {
        console.log(`  - [${act.target}] ${act.kind}: ${act.path}`);
      }
    }
    return;
  }

  if (command === "doctor") {
    const keyInfo = resolveApiKey({ config, apiKeyFile: flags["--api-key-file"] });
    const installed = detectInstalledProviders(config);
    const userInstall = inspectInstallStatus({ scope: "user", homeDir: flags["--home-dir"] });
    const projectInstall = inspectInstallStatus({ scope: "project", cwd: flags["--cwd"] || process.cwd() });
    let ping = null;
    if (flags["--ping"]) {
      ping = await pingDecisionsApi({
        config,
        apiKeyFile: flags["--api-key-file"],
      });
    }
    const report = {
      version: PKG.version,
      node: process.version,
      stateDir,
      configLoadedFrom: loadedFrom,
      strategy: config.strategy,
      defaultHarness: config.defaultHarness,
      decisionsApi: {
        enabled: config.decisions.enabled,
        model: config.decisions.model,
        apiKeyConfigured: Boolean(keyInfo.apiKey),
        apiKeySource: keyInfo.source,
        ping,
      },
      clis: installed,
      installStatus: {
        user: userInstall,
        project: projectInstall,
      },
    };
    if (flags["--json"]) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`@malsa-dev/subagent-router v${PKG.version} (Node ${process.version})`);
      console.log(`State dir   : ${stateDir}`);
      console.log(`Decisions   : ${config.decisions.model} | key=${keyInfo.apiKey ? `configured (${keyInfo.source})` : "missing (heuristic fallback)"}`);
      if (ping) {
        console.log(
          `API Ping    : ${ping.ok ? `OK (${ping.latencyMs}ms, ${ping.inputTokens} in / 0 out tokens)` : `FAILED (${ping.fallbackReason})`}`,
        );
      }
      console.log("CLIs:");
      for (const [name, info] of Object.entries(installed)) {
        console.log(`  - ${name.padEnd(7)}: ${info.installed ? info.path : "not found on PATH"}`);
      }
      console.log("Installed integrations (user scope):");
      for (const [name, st] of Object.entries(userInstall)) {
        console.log(`  - ${name.padEnd(7)}: skill=${st.skillInstalled} hook=${st.hookInstalled} mcp=${st.mcpInstalled}`);
      }
    }
    return;
  }

  if (command === "stats") {
    const events = readRouteHistory(stateDir);
    const stats = computeStats(events);
    if (flags["--json"]) {
      console.log(JSON.stringify(stats, null, 2));
    } else {
      console.log(`Total routes         : ${stats.totalRoutes}`);
      console.log(`Est. savings         : ${stats.estimatedSavingsPercent}% vs always-frontier`);
      console.log(`Decision latency     : avg=${stats.avgDecisionLatencyMs}ms, p95=${stats.p95DecisionLatencyMs}ms`);
      console.log(`Decision API cost    : $${stats.estimatedDecisionsPaidUsd} paid-tier est. ($0 on AI Studio free tier)`);
      console.log(`By source            : ${JSON.stringify(stats.bySource)}`);
      console.log(`By tier              : ${JSON.stringify(stats.byTier)}`);
      console.log(`By model             : ${JSON.stringify(stats.byModel)}`);
    }
    return;
  }

  if (command === "bench") {
    const limit = flags["--limit"] ? Number.parseInt(flags["--limit"], 10) : 40;
    const concurrency = flags["--concurrency"] ? Number.parseInt(flags["--concurrency"], 10) : 4;
    if (!Number.isFinite(limit) || limit < 1) throw new Error("--limit must be >= 1");
    if (!Number.isFinite(concurrency) || concurrency < 1) throw new Error("--concurrency must be >= 1");

    const report = await runBenchmark({
      config,
      harness: flags["--harness"] || "claude",
      strategy: flags["--strategy"] || config.strategy,
      offline: Boolean(flags["--offline"]),
      limit,
      concurrency,
      apiKeyFile: flags["--api-key-file"],
    });
    if (flags["--json"]) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Benchmark (${report.totalTasks} tasks | harness=${report.harness} | strategy=${report.strategy})`);
      console.log(`Classifier           : decisions=${report.decisionsCount}, heuristic=${report.heuristicCount}`);
      console.log(`Tier accuracy        : ${report.tierHits}/${report.totalTasks} (${report.tierAccuracyPercent}%)`);
      console.log(`Decision latency     : avg=${report.avgLatencyMs}ms, p95=${report.p95LatencyMs}ms`);
      console.log(`Decision API tokens  : ${report.totalInputTokens} in / 0 out ($${report.decisionsPaidUsd} paid est., $0 free tier)`);
      console.log(`Est. cost savings    : ${report.estimatedSavingsPercent}% vs always-frontier`);
      console.log(`Routed distribution  : ${JSON.stringify(report.byModel)}`);
    }
    return;
  }

  throw new Error(`Unknown command: '${command}'. Run 'subagent-router --help' for usage.`);
}

main().catch((err) => {
  console.error(`Error: ${err?.message || String(err)}`);
  process.exitCode = 2;
});
