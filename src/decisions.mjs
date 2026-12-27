import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_DECISIONS_MODEL,
  DEFAULT_DECISIONS_URL,
  VALID_DIFFICULTIES,
  VALID_TASK_KINDS,
  resolveApiKey,
} from "./config.mjs";

export const MAX_TASK_INPUT_CHARS = 2400;
const MAX_CACHE_ENTRIES = 128;

export const TASK_ROUTING_QUESTIONS = Object.freeze({
  difficulty: {
    type: "choice",
    instructions:
      "Rate the engineering difficulty and risk of this delegated subagent task. " +
      "Choose trivial for tiny one-file lookups, renames, counts, or formatting; " +
      "low for small bounded edits, simple scripts, or single-file summaries; " +
      "medium for standard single-feature implementation, unit tests, UI tweaks, or routine code review; " +
      "high for multi-file changes, subtle bug fixes, thorough audits, or complex UI/architecture work; " +
      "and extreme for unknown root-cause debugging, concurrency/security fixes, or large cross-module refactors.",
    criteria: {
      trivial: "Tiny lookup, list, format, status check, or 1-line edit with near-zero risk.",
      low: "Simple bounded edit, short script, doc update, or straightforward single-file query.",
      medium: "Standard feature work, unit tests, UI component tweak, or normal code review.",
      high: "Multi-file implementation, subtle bug fix, complex UI/UX work, or thorough audit/review.",
      extreme:
        "Unknown root-cause debugging, large cross-module architecture refactor, concurrency/security fix, or critical high-stakes decision.",
    },
  },
  task_kind: {
    type: "choice",
    instructions: "Classify the primary kind of work requested in this delegated subagent task.",
    criteria: {
      implementation: "Writing or refactoring production code, APIs, logic, or tests.",
      debug: "Investigating errors, crashes, regressions, race conditions, or test failures.",
      review: "Auditing diffs, PRs, architecture, security, or verifying another agent's work.",
      design: "UI/UX layout, styling, visual design, frontend polish, or 2D/3D visual assets.",
      research: "Codebase exploration, docs lookup, web search, or gathering facts without editing.",
      writing: "Copywriting, translation, documentation, scripts, release notes, or prose editing.",
      ops: "Simple repetitive operations, file cleanup, status checks, or CLI maintenance.",
    },
  },
  needs_deep_reasoning: {
    type: "noul",
    instructions:
      "Does this task benefit significantly from extended deep reasoning (high or xhigh thinking effort) " +
      "rather than fast, lightweight reasoning?",
  },
});

const EXTREME_KEYWORDS =
  /\b(root[- ]cause|deadlock|race condition|memory leak|security audit|vulnerability|exploit|architecture|architect|refactor.*across|migration|outage|corrupt|corruption|unknown bug|crash|distributed|consensus|cryptographic|encryption)\b|(원인\s*불명|대규모|리팩터|아키텍처|데드락|경합|보안\s*감사|취약점|메모리\s*누수|크래시|근본\s*원인)/i;
const HIGH_KEYWORDS =
  /\b(audit|multi[- ]file|end[- ]to[- ]end|e2e|protocol|scheduler|oauth|concurrency|security review|cross[- ]module|sandbox|rate limiter)\b|(보안|다중\s*파일|감사|동시성|프로토콜|설계)/i;
const MEDIUM_BUILD_KEYWORDS =
  /\b(implement|build|create|write\s+(?:unit\s+)?tests?|draft|compare|workflow|component|validation|schema|middleware|retry|accessibility)\b|(구현|작성|테스트\s*작성|컴포넌트|워크플로|비교|검증\s*추가)/i;
const LOW_KEYWORDS =
  /\b(rename|typo|spelling|list\s+(?:all|the|files|dirs|directories)|check\s+(?:git|node|npm|status|version)|read\s+\S+|summarize|count\b|find\s+(?:which|where|all|files)|search\s+for|grep|clean\s*up|delete\s+temp|translate|comment)\b|(오타|포맷\s*확인|목록|확인만|요약|정리|파일\s*찾|단순|간단한|조회|번역)/i;
