// src/libraries.js —— 资料库注册表（add / remove / list / resolve）
import fs from "node:fs";
import path from "node:path";
import { configPath, docdexHome, ensureHome, indexPath } from "./paths.js";
import { writeJsonAtomic } from "./indexer.js";

export class LibraryError extends Error {
  constructor(message) {
    super(message);
    this.name = "LibraryError";
  }
}

export function loadConfig(home = docdexHome()) {
  try {
    return JSON.parse(fs.readFileSync(configPath(home), "utf8"));
  } catch {
    return { version: 1, libraries: {} };
  }
}

export function saveConfig(home, config) {
  ensureHome(home);
  writeJsonAtomic(configPath(home), config);
}

function validName(name) {
  return typeof name === "string" && name.trim() && !name.includes("/") && !name.includes("\\") && !name.includes("..");
}

/** 注册资料库；name 默认取文件夹名，重名报错。返回条目 */
export function addLibrary(home, folderPath, nameOverride) {
  ensureHome(home);
  const abs = path.resolve(folderPath);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new LibraryError(`找不到路径：${folderPath}`);
  }
  if (!stat.isDirectory()) throw new LibraryError(`不是文件夹：${folderPath}`);
  const name = validName(nameOverride && String(nameOverride).trim())
    ? String(nameOverride).trim()
    : path.basename(abs) || "library";
  const config = loadConfig(home);
  if (config.libraries[name]) {
    throw new LibraryError(`资料库名称已存在：${name}（先用 docdex remove ${name} 删除，或用 --name 指定其他名称）`);
  }
  const entry = { name, path: abs, addedAt: new Date().toISOString() };
  config.libraries[name] = entry;
  saveConfig(home, config);
  return entry;
}

/** 删除资料库与索引；不存在报错 */
export function removeLibrary(home, name) {
  const config = loadConfig(home);
  if (!config.libraries[name]) {
    const names = Object.keys(config.libraries);
    throw new LibraryError(
      names.length
        ? `没有名为 ${name} 的资料库（现有：${names.join("、")}）`
        : `还没有注册任何资料库（先用 docdex add <文件夹> 注册）`
    );
  }
  delete config.libraries[name];
  saveConfig(home, config);
  try {
    fs.rmSync(indexPath(home, name), { force: true });
  } catch { /* 索引文件可能不存在 */ }
  return true;
}

/** 列出全部资料库 */
export function listLibraries(home = docdexHome()) {
  return Object.values(loadConfig(home).libraries);
}

/** 按名称解析；不存在返回 null */
export function resolveLibrary(home, name) {
  return loadConfig(home).libraries[name] || null;
}
