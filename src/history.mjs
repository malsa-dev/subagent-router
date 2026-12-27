import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HISTORY_FILENAME = "history.jsonl";
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;

export function historyFilePath(stateDir) {
  return path.join(stateDir, HISTORY_FILENAME);
}

export function recordRouteEvent(stateDir, routeResult, extra = {}) {
  if (!stateDir) return;
  const file = historyFilePath(stateDir);
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_HISTORY_BYTES) {
      const lines = fs.readFileSync(file, "utf8").trim().split("\n");
      const trimmed = lines.slice(-1000).join("\n") + "\n";
      fs.writeFileSync(file, trimmed, "utf8");
    }
    const taskHash = extra.task
      ? crypto.createHash("sha256").update(String(extra.task)).digest("hex").slice(0, 12)
      : null;
    const entry = {
      ts: new Date().toISOString(),
      mode: extra.mode || "route",
      taskHash,
      provider: routeResult.provider,
      model: routeResult.model,
      tier: routeResult.tier,
      effort: routeResult.effort,
      strategy: routeResult.strategy,
      difficulty: routeResult.classification?.difficulty || null,
      taskKind: routeResult.classification?.taskKind || null,
      source: routeResult.classification?.source || null,
      latencyMs: routeResult.classification?.latencyMs ?? 0,
      inputTokens: routeResult.classification?.inputTokens ?? 0,
      relativeCost: routeResult.relativeCost,
      baselineRelativeCost: routeResult.baselineRelativeCost,
      estimatedSavingsPercent: routeResult.estimatedSavingsPercent,
      executed: Boolean(extra.executed),
      exitCode: extra.exitCode ?? null,
    };
    fs.appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // Telemetry logging must never interrupt routing.
  }
}

export function readRouteHistory(stateDir) {
  const file = historyFilePath(stateDir);
  if (!stateDir || !fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, "utf8");
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") events.push(parsed);
    } catch {
      // Skip malformed partial lines.
    }
  }
  return events;
}

export function computeStats(events) {
  const total = events.length;
  const byProvider = {};
  const byModel = {};
  const byTier = {};
  const byDifficulty = {};
  const bySource = {};
  let totalCost = 0;
  let totalBaseline = 0;
  let totalInputTokens = 0;
  const decisionLatencies = [];

  for (const ev of events) {
    const prov = ev.provider || "unknown";
    const modelKey = `${prov}/${ev.model || "unknown"}`;
    const tier = ev.tier || "unknown";
    const diff = ev.difficulty || "unknown";
    const src = ev.source || "unknown";

    byProvider[prov] = (byProvider[prov] || 0) + 1;
    byModel[modelKey] = (byModel[modelKey] || 0) + 1;
    byTier[tier] = (byTier[tier] || 0) + 1;
    byDifficulty[diff] = (byDifficulty[diff] || 0) + 1;
    bySource[src] = (bySource[src] || 0) + 1;

    if (typeof ev.relativeCost === "number" && Number.isFinite(ev.relativeCost)) {
      totalCost += ev.relativeCost;
    }
    if (typeof ev.baselineRelativeCost === "number" && Number.isFinite(ev.baselineRelativeCost)) {
      totalBaseline += ev.baselineRelativeCost;
    }
    if (src === "decisions" && typeof ev.inputTokens === "number" && Number.isFinite(ev.inputTokens)) {
      totalInputTokens += ev.inputTokens;
    }
    if (src === "decisions" && typeof ev.latencyMs === "number" && ev.latencyMs > 0) {
      decisionLatencies.push(ev.latencyMs);
    }
  }

  decisionLatencies.sort((a, b) => a - b);
  const avgDecisionLatencyMs =
    decisionLatencies.length > 0
      ? Math.round(decisionLatencies.reduce((s, n) => s + n, 0) / decisionLatencies.length)
      : 0;
  const p95DecisionLatencyMs =
    decisionLatencies.length > 0
      ? decisionLatencies[Math.min(decisionLatencies.length - 1, Math.floor(decisionLatencies.length * 0.95))]
      : 0;

  const estimatedSavingsPercent =
    totalBaseline > 0 ? Math.max(0, Math.round((1 - totalCost / totalBaseline) * 1000) / 10) : 0;
  // Paid-tier Gemini Decisions API baseline rate ($0.10 per 1M input tokens, $0 output tokens); free tier is $0.
  const estimatedDecisionsPaidUsd = Math.round((totalInputTokens / 1_000_000) * 0.1 * 1_000_000) / 1_000_000;

  return {
    totalRoutes: total,
    byProvider,
    byModel,
    byTier,
    byDifficulty,
    bySource,
    avgDecisionLatencyMs,
    p95DecisionLatencyMs,
    totalDecisionInputTokens: totalInputTokens,
    estimatedDecisionsPaidUsd,
    estimatedSavingsPercent,
  };
}