const DEBUG_KEYWORDS =
  /\b(bug|error|fail|failing|failure|crash|exception|stack trace|broken|regression|hang|timeout|debug|flaky|deadlock|race condition|memory leak|corruption)\b|(버그|오류|에러|실패|크래시|안\s*됨|안\s*돼|먹통|멈춤|원인|디버그)/i;
const DESIGN_KEYWORDS =
  /\b(ui|ux|css|tailwind|layout|design|component|animation|responsive|theme|visual|3d|2d|figma|frontend|landing page|dark[- ]mode)\b|(디자인|화면|레이아웃|스타일|프론트|컴포넌트|시각|애니메이션|시안)/i;
const WRITING_KEYWORDS =
  /\b(translate|copywrite|rewrite|polish|lyrics|blog|readme|release notes|changelog|documentation|docstring|typo|spelling)\b|(번역|윤문|카피|가사|대본|문구|문서\s*작성|소개글|오타)/i;
const RESEARCH_KEYWORDS =
  /\b(research|explore|survey|inspect|find\s+(?:which|where|all)|search\s+for|investigate codebase|compare|docs|explain how|trace where|list\s+all|count\b)\b|(조사|탐색|비교|찾아|분석|리서치|확인해)/i;
const REVIEW_KEYWORDS =
  /\b(review|audit|critique|verify|diff|pull request|pr\b|pr comment|check for bugs|security review)\b|(리뷰|검수|검토|감사|체크해)/i;

const ROLE_TO_KIND = Object.freeze({
  implementation: "implementation",
  code: "implementation",
  research: "research",
  explore: "research",
  review: "review",
  audit: "review",
  design: "design",
  ui: "design",
  debug: "debug",
  test: "debug",
  writing: "writing",
  docs: "writing",
  ops: "ops",
});

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function finiteNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function buildDecisionInput(input) {
  const trimmedTask = String(input.task || "").trim();
  const body =
    trimmedTask.length > MAX_TASK_INPUT_CHARS
      ? `${trimmedTask.slice(0, MAX_TASK_INPUT_CHARS).trimEnd()}\n...(truncated)`
      : trimmedTask;
  return [
    `Role hint: ${input.role || "unspecified"}`,
    `Title: ${String(input.title || "").trim() || "none"}`,
    `Isolation: ${input.isolation || "shared"}`,
    `Prompt length: ${trimmedTask.length} chars`,
    "",
    "Task prompt:",
    body,
  ].join("\n");
}

export function classifyTaskHeuristic(input) {
  const task = String(input.task || "").trim();
  const title = String(input.title || "").trim();
  const roleKey = String(input.role || "").trim().toLowerCase();
  const combined = `${title}\n${task}`.slice(0, MAX_TASK_INPUT_CHARS);

  const taskKind =
    ROLE_TO_KIND[roleKey] ||
    (REVIEW_KEYWORDS.test(combined)
      ? "review"
      : DEBUG_KEYWORDS.test(combined)
        ? "debug"
        : DESIGN_KEYWORDS.test(combined)
          ? "design"
          : WRITING_KEYWORDS.test(combined)
            ? "writing"
            : RESEARCH_KEYWORDS.test(combined)
              ? "research"
              : LOW_KEYWORDS.test(combined) && task.length < 280
                ? "ops"
                : "implementation");

  let difficulty;
  if (EXTREME_KEYWORDS.test(combined)) {
    difficulty = "extreme";
  } else if (
    HIGH_KEYWORDS.test(combined) ||
    input.isolation === "worktree" ||
    task.length >= 1200
  ) {
    difficulty = "high";
  } else if (
    LOW_KEYWORDS.test(combined) &&
    !MEDIUM_BUILD_KEYWORDS.test(combined) &&
    !DEBUG_KEYWORDS.test(combined) &&
    !REVIEW_KEYWORDS.test(combined) &&
    task.length < 260
  ) {
    difficulty = task.length < 110 ? "trivial" : "low";
  } else if (
    MEDIUM_BUILD_KEYWORDS.test(combined) ||
    taskKind === "review" ||
    taskKind === "debug" ||
    taskKind === "design"
  ) {
    difficulty = "medium";
  } else if (taskKind === "ops" && task.length < 200) {
    difficulty = task.length < 110 ? "trivial" : "low";
  } else {
    difficulty = "medium";
  }

  const needsDeepReasoning =
    difficulty === "extreme"
      ? 0.95
      : difficulty === "high"
        ? 0.78
        : difficulty === "medium"
          ? 0.45
          : 0.15;

  return {
    difficulty,
    taskKind,
    needsDeepReasoning,
    difficultyProb: null,
    taskKindProb: null,
    source: "heuristic",
    latencyMs: 0,
    inputTokens: 0,
    fallbackReason: null,
  };
}

