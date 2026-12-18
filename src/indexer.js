// src/indexer.js —— 扫描、忽略规则、分块、增量索引、统计
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ensureHome, indexPath } from "./paths.js";
import { extractTextDetailed } from "./extract.js";

export const INDEXED_EXTS = new Set([".md", ".markdown", ".txt", ".html", ".htm", ".docx"]);
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_CHUNK_CHARS = 1200;

// 跳过目录（精确名）
const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", "coverage",
  ".venv", "venv", ".idea", ".vscode",
]);

// 隐私默认跳过（按文件名匹配，不区分大小写）
// 扩展名类：.pem/.key/.p12/.pfx；子串类：词边界匹配（前后须为非字母数字或串首尾），
// 避免 "awesome.md" 误伤 "aws" 这类假阳性；可用 DOCDEX_INCLUDE_SENSITIVE=1 显式覆盖。
const PRIVACY_EXTS = [".pem", ".key", ".p12", ".pfx"];
const PRIVACY_SUBSTRINGS = [
  "secret", "token", "password", "credential", "apikey", "api-key", "api_key",
  "access-key", "access_key", "private-key", "private_key",
  "id_rsa", "id_ed25519",
];

function isPrivacyFileName(name) {
  if (process.env.DOCDEX_INCLUDE_SENSITIVE === "1") return false; // 显式覆盖
  const lower = String(name || "").toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  const stem = lower.replace(/\.[^.]+$/, ""); // 去扩展名后匹配
  for (const ext of PRIVACY_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  for (const kw of PRIVACY_SUBSTRINGS) {
    // 词边界：前后不能是字母/数字（允许 s 后缀，如 secrets / credentials）
    const re = new RegExp(`(^|[^a-z0-9])${kw}s?([^a-z0-9]|$)`);
    if (re.test(stem)) return true;
  }
  return false;
}

/** 扫描资料库根目录，返回可索引文件（已解析）与跳过统计 */
export function scanLibrary(root) {
  const absRoot = path.resolve(root);
  const skipped = { privacy: 0, tooLarge: 0, binary: 0, unsupported: 0, parseError: 0, unreadable: 0, empty: 0 };
  const files = [];

  const walk = (absDir) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      skipped.unreadable += 1;
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue; // 跳过符号链接
      const abs = path.join(absDir, ent.name);
      // 隐私文件优先归类（即使以 . 开头也计入 privacy 统计）
      if (isPrivacyFileName(ent.name)) { skipped.privacy += 1; continue; }
      if (ent.name.startsWith(".")) continue; // 隐藏目录/文件
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(abs);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!INDEXED_EXTS.has(ext)) { skipped.unsupported += 1; continue; }
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch {
        skipped.unreadable += 1;
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) { skipped.tooLarge += 1; continue; }
      let buffer;
      try {
        buffer = fs.readFileSync(abs);
      } catch {
        skipped.unreadable += 1;
        continue;
      }
      // 二进制嗅探：仅对非 docx（docx 本身是 zip，含 NUL 正常）
      if (ext !== ".docx" && buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) {
        skipped.binary += 1;
        continue;
      }
      let extracted;
      try {
        extracted = extractTextDetailed(ent.name, buffer);
      } catch {
        skipped.parseError += 1; // 单个文件解析失败不中断整体索引
        continue;
      }
      if (extracted.encoding === "gbk") skipped.gbk = (skipped.gbk || 0) + 1; // 记录 GBK 解码收录数
      const text = extracted.text;
      if (!text.trim()) { skipped.empty += 1; continue; }
      const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
      const { title, chunks } = chunkFile(ent.name, text);
      files.push({
        rel: `${relFrom(absRoot, abs)}`,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        sha256,
        title,
        chars: text.length,
        chunks,
      });
    }
  };

  walk(absRoot);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, skipped };
}

function relFrom(root, abs) {
  const rel = path.relative(root, abs).split(path.sep).join("/");
  return rel || abs;
}

/**
 * 分块：Markdown 按标题与空行切段（chunk 约 ≤1200 字符，保留行号与标题路径）；
 * txt/docx/html 按段落聚合。
 * @returns {{ title: string, chunks: Array<{id, heading, lineStart, lineEnd, text}> }}
 */
