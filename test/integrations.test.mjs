import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  buildProviderInvocation,
  createDefaultConfig,
  createMcpHandler,
  evaluateHookPayload,
  inspectInstallStatus,
  installTargets,
  runRoutedSubagent,
  selectRoute,
  startMcpStdioServer,
  uninstallTargets,
} from "../src/index.mjs";

function makeTempDir(prefix = "sr-int-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("hook: Claude PreToolUse enforce/advisory/pass-through and Gemini BeforeTool", async () => {
  const cfg = createDefaultConfig();
  const stateDir = makeTempDir();
  try {
    // Non-Agent tool passes through untouched
    const bashPass = await evaluateHookPayload(
      { tool_name: "Bash", tool_input: { command: "ls" } },
      { config: cfg, stateDir, offline: true },
    );
    assert.equal(bashPass.action, "allow");
    assert.equal(bashPass.output, null);

    // Explicit model passes through untouched
    const explicitPass = await evaluateHookPayload(
      { tool_name: "Agent", tool_input: { prompt: "List files", model: "haiku" } },
      { config: cfg, stateDir, offline: true },
    );
    assert.equal(explicitPass.action, "allow");
    assert.equal(explicitPass.output, null);

    // Model-less trivial Agent call denied with actionable model recommendation
    const enforceRes = await evaluateHookPayload(
      { tool_name: "Agent", tool_input: { description: "Count files", prompt: "List all files in src/ and count lines." } },
      { config: cfg, stateDir, harness: "claude", mode: "enforce", offline: true },
    );
    assert.equal(enforceRes.action, "deny");
    assert.equal(enforceRes.route.model, "haiku");
    assert.equal(enforceRes.output.hookSpecificOutput.permissionDecision, "deny");
    assert.match(enforceRes.output.hookSpecificOutput.permissionDecisionReason, /model: "haiku"/);

    // Advisory mode allows with additionalContext
    const advisoryRes = await evaluateHookPayload(
      { tool_name: "Agent", tool_input: { prompt: "Root-cause deadlock crash in worker pool", model: "inherit" } },
      { config: cfg, stateDir, harness: "claude", mode: "advisory", offline: true },
    );
    assert.equal(advisoryRes.action, "advisory");
    assert.equal(advisoryRes.route.model, "opus");
    assert.equal(advisoryRes.output.hookSpecificOutput.permissionDecision, "allow");
    assert.match(advisoryRes.output.hookSpecificOutput.additionalContext, /claude\/opus/);

    // Gemini BeforeTool hook
    const geminiRes = await evaluateHookPayload(
      { tool_name: "delegate_to_agent", tool_input: { prompt: "List all files in src/" } },
      { config: cfg, stateDir, harness: "gemini", mode: "enforce", offline: true },
    );
    assert.equal(geminiRes.action, "deny");
    assert.equal(geminiRes.route.provider, "gemini");
    assert.equal(geminiRes.output.decision, "deny");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runner: provider invocation builders, safety guards, and fake CLI execution", async () => {
  const claudeInv = buildProviderInvocation({
    provider: "claude",
    model: "haiku",
    effort: "low",
    task: "Count files in src/",
    cwd: "/tmp/demo",
    sandbox: "read-only",
  });
  assert.deepEqual(claudeInv.args, [
    "-p",
    "--model",
    "haiku",
    "--output-format",
    "text",
    "--no-session-persistence",
    "--effort",
    "low",
    "--permission-mode",
    "plan",
    "--tools",
    "Read,Glob,Grep",
  ]);
  assert.equal(claudeInv.stdin, "Count files in src/\n");

  const codexInv = buildProviderInvocation({
    provider: "codex",
    model: "gpt-6.2-astra",
    effort: "xhigh",
    task: "Audit auth",
    cwd: "/tmp/demo",
    sandbox: "read-only",
    outputFile: "/tmp/out.txt",
  });
  assert.ok(codexInv.args.includes("exec"));
  assert.ok(codexInv.args.includes("model_reasoning_effort=xhigh"));
  assert.equal(codexInv.args.at(-1), "-");

  const geminiInv = buildProviderInvocation({
    provider: "gemini",
    model: "gemini-3.8-flash",
    effort: null,
    task: "Summarize docs",
    cwd: "/tmp/demo",
    sandbox: "read-only",
  });
  assert.ok(geminiInv.args.includes("--model"));
  assert.ok(geminiInv.args.includes("gemini-3.8-flash"));

  // Reject unsafe model strings (shell injection attempts)
  assert.throws(
    () =>
      buildProviderInvocation({
        provider: "claude",
        model: "haiku && whoami",
        effort: "low",
        task: "hello",
      }),
    /Unsafe model/,
  );

  // Execute a real fake CLI script via PATH + stdin
  const dir = makeTempDir();
  try {
    const fakeScript = path.join(dir, "fake-claude.mjs");
    fs.writeFileSync(
      fakeScript,
      [
        "import fs from 'node:fs';",
        "const input = fs.readFileSync(0, 'utf8').trim();",
        "console.log(JSON.stringify({ argv: process.argv.slice(2), stdin: input }));",
      ].join("\n"),
      "utf8",
    );

    const shimPath =
      process.platform === "win32"
        ? path.join(dir, "fake-claude.cmd")
        : path.join(dir, "fake-claude");
    if (process.platform === "win32") {
      fs.writeFileSync(shimPath, `@ECHO off\r\nSET dp0=%~dp0\r\n"${process.execPath}" "%dp0%\\fake-claude.mjs" %*\r\n`, "utf8");
    } else {
      fs.writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
    }

    const cfg = createDefaultConfig();
    cfg.runner.commands.claude = shimPath;
    const route = selectRoute({
      classification: { difficulty: "trivial", taskKind: "ops", needsDeepReasoning: 0.1, source: "heuristic", latencyMs: 0 },
      config: cfg,
      harness: "claude",
    });

    const res = await runRoutedSubagent({
      route,
      task: "echo & dangerous | chars $(whoami)",
      config: cfg,
      cwd: dir,
      sandbox: "read-only",
    });
    assert.equal(res.executed, true);
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.stdin, "echo & dangerous | chars $(whoami)");
    assert.ok(parsed.argv.includes("haiku"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: handler tools + both NDJSON and Content-Length stdio framing", async () => {
  const cfg = createDefaultConfig();
  cfg.decisions.enabled = false;
  const stateDir = makeTempDir();

  try {
    const pkgVersion = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    const handler = createMcpHandler({ config: cfg, stateDir, env: {} });
    const initResp = await handler({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(initResp.result.serverInfo.name, "@malsa-dev/subagent-router");
    assert.equal(initResp.result.serverInfo.version, pkgVersion);

    const listResp = await handler({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assert.equal(listResp.result.tools.length, 3);

    const routeResp = await handler({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "route_subagent", arguments: { task: "List files in src/", harness: "claude" } },
    });
    const routePayload = JSON.parse(routeResp.result.content[0].text);
    assert.equal(routePayload.provider, "claude");
    assert.equal(routePayload.model, "haiku");

    // workspace-write via MCP blocked by default
    const blockedWrite = await handler({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "run_subagent",
        arguments: { task: "Edit file", harness: "claude", sandbox: "workspace-write", dryRun: true },
      },
    });
    assert.equal(blockedWrite.result.isError, true);
    assert.match(blockedWrite.result.content[0].text, /allowWorkspaceWriteInMcp/);

    // dryRun read-only succeeds
    const dryRunResp = await handler({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "run_subagent",
        arguments: { task: "Count files", harness: "codex", sandbox: "read-only", dryRun: true },
      },
    });
    assert.equal(dryRunResp.result.isError, false);
    const dryPayload = JSON.parse(dryRunResp.result.content[0].text);
    assert.equal(dryPayload.route.provider, "codex");
    assert.equal(dryPayload.execution.dryRun, true);

    // Test stdio framing: NDJSON
    const inNd = new PassThrough();
    const outNd = new PassThrough();
    const outNdChunks = [];
    outNd.on("data", (c) => outNdChunks.push(c));
    const pNd = startMcpStdioServer({ config: cfg, stateDir, input: inNd, output: outNd, env: {} });
    inNd.end(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" })}\n`);
    await pNd;
    const ndParsed = JSON.parse(Buffer.concat(outNdChunks).toString("utf8").trim());
    assert.equal(ndParsed.id, 10);

    // Test stdio framing: Content-Length
    const inCl = new PassThrough();
    const outCl = new PassThrough();
    const outClChunks = [];
    outCl.on("data", (c) => outClChunks.push(c));
    const pCl = startMcpStdioServer({ config: cfg, stateDir, input: inCl, output: outCl, env: {} });
    const reqBody = JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" });
    inCl.end(`Content-Length: ${Buffer.byteLength(reqBody, "utf8")}\r\n\r\n${reqBody}`);
    await pCl;
    const clRaw = Buffer.concat(outClChunks).toString("utf8");
    assert.match(clRaw, /^Content-Length: \d+\r\n\r\n/);
    const clBody = JSON.parse(clRaw.split("\r\n\r\n")[1]);
    assert.equal(clBody.id, 11);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("installer: preserves existing Claude/Codex/Gemini config, is idempotent, and uninstalls cleanly", () => {
  const homeDir = makeTempDir("sr-home-");
  try {
    // Seed existing user configs
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({ theme: "dark", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "other-guard" }] }] } }, null, 2),
    );
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({ mcpServers: { existing: { command: "echo" } } }, null, 2),
    );
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".codex", "config.toml"), 'model = "gpt-6.2-sol"\n');
    fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".gemini", "settings.json"), JSON.stringify({ selectedAuthType: "oauth" }, null, 2));

    // Install all 3 with hook + mcp twice to check idempotency
    installTargets({ targets: ["claude", "codex", "gemini"], scope: "user", withHook: true, withMcp: true, homeDir });
    installTargets({ targets: ["claude", "codex", "gemini"], scope: "user", withHook: true, withMcp: true, homeDir });

    const status = inspectInstallStatus({ scope: "user", homeDir });
    assert.deepEqual(status.claude, { skillInstalled: true, hookInstalled: true, mcpInstalled: true });
    assert.deepEqual(status.codex, { skillInstalled: true, hookInstalled: false, mcpInstalled: true });
    assert.deepEqual(status.gemini, { skillInstalled: true, hookInstalled: true, mcpInstalled: true });

    // Existing settings preserved and no duplicate entries
    const claudeSettings = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeSettings.theme, "dark");
    assert.equal(claudeSettings.hooks.PreToolUse.length, 2);

    const claudeMcp = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude.json"), "utf8"));
    assert.ok(claudeMcp.mcpServers.existing);
    assert.ok(claudeMcp.mcpServers["subagent-router"]);

    const codexToml = fs.readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /model = "gpt-6\.2-sol"/);
    assert.equal((codexToml.match(/\[mcp_servers\.subagent_router\]/g) || []).length, 1);

    // Backup files created
    assert.ok(fs.existsSync(path.join(homeDir, ".claude", "settings.json.bak-subagent-router")));
    assert.ok(fs.existsSync(path.join(homeDir, ".codex", "config.toml.bak-subagent-router")));

    // Uninstall removes only our entries and keeps existing user configs intact
    uninstallTargets({ targets: ["claude", "codex", "gemini"], scope: "user", homeDir });
    const afterStatus = inspectInstallStatus({ scope: "user", homeDir });
    assert.deepEqual(afterStatus.claude, { skillInstalled: false, hookInstalled: false, mcpInstalled: false });
    assert.deepEqual(afterStatus.codex, { skillInstalled: false, hookInstalled: false, mcpInstalled: false });
    assert.deepEqual(afterStatus.gemini, { skillInstalled: false, hookInstalled: false, mcpInstalled: false });

    const claudeSettingsAfter = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeSettingsAfter.theme, "dark");
    assert.equal(claudeSettingsAfter.hooks.PreToolUse.length, 1);

    const codexTomlAfter = fs.readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8");
    assert.match(codexTomlAfter, /model = "gpt-6\.2-sol"/);
    assert.ok(!codexTomlAfter.includes("subagent_router"));
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
