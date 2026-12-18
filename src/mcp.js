// src/mcp.js —— MCP stdio 服务 + Streamable HTTP（POST /mcp 无状态 JSON 响应）
// JSON-RPC 2.0：initialize / notifications/initialized / ping / tools/list / tools/call
// stdout 只输出协议 JSON；日志与报错走 stderr。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { docdexHome } from "./paths.js";
import { listLibraries, resolveLibrary } from "./libraries.js";
import { buildIndex, readIndexWithSize } from "./indexer.js";
import { searchDocs } from "./search.js";
import { extractText, decodeTextBuffer } from "./extract.js";

const PKG = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
export const SERVER_INFO = { name: "docdex", version: PKG.version };
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

/** 加载全部资料库（含索引；索引缺失的库 index 为 null） */
export function loadLibraries(home = docdexHome()) {
  return listLibraries(home).map((entry) => {
    const loaded = readIndexWithSize(home, entry.name);
    return { name: entry.name, entry, index: loaded ? loaded.index : null, indexSize: loaded ? loaded.size : 0 };
  });
}

// ---------------- 工具注册表 ----------------
export const TOOLS = [
  {
    name: "search_docs",
    description:
      "在已注册的资料库中全文检索文档，返回带出处的片段（library、path、title、heading、行号范围、分数、snippet）。" +
      "回答时请引用 文件路径 第X行（依据 lineStart-lineEnd）。参数：query（必填，关键词，支持双引号短语）；" +
      "library（可选，限定资料库名）；limit（可选，默认 8，最大 20）；path_prefix（可选，路径前缀过滤）。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词，多个词用空格分隔；双引号内为精确短语" },
        library: { type: "string", description: "资料库名称（docdex list 可查看）" },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "返回条数，默认 8，最大 20" },
        path_prefix: { type: "string", description: "只检索路径包含该前缀的文件" },
      },
      required: ["query"],
    },
  },
  {
    name: "read_doc",
    description:
      "按行读取文档原文（带行号，格式「行号| 原文」）。回答时请引用 文件路径 第X行。" +
      "参数：path（必填，索引中的文件路径）；library（可选，多个库匹配同一路径时需指定）；" +
      "start_line / end_line（可选，默认从第 1 行起最多 200 行；单次上限 400 行 / 24000 字符，超出截断）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "文档路径（search_docs 结果中的 path）" },
        library: { type: "string", description: "资料库名称" },
        start_line: { type: "integer", minimum: 1, description: "起始行号，默认 1" },
        end_line: { type: "integer", minimum: 1, description: "结束行号，默认最多 200 行" },
      },
      required: ["path"],
    },
  },
  {
    name: "outline_doc",
    description:
      "返回文档大纲：Markdown 为标题树（含行号）；其他文件为段落 / 前若干行首句大纲。" +
      "参数：path（必填）；library（可选）。回答时请引用 文件路径 第X行。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "文档路径" },
        library: { type: "string", description: "资料库名称" },
      },
      required: ["path"],
    },
  },
  {
    name: "list_docs",
    description:
      "列出已索引的文件（library、path、title、chars、mtime）。参数：library（可选）；" +
      "path_prefix（可选）；limit（可选，默认 50，最大 200）。",
    inputSchema: {
      type: "object",
      properties: {
        library: { type: "string", description: "资料库名称" },
        path_prefix: { type: "string", description: "路径前缀过滤" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "返回条数，默认 50，最大 200" },
      },
    },
  },
  {
    name: "library_stats",
    description:
      "各资料库统计：路径、文件数、chunk 数、索引大小（字节）、构建时间、skipped 摘要。无参数。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "reindex",
    description:
      "增量重建索引：{added, updated, removed, unchanged}。参数：library（可选，省略时重建全部）；" +
      "force（可选，true 时强制全量重建）。",
    inputSchema: {
      type: "object",
      properties: {
        library: { type: "string", description: "资料库名称，省略时全部" },
        force: { type: "boolean", description: "强制重建" },
      },
    },
  },
];

