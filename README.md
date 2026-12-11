# @malsa-dev/subagent-router

Zero-dependency multi-harness subagent router powered by **Google Gemini Decision 1** (`gemini-decision-1`, **zero output tokens**, single forward pass) with **0 ms offline heuristic fallback** across **Claude Code**, **OpenAI Codex CLI**, and **Google Gemini CLI**.

Stop burning frontier quota (Opus / Astra / Pro) on trivial file counts, greps, and summaries—while automatically escalating race-condition debugging, security audits, and cross-module refactors to frontier models with high reasoning effort.

## Why Gemini Decision 1?

Most subagent routers either rely solely on fragile regexes or call a generative LLM to pick a model (paying output tokens, waiting 1–3 s, and parsing free-form JSON).

**`gemini-decision-1`** (`POST /v1beta/decisions`) evaluates closed-set questions in a **single prefill pass with zero output tokens** and returns calibrated probabilities:

- **Cost:** Free tier on Google AI Studio; paid tier is **$0.10 / 1M input tokens, $0 output tokens** (~$0.00006 per route).
- **Offline resilience:** No API key, network outage, or timeout? Automatically falls back to a 0 ms deterministic heuristic classifier—never breaks your coding agent.
- **Privacy-aware cache:** Repeated prompts hit an in-memory + SHA-256 disk TTL cache (`0 ms`, raw prompt text is never written to cache or history logs).

## Measured Benchmark (40 Coding Subagent Tasks)

Measured with `npx @malsa-dev/subagent-router bench` on the built-in 40-task coding suite (`16` trivial/low, `14` medium, `10` high/extreme) from Korea to the Google API endpoint (includes cross-Pacific RTT):

| Mode | Classifier | Tier Accuracy | Avg / P95 Latency | Decisions API Cost (40 tasks) | Est. Savings vs Always-Frontier |
| :--- | :--- | :---: | :---: | :---: | :---: |
| `claude` (balanced) | `gemini-decision-1` | **37/40 (92.5%)** | 582 ms / 875 ms | $0.0024 paid ($0 free tier, 0 out tokens) | **62.7%** (`haiku` 19 · `sonnet` 11 · `opus` 10) |
| `codex` (balanced) | `gemini-decision-1` | **36/40 (90.0%)** | 479 ms / 840 ms | $0.0024 paid ($0 free tier, 0 out tokens) | **61.0%** (`gpt-6-luna` 19 · `gpt-6.2-sol` 10 · `gpt-6.2-astra` 11) |
| `gemini` (balanced) | `gemini-decision-1` | **36/40 (90.0%)** | 425 ms / 631 ms | $0.0024 paid ($0 free tier, 0 out tokens) | **65.1%** (`3.1-flash-lite` 19 · `3.8-flash` 10 · `3.1-pro` 11) |
| `multi` (cross-provider) | `gemini-decision-1` | **36/40 (90.0%)** | 439 ms / 624 ms | $0.0024 paid ($0 free tier, 0 out tokens) | **63.2%** (spread across Gemini · Codex · Claude) |
| `claude` (`--offline`) | 0 ms heuristic | 36/40 (90.0%) | 0 ms / 0 ms | $0 | 59.7% |

> Reproduce on your own machine: `GEMINI_API_KEY=... npx @malsa-dev/subagent-router bench --harness multi`

## Quick Start

```bash
# Optional: enable Gemini Decision 1 (free key from Google AI Studio; omit to use 0ms heuristic fallback)
export GEMINI_API_KEY="your-key"

# 1. Check installed CLIs and test Decisions API connectivity
npx @malsa-dev/subagent-router doctor --ping

# 2. Route a task (single harness or cross-provider multi)
npx @malsa-dev/subagent-router route --harness claude "List all .ts files under src/ and count lines"
npx @malsa-dev/subagent-router route --harness multi "Perform a security audit of our OAuth2 PKCE flow"

# 3. Install skills, hooks, and MCP across Claude Code, Codex CLI, and Gemini CLI
npx @malsa-dev/subagent-router init --target all --with-hook --with-mcp
```

## Multi-Harness Integrations

| Harness | Installed Components | How Routing Works |
| :--- | :--- | :--- |
| **Claude Code** | `~/.claude/skills/subagent-router/SKILL.md`<br>`~/.claude/settings.json` (`PreToolUse` hook)<br>`~/.claude.json` (or `.mcp.json`) MCP server | 1) Skill/MCP (`route_subagent`) picks `haiku` / `sonnet` / `opus` before calling `Agent(model=...)`.<br>2) Because Claude Code ignores `updatedInput` on the built-in `Agent` tool, the `PreToolUse` hook uses a **deny-and-guide** pattern in `enforce` mode (or `additionalContext` in `advisory` mode) whenever `Agent` is invoked without an explicit model. |
| **OpenAI Codex CLI** | `~/.codex/skills/subagent-router/SKILL.md`<br>`~/.agents/skills/subagent-router/SKILL.md`<br>`~/.codex/config.toml` (`[mcp_servers.subagent_router]`) | Uses `route_subagent` for tier selection (`gpt-6-luna` / `gpt-6.2-sol` / `gpt-6.2-astra` + `model_reasoning_effort`) and `run_subagent` for cross-provider delegation to Claude or Gemini CLIs. |
| **Google Gemini CLI** | `~/.gemini/skills/subagent-router/SKILL.md`<br>`~/.gemini/settings.json` (`BeforeTool` hook + `mcpServers`) | Routes across `gemini-3.1-flash-lite` / `gemini-3.8-flash` / `gemini-3.1-pro-preview` or delegates cross-provider via `run_subagent`. |

