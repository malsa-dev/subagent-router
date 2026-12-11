import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VALID_PROVIDERS, VALID_SANDBOXES } from "./config.mjs";

const SAFE_TOKEN_RE = /^[A-Za-z0-9._:@/-]+$/;

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function splitPathEnv(pathVar, platform) {
  if (!pathVar) return [];
  if (platform !== "win32") {
    return pathVar.split(":").filter(Boolean);
  }
  const dirs = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < pathVar.length; i++) {
    const ch = pathVar[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ";" && !inQuotes) {
      const trimmed = current.trim();
      if (trimmed) dirs.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) dirs.push(tail);
  return dirs;
}

function getWindowsPathExts(env) {
  const raw = env.PATHEXT || env.PathExt || "";
  if (raw) {
    const exts = raw
      .split(";")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.startsWith("."));
    if (exts.length > 0) return exts;
  }
  return [".exe", ".com", ".cmd", ".bat"];
}

export function resolveExecutable(command, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const trimmed = String(command || "").trim().replace(/^"(.*)"$/, "$1");
  if (!trimmed) return null;

  // Explicit path provided
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    const resolved = path.resolve(trimmed);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const pathVar = env.PATH || env.Path || env.path || "";
  const dirs = splitPathEnv(pathVar, platform);
  const extensions = platform === "win32" ? getWindowsPathExts(env) : [""];

  const hasExt = path.extname(trimmed) !== "";

  for (const dir of dirs) {
    if (hasExt) {
      const candidate = path.join(dir, trimmed);
      if (isExecutableFile(candidate)) return candidate;
      continue;
    }
    for (const ext of extensions) {
      const candidate = path.join(dir, `${trimmed}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve npm-generated Windows .cmd shims directly to their Node entrypoint when possible,
 * so execution stays strictly `shell: false` with zero cmd.exe argument parsing quirks.
 */
function unwrapWindowsNpmShim(cmdPath) {
  if (process.platform !== "win32") return null;
  const ext = path.extname(cmdPath).toLowerCase();
  if (ext !== ".cmd" && ext !== ".bat") return null;
  try {
    const content = fs.readFileSync(cmdPath, "utf8");
    const match = content.match(/"%(?:~)?dp0%\\([^"\r\n]+\.(?:m?js|cjs))"/i);
    if (!match) return null;
    const rel = match[1].replace(/\\/g, path.sep);
    const scriptPath = path.resolve(path.dirname(cmdPath), rel);
    if (fs.existsSync(scriptPath) && fs.statSync(scriptPath).isFile()) {
      return { command: process.execPath, prefixArgs: [scriptPath] };
    }
  } catch {
    // Fall back to direct cmd.exe resolution.
  }
  return null;
}

export function detectInstalledProviders(config, options = {}) {
  const cmds = config?.runner?.commands || { claude: "claude", codex: "codex", gemini: "gemini" };
  const result = {};
  for (const provider of VALID_PROVIDERS) {
    const cmd = cmds[provider] || provider;
    const resolved = resolveExecutable(cmd, options);
    result[provider] = {
      command: cmd,
      installed: Boolean(resolved),
      path: resolved,
    };
  }
  return result;
}

function assertSafeFlagValue(label, value) {
  if (typeof value !== "string" || !SAFE_TOKEN_RE.test(value)) {
    throw new Error(`Unsafe ${label} value rejected: ${JSON.stringify(value)}`);
  }
}

export function buildProviderInvocation({
  provider,
  model,
  effort,
  task,
  cwd,
  sandbox = "read-only",
  outputFile = null,
  command,
}) {
  if (!VALID_SANDBOXES.includes(sandbox)) {
    throw new Error(`Invalid sandbox '${sandbox}'. Expected one of: ${VALID_SANDBOXES.join(", ")}`);
  }
  assertSafeFlagValue("model", model);
  if (effort) assertSafeFlagValue("effort", effort);

  const normalizedPrompt = String(task || "").trim();
  if (!normalizedPrompt) {
    throw new Error("Task prompt cannot be empty");
  }

  const bin = command || provider;

  if (provider === "claude") {
    const args = ["-p", "--model", model, "--output-format", "text", "--no-session-persistence"];
    if (effort) {
      args.push("--effort", effort);
    }
    if (sandbox === "read-only") {
      args.push("--permission-mode", "plan", "--tools", "Read,Glob,Grep");
    } else {
      args.push("--permission-mode", "acceptEdits");
    }
    return {
      command: bin,
      args,
      stdin: `${normalizedPrompt}\n`,
      cwd,
      outputFile: null,
    };
  }

  if (provider === "codex") {
    const args = [
      "exec",
      "--model",
      model,
      "--sandbox",
      sandbox,
      "--ephemeral",
      "--skip-git-repo-check",
      "-c",
      'approval_policy="never"',
    ];
    if (effort) {
      args.push("-c", `model_reasoning_effort=${effort}`);
    }
    if (cwd) {
      args.push("-C", cwd);
    }
    if (outputFile) {
      args.push("-o", outputFile);
    }
    args.push("-");
    return {
      command: bin,
      args,
      stdin: `${normalizedPrompt}\n`,
      cwd,
      outputFile,
    };
  }

  if (provider === "gemini") {
    const instruction =
      sandbox === "read-only"
        ? "Read-only analysis task: do not edit files or run mutating commands. Follow the prompt on stdin."
        : "Follow the task prompt provided on stdin.";
    const args = ["--model", model, "--output-format", "text", "-p", instruction];
    return {
      command: bin,
      args,
      stdin: `${normalizedPrompt}\n`,
      cwd,
      outputFile: null,
    };
  }

  throw new Error(`Unsupported execution provider '${provider}'. Supported: ${VALID_PROVIDERS.join(", ")}`);
}

export async function runRoutedSubagent({
  route,
  task,
  config,
  cwd = process.cwd(),
  sandbox,
  timeoutMs,
  dryRun = false,
  env = process.env,
}) {
  const effectiveSandbox = sandbox || config?.runner?.defaultSandbox || "read-only";
  const effectiveTimeoutMs = timeoutMs ?? config?.runner?.timeoutMs ?? 180_000;
  const configuredCmd = config?.runner?.commands?.[route.provider] || route.provider;
  const resolved = resolveExecutable(configuredCmd, { env });

  const tmpDir =
    !dryRun && route.provider === "codex"
      ? fs.mkdtempSync(path.join(os.tmpdir(), "subagent-router-"))
      : null;
  const outputFile = tmpDir ? path.join(tmpDir, "last-message.txt") : null;

  const invocation = buildProviderInvocation({
    provider: route.provider,
    model: route.model,
    effort: route.effort,
    task,
    cwd,
    sandbox: effectiveSandbox,
    outputFile,
    command: resolved || configuredCmd,
  });

  if (dryRun) {
    return {
      dryRun: true,
      executed: false,
      installed: Boolean(resolved),
      command: invocation.command,
      args: invocation.args,
      cwd: invocation.cwd,
      sandbox: effectiveSandbox,
      exitCode: 0,
      stdout: "",
      stderr: "",
      durationMs: 0,
    };
  }

  if (!resolved) {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(
      `CLI '${configuredCmd}' for provider '${route.provider}' was not found on PATH. ` +
        `Install it or choose another provider with --harness / --providers.`,
    );
  }

  let spawnCmd = resolved;
  let spawnArgs = invocation.args;
  let windowsVerbatimArguments = false;
  const unwrapped = unwrapWindowsNpmShim(resolved);
  if (unwrapped) {
    spawnCmd = unwrapped.command;
    spawnArgs = [...unwrapped.prefixArgs, ...invocation.args];
  } else if (
    process.platform === "win32" &&
    /\.(?:cmd|bat)$/i.test(resolved)
  ) {
    const comspec = path.join(env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
    const quoted = [resolved, ...invocation.args].map((arg) => {
      if (/[\r\n&|<>^%!]/.test(arg)) {
        throw new Error(`Refusing to pass shell metacharacter to .cmd shim: ${arg}`);
      }
      if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
      return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
    });
    spawnCmd = comspec;
    spawnArgs = ["/d", "/s", "/c", `"${quoted.join(" ")}"`];
    windowsVerbatimArguments = true;
  }

  const started = performance.now();
  const childEnv = { ...env };
  // Avoid recursive Claude Code session lock issues if spawned from inside Claude Code.
  delete childEnv.CLAUDECODE;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      env: childEnv,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error.
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore force kill error.
        }
      }, 3000).unref();
    }, effectiveTimeoutMs);

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      clearTimeout(timer);
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
      rejectPromise(err);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const durationMs = Math.round(performance.now() - started);
      let stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");

      if (outputFile && fs.existsSync(outputFile)) {
        const lastMsg = fs.readFileSync(outputFile, "utf8").trim();
        if (lastMsg) stdout = lastMsg;
      }
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });

      resolvePromise({
        dryRun: false,
        executed: true,
        installed: true,
        command: spawnCmd,
        args: spawnArgs,
        cwd,
        sandbox: effectiveSandbox,
        exitCode: timedOut ? 124 : (code ?? 1),
        signal: signal || null,
        timedOut,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        durationMs,
      });
    });

    child.stdin.on("error", () => {});
    child.stdin.end(invocation.stdin);
  });
}
