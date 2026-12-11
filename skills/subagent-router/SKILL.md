---
name: subagent-router
description: Route delegated subagent tasks to the optimal model and reasoning effort across Claude Code, OpenAI Codex CLI, and Google Gemini CLI using Google Gemini Decision 1 (~200ms, zero output tokens) with offline heuristic fallback. Use before spawning any subagent or when delegating work across providers.
user-invocable: true
argument-hint: "[--harness auto|multi|claude|codex|gemini] [--strategy balanced|cost-saver|quality-first] <task>"
---

# subagent-router

Stop burning frontier quota (Opus / Astra / Pro) on trivial greps, status checks, and file summaries. Classify each subagent task in ~200ms with zero output tokens (`gemini-decision-1`)—or 0ms offline heuristics—and pick the right model and effort tier automatically.

## When to use

- Before calling Claude Code's `Agent` tool without an explicit user-requested model.
- Before delegating a task from Codex CLI or Gemini CLI to a subagent.
- When running cross-provider delegation (for example: routing deep reviews/debugging to Codex, large-context exploration to Gemini, and UI/implementation to Claude).
- Skip routing for tiny 1–2 step lookups you can perform directly in the current turn.

## Workflow

### Option A: Using MCP tools (preferred when `subagent-router` MCP is registered)

1. For in-harness delegation (for example, choosing `model` for Claude Code's `Agent` tool):
   - Call `route_subagent` with `{ task, role?, harness: "claude" | "codex" | "gemini" | "multi" }`.
   - Pass the returned `model` directly into your subagent call (e.g., `Agent(model="haiku" | "sonnet" | "opus", ...)`).
2. For cross-provider delegation (spawning the optimal installed CLI among `claude`, `codex`, `gemini`):
   - Call `run_subagent` with `{ task, harness: "multi", sandbox: "read-only" }`.
   - Only request `sandbox: "workspace-write"` when edits are explicitly required and enabled in config.

### Option B: Using the CLI directly

```bash
# Single-harness recommendation (JSON)
npx -y @malsa-dev/subagent-router route --harness claude --json "<task description>"

# Multi-provider recommendation across installed Claude / Codex / Gemini CLIs
npx -y @malsa-dev/subagent-router route --harness multi --json "<task description>"

# Execute directly via the optimal installed CLI (read-only sandbox by default)
npx -y @malsa-dev/subagent-router run --harness multi "<task description>"
```

## Strategy guidance

- `balanced` (default): Routes `trivial`/`low` tasks to light models (`haiku` / `gpt-6-luna` / `gemini-3.1-flash-lite`), standard work to mid-tier (`sonnet` / `gpt-6.2-sol` / `gemini-3.8-flash`), and hard debugging/audits/architecture to frontier models (`opus` / `gpt-6.2-astra` / `gemini-3.1-pro-preview`).
- `cost-saver`: Aggressively prefers light and standard tiers; reserves frontier models for `extreme` difficulty.
- `quality-first`: Upgrades medium/high implementation, debugging, and review tasks toward heavy/frontier tiers.

## Override rule

If the user explicitly requests a specific model or provider, honor the user's choice and bypass the router.

<!-- managed-by: @malsa-dev/subagent-router -->
