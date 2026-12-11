import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_PROVIDERS = Object.freeze(["claude", "codex", "gemini"]);
export const VALID_HARNESSES = Object.freeze(["auto", "multi", "claude", "codex", "gemini"]);
export const VALID_STRATEGIES = Object.freeze(["balanced", "cost-saver", "quality-first"]);
export const VALID_TIERS = Object.freeze(["light", "standard", "heavy", "frontier"]);
export const VALID_DIFFICULTIES = Object.freeze(["trivial", "low", "medium", "high", "extreme"]);
export const VALID_TASK_KINDS = Object.freeze([
  "implementation",
  "debug",
  "review",
  "design",
  "research",
  "writing",
  "ops",
]);
export const VALID_SANDBOXES = Object.freeze(["read-only", "workspace-write"]);

export const DEFAULT_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const DEFAULT_DECISIONS_MODEL = "gemini-decision-1";

export const DEFAULT_MODELS = Object.freeze([
  // Claude Code (aliases resolve to latest Haiku / Sonnet / Opus in Claude Code)
  Object.freeze({
    provider: "claude",
    id: "haiku",
    apiId: "claude-haiku-5-5",
    displayName: "Claude Haiku",
    tier: "light",
    relativeCost: 1,
    efforts: Object.freeze(["low", "medium", "high"]),
    strengths: Object.freeze({ ops: 12, research: 8, writing: 5 }),
  }),
  Object.freeze({
    provider: "claude",
    id: "sonnet",
    apiId: "claude-sonnet-5-5",
    displayName: "Claude Sonnet",
    tier: "heavy",
    relativeCost: 5,
    efforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    strengths: Object.freeze({ implementation: 11, design: 12, writing: 8, review: 6, research: 6 }),
  }),
  Object.freeze({
    provider: "claude",
    id: "opus",
    apiId: "claude-opus-5-5",
    displayName: "Claude Opus",
    tier: "frontier",
    relativeCost: 15,
    efforts: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
    strengths: Object.freeze({ implementation: 13, debug: 11, review: 10, design: 10 }),
  }),

  // OpenAI Codex CLI
  Object.freeze({
    provider: "codex",
    id: "gpt-6-luna",
    apiId: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    tier: "light",
    relativeCost: 1,
    efforts: Object.freeze(["low", "medium", "high"]),
    strengths: Object.freeze({ ops: 11, research: 9, implementation: 4 }),
  }),
  Object.freeze({
    provider: "codex",
    id: "gpt-6.2-sol",
    apiId: "gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    tier: "heavy",
    relativeCost: 5,
    efforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    strengths: Object.freeze({ implementation: 12, debug: 10, review: 8, design: 6 }),
  }),
  Object.freeze({
    provider: "codex",
    id: "gpt-6.2-astra",
    apiId: "gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    tier: "frontier",
    relativeCost: 15,
    efforts: Object.freeze(["low", "medium", "high", "xhigh"]),
    strengths: Object.freeze({ review: 14, debug: 13, research: 8, implementation: 9 }),
  }),

  // Google Gemini CLI
  Object.freeze({
    provider: "gemini",
    id: "gemini-3.1-flash-lite",
    apiId: "gemini-3.1-flash-lite",
    displayName: "Gemini 3.1 Flash-Lite",
    tier: "light",
    relativeCost: 0.5,
    efforts: Object.freeze([]),
    strengths: Object.freeze({ ops: 13, research: 10, writing: 5 }),
  }),
  Object.freeze({
    provider: "gemini",
    id: "gemini-3.8-flash",
    apiId: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash",
    tier: "standard",
    relativeCost: 2,
    efforts: Object.freeze([]),
    strengths: Object.freeze({ research: 12, writing: 10, design: 8, implementation: 7 }),
  }),
  Object.freeze({
    provider: "gemini",
    id: "gemini-3.1-pro-preview",
    apiId: "gemini-3.1-pro-preview",
    displayName: "Gemini 3.1 Pro",
    tier: "frontier",
    relativeCost: 10,
    efforts: Object.freeze([]),
    strengths: Object.freeze({ research: 13, design: 11, writing: 10, implementation: 9, debug: 8 }),
  }),
]);

export function createDefaultConfig() {
  return {
    strategy: "balanced",
    defaultHarness: "auto",
    decisions: {
      enabled: true,
      endpoint: DEFAULT_DECISIONS_URL,
      model: DEFAULT_DECISIONS_MODEL,
      timeoutMs: 6000,
      cacheTtlMs: 300_000,
      apiKeyFile: null,
    },
    hook: {
      mode: "enforce",
      harness: "claude",
      crossProvider: false,
      allowInherited: false,
    },
    runner: {
      defaultSandbox: "read-only",
      timeoutMs: 180_000,
      allowWorkspaceWriteInMcp: false,
      commands: {
        claude: "claude",
        codex: "codex",
        gemini: "gemini",
      },
    },
    providers: {
      claude: { enabled: true, priority: 0 },
      codex: { enabled: true, priority: 0 },
      gemini: { enabled: true, priority: 0 },
    },
    models: DEFAULT_MODELS.map((m) => ({
      ...m,
      efforts: [...m.efforts],
      strengths: { ...m.strengths },
    })),
  };
}

