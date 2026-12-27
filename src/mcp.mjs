import fs from "node:fs";
import { VALID_HARNESSES, VALID_SANDBOXES, VALID_STRATEGIES } from "./config.mjs";
import { classifyTask } from "./decisions.mjs";
import { computeStats, readRouteHistory, recordRouteEvent } from "./history.mjs";
import { selectRoute } from "./router.mjs";
import { detectInstalledProviders, runRoutedSubagent } from "./runner.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const PACKAGE_VERSION = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

export const MCP_TOOLS = Object.freeze([
  {
    name: "route_subagent",
    description:
      "Classify a subagent task with Google Gemini Decision 2 (zero output tokens, ~200ms, offline heuristic fallback) " +
      "and return the optimal provider, model, and reasoning effort across Claude Code, OpenAI Codex CLI, and Google Gemini CLI.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "The subagent task prompt to classify and route." },
        title: { type: "string", description: "Optional short task title." },
        role: {
          type: "string",
          description: "Optional role hint (implementation, debug, review, design, research, writing, ops).",
        },
        harness: {
          type: "string",
          enum: [...VALID_HARNESSES],
          description: "Target harness: 'claude', 'codex', 'gemini', 'multi' (cross-provider), or 'auto'.",
        },
        providers: {
          type: "array",
          items: { type: "string" },
          description: "Optional allowlist of providers (e.g. ['claude', 'codex', 'gemini']).",
        },
        strategy: {
          type: "string",
          enum: [...VALID_STRATEGIES],
          description: "Routing strategy: 'balanced', 'cost-saver', or 'quality-first'.",
        },
        preferProvider: {
          type: "string",
          description: "Optional provider name to give a small preference bonus when scores are close.",
        },
      },
      required: ["task"],
    },
  },
  {
    name: "run_subagent",
    description:
      "Route a subagent task to the optimal installed CLI (claude, codex, or gemini) and execute it non-interactively " +
      "with the chosen model and reasoning effort. Defaults to read-only sandbox for safety.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "The task prompt for the subagent to execute." },
        title: { type: "string", description: "Optional short task title." },
        role: { type: "string", description: "Optional role hint." },
        harness: { type: "string", enum: [...VALID_HARNESSES] },
        providers: { type: "array", items: { type: "string" } },
        strategy: { type: "string", enum: [...VALID_STRATEGIES] },
        sandbox: {
          type: "string",
          enum: [...VALID_SANDBOXES],
          description: "Sandbox policy ('read-only' default; 'workspace-write' requires runner.allowWorkspaceWriteInMcp=true).",
        },
        cwd: { type: "string", description: "Working directory for the subagent." },
        dryRun: { type: "boolean", description: "If true, return the routed CLI invocation without spawning it." },
      },
      required: ["task"],
    },
  },
  {
    name: "router_stats",
    description:
      "Return cumulative routing statistics: distribution by provider/model/tier, Decisions API latency, and estimated savings vs always using frontier models.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
]);