// ---------------- 参数校验（手写） ----------------
function badParams(message) {
  return { content: [{ type: "text", text: `参数错误：${message}` }], isError: true };
}
function isNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}
function isPositiveInt(v) {
  return Number.isInteger(v) && v > 0;
}

/** 在所有库中按 path 定位文件；返回 [{lib, rel}]（Windows 下大小写不敏感） */
function locatePath(libraries, reqPath, libraryFilter) {
  const wanted = String(reqPath).replace(/\\/g, "/");
  const hits = [];
  // Windows 文件系统不区分大小写；其他平台保持严格匹配
  const ci = process.platform === "win32";
  const eq = ci ? (a, b) => a.toLowerCase() === b.toLowerCase() : (a, b) => a === b;
  for (const lib of libraries) {
    if (libraryFilter && lib.name !== libraryFilter) continue;
    if (!lib.index) continue;
    for (const rel of Object.keys(lib.index.files)) {
      const full = (lib.index.root ? lib.index.root.replace(/\\/g, "/") : "") + "/" + rel;
      if (eq(full, wanted) || eq(rel, wanted)) hits.push({ lib, rel });
    }
  }
  return hits;
}

function isErrorResult(obj) {
  return obj && obj.isError === true;
}
function toolResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

// ---------------- 工具实现 ----------------
function callSearchDocs(libraries, args) {
  if (!isNonEmptyString(args.query)) return badParams("query 必须是非空字符串");
  if (args.library !== undefined && !isNonEmptyString(args.library)) return badParams("library 必须是非空字符串");
  if (args.library && !libraries.some((l) => l.name === args.library)) {
    return badParams(`没有名为 ${args.library} 的资料库（现有：${libraries.map((l) => l.name).join("、") || "无"}）`);
  }
  let limit = 8;
  if (args.limit !== undefined) {
    if (!isPositiveInt(args.limit)) return badParams("limit 必须是正整数");
    limit = Math.min(args.limit, 20);
  }
  if (args.path_prefix !== undefined && typeof args.path_prefix !== "string") return badParams("path_prefix 必须是字符串");
  const searchLibs = libraries.filter((l) => !args.library || l.name === args.library);
  const results = searchDocs(
    searchLibs.map((l) => ({ name: l.name, index: l.index })),
    { query: args.query, library: args.library, limit, pathPrefix: args.path_prefix }
  );
  if (!results.length) return toolResult("没有找到匹配的文档。换个关键词，或用 list_docs 查看已索引文件。");
  const lines = results.map((r, i) =>
    `${i + 1}. [${r.library}] ${r.path} · ${r.title} · L${r.lineStart}-L${r.lineEnd} · ${r.score.toFixed(2)}\n   > ${r.snippet}`
  );
  return toolResult(lines.join("\n") + "\n\n提示：可用 read_doc 读取原文（回答时请引用 文件路径 第X行）。");
}

const READ_MAX_LINES = 400;
const READ_MAX_CHARS = 24000;

