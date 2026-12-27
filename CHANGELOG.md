# Changelog

All notable changes to `@malsa-dev/subagent-router` will be documented in this file.

## [0.2.0] - 2026-12-27

### Changed
- Upgraded default Decisions API classifier model from `gemini-decision-1` to `gemini-decision-2` (zero output tokens, ~39-48% lower avg latency in same-network 40-task A/B runs, dynamic `classification.model` reporting in CLI and hooks).

### Fixed
- Forwarded `apiKeyFile` from `runBenchmark()` (`subagent-router bench --api-key-file`) to `classifyTask()` instead of falling back to offline heuristics.
- Loaded default MCP `serverInfo.version` dynamically from `package.json` instead of a hardcoded version string.

## [0.1.0] - 2026-12-11

### Added
- Zero-dependency multi-harness subagent router supporting Claude Code, OpenAI Codex CLI, and Google Gemini CLI.
- Google Gemini Decision 1 (`gemini-decision-1` via `v1beta/decisions`) classifier with zero output tokens, SHA-256 TTL cache, and 0ms offline heuristic fallback.
- Routing strategies (`balanced`, `cost-saver`, `quality-first`), reasoning effort selector, in-flight provider balancing, and estimated cost-savings telemetry.
- Safe non-interactive cross-provider runner (`subagent-router run`) with stdin prompt delivery, `read-only` default sandbox, Windows npm `.cmd` shim unwrapping, and `--dry-run`.
- Zero-dependency stdio MCP server (`subagent-router mcp`) exposing `route_subagent`, `run_subagent`, and `router_stats` with both NDJSON and `Content-Length` framing.
- Claude Code `PreToolUse` (`Agent|Task`) and Gemini CLI `BeforeTool` hook handlers (`enforce` deny-and-guide and `advisory` modes).
- One-command installer and uninstaller (`subagent-router init` / `uninstall`) with backup-preserving JSON/TOML merging across Claude Code, Codex CLI, and Gemini CLI.
- Built-in 40-task coding subagent benchmark (`subagent-router bench`) and environment diagnostics (`subagent-router doctor`).
