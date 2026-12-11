import { VALID_HARNESSES, VALID_STRATEGIES } from "./config.mjs";

const TIER_DIFFICULTY_FIT = Object.freeze({
  light: Object.freeze({ trivial: 96, low: 91, medium: 46, high: 16, extreme: 4 }),
  standard: Object.freeze({ trivial: 60, low: 76, medium: 84, high: 58, extreme: 28 }),
  heavy: Object.freeze({ trivial: 24, low: 40, medium: 86, high: 82, extreme: 66 }),
  frontier: Object.freeze({ trivial: 14, low: 26, medium: 74, high: 88, extreme: 95 }),
});

const STRATEGY_TIER_MODIFIERS = Object.freeze({
  balanced: Object.freeze({
    light: Object.freeze({ trivial: 4, low: 3, medium: 0, high: 0, extreme: 0 }),
    standard: Object.freeze({ trivial: 0, low: 2, medium: 4, high: 0, extreme: 0 }),
    heavy: Object.freeze({ trivial: -4, low: -2, medium: 4, high: 2, extreme: 0 }),
    frontier: Object.freeze({ trivial: -10, low: -8, medium: -4, high: 4, extreme: 8 }),
  }),
  "cost-saver": Object.freeze({
    light: Object.freeze({ trivial: 12, low: 14, medium: 14, high: 0, extreme: 0 }),
    standard: Object.freeze({ trivial: 4, low: 8, medium: 12, high: 10, extreme: 0 }),
    heavy: Object.freeze({ trivial: -12, low: -10, medium: 2, high: 10, extreme: 4 }),
    frontier: Object.freeze({ trivial: -24, low: -22, medium: -18, high: -12, extreme: 4 }),
  }),
  "quality-first": Object.freeze({
    light: Object.freeze({ trivial: 0, low: -4, medium: -16, high: -20, extreme: -20 }),
    standard: Object.freeze({ trivial: 0, low: 2, medium: -2, high: -10, extreme: -14 }),
    heavy: Object.freeze({ trivial: 2, low: 6, medium: 10, high: 4, extreme: -2 }),
    frontier: Object.freeze({ trivial: -4, low: 2, medium: 12, high: 14, extreme: 16 }),
  }),
});

const IN_FLIGHT_PENALTY_PER_TASK = 8;
const MAX_IN_FLIGHT_PENALTY = 32;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function selectEffort(model, classification, strategy = "balanced") {
  const allowed = Array.isArray(model.efforts) ? model.efforts : [];
  if (allowed.length === 0) return null;
  const allowedSet = new Set(allowed);

  const capDesignHigh = classification.taskKind === "design";
  const deep = typeof classification.needsDeepReasoning === "number" ? classification.needsDeepReasoning : 0.5;
  let order;

  if (classification.difficulty === "extreme") {
    order = capDesignHigh
      ? ["high", "medium", "low"]
      : strategy === "cost-saver"
        ? ["high", "xhigh", "medium", "low"]
        : ["xhigh", "max", "high", "medium", "low"];
  } else if (classification.difficulty === "high") {
    order =
      !capDesignHigh && (deep >= 0.88 || strategy === "quality-first")
        ? ["xhigh", "high", "medium", "low"]
        : strategy === "cost-saver"
          ? ["medium", "high", "low"]
          : ["high", "medium", "low"];
  } else if (classification.difficulty === "medium") {
    order =
      classification.taskKind === "review" ||
      classification.taskKind === "debug" ||
      deep >= 0.72 ||
      strategy === "quality-first"
        ? ["high", "medium", "low"]
        : strategy === "cost-saver"
          ? ["low", "medium", "high"]
          : ["medium", "high", "low"];
  } else if (classification.difficulty === "low") {
    order = deep >= 0.65 && strategy !== "cost-saver" ? ["medium", "low"] : ["low", "medium"];
  } else {
    order = ["low", "medium"];
  }

  for (const level of order) {
    if (allowedSet.has(level)) return level;
  }
  return allowed[0];
}

function resolveAllowedProviders({ harness, providers, availableProviders, preferInstalled = false, config }) {
  const installedSet = Array.isArray(availableProviders)
    ? new Set(availableProviders.map((p) => String(p).trim().toLowerCase()).filter(Boolean))
    : null;

  if (Array.isArray(providers) && providers.length > 0) {
    const explicit = [...new Set(providers.map((p) => String(p).trim().toLowerCase()).filter(Boolean))];
    if (preferInstalled && installedSet && installedSet.size > 0) {
      const installedExplicit = explicit.filter((p) => installedSet.has(p));
      if (installedExplicit.length > 0) {
        return new Set(installedExplicit);
      }
    }
    return new Set(explicit);
  }

  const effectiveHarness = harness || config.defaultHarness || "auto";
  if (!VALID_HARNESSES.includes(effectiveHarness)) {
    throw new Error(`Invalid harness '${effectiveHarness}'. Expected one of: ${VALID_HARNESSES.join(", ")}`);
  }

  if (effectiveHarness === "claude" || effectiveHarness === "codex" || effectiveHarness === "gemini") {
    return new Set([effectiveHarness]);
  }

  const providerEntries = Object.entries(config.providers || {});
  const hasProviderConfig = providerEntries.length > 0;
  const enabledInConfig = new Set(
    providerEntries
      .filter(([, cfg]) => cfg && cfg.enabled !== false)
      .map(([name]) => name.toLowerCase()),
  );

  if (hasProviderConfig && enabledInConfig.size === 0) {
    throw new Error(
      "All configured providers are disabled. Enable at least one provider in config or pass --harness / --providers.",
    );
  }

  const basePool = hasProviderConfig
    ? enabledInConfig
    : new Set((config.models || []).map((m) => m.provider.toLowerCase()));

  if ((effectiveHarness === "auto" || preferInstalled) && installedSet && installedSet.size > 0) {
    const intersection = [...installedSet].filter((p) => basePool.has(p));
    if (intersection.length > 0) {
      return new Set(intersection);
    }
  }

  return basePool;
}