function callReadDoc(libraries, args) {
  if (!isNonEmptyString(args.path)) return badParams("path 必须是非空字符串");
  if (args.library !== undefined && !isNonEmptyString(args.library)) return badParams("library 必须是非空字符串");
  if (args.start_line !== undefined && (!isPositiveInt(args.start_line))) return badParams("start_line 必须是正整数");
  if (args.end_line !== undefined && (!isPositiveInt(args.end_line))) return badParams("end_line 必须是正整数");
  const hits = locatePath(libraries, args.path, args.library);
  if (!hits.length) return toolResult(`找不到文档：${args.path}（可用 list_docs 查看已索引文件）`, true);
  if (hits.length > 1) {
    return toolResult(
      `路径 ${args.path} 在多个资料库中存在（${hits.map((h) => h.lib.name).join("、")}），请指定 library 参数。`,
      true
    );
  }
  const { lib, rel } = hits[0];
  const fileEntry = lib.index.files[rel];
  if (!fileEntry) return toolResult(`找不到文档：${args.path}`, true);
  const abs = path.join(lib.index.root, ...rel.split("/"));
  let text;
  try {
    // 行号基准 = 抽取文本（与 search_docs 一致）：docx/html 走抽取层，md/txt 走编码探测
    text = extractText(rel, fs.readFileSync(abs));
  } catch {
    return toolResult(`无法读取文件：${abs}`, true);
  }
  const lines = text.split("\n");
  const start = Math.max(1, args.start_line ?? 1);
  let end = args.end_line ?? Math.min(lines.length, start + 199);
  if (end > lines.length) end = lines.length;
  const truncation = [];
  // 显式 end_line 同样受单次 400 行上限约束（超出截断并提示）
  if (end - start + 1 > READ_MAX_LINES) {
    end = Math.min(lines.length, start + READ_MAX_LINES - 1);
    truncation.push(`单次上限 ${READ_MAX_LINES} 行，超出截断`);
  }
  if (end - start + 1 > 200 && args.end_line === undefined) truncation.push("默认最多读取 200 行");
  if (end < lines.length) truncation.push(`文档共 ${lines.length} 行，本次只显示到第 ${end} 行`);
  // 字符上限：逐行累计
  const out = [];
  let chars = 0;
  let cutAt = -1;
  for (let i = start - 1; i < end && cutAt === -1; i++) {
    const line = `${i + 1}| ${lines[i]}`;
    if (chars + line.length > READ_MAX_CHARS) { cutAt = i; break; }
    out.push(line);
    chars += line.length + 1;
  }
  if (cutAt !== -1) {
    out.push(`… 已达到单次 24000 字符上限，剩余内容请用 start_line=${cutAt + 1} 继续读取。`);
    truncation.push("已达到单次 24000 字符上限");
  }
  let head = "";
  if (start > 1) head = `（从第 ${start} 行开始）\n`;
  let body = out.join("\n");
  if (start > 1 || end < lines.length) body = `${head}${body}`;
  if (truncation.length) body += `\n提示：${truncation.join("；")}。可用 start_line / end_line 分段读取。`;
  return toolResult(body);
}

function callOutlineDoc(libraries, args) {
  if (!isNonEmptyString(args.path)) return badParams("path 必须是非空字符串");
  if (args.library !== undefined && !isNonEmptyString(args.library)) return badParams("library 必须是非空字符串");
  const hits = locatePath(libraries, args.path, args.library);
  if (!hits.length) return toolResult(`找不到文档：${args.path}`, true);
  if (hits.length > 1) {
    return toolResult(`路径 ${args.path} 在多个资料库中存在（${hits.map((h) => h.lib.name).join("、")}），请指定 library 参数。`, true);
  }
  const { lib, rel } = hits[0];
  const fileEntry = lib.index.files[rel];
  if (!fileEntry) return toolResult(`找不到文档：${args.path}`, true);
  const isMd = /\.(md|markdown)$/i.test(rel);
  const linesOut = [];
  if (isMd) {
    const abs = path.join(lib.index.root, ...rel.split("/"));
    let text = "";
    try {
      // 行号基准 = 抽取文本（编码探测与索引一致）
      text = decodeTextBuffer(fs.readFileSync(abs)).text;
    } catch { /* 退回用索引文本 */ }
    const src = text || (fileEntry.chunks || []).map((c) => c.text).join("\n");
    src.split("\n").forEach((line, idx) => {
      const hm = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
      if (hm) linesOut.push(`${hm[1]} ${hm[2]}（第 ${idx + 1} 行）`);
    });
    if (!linesOut.length) linesOut.push("（没有标题）");
  } else {
    // 段落 / 前若干行首句大纲
    const chunks = (fileEntry.chunks || []).slice(0, 30);
    for (const c of chunks) {
      const firstLine = String(c.text).split("\n")[0].trim();
      if (!firstLine) continue;
      const sentence = firstLine.length > 40 ? firstLine.slice(0, 40) + "…" : firstLine;
      linesOut.push(`${sentence}（L${c.lineStart}）`);
    }
    if (!linesOut.length) linesOut.push("（没有内容）");
  }
  return toolResult(`${rel}\n` + linesOut.join("\n"));
}