All config edits create a `.bak-subagent-router` backup on first touch, preserve existing user settings, and can be cleanly reversed with:

```bash
npx @malsa-dev/subagent-router uninstall --target all
```

## Cross-Provider Execution (`run` & MCP `run_subagent`)

Execute a subagent directly through the best installed CLI (`claude`, `codex`, or `gemini`) with stdin prompt delivery (no shell interpolation) and safe `read-only` sandboxing by default:

```bash
# Preview the exact routed provider, model, effort, and CLI argv without spawning
npx @malsa-dev/subagent-router run --harness multi --dry-run "Audit src/auth.ts for session fixation"

# Run in read-only sandbox (default)
npx @malsa-dev/subagent-router run --harness multi "Summarize how the config loader merges overrides"

# Allow workspace edits explicitly via CLI
npx @malsa-dev/subagent-router run --harness claude --sandbox workspace-write "Add unit tests for dateParser.ts"
```

### MCP Server (`subagent-router mcp`)

Zero-dependency stdio JSON-RPC 2.0 server supporting both NDJSON and `Content-Length` framing. Exposes three tools:

- `route_subagent` — classify and return `{ provider, model, effort, tier, estimatedSavingsPercent, reason, alternatives }`.
- `run_subagent` — route and execute via the chosen installed CLI (`read-only` by default; `workspace-write` requires opting in via `runner.allowWorkspaceWriteInMcp: true`).
- `router_stats` — inspect cumulative routing distribution, Decisions API latency, and estimated savings.

## CLI Reference

| Command | Purpose |
| :--- | :--- |
| `subagent-router route [task]` | Classify a task and print the routed provider, model, effort, and savings (`--json`, `--harness`, `--providers`, `--strategy`, `--offline`) |
| `subagent-router run [task]` | Route and execute non-interactively via `claude`, `codex`, or `gemini` (`--sandbox`, `--cwd`, `--timeout`, `--dry-run`) |
| `subagent-router mcp` | Start the stdio MCP server |
| `subagent-router hook` | Handle Claude Code `PreToolUse` or Gemini CLI `BeforeTool` stdin JSON payloads (`--harness`, `--mode enforce\|advisory\|off`, `--cross-provider`) |
| `subagent-router init` | Install skill + optional hook (`--with-hook`) + optional MCP (`--with-mcp`) for `all\|claude\|codex\|gemini` (`--scope user\|project`) |
| `subagent-router uninstall` | Remove installed skills, hooks, and MCP entries while preserving user settings |
| `subagent-router doctor` | Verify Node version, API key, live Decisions ping (`--ping`), installed CLIs, and harness integrations |
| `subagent-router stats` | Show cumulative routing counts, Decisions latency, and estimated savings from `~/.subagent-router/history.jsonl` |
| `subagent-router bench` | Run the 40-task benchmark (`--harness`, `--strategy`, `--offline`, `--limit`, `--concurrency`) |

## Configuration

Override defaults in `~/.subagent-router/config.json` (global) or `.subagent-router.json` (project-local):

```json
{
  "strategy": "balanced",
  "defaultHarness": "auto",
  "decisions": {
    "enabled": true,
    "model": "gemini-decision-1",
    "timeoutMs": 6000,
    "cacheTtlMs": 300000
  },
  "hook": {
    "mode": "enforce",
    "harness": "claude",
    "crossProvider": false
  },
  "runner": {
    "defaultSandbox": "read-only",
    "allowWorkspaceWriteInMcp": false
  },
  "providers": {
    "claude": { "enabled": true, "priority": 0 },
    "codex": { "enabled": true, "priority": 0 },
    "gemini": { "enabled": true, "priority": 0 }
  }
}
```

You can also override the `models` array to plug in custom model IDs, tiers (`light`, `standard`, `heavy`, `frontier`), `relativeCost`, `efforts`, and per-task `strengths`.

## Known Limitations

- **Claude Code `Agent` tool hook constraint:** Claude Code currently ignores `hookSpecificOutput.updatedInput` on its built-in `Agent` tool. `enforce` mode works around this deterministically by denying model-less `Agent` calls with an actionable re-invocation message naming the routed model (1 extra tool round-trip only when the parent omits `model`). Set `hook.mode` to `"advisory"` if you prefer non-blocking hints.
- **No live provider quota telemetry in standalone CLI mode:** Unlike an integrated IDE/orchestrator backend, standalone CLIs do not expose official real-time subscription quota percentages locally. Routing optimizes by task difficulty, task kind, deep-reasoning probability, strategy preset, and in-flight MCP concurrency.
- **Estimated cost savings:** Savings percentages are computed from configurable `relativeCost` weights against each pool's frontier tier (relative units, not live billing invoice reads).
- **Gemini CLI read-only enforcement:** `claude` uses `--permission-mode plan --tools Read,Glob,Grep` and `codex` uses `--sandbox read-only`; `gemini` CLI headless mode receives an explicit read-only instruction (no auto-approve flags are passed).
- **Lock-free best-effort disk cache:** The classification TTL cache (`~/.subagent-router/cache.json`) is intentionally lock-free for zero-overhead startup; heavy concurrent CLI writes may occasionally overwrite a peer's recent entry and incur a harmless cache miss on the next call.
- **Guardrail threat model:** Designed as a workflow routing and cost-optimization helper for cooperative coding agents, not an OS-level security sandbox.

## License

MIT © 2026 Malsa Dev
