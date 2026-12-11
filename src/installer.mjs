import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, "..");
const SKILL_SOURCE = path.join(PACKAGE_ROOT, "skills", "subagent-router", "SKILL.md");

const BACKUP_SUFFIX = ".bak-subagent-router";
const HOOK_MARKER = "subagent-router";
const TOML_SECTION_START = "# >>> subagent-router mcp >>>";
const TOML_SECTION_END = "# <<< subagent-router mcp <<<";

function atomicWriteWithBackup(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const existed = fs.existsSync(targetPath);
  const backupPath = `${targetPath}${BACKUP_SUFFIX}`;
  if (existed && !fs.existsSync(backupPath)) {
    fs.copyFileSync(targetPath, backupPath);
  }
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
  return { existed, backupPath: existed ? backupPath : null };
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").trim();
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

  const filtered = out.hooks.PreToolUse.filter((entry) => {
    const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
    return !hooks.some((h) => typeof h?.command === "string" && h.command.includes(HOOK_MARKER));
  });

  filtered.push({
    matcher: "Agent|Task",
    hooks: [
      {
        type: "command",
        command: hookCommand,
        timeout: 10,
      },
    ],
  });
  out.hooks.PreToolUse = filtered;
  return out;
}

function removeClaudeHook(settings) {
  const out = structuredClone(settings);
  if (!out.hooks || !Array.isArray(out.hooks.PreToolUse)) return { changed: false, settings: out };
  const before = out.hooks.PreToolUse.length;
  out.hooks.PreToolUse = out.hooks.PreToolUse.filter((entry) => {
    const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
    return !hooks.some((h) => typeof h?.command === "string" && h.command.includes(HOOK_MARKER));
  });
  return { changed: out.hooks.PreToolUse.length !== before, settings: out };
}

