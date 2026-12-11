import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, "..");
const SKILL_SOURCE = path.join(PACKAGE_ROOT, "skills", "subagent-router", "SKILL.md");

const VALID_TARGETS = Object.freeze(["claude", "codex", "gemini"]);
const BACKUP_SUFFIX = ".bak-subagent-router";
const SKILL_MANAGED_MARKER = "<!-- managed-by: @malsa-dev/subagent-router -->";
const TOML_SECTION_START = "# >>> subagent-router mcp >>>";
const TOML_SECTION_END = "# <<< subagent-router mcp <<<";

function makeTempPath(targetPath) {
  return `${targetPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
}

function atomicWriteFile(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = makeTempPath(targetPath);
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

function atomicWriteWithBackup(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const existed = fs.existsSync(targetPath);
  const backupPath = `${targetPath}${BACKUP_SUFFIX}`;
  if (existed && !fs.existsSync(backupPath)) {
    fs.copyFileSync(targetPath, backupPath);
  }
  atomicWriteFile(targetPath, content);
  return { existed, backupPath: existed ? backupPath : null };
}

function isManagedSkillContent(text) {
  return typeof text === "string" && text.includes(SKILL_MANAGED_MARKER);
}

function isManagedHookItem(h) {
  if (!h || typeof h !== "object") return false;
  if (h.name === "subagent-router") return true;
  if (typeof h.command !== "string") return false;
  return h.command.includes("@malsa-dev/subagent-router") || /\bsubagent-router\b.*\bhook\b/i.test(h.command);
}

function stripManagedHooks(entries) {
  let removed = false;
  const nextEntries = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks)) {
      nextEntries.push(entry);
      continue;
    }
    const keptHooks = entry.hooks.filter((h) => !isManagedHookItem(h));
    if (keptHooks.length !== entry.hooks.length) {
      removed = true;
      if (keptHooks.length > 0) {
        nextEntries.push({ ...entry, hooks: keptHooks });
      }
    } else {
      nextEntries.push(entry);
    }
  }
  return { removed, entries: nextEntries };
}

function isManagedJsonMcpEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.command !== "npx" || !Array.isArray(entry.args)) return false;
  return entry.args.includes("@malsa-dev/subagent-router") && entry.args.includes("mcp");
}

function normalizeTargets(rawTargets) {
  if (rawTargets === undefined) {
    return [...VALID_TARGETS];
  }
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    throw new Error(`Invalid targets: specify at least one of ${VALID_TARGETS.join(", ")}`);
  }
  const normalized = [];
  for (const raw of rawTargets) {
    const t = String(raw || "").trim().toLowerCase();
    if (!VALID_TARGETS.includes(t)) {
      throw new Error(`Unsupported target '${raw}'. Valid targets: ${VALID_TARGETS.join(", ")}`);
    }
    if (!normalized.includes(t)) normalized.push(t);
  }
  return normalized;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

function resolveBaseDir(target, scope, options = {}) {
  const home = options.homeDir || os.homedir();
  const cwd = options.cwd || process.cwd();
  if (scope === "project") {
    if (target === "claude") return path.join(cwd, ".claude");
    if (target === "codex") return path.join(cwd, ".codex");
    if (target === "gemini") return path.join(cwd, ".gemini");
  } else {
    if (target === "claude") return path.join(home, ".claude");
    if (target === "codex") return path.join(home, ".codex");
    if (target === "gemini") return path.join(home, ".gemini");
  }
  throw new Error(`Unsupported target '${target}'`);
}

function resolveSkillTargets(target, scope, options = {}) {
  const home = options.homeDir || os.homedir();
  const cwd = options.cwd || process.cwd();
  const base = resolveBaseDir(target, scope, options);
  const paths = [path.join(base, "skills", "subagent-router", "SKILL.md")];
  // Codex also reads ~/.agents/skills or .agents/skills.
  if (target === "codex") {
    const agentsBase = scope === "project" ? path.join(cwd, ".agents") : path.join(home, ".agents");
    paths.push(path.join(agentsBase, "skills", "subagent-router", "SKILL.md"));
  }
  return paths;
}

function buildHookCommand(harness, hookMode = "enforce") {
  const modeFlag = hookMode && hookMode !== "enforce" ? ` --mode ${hookMode}` : "";
  return `npx -y @malsa-dev/subagent-router hook --harness ${harness}${modeFlag}`;
}

function upsertClaudeHook(settings, hookCommand) {
  const out = structuredClone(settings);
  if (!out.hooks || typeof out.hooks !== "object") out.hooks = {};
  if (!Array.isArray(out.hooks.PreToolUse)) out.hooks.PreToolUse = [];

  const { entries } = stripManagedHooks(out.hooks.PreToolUse);
  entries.push({
    matcher: "Agent|Task",
    hooks: [
      {
        type: "command",
        command: hookCommand,
        timeout: 10,
      },
    ],
  });
  out.hooks.PreToolUse = entries;
  return out;
}

function removeClaudeHook(settings) {
  const out = structuredClone(settings);
  if (!out.hooks || !Array.isArray(out.hooks.PreToolUse)) return { changed: false, settings: out };
  const { removed, entries } = stripManagedHooks(out.hooks.PreToolUse);
  out.hooks.PreToolUse = entries;
  return { changed: removed, settings: out };
}

function upsertGeminiHook(settings, hookCommand) {
  const out = structuredClone(settings);
  if (!out.hooks || typeof out.hooks !== "object") out.hooks = {};
  if (!Array.isArray(out.hooks.BeforeTool)) out.hooks.BeforeTool = [];

  const { entries } = stripManagedHooks(out.hooks.BeforeTool);
  entries.push({
    matcher: "delegate_to_agent|subagent|agent",
    sequential: true,
    hooks: [
      {
        type: "command",
        name: "subagent-router",
        command: hookCommand,
        timeout: 10_000,
        description: "Auto-route subagent model selection with Gemini Decision 1",
      },
    ],
  });
  out.hooks.BeforeTool = entries;
  return out;
}

function removeGeminiHook(settings) {
  const out = structuredClone(settings);
  if (!out.hooks || !Array.isArray(out.hooks.BeforeTool)) return { changed: false, settings: out };
  const { removed, entries } = stripManagedHooks(out.hooks.BeforeTool);
  out.hooks.BeforeTool = entries;
  return { changed: removed, settings: out };
}

function upsertJsonMcpServer(obj) {
  const out = structuredClone(obj);
  if (!out.mcpServers || typeof out.mcpServers !== "object" || Array.isArray(out.mcpServers)) {
    out.mcpServers = {};
  }
  if ("subagent-router" in out.mcpServers && !isManagedJsonMcpEntry(out.mcpServers["subagent-router"])) {
    return { changed: false, skipped: true, data: out };
  }
  out.mcpServers["subagent-router"] = {
    command: "npx",
    args: ["-y", "@malsa-dev/subagent-router", "mcp"],
  };
  return { changed: true, skipped: false, data: out };
}

function removeJsonMcpServer(obj) {
  const out = structuredClone(obj);
  if (!out.mcpServers || typeof out.mcpServers !== "object" || !("subagent-router" in out.mcpServers)) {
    return { changed: false, data: out };
  }
  if (!isManagedJsonMcpEntry(out.mcpServers["subagent-router"])) {
    return { changed: false, data: out };
  }
  delete out.mcpServers["subagent-router"];
  return { changed: true, data: out };
}

function stripTomlInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function parseTomlKeySegments(raw) {
  const segments = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && /\s/.test(raw[i])) i++;
    if (i >= len) break;
    let seg = "";
    if (raw[i] === '"') {
      i++;
      while (i < len && raw[i] !== '"') {
        if (raw[i] === "\\" && i + 1 < len) {
          seg += raw[i + 1];
          i += 2;
        } else {
          seg += raw[i++];
        }
      }
      if (i >= len || raw[i] !== '"') return null;
      i++;
    } else if (raw[i] === "'") {
      i++;
      while (i < len && raw[i] !== "'") {
        seg += raw[i++];
      }
      if (i >= len || raw[i] !== "'") return null;
      i++;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(raw[i])) i++;
      if (i === start) return null;
      seg = raw.slice(start, i);
    }
    segments.push(seg);
    while (i < len && /\s/.test(raw[i])) i++;
    if (i < len) {
      if (raw[i] !== ".") return null;
      i++;
    }
  }
  return segments.length > 0 ? segments : null;
}

function hasCodexMcpServerConfig(tomlText, serverName = "subagent_router") {
  let multiQuote = null; // '"""' | "'''"
  let currentTable = [];
  const lines = String(tomlText || "").replace(/^\uFEFF/, "").split(/\r?\n/);

  for (const rawLine of lines) {
    let line = rawLine;
    if (multiQuote) {
      let idx = 0;
      while (idx < line.length) {
        if (multiQuote === '"""' && line[idx] === "\\") {
          idx += 2;
          continue;
        }
        if (line.startsWith(multiQuote, idx)) {
          multiQuote = null;
          line = line.slice(idx + 3);
          break;
        }
        idx++;
      }
      if (multiQuote) continue;
    }

    const uncommented = stripTomlInlineComment(line).trim();
    if (uncommented.startsWith("[") && !uncommented.startsWith("[[") && uncommented.endsWith("]")) {
      const segs = parseTomlKeySegments(uncommented.slice(1, -1));
      if (segs) {
        currentTable = segs;
        if (segs.length >= 2 && segs[0] === "mcp_servers" && segs[1] === serverName) {
          return true;
        }
      }
    } else if (currentTable.length === 1 && currentTable[0] === "mcp_servers") {
      const eqIdx = uncommented.indexOf("=");
      if (eqIdx !== -1) {
        const lhs = parseTomlKeySegments(uncommented.slice(0, eqIdx));
        if (lhs && lhs[0] === serverName) {
          return true;
        }
      }
    } else if (currentTable.length === 0) {
      const eqIdx = uncommented.indexOf("=");
      if (eqIdx !== -1) {
        const lhs = parseTomlKeySegments(uncommented.slice(0, eqIdx));
        if (lhs && lhs.length >= 2 && lhs[0] === "mcp_servers" && lhs[1] === serverName) {
          return true;
        }
      }
    }

    // Track multiline string delimiters opened on this line.
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inDouble) {
        if (ch === "\\") i++;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === "#") break;
      if (line.startsWith('"""', i)) {
        const closeIdx = findTomlMultilineClose(line, i + 3, '"""');
        if (closeIdx === -1) {
          multiQuote = '"""';
          break;
        }
        i = closeIdx + 2;
      } else if (line.startsWith("'''", i)) {
        const closeIdx = findTomlMultilineClose(line, i + 3, "'''");
        if (closeIdx === -1) {
          multiQuote = "'''";
          break;
        }
        i = closeIdx + 2;
      } else if (ch === '"') {
        inDouble = true;
      } else if (ch === "'") {
        inSingle = true;
      }
    }
  }
  return false;
}

function findTomlMultilineClose(line, startIdx, delim) {
  for (let i = startIdx; i < line.length; i++) {
    if (delim === '"""' && line[i] === "\\") {
      i++;
      continue;
    }
    if (line.startsWith(delim, i)) return i;
  }
  return -1;
}

function buildCodexTomlMcpBlock() {
  return [
    TOML_SECTION_START,
    "[mcp_servers.subagent_router]",
    'command = "npx"',
    'args = ["-y", "@malsa-dev/subagent-router", "mcp"]',
    TOML_SECTION_END,
  ].join("\n");
}

function findManagedTomlSpan(existingToml) {
  const startIdx = existingToml.indexOf(TOML_SECTION_START);
  if (startIdx === -1) return null;
  const endMarkerIdx = existingToml.indexOf(TOML_SECTION_END, startIdx + TOML_SECTION_START.length);
  if (endMarkerIdx === -1) return null;
  const endIdx = endMarkerIdx + TOML_SECTION_END.length;
  return { startIdx, endIdx };
}

function upsertCodexTomlMcp(existingToml) {
  const block = buildCodexTomlMcpBlock();
  const span = findManagedTomlSpan(existingToml);
  if (span) {
    const content = existingToml.slice(0, span.startIdx) + block + existingToml.slice(span.endIdx);
    return { changed: content !== existingToml, skipped: false, content };
  }
  if (hasCodexMcpServerConfig(existingToml, "subagent_router")) {
    return { changed: false, skipped: true, content: existingToml };
  }
  const sep =
    existingToml.trim().length === 0
      ? ""
      : existingToml.endsWith("\n\n") || existingToml.endsWith("\r\n\r\n")
        ? ""
        : existingToml.endsWith("\n")
          ? "\n"
          : "\n\n";
  return { changed: true, skipped: false, content: `${existingToml}${sep}${block}\n` };
}

function removeCodexTomlMcp(existingToml) {
  const span = findManagedTomlSpan(existingToml);
  if (!span) {
    return { changed: false, content: existingToml };
  }
  let before = existingToml.slice(0, span.startIdx);
  let after = existingToml.slice(span.endIdx);
  // Consume the single newline immediately terminating the managed block.
  if (after.startsWith("\r\n")) after = after.slice(2);
  else if (after.startsWith("\n")) after = after.slice(1);

  if (before.length === 0) {
    if (after.startsWith("\r\n")) after = after.slice(2);
    else if (after.startsWith("\n")) after = after.slice(1);
    return { changed: true, content: after };
  }

  // Strip at most the single separator blank line added directly before our block,
  // leaving all user content (including multiline strings) completely untouched.
  if (before.endsWith("\r\n\r\n")) {
    before = before.slice(0, -2);
  } else if (before.endsWith("\n\n")) {
    before = before.slice(0, -1);
  }
  return { changed: true, content: `${before}${after}` };
}

export function installTargets(options = {}) {
  const targets = normalizeTargets(options.targets);
  const scope = options.scope === "project" ? "project" : "user";
  const withHook = Boolean(options.withHook);
  const withMcp = Boolean(options.withMcp);
  const hookMode = options.hookMode || "enforce";
  const dryRun = Boolean(options.dryRun);

  if (!fs.existsSync(SKILL_SOURCE)) {
    throw new Error(`Bundled skill template missing: ${SKILL_SOURCE}`);
  }
  const skillContent = fs.readFileSync(SKILL_SOURCE, "utf8");

  // Phase 1: Validate all inputs and build the complete write plan without mutating disk.
  const plannedJson = new Map();
  const plannedToml = new Map();
  const ops = [];
  const actions = [];

  function loadPlannedJson(filePath) {
    if (plannedJson.has(filePath)) return plannedJson.get(filePath);
    const parsed = readJsonSafe(filePath);
    plannedJson.set(filePath, parsed);
    return parsed;
  }

  for (const target of targets) {
    // 1. Plan SKILL.md
    for (const dest of resolveSkillTargets(target, scope, options)) {
      const existed = fs.existsSync(dest);
      const existingContent = existed ? fs.readFileSync(dest, "utf8") : null;
      const needsBackup = existed && !isManagedSkillContent(existingContent);
      ops.push({ type: needsBackup ? "writeWithBackup" : "write", path: dest, content: skillContent });
      actions.push({ target, kind: "skill", path: dest, backedUp: needsBackup, dryRun });
    }

    // 2. Plan optional Hook
    if (withHook && (target === "claude" || target === "gemini")) {
      const settingsPath = path.join(resolveBaseDir(target, scope, options), "settings.json");
      const current = loadPlannedJson(settingsPath);
      const hookCmd = buildHookCommand(target, hookMode);
      const updated =
        target === "claude"
          ? upsertClaudeHook(current, hookCmd)
          : upsertGeminiHook(current, hookCmd);
      plannedJson.set(settingsPath, updated);
      actions.push({ target, kind: "hook", path: settingsPath, hookMode, dryRun });
    }

    // 3. Plan optional MCP registration
    if (withMcp) {
      if (target === "claude") {
        const mcpPath =
          scope === "project"
            ? path.join(options.cwd || process.cwd(), ".mcp.json")
            : path.join(options.homeDir || os.homedir(), ".claude.json");
        const current = loadPlannedJson(mcpPath);
        const res = upsertJsonMcpServer(current);
        if (res.changed) {
          plannedJson.set(mcpPath, res.data);
        }
        actions.push({
          target,
          kind: "mcp",
          path: mcpPath,
          skipped: res.skipped,
          dryRun,
        });
      } else if (target === "gemini") {
        const settingsPath = path.join(resolveBaseDir("gemini", scope, options), "settings.json");
        const current = loadPlannedJson(settingsPath);
        const res = upsertJsonMcpServer(current);
        if (res.changed) {
          plannedJson.set(settingsPath, res.data);
        }
        actions.push({
          target,
          kind: "mcp",
          path: settingsPath,
          skipped: res.skipped,
          dryRun,
        });
      } else if (target === "codex") {
        const tomlPath = path.join(resolveBaseDir("codex", scope, options), "config.toml");
        const existing = plannedToml.has(tomlPath)
          ? plannedToml.get(tomlPath)
          : fs.existsSync(tomlPath)
            ? fs.readFileSync(tomlPath, "utf8")
            : "";
        const res = upsertCodexTomlMcp(existing);
        if (res.changed) {
          plannedToml.set(tomlPath, res.content);
        }
        actions.push({
          target,
          kind: "mcp",
          path: tomlPath,
          skipped: res.skipped,
          dryRun,
        });
      }
    }
  }

  for (const [filePath, data] of plannedJson.entries()) {
    const hasMutatingAction = actions.some(
      (a) => a.path === filePath && (a.kind === "hook" || (a.kind === "mcp" && !a.skipped)),
    );
    if (hasMutatingAction) {
      ops.push({ type: "writeWithBackup", path: filePath, content: JSON.stringify(data, null, 2) + "\n" });
    }
  }
  for (const [filePath, content] of plannedToml.entries()) {
    ops.push({ type: "writeWithBackup", path: filePath, content });
  }

  // Phase 2: Apply writes only after all validations succeed.
  if (!dryRun) {
    for (const op of ops) {
      if (op.type === "writeWithBackup") {
        atomicWriteWithBackup(op.path, op.content);
      } else if (op.type === "write") {
        atomicWriteFile(op.path, op.content);
      }
    }
  }

  return { scope, targets, withHook, withMcp, dryRun, actions };
}

export function uninstallTargets(options = {}) {
  const targets = normalizeTargets(options.targets);
  const scope = options.scope === "project" ? "project" : "user";
  const dryRun = Boolean(options.dryRun);

  // Phase 1: Validate all target files and compute the removal/restoration plan.
  const ops = [];
  const actions = [];

  for (const target of targets) {
    for (const dest of resolveSkillTargets(target, scope, options)) {
      if (!fs.existsSync(dest)) continue;
      const current = fs.readFileSync(dest, "utf8");
      if (!isManagedSkillContent(current)) {
        continue;
      }
      const backupPath = `${dest}${BACKUP_SUFFIX}`;
      if (fs.existsSync(backupPath)) {
        ops.push({ type: "restoreSkill", path: dest, backupPath });
        actions.push({ target, kind: "skill", path: dest, removed: true, restored: true, dryRun });
      } else {
        ops.push({ type: "unlinkSkill", path: dest });
        actions.push({ target, kind: "skill", path: dest, removed: true, restored: false, dryRun });
      }
    }

    if (target === "claude") {
      const settingsPath = path.join(resolveBaseDir("claude", scope, options), "settings.json");
      if (fs.existsSync(settingsPath)) {
        const current = readJsonSafe(settingsPath);
        const res = removeClaudeHook(current);
        if (res.changed) {
          ops.push({ type: "writeWithBackup", path: settingsPath, content: JSON.stringify(res.settings, null, 2) + "\n" });
          actions.push({ target, kind: "hook", path: settingsPath, removed: true, dryRun });
        }
      }
      const mcpPath =
        scope === "project"
          ? path.join(options.cwd || process.cwd(), ".mcp.json")
          : path.join(options.homeDir || os.homedir(), ".claude.json");
      if (fs.existsSync(mcpPath)) {
        const current = readJsonSafe(mcpPath);
        const res = removeJsonMcpServer(current);
        if (res.changed) {
          ops.push({ type: "writeWithBackup", path: mcpPath, content: JSON.stringify(res.data, null, 2) + "\n" });
          actions.push({ target, kind: "mcp", path: mcpPath, removed: true, dryRun });
        }
      }
    } else if (target === "gemini") {
      const settingsPath = path.join(resolveBaseDir("gemini", scope, options), "settings.json");
      if (fs.existsSync(settingsPath)) {
        let current = readJsonSafe(settingsPath);
        const hookRes = removeGeminiHook(current);
        current = hookRes.settings;
        const mcpRes = removeJsonMcpServer(current);
        if (hookRes.changed || mcpRes.changed) {
          ops.push({ type: "writeWithBackup", path: settingsPath, content: JSON.stringify(mcpRes.data, null, 2) + "\n" });
          actions.push({
            target,
            kind: hookRes.changed && mcpRes.changed ? "hook+mcp" : hookRes.changed ? "hook" : "mcp",
            path: settingsPath,
            removed: true,
            dryRun,
          });
        }
      }
    } else if (target === "codex") {
      const tomlPath = path.join(resolveBaseDir("codex", scope, options), "config.toml");
      if (fs.existsSync(tomlPath)) {
        const existing = fs.readFileSync(tomlPath, "utf8");
        const res = removeCodexTomlMcp(existing);
        if (res.changed) {
          ops.push({ type: "writeWithBackup", path: tomlPath, content: res.content });
          actions.push({ target, kind: "mcp", path: tomlPath, removed: true, dryRun });
        }
      }
    }
  }

  // Phase 2: Apply mutations only after every file parsed cleanly.
  if (!dryRun) {
    for (const op of ops) {
      if (op.type === "restoreSkill") {
        const original = fs.readFileSync(op.backupPath, "utf8");
        atomicWriteFile(op.path, original);
        fs.unlinkSync(op.backupPath);
      } else if (op.type === "unlinkSkill") {
        fs.unlinkSync(op.path);
        const dir = path.dirname(op.path);
        try {
          if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
        } catch {
          // Ignore non-empty dir.
        }
      } else if (op.type === "writeWithBackup") {
        atomicWriteWithBackup(op.path, op.content);
      }
    }
  }

  return { scope, targets, dryRun, actions };
}

export function inspectInstallStatus(options = {}) {
  const scope = options.scope === "project" ? "project" : "user";
  const status = {};
  for (const target of VALID_TARGETS) {
    const skillPaths = resolveSkillTargets(target, scope, options);
    const skillInstalled = skillPaths.some((p) => {
      if (!fs.existsSync(p)) return false;
      try {
        return isManagedSkillContent(fs.readFileSync(p, "utf8"));
      } catch {
        return false;
      }
    });
    let hookInstalled = false;
    let mcpInstalled = false;

    if (target === "claude") {
      const settingsPath = path.join(resolveBaseDir("claude", scope, options), "settings.json");
      if (fs.existsSync(settingsPath)) {
        try {
          const s = readJsonSafe(settingsPath);
          hookInstalled = Boolean(
            s.hooks?.PreToolUse?.some((e) => Array.isArray(e?.hooks) && e.hooks.some((h) => isManagedHookItem(h))),
          );
        } catch {}
      }
      const mcpPath =
        scope === "project"
          ? path.join(options.cwd || process.cwd(), ".mcp.json")
          : path.join(options.homeDir || os.homedir(), ".claude.json");
      if (fs.existsSync(mcpPath)) {
        try {
          const m = readJsonSafe(mcpPath);
          mcpInstalled = Boolean(m.mcpServers?.["subagent-router"]);
        } catch {}
      }
    } else if (target === "gemini") {
      const settingsPath = path.join(resolveBaseDir("gemini", scope, options), "settings.json");
      if (fs.existsSync(settingsPath)) {
        try {
          const s = readJsonSafe(settingsPath);
          hookInstalled = Boolean(
            s.hooks?.BeforeTool?.some((e) => Array.isArray(e?.hooks) && e.hooks.some((h) => isManagedHookItem(h))),
          );
          mcpInstalled = Boolean(s.mcpServers?.["subagent-router"]);
        } catch {}
      }
    } else if (target === "codex") {
      const tomlPath = path.join(resolveBaseDir("codex", scope, options), "config.toml");
      if (fs.existsSync(tomlPath)) {
        const text = fs.readFileSync(tomlPath, "utf8");
        mcpInstalled = hasCodexMcpServerConfig(text, "subagent_router");
      }
    }

    status[target] = {
      skillInstalled,
      hookInstalled,
      mcpInstalled,
    };
  }
  return status;
}
