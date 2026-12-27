import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeStats,
  createDefaultConfig,
  evaluateHookPayload,
  installTargets,
  resolveExecutable,
  selectRoute,
  uninstallTargets,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = path.join(ROOT, "bin", "subagent-router.mjs");

function makeTempDir(prefix = "sr-reg-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, options = {}) {
  const env = { ...process.env, ...(options.env || {}) };
  if (!options.keepApiKey) {
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_API_KEY;
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: options.cwd || ROOT,
    env,
    input: options.input,
    encoding: "utf8",
    timeout: 15_000,
  });
}

function runCliAsync(args, options = {}) {
  const env = { ...process.env, ...(options.env || {}) };
  if (!options.keepApiKey) {
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_API_KEY;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: options.cwd || ROOT,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        status,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

async function startMockDecisionsServer(tokens = 1000) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            difficulty: { choice: "low", probabilities: { low: 0.92 } },
            task_kind: { choice: "ops", probabilities: { ops: 0.9 } },
            needs_deep_reasoning: { noul: 0.1 },
          },
          usage: { total_input_tokens: tokens },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    endpoint: `http://127.0.0.1:${port}/v1beta/decisions`,
    getHits: () => hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("installer: Codex TOML detects quoted/commented mcp_servers tables and preserves multiline strings", () => {
  const homeDir = makeTempDir("sr-toml-");
  try {
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const tomlPath = path.join(codexDir, "config.toml");

    // Quoted key table must be recognized and not duplicated
    const quotedInput = '[mcp_servers."subagent_router"]\ncommand = "custom"\n';
    fs.writeFileSync(tomlPath, quotedInput, "utf8");
    installTargets({ targets: ["codex"], scope: "user", withMcp: true, homeDir });
    assert.equal(fs.readFileSync(tomlPath, "utf8"), quotedInput);

    // Inline comment after table header must be recognized and not duplicated
    const commentedInput = '[mcp_servers.subagent_router] # local\ncommand = "custom"\n';
    fs.writeFileSync(tomlPath, commentedInput, "utf8");
    installTargets({ targets: ["codex"], scope: "user", withMcp: true, homeDir });
    assert.equal(fs.readFileSync(tomlPath, "utf8"), commentedInput);

    // Multiline string containing 3 consecutive newlines and fake table header inside string
    const multilineInput = [
      'prompt = """',
      "alpha",
      "",
      "",
      "beta",
      "[mcp_servers.subagent_router]",
      '"""',
      "",
    ].join("\n");
    fs.writeFileSync(tomlPath, multilineInput, "utf8");
    installTargets({ targets: ["codex"], scope: "user", withMcp: true, homeDir });
    const installed = fs.readFileSync(tomlPath, "utf8");
    assert.ok(installed.includes("# >>> subagent-router mcp >>>"));
    assert.ok(installed.includes("alpha\n\n\nbeta"));

    uninstallTargets({ targets: ["codex"], scope: "user", homeDir });
    const restored = fs.readFileSync(tomlPath, "utf8");
    assert.equal(restored, multilineInput);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("installer: backs up and restores user SKILL.md, preserves unmanaged skills, peer hooks, manual MCP, and rolls back on bad JSON", () => {
  const homeDir = makeTempDir("sr-inst-");
  const cwd = makeTempDir("sr-proj-");
  try {
    // 1. User SKILL.md backup and restoration on uninstall
    const claudeSkill = path.join(homeDir, ".claude", "skills", "subagent-router", "SKILL.md");
    fs.mkdirSync(path.dirname(claudeSkill), { recursive: true });
    fs.writeFileSync(claudeSkill, "# My Custom User Skill\nKeep me!\n", "utf8");

    installTargets({ targets: ["claude"], scope: "user", homeDir });
    assert.ok(fs.existsSync(`${claudeSkill}.bak-subagent-router`));
    assert.match(fs.readFileSync(claudeSkill, "utf8"), /managed-by: @malsa-dev\/subagent-router/);

    // Second install remains idempotent and keeps original backup
    installTargets({ targets: ["claude"], scope: "user", homeDir });
    assert.equal(fs.readFileSync(`${claudeSkill}.bak-subagent-router`, "utf8"), "# My Custom User Skill\nKeep me!\n");

    uninstallTargets({ targets: ["claude"], scope: "user", homeDir });
    assert.equal(fs.readFileSync(claudeSkill, "utf8"), "# My Custom User Skill\nKeep me!\n");
    assert.ok(!fs.existsSync(`${claudeSkill}.bak-subagent-router`));

    // Unmanaged skill without prior install is untouched by uninstall
    uninstallTargets({ targets: ["claude"], scope: "user", homeDir });
    assert.equal(fs.readFileSync(claudeSkill, "utf8"), "# My Custom User Skill\nKeep me!\n");

    // 2. Peer hooks in the same matcher group survive install and uninstall (Claude & Gemini)
    const claudeSettingsPath = path.join(homeDir, ".claude", "settings.json");
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Agent|Task",
              hooks: [
                { type: "command", command: "npx -y @malsa-dev/subagent-router hook --harness claude" },
                { type: "command", command: "node audit.js" },
              ],
            },
          ],
        },
      }),
      "utf8",
    );
    const geminiSettingsPath = path.join(homeDir, ".gemini", "settings.json");
    fs.mkdirSync(path.dirname(geminiSettingsPath), { recursive: true });
    fs.writeFileSync(
      geminiSettingsPath,
      JSON.stringify({
        hooks: {
          BeforeTool: [
            {
              matcher: "delegate_to_agent|subagent|agent",
              hooks: [
                { type: "command", name: "subagent-router", command: "npx -y @malsa-dev/subagent-router hook --harness gemini" },
                { type: "command", command: "node audit.js" },
              ],
            },
          ],
        },
      }),
      "utf8",
    );

    installTargets({ targets: ["claude", "gemini"], scope: "user", withHook: true, homeDir });
    let claudeS = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    let geminiS = JSON.parse(fs.readFileSync(geminiSettingsPath, "utf8"));
    assert.ok(claudeS.hooks.PreToolUse.some((e) => e.hooks.some((h) => h.command === "node audit.js")));
    assert.ok(geminiS.hooks.BeforeTool.some((e) => e.hooks.some((h) => h.command === "node audit.js")));

    uninstallTargets({ targets: ["claude", "gemini"], scope: "user", homeDir });
    claudeS = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    geminiS = JSON.parse(fs.readFileSync(geminiSettingsPath, "utf8"));
    assert.equal(claudeS.hooks.PreToolUse.length, 1);
    assert.deepEqual(claudeS.hooks.PreToolUse[0].hooks, [{ type: "command", command: "node audit.js" }]);
    assert.equal(geminiS.hooks.BeforeTool.length, 1);
    assert.deepEqual(geminiS.hooks.BeforeTool[0].hooks, [{ type: "command", command: "node audit.js" }]);

    // 3. Manual MCP registration is preserved by uninstall and init --with-mcp
    const projectMcp = path.join(cwd, ".mcp.json");
    const manualMcp = { mcpServers: { "subagent-router": { command: "local-wrapper", args: ["--team"] } } };
    fs.writeFileSync(projectMcp, JSON.stringify(manualMcp, null, 2), "utf8");
    installTargets({ targets: ["claude"], scope: "project", cwd });
    uninstallTargets({ targets: ["claude"], scope: "project", cwd });
    assert.deepEqual(JSON.parse(fs.readFileSync(projectMcp, "utf8")), manualMcp);

    installTargets({ targets: ["claude"], scope: "project", withMcp: true, cwd });
    assert.deepEqual(JSON.parse(fs.readFileSync(projectMcp, "utf8")), manualMcp);

    // 4. Malformed settings.json prevents partial skill write or deletion
    const badHome = makeTempDir("sr-badjson-");
    try {
      const badClaudeDir = path.join(badHome, ".claude");
      fs.mkdirSync(badClaudeDir, { recursive: true });
      fs.writeFileSync(path.join(badClaudeDir, "settings.json"), '{"hooks":', "utf8");
      const badSkill = path.join(badClaudeDir, "skills", "subagent-router", "SKILL.md");

      assert.throws(() => installTargets({ targets: ["claude"], scope: "user", withHook: true, homeDir: badHome }));
      assert.ok(!fs.existsSync(badSkill), "skill must not be created when settings.json is malformed");

      // Now install cleanly without hook, corrupt settings.json, and verify uninstall does not delete skill
      fs.writeFileSync(path.join(badClaudeDir, "settings.json"), "{}", "utf8");
      installTargets({ targets: ["claude"], scope: "user", homeDir: badHome });
      assert.ok(fs.existsSync(badSkill));

      fs.writeFileSync(path.join(badClaudeDir, "settings.json"), '{"hooks":', "utf8");
      assert.throws(() => uninstallTargets({ targets: ["claude"], scope: "user", homeDir: badHome }));
      assert.ok(fs.existsSync(badSkill), "skill must not be deleted when settings.json is malformed");
    } finally {
      fs.rmSync(badHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("cli: invalid --target and --providers lists fail with exit code 2 without touching files", () => {
  const homeDir = makeTempDir("sr-target-");
  try {
    const initRes = runCli(["init", "--target", "all", "--home-dir", homeDir, "--json"]);
    assert.equal(initRes.status, 0, initRes.stderr);

    const badUninstall = runCli(["uninstall", "--target", ",", "--home-dir", homeDir, "--json"]);
    assert.equal(badUninstall.status, 2);
    assert.ok(fs.existsSync(path.join(homeDir, ".claude", "skills", "subagent-router", "SKILL.md")));
    assert.ok(fs.existsSync(path.join(homeDir, ".codex", "skills", "subagent-router", "SKILL.md")));
    assert.ok(fs.existsSync(path.join(homeDir, ".agents", "skills", "subagent-router", "SKILL.md")));
    assert.ok(fs.existsSync(path.join(homeDir, ".gemini", "skills", "subagent-router", "SKILL.md")));

    const emptyTarget = runCli(["init", "--target", "", "--home-dir", homeDir]);
    assert.equal(emptyTarget.status, 2);

    const badProviders = runCli(["route", "--offline", "--providers", ",", "List files"]);
    assert.equal(badProviders.status, 2);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("mcp: --offline makes zero API requests and concurrent ping is not blocked by slow run_subagent", async () => {
  const dir = makeTempDir("sr-mcp-");
  const stateDir = path.join(dir, "state");
  const mock = await startMockDecisionsServer(500);
  try {
    // Prepare slow fake CLI for concurrent ping check
    const slowScript = path.join(dir, "slow-cli.mjs");
    fs.writeFileSync(
      slowScript,
      [
        "import fs from 'node:fs';",
        "fs.readFileSync(0, 'utf8');",
        "setTimeout(() => { console.log('SLOW_DONE'); }, 1200);",
      ].join("\n"),
      "utf8",
    );
    const shimPath =
      process.platform === "win32" ? path.join(dir, "slow-cli.cmd") : path.join(dir, "slow-cli");
    if (process.platform === "win32") {
      fs.writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${slowScript}" %*\r\n`, "utf8");
    } else {
      fs.writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${slowScript}" "$@"\n`, { mode: 0o755 });
    }

    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        decisions: { enabled: true, endpoint: mock.endpoint },
        runner: { commands: { claude: shimPath } },
      }),
      "utf8",
    );

    const child = spawn(process.execPath, [BIN, "mcp", "--offline", "--config", cfgPath, "--state-dir", stateDir], {
      env: { ...process.env, GEMINI_API_KEY: "dummy-key" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = [];
    const waiters = new Map();
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        responses.push({ msg, at: performance.now() });
        const resolve = waiters.get(msg.id);
        if (resolve) {
          waiters.delete(msg.id);
          resolve({ msg, at: performance.now() });
        }
      }
    });

    function waitFor(id) {
      const existing = responses.find((r) => r.msg.id === id);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.set(id, resolve));
    }

    // 1. route_subagent under --offline must make zero HTTP requests
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "route_subagent", arguments: { task: "List files in src/", harness: "claude" } },
      }) + "\n",
    );
    const routeRes = await waitFor(1);
    const routeData = JSON.parse(routeRes.msg.result.content[0].text);
    assert.equal(routeData.classification.source, "heuristic");
    assert.equal(routeData.classification.fallbackReason, "offline");
    assert.equal(mock.getHits(), 0);

    // 2. Start slow run_subagent (1.2s), send ping 100ms later, ping must finish well before run_subagent
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "run_subagent", arguments: { task: "Slow check", harness: "claude" } },
      }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 100));
    const pingSentAt = performance.now();
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }) + "\n");

    const pingRes = await waitFor(3);
    const runRes = await waitFor(2);
    assert.ok(pingRes.at < runRes.at, "ping response must arrive before slow run_subagent finishes");
    assert.ok(pingRes.at - pingSentAt < 600, `ping took too long: ${Math.round(pingRes.at - pingSentAt)}ms`);

    child.stdin.end();
    await new Promise((resolve) => child.on("close", resolve));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("router & runner: all-disabled providers error, multi run picks installed CLI, quoted Windows PATH, and space-path .cmd wrapper", async () => {
  const dir = makeTempDir("sr-run-");
  const stateDir = path.join(dir, "state");
  try {
    // 1. All providers disabled must error (not fall back to codex)
    const disabledCfg = createDefaultConfig();
    disabledCfg.providers.claude.enabled = false;
    disabledCfg.providers.codex.enabled = false;
    disabledCfg.providers.gemini.enabled = false;
    assert.throws(
      () =>
        selectRoute({
          classification: { difficulty: "trivial", taskKind: "ops", needsDeepReasoning: 0.1, source: "heuristic", latencyMs: 0 },
          config: disabledCfg,
          harness: "auto",
          availableProviders: ["codex"],
        }),
      /disabled/i,
    );

    const disabledCfgPath = path.join(dir, "disabled.json");
    fs.writeFileSync(
      disabledCfgPath,
      JSON.stringify({
        providers: {
          claude: { enabled: false },
          codex: { enabled: false },
          gemini: { enabled: false },
        },
      }),
      "utf8",
    );
    const disabledCli = runCli(["route", "--harness", "auto", "--offline", "--config", disabledCfgPath, "List files"]);
    assert.equal(disabledCli.status, 2);

    // 2. Quoted Windows PATH + space-path generic .cmd wrapper + run --harness multi picking installed Codex
    const shimDir = path.join(dir, "cli shims");
    fs.mkdirSync(shimDir, { recursive: true });
    const fixturePath = path.join(shimDir, "fixture.cjs");
    fs.writeFileSync(
      fixturePath,
      [
        'const fs = require("node:fs");',
        'const inp = fs.readFileSync(0, "utf8").trim();',
        'console.log(JSON.stringify({ argv: process.argv.slice(2), stdin: inp }));',
      ].join("\n"),
      "utf8",
    );

    const wrapperPath =
      process.platform === "win32" ? path.join(shimDir, "codex.cmd") : path.join(shimDir, "codex");
    if (process.platform === "win32") {
      fs.writeFileSync(wrapperPath, `@echo off\r\n"${process.execPath}" "%~dp0fixture.cjs" %*\r\n`, "utf8");
      const quotedPathEnv = { PATH: `"${shimDir}"` };
      assert.equal(resolveExecutable("codex", { env: quotedPathEnv, platform: "win32" }), wrapperPath);

      const multiRun = runCli(
        ["run", "--harness", "multi", "--offline", "--state-dir", stateDir, "--json", "List files in src/"],
        { env: { PATH: `"${shimDir}";${process.env.SystemRoot || "C:\\Windows"}\\System32` } },
      );
      assert.equal(multiRun.status, 0, multiRun.stderr);
      const payload = JSON.parse(multiRun.stdout);
      assert.equal(payload.route.provider, "codex");
      assert.equal(payload.execution.exitCode, 0);
      const childOut = JSON.parse(payload.execution.stdout);
      assert.equal(childOut.stdin, "List files in src/");
      assert.ok(childOut.argv.includes('approval_policy="never"'));
    } else {
      fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${fixturePath}" "$@"\n`, { mode: 0o755 });
      const multiRun = runCli(
        ["run", "--harness", "multi", "--offline", "--state-dir", stateDir, "--json", "List files in src/"],
        { env: { PATH: `${shimDir}:/usr/bin:/bin` } },
      );
      assert.equal(multiRun.status, 0, multiRun.stderr);
      const payload = JSON.parse(multiRun.stdout);
      assert.equal(payload.route.provider, "codex");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hook & stats: Gemini hook allows self MCP tools, hook respects --api-key-file, and cached routes add zero API tokens", async () => {
  const dir = makeTempDir("sr-hookstats-");
  const stateDir = path.join(dir, "state");
  const mock = await startMockDecisionsServer(1000);
  try {
    const cfg = createDefaultConfig();
    cfg.decisions.endpoint = mock.endpoint;

    // 1. Gemini hook must allow router's own MCP tools (bare and namespaced)
    for (const toolName of [
      "route_subagent",
      "run_subagent",
      "router_stats",
      "mcp__subagent-router__route_subagent",
      "subagent-router:run_subagent",
    ]) {
      const res = await evaluateHookPayload(
        { tool_name: toolName, tool_input: { task: "List files" } },
        { config: cfg, stateDir, harness: "gemini", mode: "enforce", offline: true },
      );
      assert.equal(res.action, "allow", `expected ${toolName} to pass through`);
      assert.equal(res.output, null);
    }

    // 2. Hook respects --api-key-file via CLI
    const keyFile = path.join(dir, "key.txt");
    fs.writeFileSync(keyFile, "file-secret-key\n", "utf8");
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ decisions: { endpoint: mock.endpoint } }), "utf8");

    const hookCli = await runCliAsync(
      ["hook", "--harness", "claude", "--config", cfgPath, "--state-dir", stateDir, "--api-key-file", keyFile],
      { input: JSON.stringify({ tool_name: "Agent", tool_input: { prompt: "Inspect package.json scripts" } }) },
    );
    assert.equal(hookCli.status, 0, hookCli.stderr);
    assert.equal(mock.getHits(), 1);
    const hookOut = JSON.parse(hookCli.stdout);
    assert.match(hookOut.hookSpecificOutput.permissionDecisionReason, /gemini-decision-2/);

    // 3. Cached route does not double-count Decisions API tokens or paid USD
    const statsStateDir = path.join(dir, "stats-state");
    const r1 = await runCliAsync([
      "route",
      "--harness",
      "claude",
      "--config",
      cfgPath,
      "--state-dir",
      statsStateDir,
      "--api-key-file",
      keyFile,
      "--json",
      "Check line count of README.md",
    ]);
    assert.equal(r1.status, 0, r1.stderr);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.classification.source, "decisions");
    assert.equal(j1.classification.inputTokens, 1000);

    const r2 = await runCliAsync([
      "route",
      "--harness",
      "claude",
      "--config",
      cfgPath,
      "--state-dir",
      statsStateDir,
      "--api-key-file",
      keyFile,
      "--json",
      "Check line count of README.md",
    ]);
    assert.equal(r2.status, 0, r2.stderr);
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.classification.source, "cache");
    assert.equal(j2.classification.inputTokens, 0);
    assert.equal(mock.getHits(), 2); // 1 from hook + 1 from first route; second route hit cache

    const statsCli = await runCliAsync(["stats", "--state-dir", statsStateDir, "--json"]);
    assert.equal(statsCli.status, 0, statsCli.stderr);
    const statsJson = JSON.parse(statsCli.stdout);
    assert.equal(statsJson.totalRoutes, 2);
    assert.equal(statsJson.totalDecisionInputTokens, 1000);
    assert.equal(statsJson.estimatedDecisionsPaidUsd, 0.0001);

    // Also verify computeStats ignores legacy history records that stored inputTokens on cache hits
    const legacyStats = computeStats([
      { provider: "claude", model: "haiku", tier: "light", source: "decisions", inputTokens: 1000, latencyMs: 120 },
      { provider: "claude", model: "haiku", tier: "light", source: "cache", inputTokens: 1000, latencyMs: 0 },
    ]);
    assert.equal(legacyStats.totalDecisionInputTokens, 1000);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bench: --api-key-file forwards key to Decisions API instead of falling back to heuristic", async () => {
  const dir = makeTempDir("sr-benchkey-");
  const mock = await startMockDecisionsServer(500);
  try {
    const keyFile = path.join(dir, "key.txt");
    fs.writeFileSync(keyFile, "bench-file-secret-key\n", "utf8");
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ decisions: { endpoint: mock.endpoint } }), "utf8");

    const benchCli = await runCliAsync([
      "bench",
      "--harness",
      "claude",
      "--limit",
      "2",
      "--concurrency",
      "2",
      "--config",
      cfgPath,
      "--api-key-file",
      keyFile,
      "--json",
    ]);
    assert.equal(benchCli.status, 0, benchCli.stderr);
    const report = JSON.parse(benchCli.stdout);
    assert.equal(report.totalTasks, 2);
    assert.equal(report.decisionsCount, 2);
    assert.equal(report.heuristicCount, 0);
    assert.equal(mock.getHits(), 2);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