function callListDocs(libraries, args) {
  if (args.library !== undefined && !isNonEmptyString(args.library)) return badParams("library 必须是非空字符串");
  if (args.library && !libraries.some((l) => l.name === args.library)) {
    return badParams(`没有名为 ${args.library} 的资料库`);
  }
  if (args.path_prefix !== undefined && typeof args.path_prefix !== "string") return badParams("path_prefix 必须是字符串");
  let limit = 50;
  if (args.limit !== undefined) {
    if (!isPositiveInt(args.limit)) return badParams("limit 必须是正整数");
    limit = Math.min(args.limit, 200);
  }
  const searchLibs = libraries.filter((l) => !args.library || l.name === args.library);
  const rows = [];
  for (const lib of searchLibs) {
    if (!lib.index) continue;
    rows.push(`「${lib.name}」 ${lib.entry.path}`);
    const rels = Object.keys(lib.index.files)
      .filter((rel) => !args.path_prefix || rel.toLowerCase().includes(String(args.path_prefix).toLowerCase()))
      .sort();
    for (const rel of rels.slice(0, limit)) {
      const f = lib.index.files[rel];
      rows.push(`  ${rel} · ${f.title} · ${f.chars} 字符 · ${new Date(f.mtimeMs).toISOString()}`);
    }
  }
  if (rows.length <= 1) return toolResult("没有已索引的文件（先运行 docdex index 建索引）。");
  return toolResult(rows.join("\n"));
}

