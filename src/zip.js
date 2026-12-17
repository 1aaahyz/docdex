// src/zip.js —— 零依赖 ZIP 读取（stored + deflate；路径穿越与大条目防护）
// 仅依赖 node:zlib。解析 EOCD / 中央目录 / 本地文件头；单条目 8MB 上限、条目数上限；
// 拒绝 .. 与绝对路径条目名；损坏包抛出 ZipError（中文信息）。
import zlib from "node:zlib";

export const ZIP_MAX_ENTRIES = 10000;
export const ZIP_MAX_ENTRY_BYTES = 8 * 1024 * 1024;

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export class ZipError extends Error {
  constructor(message) {
    super(message);
    this.name = "ZipError";
  }
}

function findEocdOffset(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.length >= i + 4 && buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

// 拒绝 .. 与绝对路径（含 Windows 盘符形式）
export function isUnsafeZipEntryName(rawName) {
  const name = String(rawName || "").replace(/\\/g, "/");
  if (!name) return true;
  if (name.startsWith("/")) return true;
  if (/^[A-Za-z]?:/.test(name)) return true;
  return name.split("/").some((seg) => seg === "..");
}

/**
 * 读取 ZIP 全部（或指定）条目。
 * @param {Buffer} buffer ZIP 文件内容
 * @param {object} [options]
 * @param {number} [options.maxEntryBytes] 单条目解压上限，默认 8MB
 * @param {number} [options.maxEntries] 条目数上限，默认 10000
 * @param {string[]|Set<string>} [options.wanted] 只解压这些条目名（其余跳过，防压缩炸弹）
 * @returns {Array<{name: string, data: Buffer}>}
 */
export function readZipEntries(buffer, options = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const maxEntryBytes = Number(options.maxEntryBytes) > 0 ? Number(options.maxEntryBytes) : ZIP_MAX_ENTRY_BYTES;
  const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : ZIP_MAX_ENTRIES;
  const wanted = options.wanted ? new Set(options.wanted) : null;

  const eocd = findEocdOffset(buf);
  if (eocd === -1) throw new ZipError("不是有效的 ZIP 文件（找不到中央目录结尾记录）");
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError("不支持 ZIP64 格式（条目过大）");
  }
  if (cdOffset + cdSize > buf.length) throw new ZipError("ZIP 中央目录越界，文件可能已损坏");

  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < total; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== CD_SIG) {
      throw new ZipError("ZIP 中央目录损坏（签名不匹配）");
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (isUnsafeZipEntryName(name)) {
      throw new ZipError(`ZIP 条目路径不安全（拒绝 .. 或绝对路径）：${name}`);
    }
    if (uncompSize > maxEntryBytes) {
      throw new ZipError(`ZIP 条目过大：${name}（上限 ${maxEntryBytes} 字节）`);
    }
    if (wanted && !wanted.has(name)) continue; // 不解压不需要的条目
    if (entries.length >= maxEntries) {
      throw new ZipError(`ZIP 条目数超过上限 ${maxEntries}`);
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LFH_SIG) {
      throw new ZipError(`ZIP 本地文件头损坏：${name}`);
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) throw new ZipError(`ZIP 数据越界：${name}`);

    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: maxEntryBytes });
      } catch (err) {
        throw new ZipError(`ZIP 条目解压失败：${name}（${err?.message || err}）`);
      }
    } else {
      throw new ZipError(`不支持的 ZIP 压缩方式 ${method}：${name}`);
    }
    if (data.length !== uncompSize) {
      throw new ZipError(`ZIP 条目大小不符：${name}（期望 ${uncompSize}，实际 ${data.length}）`);
    }
    entries.push({ name, data });
  }
  return entries;
}

/** 读取单个条目的文本内容（UTF-8），找不到抛 ZipError */
export function readZipTextEntry(buffer, entryName, options = {}) {
  const entries = readZipEntries(buffer, { ...options, wanted: [entryName] });
  const hit = entries.find((e) => e.name === entryName);
  if (!hit) throw new ZipError(`ZIP 中找不到条目：${entryName}`);
  return hit.data.toString("utf8");
}