export function resolveStateDir(options = {}) {
  const explicit = options.stateDir || options.env?.SUBAGENT_ROUTER_HOME || process.env.SUBAGENT_ROUTER_HOME;
  if (explicit && String(explicit).trim() !== "") {
    return path.resolve(String(explicit).trim());
  }
  const home = options.homeDir || os.homedir();
  return path.join(home, ".subagent-router");
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateModelEntry(entry, index) {
  if (!isPlainObject(entry)) {
    throw new Error(`Invalid config: models[${index}] must be an object`);
  }
  const provider = String(entry.provider || "").trim().toLowerCase();
  if (!provider) {
    throw new Error(`Invalid config: models[${index}].provider is required`);
  }
  const id = String(entry.id || "").trim();
  if (!id) {
    throw new Error(`Invalid config: models[${index}].id is required`);
  }
  const tier = String(entry.tier || "standard").trim().toLowerCase();
  if (!VALID_TIERS.includes(tier)) {
    throw new Error(`Invalid config: models[${index}].tier must be one of ${VALID_TIERS.join(", ")}`);
  }
  const relativeCost =
    typeof entry.relativeCost === "number" && Number.isFinite(entry.relativeCost) && entry.relativeCost > 0
      ? entry.relativeCost
      : tier === "light"
        ? 1
        : tier === "standard"
          ? 3
          : tier === "heavy"
            ? 5
            : 15;
  const efforts = Array.isArray(entry.efforts)
    ? entry.efforts.map((e) => String(e).trim().toLowerCase()).filter(Boolean)
    : [];
  const strengths = {};
  if (isPlainObject(entry.strengths)) {
    for (const [k, v] of Object.entries(entry.strengths)) {
      if (VALID_TASK_KINDS.includes(k) && typeof v === "number" && Number.isFinite(v)) {
        strengths[k] = v;
      }
    }
  }
  return {
    provider,
    id,
    apiId: typeof entry.apiId === "string" && entry.apiId.trim() ? entry.apiId.trim() : id,
    displayName: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : id,
    tier,
    relativeCost,
    efforts,
    strengths,
  };
}

export function mergeConfig(base, override) {
  if (!isPlainObject(override)) {
    throw new Error("Invalid config: root JSON must be an object");
  }
  const out = structuredClone(base);

  if (override.strategy !== undefined) {
    if (!VALID_STRATEGIES.includes(override.strategy)) {
      throw new Error(`Invalid config: strategy must be one of ${VALID_STRATEGIES.join(", ")}`);
    }
    out.strategy = override.strategy;
  }

  if (override.defaultHarness !== undefined) {
    if (!VALID_HARNESSES.includes(override.defaultHarness)) {
      throw new Error(`Invalid config: defaultHarness must be one of ${VALID_HARNESSES.join(", ")}`);
    }
    out.defaultHarness = override.defaultHarness;
  }

  if (override.decisions !== undefined) {
    if (!isPlainObject(override.decisions)) {
      throw new Error("Invalid config: decisions must be an object");
    }
    if (typeof override.decisions.enabled === "boolean") out.decisions.enabled = override.decisions.enabled;
    if (typeof override.decisions.endpoint === "string" && override.decisions.endpoint.trim()) {
      out.decisions.endpoint = override.decisions.endpoint.trim();
    }
    if (typeof override.decisions.model === "string" && override.decisions.model.trim()) {
      out.decisions.model = override.decisions.model.trim();
    }
    if (typeof override.decisions.timeoutMs === "number" && Number.isFinite(override.decisions.timeoutMs)) {
      out.decisions.timeoutMs = Math.min(60_000, Math.max(500, Math.round(override.decisions.timeoutMs)));
    }
    if (typeof override.decisions.cacheTtlMs === "number" && Number.isFinite(override.decisions.cacheTtlMs)) {
      out.decisions.cacheTtlMs = Math.min(86_400_000, Math.max(0, Math.round(override.decisions.cacheTtlMs)));
    }
    if (override.decisions.apiKeyFile === null || typeof override.decisions.apiKeyFile === "string") {
      out.decisions.apiKeyFile = override.decisions.apiKeyFile ? override.decisions.apiKeyFile.trim() : null;
    }
  }

  if (override.hook !== undefined) {
    if (!isPlainObject(override.hook)) throw new Error("Invalid config: hook must be an object");
    if (override.hook.mode === "enforce" || override.hook.mode === "advisory" || override.hook.mode === "off") {
      out.hook.mode = override.hook.mode;
    } else if (override.hook.mode !== undefined) {
      throw new Error("Invalid config: hook.mode must be 'enforce', 'advisory', or 'off'");
    }
    if (typeof override.hook.harness === "string" && VALID_HARNESSES.includes(override.hook.harness)) {
      out.hook.harness = override.hook.harness;
    }
    if (typeof override.hook.crossProvider === "boolean") out.hook.crossProvider = override.hook.crossProvider;
    if (typeof override.hook.allowInherited === "boolean") out.hook.allowInherited = override.hook.allowInherited;
  }

  if (override.runner !== undefined) {
    if (!isPlainObject(override.runner)) throw new Error("Invalid config: runner must be an object");
    if (override.runner.defaultSandbox !== undefined) {
      if (!VALID_SANDBOXES.includes(override.runner.defaultSandbox)) {
        throw new Error(`Invalid config: runner.defaultSandbox must be one of ${VALID_SANDBOXES.join(", ")}`);
      }
      out.runner.defaultSandbox = override.runner.defaultSandbox;
    }
    if (typeof override.runner.timeoutMs === "number" && Number.isFinite(override.runner.timeoutMs)) {
      out.runner.timeoutMs = Math.min(1_800_000, Math.max(1000, Math.round(override.runner.timeoutMs)));
    }
    if (typeof override.runner.allowWorkspaceWriteInMcp === "boolean") {
      out.runner.allowWorkspaceWriteInMcp = override.runner.allowWorkspaceWriteInMcp;
    }
    if (isPlainObject(override.runner.commands)) {
      for (const [k, v] of Object.entries(override.runner.commands)) {
        if (typeof v === "string" && v.trim()) {
          out.runner.commands[k.toLowerCase()] = v.trim();
        }
      }
    }
  }

  if (override.providers !== undefined) {
    if (!isPlainObject(override.providers)) throw new Error("Invalid config: providers must be an object");
    for (const [k, v] of Object.entries(override.providers)) {
      const key = k.toLowerCase();
      if (!isPlainObject(v)) continue;
      const cur = out.providers[key] || { enabled: true, priority: 0 };
      out.providers[key] = {
        enabled: typeof v.enabled === "boolean" ? v.enabled : cur.enabled,
        priority: typeof v.priority === "number" && Number.isFinite(v.priority) ? v.priority : cur.priority,
      };
    }
  }

  if (override.models !== undefined) {
    if (!Array.isArray(override.models) || override.models.length === 0) {
      throw new Error("Invalid config: models must be a non-empty array");
    }
    out.models = override.models.map((entry, idx) => validateModelEntry(entry, idx));
  }

  return out;
}

export function loadConfig(options = {}) {
  const cwd = options.cwd || process.cwd();
  const stateDir = resolveStateDir(options);
  let config = createDefaultConfig();
  const loadedFrom = [];

  const candidates = [];
  if (options.configPath) {
    candidates.push({ path: path.resolve(cwd, options.configPath), required: true });
  } else {
    candidates.push({ path: path.join(stateDir, "config.json"), required: false });
    candidates.push({ path: path.join(cwd, ".subagent-router.json"), required: false });
  }

  for (const item of candidates) {
    if (!fs.existsSync(item.path)) {
      if (item.required) {
        throw new Error(`Config file not found: ${item.path}`);
      }
      continue;
    }
    const rawText = fs.readFileSync(item.path, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new Error(`Failed to parse config JSON at ${item.path}: ${err.message}`);
    }
    config = mergeConfig(config, parsed);
    loadedFrom.push(item.path);
  }

  return { config, stateDir, loadedFrom };
}

export function resolveApiKey(options = {}) {
  const env = options.env || process.env;
  if (typeof options.apiKey === "string" && options.apiKey.trim()) {
    return { apiKey: options.apiKey.trim(), source: "option" };
  }
  if (typeof env.GEMINI_API_KEY === "string" && env.GEMINI_API_KEY.trim()) {
    return { apiKey: env.GEMINI_API_KEY.trim(), source: "GEMINI_API_KEY" };
  }
  if (typeof env.GOOGLE_API_KEY === "string" && env.GOOGLE_API_KEY.trim()) {
    return { apiKey: env.GOOGLE_API_KEY.trim(), source: "GOOGLE_API_KEY" };
  }
  const keyFile = options.apiKeyFile || options.config?.decisions?.apiKeyFile;
  if (typeof keyFile === "string" && keyFile.trim()) {
    const resolved = path.resolve(keyFile.trim());
    if (fs.existsSync(resolved)) {
      const content = fs.readFileSync(resolved, "utf8").trim();
      if (content) {
        return { apiKey: content, source: "apiKeyFile" };
      }
    }
  }
  return { apiKey: null, source: "none" };
}
