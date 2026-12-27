import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = path.join(ROOT, "bin", "subagent-router.mjs");
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

function runCli(args, options = {}) {
  const env = { ...process.env, ...(options.env || {}) };
  // Prevent accidental live API calls in unit tests unless explicitly provided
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

test("cli: version, help, route, run --dry-run, hook, init/uninstall, stats, bench, doctor", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sr-cli-"));
  const stateDir = path.join(tmpDir, "state");
  const homeDir = path.join(tmpDir, "home");
  fs.mkdirSync(homeDir, { recursive: true });

  try {
    const ver = runCli(["--version"]);
    assert.equal(ver.status, 0);
    assert.equal(ver.stdout.trim(), PKG_VERSION);

    const help = runCli(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /subagent-router/);

    const route = runCli([
      "route",
      "--harness",
      "claude",
      "--offline",
      "--state-dir",
      stateDir,
      "--json",
      "List all files in src/",
    ]);
    assert.equal(route.status, 0, route.stderr);
    const routeJson = JSON.parse(route.stdout);
    assert.equal(routeJson.provider, "claude");
    assert.equal(routeJson.model, "haiku");

    // Stdin prompt routing
    const stdinRoute = runCli(
      ["route", "--harness", "multi", "--offline", "--state-dir", stateDir, "--json", "-"],
      { input: "Perform a full security audit of our OAuth2 flow and cryptographic nonce reuse." },
    );
    assert.equal(stdinRoute.status, 0, stdinRoute.stderr);
    const stdinJson = JSON.parse(stdinRoute.stdout);
    assert.equal(stdinJson.tier, "frontier");

    // Dry-run execution
    const dryRun = runCli([
      "run",
      "--harness",
      "codex",
      "--offline",
      "--state-dir",
      stateDir,
      "--dry-run",
      "--json",
      "Count lines of code in src/",
    ]);
    assert.equal(dryRun.status, 0, dryRun.stderr);
    const dryJson = JSON.parse(dryRun.stdout);
    assert.equal(dryJson.route.provider, "codex");
    assert.equal(dryJson.execution.dryRun, true);

    // Hook stdin
    const hookRes = runCli(
      ["hook", "--harness", "claude", "--offline", "--state-dir", stateDir],
      { input: JSON.stringify({ tool_name: "Agent", tool_input: { prompt: "Count TODOs in src/" } }) },
    );
    assert.equal(hookRes.status, 0, hookRes.stderr);
    const hookJson = JSON.parse(hookRes.stdout);
    assert.equal(hookJson.hookSpecificOutput.permissionDecision, "deny");

    // Init & Uninstall in isolated homeDir
    const initRes = runCli(["init", "--target", "all", "--with-hook", "--with-mcp", "--home-dir", homeDir, "--json"]);
    assert.equal(initRes.status, 0, initRes.stderr);
    const initJson = JSON.parse(initRes.stdout);
    assert.ok(initJson.actions.length >= 9);

    const docRes = runCli(["doctor", "--state-dir", stateDir, "--home-dir", homeDir, "--json"]);
    assert.equal(docRes.status, 0, docRes.stderr);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.installStatus.user.claude.skillInstalled, true);
    assert.equal(docJson.installStatus.user.codex.mcpInstalled, true);
    assert.equal(docJson.installStatus.user.gemini.hookInstalled, true);

    const uninitRes = runCli(["uninstall", "--target", "all", "--home-dir", homeDir, "--json"]);
    assert.equal(uninitRes.status, 0, uninitRes.stderr);

    // Stats reflects recorded routes
    const statsRes = runCli(["stats", "--state-dir", stateDir, "--json"]);
    assert.equal(statsRes.status, 0, statsRes.stderr);
    const statsJson = JSON.parse(statsRes.stdout);
    assert.ok(statsJson.totalRoutes >= 3);

    // Offline benchmark
    const benchRes = runCli(["bench", "--offline", "--harness", "claude", "--limit", "10", "--json"]);
    assert.equal(benchRes.status, 0, benchRes.stderr);
    const benchJson = JSON.parse(benchRes.stdout);
    assert.equal(benchJson.totalTasks, 10);
    assert.ok(benchJson.tierAccuracyPercent >= 70);

    // Unknown command returns exit code 2
    const bad = runCli(["does-not-exist"]);
    assert.equal(bad.status, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("hygiene: packaged files use LF line endings and contain zero private paths or internal codenames", () => {
  const dirsToScan = [
    path.join(ROOT, "bin"),
    path.join(ROOT, "src"),
    path.join(ROOT, "skills"),
  ];
  const forbiddenPatterns = [
    /C:\\Users\\Admin/i,
    /\/Users\/Admin/i,
    /gemini-default-api-key\.txt/i,
    /\b(gemini-4-neon|gemini-4-carbon|gemini-4-argon|claude-mythos)\b/i,
  ];

  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  }
  for (const d of dirsToScan) walk(d);

  assert.ok(files.length >= 10);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!text.includes("\r\n"), `CRLF found in ${file}`);
    for (const pat of forbiddenPatterns) {
      assert.ok(!pat.test(text), `Forbidden pattern ${pat} found in ${file}`);
    }
  }
});