export function chunkFile(filename, text) {
  const isMd = /\.(md|markdown)$/i.test(filename);
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  // 1) 切块（block）：标题行自成一块并更新标题栈；空行分段（块内只含非空行，行号真实）
  const blocks = [];
  const stack = [];
  let cur = null;
  let lineNo = 0;
  const headingPath = () => stack.map((h) => h.title).join(" > ");
  const flush = () => {
    if (cur && cur.lines.length) blocks.push(cur);
    cur = null;
  };
  for (const line of lines) {
    lineNo += 1;
    if (isMd) {
      const hm = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
      if (hm) {
        flush();
        const level = hm[1].length;
        while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
        stack.push({ level, title: hm[2] });
        cur = { lines: [line], lineStart: lineNo, lineEnd: lineNo, heading: headingPath() };
        continue;
      }
    }
    if (line.trim() === "") { flush(); continue; }
    if (!cur) cur = { lines: [], lineStart: lineNo, lineEnd: lineNo - 1, heading: headingPath() };
    cur.lines.push(line);
    cur.lineEnd = lineNo;
  }
  flush();

  // 2) 聚合 block 为 chunk（单个 chunk 约 ≤1200 字符；超长块按行硬切）
  const chunksRaw = [];
  let curChunk = null;
  const pushChunk = (heading, lineStart, lineEnd, text) => {
    chunksRaw.push({ id: chunksRaw.length, heading, lineStart, lineEnd, text });
  };
  for (const block of blocks) {
    const blockLines = block.lines;
    let i = 0;
    while (i < blockLines.length) {
      let j = i;
      let len = 0;
      while (j < blockLines.length && (curChunk ? curChunk.text.length + 1 + len : len) <= MAX_CHUNK_CHARS) {
        len += blockLines[j].length + 1;
        j += 1;
      }
      if (j <= i) j = i + 1; // 单行超长：独占一个 chunk
      const slice = blockLines.slice(i, j);
      const text = slice.join("\n");
      const lineStart = block.lineStart + i;
      const lineEnd = block.lineStart + j - 1;
      if (curChunk && curChunk.heading === block.heading && curChunk.lineEnd === lineStart - 1 &&
          curChunk.text.length + 1 + text.length <= MAX_CHUNK_CHARS) {
        curChunk.text += "\n" + text;
        curChunk.lineEnd = lineEnd;
      } else {
        if (curChunk) pushChunk(curChunk.heading, curChunk.lineStart, curChunk.lineEnd, curChunk.text);
        curChunk = { heading: block.heading, lineStart, lineEnd, text };
      }
      i = j;
    }
  }
  if (curChunk) pushChunk(curChunk.heading, curChunk.lineStart, curChunk.lineEnd, curChunk.text);

  // 丢弃「没有任何可检索内容」的 chunk：trim 后为空，或去掉空白与纯符号后
  // 不含任何字母/数字/中日韩字符（如 ---、***、___、=== 这类分隔线/纯标点块）。
  // 其余 chunk 的内容与行号保持不变。
  const hasContent = (text) => /[\p{L}\p{N}]/u.test(String(text || ""));
  const chunks = chunksRaw
    .filter((c) => hasContent(c.text))
    .map((c, i) => ({ ...c, id: i }));

  // 3) 标题：首个 H1，没有则文件名去扩展名
  let title = null;
  if (isMd) {
    for (const line of lines) {
      const hm = /^#\s+(.*?)\s*$/.exec(line);
      if (hm) { title = hm[1]; break; }
    }
  }
  if (!title) title = path.basename(filename).replace(/\.(md|markdown|txt|html|htm|docx)$/i, "");

  return { title, chunks };
}

/** 原子写 JSON：先写同目录临时文件再 rename */
export function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

/** 读取索引（不存在返回 null） */
export function loadIndex(home, library) {
  try {
    const raw = fs.readFileSync(indexPath(home, library), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * 增量构建索引。
 * @returns {{ added, updated, removed, unchanged, skipped, root, indexPath }}
 */
export function buildIndex(home, library, root, options = {}) {
  const force = Boolean(options.force);
  ensureHome(home);
  const absRoot = path.resolve(root);
  const scanResult = scanLibrary(absRoot);
  const prev = loadIndex(home, library);
  const prevFiles = prev ? prev.files : {};
  const files = {};
  const counts = { added: 0, updated: 0, removed: 0, unchanged: 0 };

  for (const f of scanResult.files) {
    const prevFile = prevFiles[f.rel];
    // 增量：mtimeMs + size 未变且有 sha256 则跳过
    if (!force && prevFile && prevFile.mtimeMs === f.mtimeMs && prevFile.size === f.size && prevFile.sha256) {
      files[f.rel] = prevFile;
      counts.unchanged += 1;
      continue;
    }
    files[f.rel] = f;
    if (prevFile) counts.updated += 1;
    else counts.added += 1;
  }
  for (const rel of Object.keys(prevFiles)) {
    if (!files[rel]) counts.removed += 1;
  }

  const indexObj = {
    version: 1,
    library,
    root: absRoot,
    builtAt: new Date().toISOString(),
    skipped: scanResult.skipped,
    files,
  };
  const idxPath = indexPath(home, library);
  writeJsonAtomic(idxPath, indexObj);
  return { ...counts, skipped: scanResult.skipped, root: absRoot, indexPath: idxPath };
}

/** 读取索引文件（含磁盘大小），供 library_stats 使用；不存在返回 null */
export function readIndexWithSize(home, library) {
  try {
    const p = indexPath(home, library);
    const stat = fs.statSync(p);
    return { index: JSON.parse(fs.readFileSync(p, "utf8")), size: stat.size };
  } catch {
    return null;
  }
}
