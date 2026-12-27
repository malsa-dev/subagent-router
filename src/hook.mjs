import { classifyTask } from "./decisions.mjs";
import { recordRouteEvent } from "./history.mjs";
import { selectRoute } from "./router.mjs";
import { detectInstalledProviders } from "./runner.mjs";

const CLAUDE_SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const GEMINI_SUBAGENT_TOOLS = new Set(["delegate_to_agent", "subagent", "agent", "task"]);
const SELF_ROUTER_TOOLS = new Set(["route_subagent", "run_subagent", "router_stats"]);

function isSelfRouterTool(toolName) {
  const lower = String(toolName || "").trim().toLowerCase();
  if (!lower) return false;
  if (SELF_ROUTER_TOOLS.has(lower)) return true;
  const lastSegment = lower.split(/__|[:/.]+/).filter(Boolean).pop();
  return Boolean(lastSegment && SELF_ROUTER_TOOLS.has(lastSegment));
}

function extractTaskFromToolInput(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return { task: "", title: "", role: "" };
  const prompt =
    toolInput.prompt ||
    toolInput.task ||
    toolInput.instructions ||
    toolInput.query ||
    "";
  const description = toolInput.description || toolInput.title || "";
  const role = toolInput.subagent_type || toolInput.role || toolInput.agent_name || "";
  const task = [description, prompt].filter((s) => typeof s === "string" && s.trim()).join("\n\n").trim();
  return {
    task,
    title: typeof description === "string" ? description.trim() : "",
    role: typeof role === "string" ? role.trim() : "",
  };
}

function hasExplicitModel(toolInput, allowInherited) {
  if (!toolInput || typeof toolInput !== "object") return false;
  const raw = toolInput.model;
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === "auto" || normalized === "default") return false;
  if (normalized === "inherit" && !allowInherited) return false;
  return true;
}

export async function evaluateHookPayload(payload, options = {}) {
  const { config, stateDir } = options;
  const hookCfg = config?.hook || {};
  const mode = options.mode || hookCfg.mode || "enforce";
  if (mode === "off") {
    return { action: "allow", exitCode: 0, output: null, route: null };
  }

  if (!payload || typeof payload !== "object") {
    return { action: "allow", exitCode: 0, output: null, route: null };
  }

  const harness = options.harness || hookCfg.harness || "claude";
  const toolName = String(payload.tool_name || payload.toolName || "").trim();
  const toolInput = payload.tool_input || payload.toolInput || payload.input || {};

  if (isSelfRouterTool(toolName)) {
    return { action: "allow", exitCode: 0, output: null, route: null };
  }

  if (harness === "claude") {
    if (!CLAUDE_SUBAGENT_TOOLS.has(toolName)) {
      return { action: "allow", exitCode: 0, output: null, route: null };
    }
  } else if (harness === "gemini") {
    if (!GEMINI_SUBAGENT_TOOLS.has(toolName.toLowerCase()) && !/agent|delegate/i.test(toolName)) {
      return { action: "allow", exitCode: 0, output: null, route: null };
    }
  }

  if (hasExplicitModel(toolInput, Boolean(hookCfg.allowInherited))) {
    return { action: "allow", exitCode: 0, output: null, route: null };
  }

  const extracted = extractTaskFromToolInput(toolInput);
  if (!extracted.task) {
    return { action: "allow", exitCode: 0, output: null, route: null };
  }

  const classification = await classifyTask(
    {
      task: extracted.task,
      title: extracted.title,
      role: extracted.role,
      isolation: toolInput.isolation === "worktree" ? "worktree" : "shared",
    },
    {
      config,
      stateDir,
      offline: options.offline,
      noCache: options.noCache,
      apiKey: options.apiKey,
      apiKeyFile: options.apiKeyFile,
      env: options.env,
      fetchImpl: options.fetchImpl,
    },
  );

  const crossProvider = options.crossProvider ?? Boolean(hookCfg.crossProvider);
  const routeHarness = crossProvider ? "auto" : harness;
  const detected = crossProvider ? detectInstalledProviders(config, { env: options.env }) : null;
  const availableProviders = detected
    ? Object.entries(detected)
        .filter(([, info]) => info.installed)
        .map(([name]) => name)
    : undefined;

  const route = selectRoute({
    classification,
    config,
    harness: routeHarness,
    availableProviders,
    strategy: options.strategy || config.strategy,
  });

  if (stateDir) {
    recordRouteEvent(stateDir, route, { mode: `hook:${harness}:${mode}`, task: extracted.task });
  }

  const sourceTag =
    classification.source === "decisions"
      ? `${classification.model || "gemini-decision-2"}, ${classification.latencyMs}ms`
      : classification.source === "cache"
        ? "cached decision, 0ms"
        : `heuristic fallback (${classification.fallbackReason || "offline"})`;

  const effortHint = route.effort ? `, effort="${route.effort}"` : "";

  if (harness === "gemini") {
    if (mode === "enforce") {
      return {
        action: "deny",
        exitCode: 0,
        route,
        output: {
          decision: "deny",
          reason:
            `Auto-routed by @malsa-dev/subagent-router (${sourceTag}): ` +
            `difficulty=${classification.difficulty}, kind=${classification.taskKind}. ` +
            `Recommended target: ${route.provider}/${route.model}${effortHint} ` +
            `(est. ${route.estimatedSavingsPercent}% savings vs frontier). ` +
            `Re-invoke with an explicit model or delegate via the subagent-router MCP tool.`,
        },
      };
    }
    return {
      action: "advisory",
      exitCode: 0,
      route,
      output: {
        decision: "allow",
        systemMessage:
          `[subagent-router] Recommended ${route.provider}/${route.model}${effortHint} ` +
          `(${classification.difficulty}/${classification.taskKind}, ${sourceTag}).`,
      },
    };
  }

  // Claude Code PreToolUse hook contract:
  // Claude Code ignores updatedInput on the built-in Agent tool, so enforce mode denies
  // model-less calls with an actionable re-invocation instruction naming the routed model.
  if (mode === "enforce") {
    const guidance =
      route.provider === "claude"
        ? `Re-invoke ${toolName} with model: "${route.model}" (or specify another model explicitly to override).`
        : `Best match is cross-provider ${route.provider}/${route.model}${effortHint} via subagent-router MCP/CLI, ` +
          `or re-invoke ${toolName} with an explicit Claude model to stay in-harness.`;

    return {
      action: "deny",
      exitCode: 0,
      route,
      output: {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            `[subagent-router] Classified task as ${classification.difficulty}/${classification.taskKind} ` +
            `(deep=${classification.needsDeepReasoning}, ${sourceTag}, est. ${route.estimatedSavingsPercent}% savings). ` +
            guidance,
        },
      },
    };
  }

  return {
    action: "advisory",
    exitCode: 0,
    route,
    output: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        additionalContext:
          `[subagent-router] Recommended ${route.provider}/${route.model}${effortHint} ` +
          `for ${classification.difficulty}/${classification.taskKind} (${sourceTag}).`,
      },
    },
  };
}