export function selectRoute(options) {
  const {
    classification,
    config,
    harness,
    providers,
    availableProviders,
    preferInstalled = false,
    strategy: requestedStrategy,
    preferProvider,
    inFlightCounts,
  } = options;

  const strategy = requestedStrategy || config.strategy || "balanced";
  if (!VALID_STRATEGIES.includes(strategy)) {
    throw new Error(`Invalid strategy '${strategy}'. Expected one of: ${VALID_STRATEGIES.join(", ")}`);
  }

  const allowedProviders = resolveAllowedProviders({
    harness,
    providers,
    availableProviders,
    preferInstalled,
    config,
  });

  const candidates = (config.models || []).filter((m) => allowedProviders.has(m.provider.toLowerCase()));
  if (candidates.length === 0) {
    throw new Error(
      `No models available for providers [${[...allowedProviders].join(", ")}]. Check your config or --providers flag.`,
    );
  }

  const diff = classification.difficulty;
  const kind = classification.taskKind;
  const deep = typeof classification.needsDeepReasoning === "number" ? classification.needsDeepReasoning : 0.5;
  const preferKey = preferProvider ? String(preferProvider).trim().toLowerCase() : null;

  const scored = candidates.map((model) => {
    const baseFit = TIER_DIFFICULTY_FIT[model.tier]?.[diff] ?? 50;
    const stratMod = STRATEGY_TIER_MODIFIERS[strategy]?.[model.tier]?.[diff] ?? 0;
    const strength = model.strengths?.[kind] ?? 0;

    // Slight deep-reasoning boost for heavy/frontier when Decisions API is confident deep thinking helps.
    let deepBonus = 0;
    if (deep >= 0.78 && (model.tier === "frontier" || model.tier === "heavy")) {
      deepBonus = Math.round((deep - 0.7) * 20);
    } else if (deep <= 0.25 && model.tier === "light") {
      deepBonus = 4;
    }

    // Cost efficiency tie-breaker scaled gently by strategy.
    const costWeight = strategy === "cost-saver" ? 5 : strategy === "balanced" ? 2 : 0.5;
    const costScore = Math.max(0, (16 - Math.min(16, model.relativeCost)) * (costWeight / 4));

    const providerPriority = config.providers?.[model.provider]?.priority ?? 0;
    const preferBonus = preferKey && model.provider === preferKey ? 6 : 0;

    const inFlight =
      inFlightCounts instanceof Map
        ? inFlightCounts.get(model.provider) || 0
        : (inFlightCounts && typeof inFlightCounts === "object" ? inFlightCounts[model.provider] || 0 : 0);
    const inFlightPenalty = Math.min(MAX_IN_FLIGHT_PENALTY, inFlight * IN_FLIGHT_PENALTY_PER_TASK);

    const totalScore = clamp(
      baseFit + stratMod + strength + deepBonus + costScore + providerPriority + preferBonus - inFlightPenalty,
      0,
      140,
    );

    return {
      model,
      effort: selectEffort(model, classification, strategy),
      score: Math.round(totalScore * 10) / 10,
      breakdown: {
        baseFit,
        stratMod,
        strength,
        deepBonus,
        costScore: Math.round(costScore * 10) / 10,
        providerPriority,
        preferBonus,
        inFlightPenalty,
      },
    };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.model.relativeCost - b.model.relativeCost ||
      a.model.provider.localeCompare(b.model.provider) ||
      a.model.id.localeCompare(b.model.id),
  );

  const winner = scored[0];
  const sameProviderFrontier = candidates
    .filter((m) => m.provider === winner.model.provider)
    .reduce((max, m) => Math.max(max, m.relativeCost), winner.model.relativeCost);
  const poolFrontier = candidates.reduce((max, m) => Math.max(max, m.relativeCost), winner.model.relativeCost);
  const baselineCost = Math.max(sameProviderFrontier, poolFrontier);
  const estimatedSavingsPercent =
    baselineCost > 0 ? Math.max(0, Math.round((1 - winner.model.relativeCost / baselineCost) * 100)) : 0;

  const effortSuffix = winner.effort ? ` (${winner.effort})` : "";
  const reason =
    `${winner.model.provider}/${winner.model.id}${effortSuffix} ` +
    `[tier=${winner.model.tier}, diff=${diff}/${kind}, deep=${deep.toFixed(2)}, ` +
    `strategy=${strategy}, source=${classification.source}, score=${winner.score}]`;

  return {
    provider: winner.model.provider,
    model: winner.model.id,
    apiId: winner.model.apiId,
    displayName: winner.model.displayName,
    tier: winner.model.tier,
    effort: winner.effort,
    relativeCost: winner.model.relativeCost,
    baselineRelativeCost: baselineCost,
    estimatedSavingsPercent,
    score: winner.score,
    strategy,
    harness: harness || config.defaultHarness || "auto",
    allowedProviders: [...allowedProviders],
    classification,
    reason,
    alternatives: scored.slice(1, 4).map((entry) => ({
      provider: entry.model.provider,
      model: entry.model.id,
      tier: entry.model.tier,
      effort: entry.effort,
      score: entry.score,
    })),
  };
}