function callLibraryStats(libraries) {
  if (!libraries.length) return toolResult("还没有注册任何资料库（先用 docdex add <文件夹> 注册）。");
  const rows = [];
  for (const lib of libraries) {
    if (!lib.index) {
      rows.push(`「${lib.name}」 ${lib.entry.path}\n  索引不存在（运行 docdex index ${lib.name}）`);
      continue;
    }
    let chunks = 0;
    for (const rel of Object.keys(lib.index.files)) chunks += (lib.index.files[rel].chunks || []).length;
    const skipped = lib.index.skipped || {};
    const gbkCount = skipped.gbk || 0;
    delete skipped.gbk; // gbk 是"按 GBK 解码收录"计数，不属于跳过
    const skipParts = Object.entries(skipped).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`);
    rows.push(
      `「${lib.name}」 ${lib.entry.path}\n` +
      `  文件 ${Object.keys(lib.index.files).length} · chunk ${chunks} · 索引 ${lib.indexSize} 字节\n` +
      `  构建时间 ${lib.index.builtAt}\n` +
      `  跳过 ${skipParts.length ? skipParts.join("，") : "无"}` +
      (gbkCount ? `\n  GBK 解码收录 ${gbkCount} 个文件（UTF-8 校验失败后按 GBK 兜底解码）` : "")
    );
  }
  return toolResult(rows.join("\n"));
}

function callReindex(libraries, args, home) {
  if (args.library !== undefined && !isNonEmptyString(args.library)) return badParams("library 必须是非空字符串");
  const names = args.library ? [args.library] : libraries.map((l) => l.name);
  if (args.library && !libraries.some((l) => l.name === args.library)) return badParams(`没有名为 ${args.library} 的资料库`);
  const totals = { added: 0, updated: 0, removed: 0, unchanged: 0 };
  const perLib = [];
  for (const name of names) {
    const lib = libraries.find((l) => l.name === name);
    if (!lib) continue;
    const result = buildIndex(home, name, lib.entry.path, { force: Boolean(args.force) });
    totals.added += result.added;
    totals.updated += result.updated;
    totals.removed += result.removed;
    totals.unchanged += result.unchanged;
    perLib.push(`${name}：+${result.added} ~${result.updated} -${result.removed} =${result.unchanged}`);
  }
  return toolResult(JSON.stringify({ ...totals, libraries: perLib }, null, 2));
}

export function callTool(name, args, home = docdexHome()) {
  const libraries = loadLibraries(home);
  switch (name) {
    case "search_docs": return callSearchDocs(libraries, args || {});
    case "read_doc": return callReadDoc(libraries, args || {});
    case "outline_doc": return callOutlineDoc(libraries, args || {});
    case "list_docs": return callListDocs(libraries, args || {});
    case "library_stats": return callLibraryStats(libraries);
    case "reindex": return callReindex(libraries, args || {}, home);
    default: return toolResult(`未知工具：${name}`, true);
  }
}

// ---------------- JSON-RPC 处理 ----------------
export function handleMessage(message, home = docdexHome()) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return { jsonrpc: "2.0", error: { code: -32700, message: "解析失败：请求必须是 JSON-RPC 2.0 对象" } };
  }
  const { id, method, params } = message;
  const isNotification = id === undefined;
  switch (method) {
    case "initialize": {
      const protocolVersion =
        typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
        id,
      };
    }
    case "notifications/initialized":
      return null;
    case "ping":
      return { jsonrpc: "2.0", result: {}, id };
    case "tools/list":
      return { jsonrpc: "2.0", result: { tools: TOOLS }, id };
    case "tools/call": {
      if (params === null || typeof params !== "object" || typeof params.name !== "string") {
        return { jsonrpc: "2.0", error: { code: -32602, message: "参数错误：tools/call 需要 name 与 arguments" }, id };
      }
      const result = callTool(params.name, params.arguments, home);
      return { jsonrpc: "2.0", result, id };
    }
    default:
      return isNotification
        ? null
        : { jsonrpc: "2.0", error: { code: -32601, message: `未知方法：${method}` }, id };
  }
}

// ---------------- stdio 传输 ----------------
export function startStdioServer(home = docdexHome()) {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "解析失败：不是合法 JSON" } })}\n`);
      return;
    }
    const response = handleMessage(message, home);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  });
  rl.on("close", () => process.exit(0));
}

// ---------------- HTTP 传输 ----------------
export function startHttpServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const port = Number(options.port) || 4318;
  const home = options.home || docdexHome();
  const server = http.createServer((req, res) => {
    // Origin 校验（MCP 规范 MUST 项，防 DNS rebinding）：无 Origin 放行；
    // 有 Origin 时仅允许 localhost / 127.0.0.1 来源，其余 403
    const origin = req.headers.origin;
    if (origin) {
      let allowed = false;
      try {
        const host = new URL(origin).hostname;
        allowed = host === "localhost" || host === "127.0.0.1";
      } catch { /* 非法 Origin 一律拒绝 */ }
      if (!allowed) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Origin 不被允许：仅允许 localhost / 127.0.0.1 来源" }));
        return;
      }
    }
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(405, { "content-type": "application/json", allow: "POST" });
      res.end(JSON.stringify({ error: "method not allowed：仅支持 POST /mcp" }));
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 10 * 1024 * 1024) { res.writeHead(413); res.end(); req.destroy(); }
    });
    req.on("end", () => {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "解析失败：请求体不是合法 JSON" } }));
        return;
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      const responses = messages.map((m) => handleMessage(m, home)).filter(Boolean);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(responses.length === 1 ? responses[0] : responses));
    });
    req.on("error", () => { try { res.writeHead(400); res.end(); } catch { /* noop */ } });
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => resolve(server));
  });
}
