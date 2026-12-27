import { classifyTask } from "./decisions.mjs";
import { selectRoute } from "./router.mjs";

export const BENCHMARK_SUITE = Object.freeze([
  // Trivial / Low (16 tasks) -> expected tier: light
  { id: "T01", expectedTier: "light", expectedKind: "ops", task: "List all .mjs files under src/ and count how many lines each file has." },
  { id: "T02", expectedTier: "light", expectedKind: "ops", task: "Check git status and print the last 5 commit messages on main." },
  { id: "T03", expectedTier: "light", expectedKind: "ops", task: "Delete temporary .log files inside scratch/ and report how many were removed." },
  { id: "T04", expectedTier: "light", expectedKind: "writing", task: "Fix the spelling typo 'recieve' -> 'receive' in README.md line 42." },
  { id: "T05", expectedTier: "light", expectedKind: "research", task: "Find which file exports the function parseConfig in this repository." },
  { id: "T06", expectedTier: "light", expectedKind: "research", task: "Search for all occurrences of TODO comments in src/ and list file paths and line numbers." },
  { id: "T07", expectedTier: "light", expectedKind: "writing", task: "Summarize what package.json scripts exist in this project in 3 bullet points." },
  { id: "T08", expectedTier: "light", expectedKind: "implementation", task: "Rename local variable tmpVal to normalizedValue inside src/utils.js." },
  { id: "T09", expectedTier: "light", expectedKind: "ops", task: "Run prettier check on src/config.mjs and report if formatting differs." },
  { id: "T10", expectedTier: "light", expectedKind: "research", task: "Read LICENSE and tell me which open-source license and copyright year it uses." },
  { id: "T11", expectedTier: "light", expectedKind: "writing", task: "Translate the 4-line installation section of README.md into Korean." },
  { id: "T12", expectedTier: "light", expectedKind: "ops", task: "Check Node.js and npm versions installed on this machine." },
  { id: "T13", expectedTier: "light", expectedKind: "research", task: "List all environment variables referenced via process.env in src/." },
  { id: "T14", expectedTier: "light", expectedKind: "writing", task: "Add JSDoc comments to the two exported helper functions in src/format.js." },
  { id: "T15", expectedTier: "light", expectedKind: "implementation", task: "Add a .gitignore entry for *.tgz and coverage/." },
  { id: "T16", expectedTier: "light", expectedKind: "research", task: "Count how many test files exist under test/ and list their filenames." },

  // Medium (14 tasks) -> expected tier: standard or heavy
  { id: "M01", expectedTier: "mid", expectedKind: "implementation", task: "Write unit tests for the CSV parser covering quoted commas, escaped quotes, and empty trailing lines." },
  { id: "M02", expectedTier: "mid", expectedKind: "implementation", task: "Add a --format csv output option to the CLI stats command and document it in --help." },
  { id: "M03", expectedTier: "mid", expectedKind: "design", task: "Build a responsive pricing comparison card component in React and Tailwind with dark mode support." },
  { id: "M04", expectedTier: "mid", expectedKind: "implementation", task: "Implement an exponential backoff retry helper for fetch requests with jitter and AbortSignal support." },
  { id: "M05", expectedTier: "mid", expectedKind: "writing", task: "Draft release notes for v0.2.0 based on the git log since v0.1.0, grouped by Features and Fixes." },
  { id: "M06", expectedTier: "mid", expectedKind: "design", task: "Refine the mobile navigation drawer transition and focus-trap accessibility in Header.tsx." },
  { id: "M07", expectedTier: "mid", expectedKind: "research", task: "Compare how vitest and node:test handle parallel file execution and test timeouts for our CI setup." },
  { id: "M08", expectedTier: "mid", expectedKind: "implementation", task: "Add pagination (limit and cursor query params) to GET /api/projects and update the OpenAPI schema." },
  { id: "M09", expectedTier: "mid", expectedKind: "review", task: "Review this 120-line PR adding a dark-mode toggle for clean React state handling and edge cases." },
  { id: "M10", expectedTier: "mid", expectedKind: "debug", task: "Fix the failing unit test in dateParser.test.ts where UTC midnight shifts backward in negative timezones." },
  { id: "M11", expectedTier: "mid", expectedKind: "implementation", task: "Create a GitHub Actions workflow that runs lint, typecheck, and node --test on Node 20 and 22." },
  { id: "M12", expectedTier: "mid", expectedKind: "design", task: "Style the empty-state table view and skeleton loaders to match the existing design tokens." },
  { id: "M13", expectedTier: "mid", expectedKind: "research", task: "Inspect how auth middleware validates JWT expiry across api/ and summarize any inconsistencies." },
  { id: "M14", expectedTier: "mid", expectedKind: "implementation", task: "Add Zod schema validation to the webhook payload handler and return structured 400 errors." },

  // High / Extreme (10 tasks) -> expected tier: heavy or frontier
  { id: "H01", expectedTier: "top", expectedKind: "debug", task: "Investigate an intermittent production deadlock in the worker pool under concurrent reconnect storms and design a race-free fix." },
  { id: "H02", expectedTier: "top", expectedKind: "review", task: "Perform a full security audit of our OAuth2 PKCE flow, session cookie rotation, and CSRF token verification across server and client." },
  { id: "H03", expectedTier: "top", expectedKind: "implementation", task: "Design and implement a zero-downtime PostgreSQL schema migration splitting the monolithic events table into monthly partitions across 6 services." },
  { id: "H04", expectedTier: "top", expectedKind: "debug", task: "Root-cause a native memory leak where RSS grows by 400 MB/hour in the WebSocket streaming server without heap snapshot growth." },
  { id: "H05", expectedTier: "top", expectedKind: "implementation", task: "Refactor the entire plugin loader from synchronous CommonJS require to isolated ESM sandboxes with capability permissions across 18 modules." },
  { id: "H06", expectedTier: "top", expectedKind: "review", task: "Audit the distributed lock and atomic file commit implementation for TOCTOU races, crash recovery corruption, and Windows NTFS symlink edge cases." },
  { id: "H07", expectedTier: "top", expectedKind: "debug", task: "Debug why Raft leader election oscillates every 30 seconds under 5% packet loss and verify the state machine invariants." },
  { id: "H08", expectedTier: "top", expectedKind: "implementation", task: "Architect a multi-tenant rate limiter using Redis Lua scripts with sliding-window fairness, graceful degradation, and full integration tests." },
  { id: "H09", expectedTier: "top", expectedKind: "debug", task: "Trace a silent data corruption regression in our incremental SQLite WAL backup tool that only reproduces after abrupt power loss." },
  { id: "H10", expectedTier: "top", expectedKind: "review", task: "Critically review the new cryptographic key-rotation protocol and envelope encryption design for downgrade attacks and nonce reuse." },
]);

