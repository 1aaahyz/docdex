// src/extract.js —— md / markdown / txt / html / htm / docx 文本抽取（零第三方依赖）
import path from "node:path";
import { readZipTextEntry } from "./zip.js";

export const SUPPORTED_EXTS = new Set([".md", ".markdown", ".txt", ".html", ".htm", ".docx"]);

/** 统一规范化：去 BOM、CRLF/CR → LF、去除行尾空白以外的首尾空白由调用方处理 */
export function normalizeText(text) {
  return String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/** HTML → 纯文本：去 script/style/注释、块级标签转换行、解码常见实体 */
export function htmlToText(html) {
  return normalizeText(String(html || ""))
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|td|th|h[1-6]|section|article|header|footer|blockquote|pre|table|ul|ol|dl|dt|dd)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeXmlEntities(s) {
  return String(s || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

/** 解析 docx 的 word/document.xml：w:p 换段、w:t 取文字、w:tab 转空格 */
export function parseDocxXml(xml) {
  const paragraphs = [];
  const openRe = /<w:p\b[^>]*>/g;
  let m;
  while ((m = openRe.exec(xml)) !== null) {
    const start = m.index + m[0].length;
    const closeIdx = xml.indexOf("</w:p>", start);
    if (closeIdx === -1) break; // 损坏的 XML：忽略剩余部分
    const chunk = xml.slice(start, closeIdx);
    let text = "";
    const tokenRe = /<w:t\b[^>]*\/>|<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>/g;
    let t;
    while ((t = tokenRe.exec(chunk)) !== null) {
      if (t[1] !== undefined) text += decodeXmlEntities(t[1]);
      else if (t[0].startsWith("<w:tab")) text += " ";
      else if (t[0].startsWith("<w:br") || t[0].startsWith("<w:cr")) text += "\n";
    }
    paragraphs.push(text);
    openRe.lastIndex = closeIdx + 6;
  }
  return paragraphs.map(decodeXmlEntities).join("\n");
}

/** 从 docx 二进制抽取正文文本（只取 word/document.xml） */
export function extractDocx(buffer) {
  const xml = readZipTextEntry(buffer, "word/document.xml");
  const text = parseDocxXml(xml);
  if (!text.trim()) throw new Error("docx 中没有可提取的正文（word/document.xml 为空或损坏）");
  return normalizeText(text);
}

/**
 * 编码探测解码：先 UTF-8 fatal 校验，失败用 GBK 兜底（两者都失败抛错）。
 * @param {Buffer} buffer 文件内容
 * @returns {{ text: string, encoding: "utf8" | "gbk" }} encoding 记录解码方式（供统计）
 */
export function decodeTextBuffer(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  try {
    return { text: normalizeText(new TextDecoder("utf-8", { fatal: true }).decode(buf)), encoding: "utf8" };
  } catch {
    // UTF-8 校验失败：Windows 中文遗留文档多为 GBK
    try {
      return { text: normalizeText(new TextDecoder("gbk").decode(buf)), encoding: "gbk" };
    } catch {
      throw new Error("无法解码文件内容（既非 UTF-8 也非 GBK）");
    }
  }
}

/**
 * 按文件名与内容抽取文本。
 * @param {string} filename 文件名
 * @param {Buffer} buffer 文件内容
 * @returns {string} 规范化文本
 * @throws 不支持的扩展名 / docx 无法解析 / 编码无法识别时抛错（由索引器捕获记入 skipped）
 */
export function extractText(filename, buffer) {
  const ext = path.extname(filename || "").toLowerCase();
  if (ext === ".md" || ext === ".markdown" || ext === ".txt") {
    return decodeTextBuffer(buffer).text;
  }
  if (ext === ".html" || ext === ".htm") {
    return htmlToText(decodeTextBuffer(buffer).text);
  }
  if (ext === ".docx") {
    return extractDocx(buffer);
  }
  throw new Error(`不支持的文件类型：${ext || "(无扩展名)"}（支持 md/markdown/txt/html/htm/docx）`);
}

/** 同 extractText，但额外返回解码方式（encoding），供索引器统计 GBK 收录数 */
export function extractTextDetailed(filename, buffer) {
  const ext = path.extname(filename || "").toLowerCase();
  if (ext === ".md" || ext === ".markdown" || ext === ".txt") {
    return decodeTextBuffer(buffer);
  }
  if (ext === ".html" || ext === ".htm") {
    const decoded = decodeTextBuffer(buffer);
    return { text: htmlToText(decoded.text), encoding: decoded.encoding };
  }
  if (ext === ".docx") {
    return { text: extractDocx(buffer), encoding: "utf8" };
  }
  throw new Error(`不支持的文件类型：${ext || "(无扩展名)"}（支持 md/markdown/txt/html/htm/docx）`);
}
