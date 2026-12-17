// src/install.js —— 多客户端 MCP 配置一键写入 / 卸载（零第三方依赖）
// JSON 目标统一写入 mcpServers.docdex = { command, args }；codex 为托管 TOML 块。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN_PATH = fileURLToPath(new URL("../bin/docdex.js", import.meta.url));
export const MCP_SERVER_NAME = "docdex";

const CODEX_BEGIN = "# >>> docdex (managed by `docdex install`) >>>";
const CODEX_END = "# <<< docdex <<<";

export const TARGETS = [
  { id: "qoder-cn", label: "Qoder CN", file: ".qoder-cn/mcp.json", topLevel: false },
  { id: "workbuddy", label: "WorkBuddy", file: ".workbuddy/mcp.json", topLevel: false },
  { id: "codebuddy", label: "CodeBuddy", file: ".codebuddy/mcp.json", topLevel: false },
  { id: "cursor", label: "Cursor", file: ".cursor/mcp.json", topLevel: false },
  { id: "claude-code", label: "Claude Code", file: ".claude.json", topLevel: true },
  { id: "codex", label: "Codex", file: ".codex/config.toml", format: "toml" },
];

export function mcpServerEntry() {
  return {
    command: process.execPath,
    args: [BIN_PATH, "mcp"],
  };
}

/** 目标文件绝对路径（基于 home） */
export function targetPath(home, target) {
  return path.join(home, target.file);
}

function readJsonIfValid(filePath) {
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(filePath, "utf8")) };
  } catch {
    return { ok: false };
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

/** 在 JSON 对象中合并/移除 mcpServers.docdex（幂等，保留其他 server 项） */
function mergeMcpServers(obj, entry, mode) {
  const servers = obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
    ? obj.mcpServers
    : {};
  if (mode === "remove") {
    delete servers[MCP_SERVER_NAME];
  } else {
    servers[MCP_SERVER_NAME] = entry;
  }
  obj.mcpServers = servers;
}

/** codex config.toml 托管块替换 / 删除 */
function replaceCodexBlock(text, entry, mode) {
  const block = mode === "remove"
    ? ""
    : `${CODEX_BEGIN}\n[mcp_servers.docdex]\ncommand = ${tomlString(entry.command)}\nargs = [${entry.args.map(tomlString).join(", ")}]\n${CODEX_END}\n`;
  const re = new RegExp(`${escapeRegex(CODEX_BEGIN)}[\\s\\S]*?${escapeRegex(CODEX_END)}\\n?`, "g");
  if (re.test(text)) return text.replace(re, block);
  return text.trimEnd() + "\n\n" + block;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tomlString(s) {
  return JSON.stringify(String(s));
}

/**
 * 对单个目标执行动作。
 * @returns {{ target, action: "written"|"removed"|"skipped", reason? }}
 */
export function applyTarget(home, targetId, mode, options = {}) {
  const target = TARGETS.find((x) => x.id === targetId);
  if (!target) return { target: targetId, action: "skipped", reason: `未知目标：${targetId}` };
  const filePath = targetPath(home, target);
  if (!fs.existsSync(path.dirname(filePath))) {
    return { target: targetId, action: "skipped", reason: `父目录不存在：${path.dirname(filePath)}` };
  }
  const entry = mcpServerEntry();

  if (target.format === "toml") {
    let text = "";
    let existed = false;
    if (fs.existsSync(filePath)) {
      text = fs.readFileSync(filePath, "utf8");
      existed = true;
      if (!text.endsWith("\n")) text += "\n";
    }
    const next = replaceCodexBlock(text, entry, mode);
    if (options.dryRun || options.print) {
      return { target: targetId, action: mode === "remove" ? "removed" : "written", dryRun: true, file: filePath, content: next };
    }
    if (existed && !fs.existsSync(`${filePath}.docdex.bak`)) {
      fs.copyFileSync(filePath, `${filePath}.docdex.bak`);
    }
    fs.writeFileSync(filePath, next, "utf8");
    return { target: targetId, action: mode === "remove" ? "removed" : "written", file: filePath };
  }

  // JSON 目标
  let obj = {};
  if (fs.existsSync(filePath)) {
    const parsed = readJsonIfValid(filePath);
    if (!parsed.ok) {
      return { target: targetId, action: "skipped", reason: `JSON 非法或不可读：${filePath}（不修改原文件）` };
    }
    obj = parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data) ? parsed.data : {};
  }
  const before = JSON.stringify(obj);
  mergeMcpServers(obj, entry, mode);
  if (JSON.stringify(obj) === before && mode === "install") {
    return { target: targetId, action: "unchanged", file: filePath };
  }
  if (options.dryRun || options.print) {
    return { target: targetId, action: mode === "remove" ? "removed" : "written", dryRun: true, file: filePath, content: JSON.stringify(obj, null, 2) };
  }
  // 首次修改前备份（已有备份不覆盖）
  if (fs.existsSync(filePath) && !fs.existsSync(`${filePath}.docdex.bak`)) {
    fs.copyFileSync(filePath, `${filePath}.docdex.bak`);
  }
  writeJsonAtomic(filePath, obj);
  return { target: targetId, action: mode === "remove" ? "removed" : "written", file: filePath };
}

/** 批量执行；返回结果列表 */
export function applyTargets(home, targetIds, mode, options = {}) {
  return targetIds.map((id) => applyTarget(home, id, mode, options));
}

export function resolveTargets(flags) {
  if (flags.all) return TARGETS.map((x) => x.id);
  if (flags.targets) {
    const ids = String(flags.targets).split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = ids.filter((id) => !TARGETS.some((x) => x.id === id));
    if (unknown.length) throw new Error(`未知客户端目标：${unknown.join("、")}（可选：${TARGETS.map((x) => x.id).join("、")}）`);
    return ids;
  }
  return [];
}
