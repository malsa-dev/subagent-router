import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearClassificationCache,
  classifyTask,
  classifyTaskHeuristic,
  createDefaultConfig,
  loadConfig,
  mergeConfig,
  resolveApiKey,
  selectEffort,
  selectRoute,
} from "../src/index.mjs";

function makeTempDir(prefix = "sr-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("config: defaults, merge validation, and API key resolution order", () => {
  const dir = makeTempDir();
  try {
    const cfg = createDefaultConfig();
    assert.equal(cfg.strategy, "balanced");
    assert.equal(cfg.decisions.model, "gemini-decision-2");
    assert.equal(cfg.decisions.apiKeyFile, null);
    assert.ok(cfg.models.some((m) => m.provider === "claude" && m.id === "haiku"));
    assert.ok(cfg.models.some((m) => m.provider === "codex" && m.id === "gpt-6-luna"));
    assert.ok(cfg.models.some((m) => m.provider === "gemini" && m.id === "gemini-3.1-flash-lite"));

    const merged = mergeConfig(cfg, {
      strategy: "cost-saver",
      decisions: { timeoutMs: 3000 },
      providers: { gemini: { enabled: false } },
    });
    assert.equal(merged.strategy, "cost-saver");
    assert.equal(merged.decisions.timeoutMs, 3000);
    assert.equal(merged.providers.gemini.enabled, false);

    assert.throws(() => mergeConfig(cfg, { strategy: "invalid" }), /strategy/);
    assert.throws(() => mergeConfig(cfg, { models: [] }), /non-empty array/);

    const keyFile = path.join(dir, "key.txt");
    fs.writeFileSync(keyFile, "file-key-123\n", "utf8");
    assert.deepEqual(resolveApiKey({ apiKey: "opt-key", env: { GEMINI_API_KEY: "env-key" }, apiKeyFile: keyFile }), {
      apiKey: "opt-key",
      source: "option",
    });
    assert.deepEqual(resolveApiKey({ env: { GEMINI_API_KEY: "env-key", GOOGLE_API_KEY: "g-key" }, apiKeyFile: keyFile }), {
      apiKey: "env-key",
      source: "GEMINI_API_KEY",
    });
    assert.deepEqual(resolveApiKey({ env: { GOOGLE_API_KEY: "g-key" }, apiKeyFile: keyFile }), {
      apiKey: "g-key",
      source: "GOOGLE_API_KEY",
    });
    assert.deepEqual(resolveApiKey({ env: {}, apiKeyFile: keyFile }), {
      apiKey: "file-key-123",
      source: "apiKeyFile",
    });
    assert.deepEqual(resolveApiKey({ env: {} }), { apiKey: null, source: "none" });

    // Project config overrides user stateDir config
    const stateDir = path.join(dir, "state");
    const projectDir = path.join(dir, "proj");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ strategy: "cost-saver" }));
    fs.writeFileSync(path.join(projectDir, ".subagent-router.json"), JSON.stringify({ strategy: "quality-first" }));
    const loaded = loadConfig({ stateDir, cwd: projectDir });
    assert.equal(loaded.config.strategy, "quality-first");
    assert.equal(loaded.loadedFrom.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("decisions: live mock API call, TTL disk/memory cache, and graceful fallbacks", async () => {
  const dir = makeTempDir();
  const cacheFile = path.join(dir, "cache.json");
  clearClassificationCache(cacheFile);

  let hits = 0;
  let mode = "ok";
  let seenHeaders = null;
  let seenBody = null;

  const server = http.createServer((req, res) => {
    hits++;
    seenHeaders = req.headers;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seenBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (mode === "error500") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "boom" }));
        return;
      }
      if (mode === "slow") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
        }, 2000);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            difficulty: { choice: "high", probabilities: { high: 0.89, medium: 0.09 } },
            task_kind: { choice: "review", probabilities: { review: 0.94 } },
            needs_deep_reasoning: { noul: 0.91 },
          },
          usage: { total_input_tokens: 412 },
        }),
      );
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}/v1beta/decisions`;

  try {
    const cfg = createDefaultConfig();
    const r1 = await classifyTask(
      { task: "Audit the distributed lock protocol for race conditions.", role: "review" },
      { config: cfg, endpoint, apiKey: "test-key", cacheFile, env: {} },
    );
    assert.equal(r1.source, "decisions");
    assert.equal(r1.model, "gemini-decision-2");
    assert.equal(r1.difficulty, "high");
    assert.equal(r1.taskKind, "review");
    assert.equal(r1.needsDeepReasoning, 0.91);
    assert.equal(r1.difficultyProb, 0.89);
    assert.equal(r1.inputTokens, 412);
    assert.equal(seenHeaders["x-goog-api-key"], "test-key");
    assert.equal(seenBody.model, "gemini-decision-2");
    assert.equal(hits, 1);

    // Second identical call hits memory cache (0 network calls)
    const r2 = await classifyTask(
      { task: "Audit the distributed lock protocol for race conditions.", role: "review" },
      { config: cfg, endpoint, apiKey: "test-key", cacheFile, env: {} },
    );
    assert.equal(r2.source, "cache");
    assert.equal(r2.model, "gemini-decision-2");
    assert.equal(r2.difficulty, "high");
    assert.equal(hits, 1);

    // Ensure disk cache does NOT store raw prompt plaintext
    const diskText = fs.readFileSync(cacheFile, "utf8");
    assert.ok(!diskText.includes("distributed lock protocol"), "cache must store hashed keys only");

    // HTTP 500 falls back cleanly to heuristic
    mode = "error500";
    const r3 = await classifyTask(
      { task: "List files in src/ and count lines" },
      { config: cfg, endpoint, apiKey: "test-key", noCache: true, env: {} },
    );
    assert.equal(r3.source, "heuristic");
    assert.equal(r3.fallbackReason, "http_500");
    assert.equal(r3.difficulty, "trivial");

    // Timeout falls back cleanly to heuristic
    mode = "slow";
    const r4 = await classifyTask(
      { task: "Fix unknown deadlock crash in server" },
      { config: cfg, endpoint, apiKey: "test-key", noCache: true, timeoutMs: 200, env: {} },
    );
    assert.equal(r4.source, "heuristic");
    assert.equal(r4.fallbackReason, "timeout");
    assert.equal(r4.difficulty, "extreme");

    // Missing API key falls back without touching network
    const r5 = await classifyTask(
      { task: "한국어 오타 수정해줘" },
      { config: cfg, endpoint, env: {}, noCache: true },
    );
    assert.equal(r5.source, "heuristic");
    assert.equal(r5.fallbackReason, "no_api_key");
    assert.equal(r5.difficulty, "trivial");
  } finally {
    server.close();
    clearClassificationCache(cacheFile);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("router: single-harness, multi-provider, strategies, effort, and in-flight balancing", () => {
  const cfg = createDefaultConfig();

  // Trivial lookup in Claude -> haiku (low effort), high savings
  const claudeTrivial = selectRoute({
    classification: classifyTaskHeuristic({ task: "List files in src/ and count lines" }),
    config: cfg,
    harness: "claude",
  });
  assert.equal(claudeTrivial.provider, "claude");
  assert.equal(claudeTrivial.model, "haiku");
  assert.equal(claudeTrivial.effort, "low");
  assert.ok(claudeTrivial.estimatedSavingsPercent >= 90);

  // Extreme security audit in Claude -> opus (xhigh)
  const claudeExtreme = selectRoute({
    classification: { difficulty: "extreme", taskKind: "review", needsDeepReasoning: 0.96, source: "decisions", latencyMs: 180 },
    config: cfg,
    harness: "claude",
  });
  assert.equal(claudeExtreme.provider, "claude");
  assert.equal(claudeExtreme.model, "opus");
  assert.equal(claudeExtreme.effort, "xhigh");

  // Codex harness routes trivial -> gpt-6-luna, extreme review -> gpt-6.2-astra
  const codexTrivial = selectRoute({
    classification: { difficulty: "trivial", taskKind: "ops", needsDeepReasoning: 0.1, source: "decisions", latencyMs: 150 },
    config: cfg,
    harness: "codex",
  });
  assert.equal(codexTrivial.model, "gpt-6-luna");

  const codexExtreme = selectRoute({
    classification: { difficulty: "extreme", taskKind: "review", needsDeepReasoning: 0.95, source: "decisions", latencyMs: 150 },
    config: cfg,
    harness: "codex",
  });
  assert.equal(codexExtreme.model, "gpt-6.2-astra");
  assert.equal(codexExtreme.effort, "xhigh");

  // Gemini harness routes trivial -> gemini-3.1-flash-lite, medium -> gemini-3.8-flash, extreme -> gemini-3.1-pro-preview
  const geminiLight = selectRoute({
    classification: { difficulty: "low", taskKind: "research", needsDeepReasoning: 0.15, source: "decisions", latencyMs: 150 },
    config: cfg,
    harness: "gemini",
  });
  assert.equal(geminiLight.model, "gemini-3.1-flash-lite");

  const geminiMid = selectRoute({
    classification: { difficulty: "medium", taskKind: "research", needsDeepReasoning: 0.4, source: "decisions", latencyMs: 150 },
    config: cfg,
    harness: "gemini",
  });
  assert.equal(geminiMid.model, "gemini-3.8-flash");

  const geminiTop = selectRoute({
    classification: { difficulty: "extreme", taskKind: "research", needsDeepReasoning: 0.92, source: "decisions", latencyMs: 150 },
    config: cfg,
    harness: "gemini",
  });
  assert.equal(geminiTop.model, "gemini-3.1-pro-preview");
  assert.equal(geminiTop.effort, null);

  // Multi-provider cross-routing picks domain strengths:
  // extreme review -> codex/gpt-6.2-astra, extreme implementation -> claude/opus, extreme research -> gemini/gemini-3.1-pro-preview
  const multiReview = selectRoute({
    classification: { difficulty: "extreme", taskKind: "review", needsDeepReasoning: 0.95, source: "decisions", latencyMs: 160 },
    config: cfg,
    harness: "multi",
  });
  assert.equal(multiReview.provider, "codex");
  assert.equal(multiReview.model, "gpt-6.2-astra");

  const multiImpl = selectRoute({
    classification: { difficulty: "extreme", taskKind: "implementation", needsDeepReasoning: 0.95, source: "decisions", latencyMs: 160 },
    config: cfg,
    harness: "multi",
  });
  assert.equal(multiImpl.provider, "claude");
  assert.equal(multiImpl.model, "opus");

  // In-flight balancing shifts load off a busy provider
  const multiBalanced = selectRoute({
    classification: { difficulty: "extreme", taskKind: "review", needsDeepReasoning: 0.95, source: "decisions", latencyMs: 160 },
    config: cfg,
    harness: "multi",
    inFlightCounts: new Map([["codex", 3]]),
  });
  assert.notEqual(multiBalanced.provider, "codex");

  // cost-saver downgrades high task away from frontier on Claude
  const claudeCostSaver = selectRoute({
    classification: { difficulty: "high", taskKind: "implementation", needsDeepReasoning: 0.7, source: "decisions", latencyMs: 160 },
    config: cfg,
    harness: "claude",
    strategy: "cost-saver",
  });
  assert.equal(claudeCostSaver.model, "sonnet");

  // Design effort is capped at high even on extreme
  const effortDesign = selectEffort(
    { efforts: ["low", "medium", "high", "xhigh", "max"] },
    { difficulty: "extreme", taskKind: "design", needsDeepReasoning: 0.95 },
    "quality-first",
  );
  assert.equal(effortDesign, "high");
});