export function createMcpHandler(options = {}) {
  const {
    config,
    stateDir,
    version = PACKAGE_VERSION,
    env = process.env,
    fetchImpl,
    offline = false,
    noCache = false,
    apiKey,
    apiKeyFile,
  } = options;
  const inFlightCounts = new Map();

  function incInFlight(provider) {
    inFlightCounts.set(provider, (inFlightCounts.get(provider) || 0) + 1);
  }
  function decInFlight(provider) {
    const next = Math.max(0, (inFlightCounts.get(provider) || 1) - 1);
    if (next === 0) inFlightCounts.delete(provider);
    else inFlightCounts.set(provider, next);
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }

    const { id, method, params = {} } = msg;
    const isNotification = id === undefined;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "@malsa-dev/subagent-router", version },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};

      try {
        if (toolName === "router_stats") {
          const stats = computeStats(readRouteHistory(stateDir));
          const detected = detectInstalledProviders(config, { env });
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ stats, installedProviders: detected }, null, 2) }],
            },
          };
        }

        if (toolName === "route_subagent" || toolName === "run_subagent") {
          const task = String(args.task || "").trim();
          if (!task) {
            throw new Error("Argument 'task' must be a non-empty string");
          }

          const detected = detectInstalledProviders(config, { env });
          const availableProviders = Object.entries(detected)
            .filter(([, info]) => info.installed)
            .map(([name]) => name);

          const classification = await classifyTask(
            { task, title: args.title, role: args.role },
            { config, stateDir, env, fetchImpl, offline, noCache, apiKey, apiKeyFile },
          );

          const route = selectRoute({
            classification,
            config,
            harness: args.harness || config.defaultHarness,
            providers: args.providers,
            availableProviders,
            preferInstalled: toolName === "run_subagent",
            strategy: args.strategy || config.strategy,
            preferProvider: args.preferProvider,
            inFlightCounts,
          });

          if (toolName === "route_subagent") {
            recordRouteEvent(stateDir, route, { mode: "mcp:route", task });
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(route, null, 2) }],
              },
            };
          }

          const sandbox = args.sandbox || config.runner?.defaultSandbox || "read-only";
          if (sandbox === "workspace-write" && !config.runner?.allowWorkspaceWriteInMcp) {
            throw new Error(
              "sandbox='workspace-write' via MCP is disabled by default. " +
                "Set runner.allowWorkspaceWriteInMcp=true in your subagent-router config to enable it.",
            );
          }

          incInFlight(route.provider);
          let runResult;
          try {
            runResult = await runRoutedSubagent({
              route,
              task,
              config,
              cwd: args.cwd || process.cwd(),
              sandbox,
              dryRun: Boolean(args.dryRun),
              env,
            });
          } finally {
            decInFlight(route.provider);
          }

          recordRouteEvent(stateDir, route, {
            mode: "mcp:run",
            task,
            executed: runResult.executed,
            exitCode: runResult.exitCode,
          });

          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: runResult.executed && runResult.exitCode !== 0,
              content: [{ type: "text", text: JSON.stringify({ route, execution: runResult }, null, 2) }],
            },
          };
        }

        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: err?.message || String(err) }],
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };
}

export function startMcpStdioServer(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const handleMessage = createMcpHandler(options);

  let buffer = Buffer.alloc(0);
  let framing = null; // "content-length" | "ndjson"

  function writeResponse(payload, responseFraming) {
    if (!payload) return;
    const json = JSON.stringify(payload);
    if ((responseFraming || framing) === "content-length") {
      const bytes = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  }

  async function dispatchRaw(rawJson, responseFraming) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      writeResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        },
        responseFraming,
      );
      return;
    }
    const resp = await handleMessage(parsed);
    if (resp) writeResponse(resp, responseFraming);
  }

  const pending = new Set();

  function scheduleDispatch(rawJson, responseFraming) {
    const task = dispatchRaw(rawJson, responseFraming)
      .catch((err) => {
        writeResponse(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: err?.message || "Internal error" },
          },
          responseFraming,
        );
      })
      .finally(() => {
        pending.delete(task);
      });
    pending.add(task);
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      // Strip leading whitespace/newlines before sniffing framing.
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x20 || buffer[start] === 0x09 || buffer[start] === 0x0a || buffer[start] === 0x0d)) {
        start++;
      }
      if (start > 0) buffer = buffer.subarray(start);
      if (buffer.length === 0) break;

      if (buffer.subarray(0, 15).toString("ascii").toLowerCase().startsWith("content-length:")) {
        framing = "content-length";
        const sepIdx = buffer.indexOf("\r\n\r\n");
        const sepLen = sepIdx !== -1 ? 4 : 2;
        const headerEnd = sepIdx !== -1 ? sepIdx : buffer.indexOf("\n\n");
        if (headerEnd === -1) break;

        const headerText = buffer.subarray(0, headerEnd).toString("ascii");
        const lenMatch = headerText.match(/content-length:\s*(\d+)/i);
        if (!lenMatch) {
          buffer = buffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number.parseInt(lenMatch[1], 10);
        const bodyStart = headerEnd + sepLen;
        if (buffer.length < bodyStart + contentLen) break;

        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLen).toString("utf8");
        buffer = buffer.subarray(bodyStart + contentLen);
        scheduleDispatch(bodyText, "content-length");
        continue;
      }

      // NDJSON framing (MCP stdio default)
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) break;
      framing = framing || "ndjson";
      const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (line) {
        scheduleDispatch(line, framing);
      }
    }
  }

  input.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8")]);
    drainBuffer();
  });

  return new Promise((resolvePromise) => {
    input.on("end", () => {
      Promise.allSettled([...pending]).then(() => resolvePromise());
    });
  });
}