function upsertGeminiHook(settings, hookCommand) {
  const out = structuredClone(settings);
  if (!out.hooks || typeof out.hooks !== "object") out.hooks = {};
  if (!Array.isArray(out.hooks.BeforeTool)) out.hooks.BeforeTool = [];

  const filtered = out.hooks.BeforeTool.filter((entry) => {
    const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
    return !hooks.some((h) => typeof h?.command === "string" && h.command.includes(HOOK_MARKER));
  });

  filtered.push({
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
  out.hooks.BeforeTool = filtered;
  return out;
}

function removeGeminiHook(settings) {
  const out = structuredClone(settings);
  if (!out.hooks || !Array.isArray(out.hooks.BeforeTool)) return { changed: false, settings: out };
  const before = out.hooks.BeforeTool.length;
  out.hooks.BeforeTool = out.hooks.BeforeTool.filter((entry) => {
    const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
    return !hooks.some((h) => typeof h?.command === "string" && h.command.includes(HOOK_MARKER));
  });
  return { changed: out.hooks.BeforeTool.length !== before, settings: out };
}

function upsertJsonMcpServer(obj) {
  const out = structuredClone(obj);
  if (!out.mcpServers || typeof out.mcpServers !== "object" || Array.isArray(out.mcpServers)) {
    out.mcpServers = {};
  }
  out.mcpServers["subagent-router"] = {
    command: "npx",
    args: ["-y", "@malsa-dev/subagent-router", "mcp"],
  };
  return out;
}

function removeJsonMcpServer(obj) {
  const out = structuredClone(obj);
  if (!out.mcpServers || typeof out.mcpServers !== "object" || !("subagent-router" in out.mcpServers)) {
    return { changed: false, data: out };
  }
  delete out.mcpServers["subagent-router"];
  return { changed: true, data: out };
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

function upsertCodexTomlMcp(existingToml) {
  const block = buildCodexTomlMcpBlock();
  const markerRe = new RegExp(
    `${TOML_SECTION_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${TOML_SECTION_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    "m",
  );
  if (markerRe.test(existingToml)) {
    return existingToml.replace(markerRe, block);
  }
  if (/^\s*\[mcp_servers\.subagent_router\]\s*$/m.test(existingToml)) {
    return existingToml;
  }
  const sep = existingToml.trim().length === 0 ? "" : existingToml.endsWith("\n") ? "\n" : "\n\n";
  return `${existingToml}${sep}${block}\n`;
}

function removeCodexTomlMcp(existingToml) {
  const markerRe = new RegExp(
    `\\n?${TOML_SECTION_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${TOML_SECTION_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n?`,
    "m",
  );
  if (!markerRe.test(existingToml)) {
    return { changed: false, content: existingToml };
  }
  const cleaned = existingToml.replace(markerRe, "\n").replace(/\n{3,}/g, "\n\n").trimStart();
  return { changed: true, content: cleaned };
}

export function installTargets(options = {}) {
  const targets =
    options.targets && options.targets.length > 0
      ? options.targets
      : ["claude", "codex", "gemini"];
  const scope = options.scope === "project" ? "project" : "user";
  const withHook = Boolean(options.withHook);
  const withMcp = Boolean(options.withMcp);
  const hookMode = options.hookMode || "enforce";
  const dryRun = Boolean(options.dryRun);

  if (!fs.existsSync(SKILL_SOURCE)) {
    throw new Error(`Bundled skill template missing: ${SKILL_SOURCE}`);
  }
  const skillContent = fs.readFileSync(SKILL_SOURCE, "utf8");
  const actions = [];

  for (const target of targets) {
    // 1. Install SKILL.md
    for (const dest of resolveSkillTargets(target, scope, options)) {
      if (!dryRun) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, skillContent, "utf8");
      }
      actions.push({ target, kind: "skill", path: dest, dryRun });
    }

    // 2. Optional Hook
    if (withHook && (target === "claude" || target === "gemini")) {
      const settingsPath = path.join(resolveBaseDir(target, scope, options), "settings.json");
      const current = readJsonSafe(settingsPath);
      const hookCmd = buildHookCommand(target, hookMode);
      const updated =
        target === "claude"
          ? upsertClaudeHook(current, hookCmd)
          : upsertGeminiHook(current, hookCmd);
      if (!dryRun) {
        atomicWriteWithBackup(settingsPath, JSON.stringify(updated, null, 2) + "\n");
      }
      actions.push({ target, kind: "hook", path: settingsPath, hookMode, dryRun });
    }

    // 3. Optional MCP registration
    if (withMcp) {
      if (target === "claude") {
        const mcpPath =
          scope === "project"
            ? path.join(options.cwd || process.cwd(), ".mcp.json")
            : path.join(options.homeDir || os.homedir(), ".claude.json");
        const current = readJsonSafe(mcpPath);
        const updated = upsertJsonMcpServer(current);
        if (!dryRun) {
          atomicWriteWithBackup(mcpPath, JSON.stringify(updated, null, 2) + "\n");
        }
        actions.push({ target, kind: "mcp", path: mcpPath, dryRun });
      } else if (target === "gemini") {
        const settingsPath = path.join(resolveBaseDir("gemini", scope, options), "settings.json");
        const current = readJsonSafe(settingsPath);
        const updated = upsertJsonMcpServer(current);
        if (!dryRun) {
          atomicWriteWithBackup(settingsPath, JSON.stringify(updated, null, 2) + "\n");
        }
        actions.push({ target, kind: "mcp", path: settingsPath, dryRun });
      } else if (target === "codex") {
        const tomlPath = path.join(resolveBaseDir("codex", scope, options), "config.toml");
        const existing = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, "utf8") : "";
        const updated = upsertCodexTomlMcp(existing);
        if (!dryRun) {
          atomicWriteWithBackup(tomlPath, updated);
        }
        actions.push({ target, kind: "mcp", path: tomlPath, dryRun });
      }
    }
  }

  return { scope, targets, withHook, withMcp, dryRun, actions };
}

export function uninstallTargets(options = {}) {
  const targets =
    options.targets && options.targets.length > 0
      ? options.targets
      : ["claude", "codex", "gemini"];
  const scope = options.scope === "project" ? "project" : "user";
  const dryRun = Boolean(options.dryRun);
  const actions = [];

  for (const target of targets) {
    for (const dest of resolveSkillTargets(target, scope, options)) {
      if (fs.existsSync(dest)) {
        if (!dryRun) {
          fs.unlinkSync(dest);
          const dir = path.dirname(dest);
          try {
            if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
          } catch {
            // Ignore non-empty dir.
          }
        }
        actions.push({ target, kind: "skill", path: dest, removed: true, dryRun });
      }
    }

    if (target === "claude") {
      const settingsPath = path.join(resolveBaseDir("claude", scope, options), "settings.json");
      if (fs.existsSync(settingsPath)) {
        const current = readJsonSafe(settingsPath);
        const res = removeClaudeHook(current);
        if (res.changed) {
          if (!dryRun) atomicWriteWithBackup(settingsPath, JSON.stringify(res.settings, null, 2) + "\n");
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
          if (!dryRun) atomicWriteWithBackup(mcpPath, JSON.stringify(res.data, null, 2) + "\n");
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
          if (!dryRun) atomicWriteWithBackup(settingsPath, JSON.stringify(mcpRes.data, null, 2) + "\n");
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
          if (!dryRun) atomicWriteWithBackup(tomlPath, res.content);
          actions.push({ target, kind: "mcp", path: tomlPath, removed: true, dryRun });
        }
      }
    }
  }

  return { scope, targets, dryRun, actions };
}

export function inspectInstallStatus(options = {}) {
  const scope = options.scope === "project" ? "project" : "user";
  const status = {};
  for (const target of ["claude", "codex", "gemini"]) {
    const skillPaths = resolveSkillTargets(target, scope, options);
    const skillInstalled = skillPaths.some((p) => fs.existsSync(p));
    let hookInstalled = false;
    let mcpInstalled = false;

    if (target === "claude") {
      const settingsPath = path.join(resolveBaseDir("claude", scope, options), "settings.json");
      if (fs.existsSync(settingsPath)) {
        try {
          const s = readJsonSafe(settingsPath);
          hookInstalled = Boolean(
            s.hooks?.PreToolUse?.some((e) => e?.hooks?.some((h) => String(h?.command || "").includes(HOOK_MARKER))),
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
            s.hooks?.BeforeTool?.some((e) => e?.hooks?.some((h) => String(h?.command || "").includes(HOOK_MARKER))),
          );
          mcpInstalled = Boolean(s.mcpServers?.["subagent-router"]);
        } catch {}
      }
    } else if (target === "codex") {
      const tomlPath = path.join(resolveBaseDir("codex", scope, options), "config.toml");
      if (fs.existsSync(tomlPath)) {
        const text = fs.readFileSync(tomlPath, "utf8");
        mcpInstalled = text.includes("[mcp_servers.subagent_router]");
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