const memoryCache = new Map();

function computeCacheHash(input, model) {
  const payload = JSON.stringify({
    model,
    role: input.role || "",
    title: input.title || "",
    isolation: input.isolation || "",
    task: String(input.task || "").trim().slice(0, MAX_TASK_INPUT_CHARS),
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function readDiskCache(cacheFile) {
  if (!cacheFile || !fs.existsSync(cacheFile)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeDiskCache(cacheFile, entries) {
  if (!cacheFile) return;
  const tmpPath = `${cacheFile}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(entries), "utf8");
    fs.renameSync(tmpPath, cacheFile);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup errors.
    }
    // Cache writes are best-effort and must never break routing.
  }
}

function getCachedClassification(hash, ttlMs, cacheFile, now) {
  if (ttlMs <= 0) return null;
  const mem = memoryCache.get(hash);
  if (mem && mem.expiresAt > now) {
    return { ...mem.value, source: "cache", latencyMs: 0, inputTokens: 0 };
  }
  if (cacheFile) {
    const disk = readDiskCache(cacheFile);
    const entry = disk[hash];
    if (entry && typeof entry.expiresAt === "number" && entry.expiresAt > now && entry.value) {
      memoryCache.set(hash, entry);
      return { ...entry.value, source: "cache", latencyMs: 0, inputTokens: 0 };
    }
  }
  return null;
}

function setCachedClassification(hash, value, ttlMs, cacheFile, now) {
  if (ttlMs <= 0) return;
  const record = { expiresAt: now + ttlMs, value };
  if (memoryCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(hash, record);

  if (cacheFile) {
    const disk = readDiskCache(cacheFile);
    const pruned = {};
    const liveKeys = Object.keys(disk).filter((k) => disk[k]?.expiresAt > now);
    for (const k of liveKeys.slice(-(MAX_CACHE_ENTRIES - 1))) {
      pruned[k] = disk[k];
    }
    pruned[hash] = record;
    writeDiskCache(cacheFile, pruned);
  }
}

export function clearClassificationCache(cacheFile = null) {
  memoryCache.clear();
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      fs.unlinkSync(cacheFile);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export async function classifyTask(input, options = {}) {
  const fallback = classifyTaskHeuristic(input);
  const decisionsCfg = options.config?.decisions || {};
  const enabled = options.offline ? false : decisionsCfg.enabled !== false;
  if (!enabled) {
    return { ...fallback, fallbackReason: options.offline ? "offline" : "disabled" };
  }

  const endpoint = options.endpoint || decisionsCfg.endpoint || DEFAULT_DECISIONS_URL;
  const model = options.decisionsModel || decisionsCfg.model || DEFAULT_DECISIONS_MODEL;
  const timeoutMs = options.timeoutMs ?? decisionsCfg.timeoutMs ?? 6000;
  const cacheTtlMs = options.noCache ? 0 : (options.cacheTtlMs ?? decisionsCfg.cacheTtlMs ?? 300_000);
  const cacheFile =
    options.cacheFile !== undefined
      ? options.cacheFile
      : options.stateDir
        ? path.join(options.stateDir, "cache.json")
        : null;

  const { apiKey } = resolveApiKey({
    apiKey: options.apiKey,
    apiKeyFile: options.apiKeyFile,
    config: options.config,
    env: options.env,
  });

  if (!apiKey) {
    return { ...fallback, fallbackReason: "no_api_key" };
  }

  const now = Date.now();
  const hash = computeCacheHash(input, model);
  if (cacheTtlMs > 0) {
    const cached = getCachedClassification(hash, cacheTtlMs, cacheFile, now);
    if (cached) return cached;
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        model,
        input: buildDecisionInput(input),
        questions: TASK_ROUTING_QUESTIONS,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return { ...fallback, fallbackReason: `http_${response.status}` };
    }

    const parsed = await response.json();
    const answers = parsed && typeof parsed === "object" ? parsed.answers : null;
    if (!answers || typeof answers !== "object") {
      return { ...fallback, fallbackReason: "invalid_response" };
    }

    const diffAns = answers.difficulty && typeof answers.difficulty === "object" ? answers.difficulty : {};
    const kindAns = answers.task_kind && typeof answers.task_kind === "object" ? answers.task_kind : {};
    const deepAns =
      answers.needs_deep_reasoning && typeof answers.needs_deep_reasoning === "object"
        ? answers.needs_deep_reasoning
        : {};

    const difficulty = VALID_DIFFICULTIES.includes(diffAns.choice) ? diffAns.choice : fallback.difficulty;
    const taskKind = VALID_TASK_KINDS.includes(kindAns.choice) ? kindAns.choice : fallback.taskKind;
    const needsDeepReasoning = clamp(finiteNumber(deepAns.noul, fallback.needsDeepReasoning), 0, 1);

    const diffProbs = diffAns.probabilities && typeof diffAns.probabilities === "object" ? diffAns.probabilities : {};
    const kindProbs = kindAns.probabilities && typeof kindAns.probabilities === "object" ? kindAns.probabilities : {};
    const difficultyProb = finiteNumber(diffProbs[difficulty], finiteNumber(diffAns.confidence, null));
    const taskKindProb = finiteNumber(kindProbs[taskKind], finiteNumber(kindAns.confidence, null));

    const usage = parsed.usage && typeof parsed.usage === "object" ? parsed.usage : {};
    const inputTokens = Math.max(0, Math.round(finiteNumber(usage.total_input_tokens, 0)));
    const latencyMs = Math.max(1, Math.round(performance.now() - started));

    const result = {
      difficulty,
      taskKind,
      needsDeepReasoning: Math.round(needsDeepReasoning * 1000) / 1000,
      difficultyProb: difficultyProb !== null ? Math.round(difficultyProb * 1000) / 1000 : null,
      taskKindProb: taskKindProb !== null ? Math.round(taskKindProb * 1000) / 1000 : null,
      source: "decisions",
      model,
      latencyMs,
      inputTokens,
      fallbackReason: null,
    };

    if (cacheTtlMs > 0) {
      setCachedClassification(hash, result, cacheTtlMs, cacheFile, Date.now());
    }
    return result;
  } catch (err) {
    const reason = err?.name === "AbortError" ? "timeout" : "network_error";
    return { ...fallback, fallbackReason: reason };
  } finally {
    clearTimeout(timer);
  }
}

export async function pingDecisionsApi(options = {}) {
  const res = await classifyTask(
    { task: "List the files in src/ and count lines of code.", role: "research" },
    { ...options, noCache: true, offline: false },
  );
  return {
    ok: res.source === "decisions",
    latencyMs: res.latencyMs,
    inputTokens: res.inputTokens,
    fallbackReason: res.fallbackReason,
    sample: { difficulty: res.difficulty, taskKind: res.taskKind },
  };
}
