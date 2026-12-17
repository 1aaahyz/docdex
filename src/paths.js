// src/paths.js —— 数据目录约定
// 默认 ~/.docdex；环境变量 DOCDEX_HOME 可覆盖（本机运行时用 D:\docdex-data）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * docdex 数据目录：优先读环境变量 DOCDEX_HOME（未设置或为空则回退 ~/.docdex）。
 * @param {object} [env] 环境对象，默认 process.env
 */
export function docdexHome(env = process.env) {
  const raw = env && env.DOCDEX_HOME;
  if (raw && String(raw).trim()) return path.resolve(String(raw).trim());
  return path.join(os.homedir(), ".docdex");
}

/** 确保数据目录存在（幂等） */
export function ensureHome(home = docdexHome()) {
  fs.mkdirSync(home, { recursive: true });
  return home;
}

export function configPath(home = docdexHome()) {
  return path.join(home, "config.json");
}

export function indexDir(home = docdexHome()) {
  return path.join(home, "index");
}

export function indexPath(home, library) {
  return path.join(indexDir(home), `${library}.json`);
}