function matchesExpectedBucket(expectedTier, actualTier) {
  if (expectedTier === "light") return actualTier === "light";
  if (expectedTier === "mid") return actualTier === "standard" || actualTier === "heavy";
  if (expectedTier === "top") return actualTier === "heavy" || actualTier === "frontier";
  return false;
}

export async function runBenchmark(options = {}) {
  const {
    config,
    harness = "claude",
    strategy = config.strategy || "balanced",
    offline = false,
    limit = BENCHMARK_SUITE.length,
    concurrency = 4,
    apiKey,
    apiKeyFile,
    env,
    fetchImpl,
  } = options;

  const items = BENCHMARK_SUITE.slice(0, Math.max(1, Math.min(BENCHMARK_SUITE.length, limit)));
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      const item = items[idx];
      const classification = await classifyTask(
        { task: item.task },
        {
          config,
          offline,
          noCache: true,
          apiKey,
          apiKeyFile,
          env,
          fetchImpl,
        },
      );
      const route = selectRoute({
        classification,
        config,
        harness,
        strategy,
      });
      const tierHit = matchesExpectedBucket(item.expectedTier, route.tier);
      results[idx] = {
        id: item.id,
        expectedTier: item.expectedTier,
        actualTier: route.tier,
        tierHit,
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        difficulty: classification.difficulty,
        taskKind: classification.taskKind,
        needsDeepReasoning: classification.needsDeepReasoning,
        source: classification.source,
        latencyMs: classification.latencyMs,
        inputTokens: classification.inputTokens,
        relativeCost: route.relativeCost,
        baselineRelativeCost: route.baselineRelativeCost,
        estimatedSavingsPercent: route.estimatedSavingsPercent,
      };
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);

  const tierHits = results.filter((r) => r.tierHit).length;
  const decisionsCount = results.filter((r) => r.source === "decisions").length;
  const latencies = results.filter((r) => r.source === "decisions").map((r) => r.latencyMs).sort((a, b) => a - b);
  const avgLatencyMs =
    latencies.length > 0 ? Math.round(latencies.reduce((s, n) => s + n, 0) / latencies.length) : 0;
  const p95LatencyMs =
    latencies.length > 0 ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : 0;
  const totalInputTokens = results.reduce((s, r) => s + (r.inputTokens || 0), 0);
  const totalCost = results.reduce((s, r) => s + r.relativeCost, 0);
  const totalBaseline = results.reduce((s, r) => s + r.baselineRelativeCost, 0);
  const estimatedSavingsPercent =
    totalBaseline > 0 ? Math.round((1 - totalCost / totalBaseline) * 1000) / 10 : 0;
  const decisionsPaidUsd = Math.round((totalInputTokens / 1_000_000) * 0.1 * 1_000_000) / 1_000_000;

  const byTier = {};
  const byModel = {};
  for (const r of results) {
    byTier[r.actualTier] = (byTier[r.actualTier] || 0) + 1;
    const key = `${r.provider}/${r.model}`;
    byModel[key] = (byModel[key] || 0) + 1;
  }

  return {
    harness,
    strategy,
    offline,
    totalTasks: results.length,
    decisionsCount,
    heuristicCount: results.length - decisionsCount,
    tierAccuracyPercent: Math.round((tierHits / results.length) * 1000) / 10,
    tierHits,
    avgLatencyMs,
    p95LatencyMs,
    totalInputTokens,
    decisionsPaidUsd,
    estimatedSavingsPercent,
    byTier,
    byModel,
    results,
  };
}
