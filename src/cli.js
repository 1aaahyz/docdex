// src/cli.js —— 参数解析与命令分发
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { docdexHome } from "./paths.js";
import { addLibrary, removeLibrary, listLibraries, resolveLibrary, LibraryError } from "./libraries.js";
import { buildIndex, readIndexWithSize } from "./indexer.js";
import { searchDocs } from "./search.js";
import { startStdioServer, startHttpServer } from "./mcp.js";
import { applyTargets, resolveTargets, TARGETS } from "./install.js";
import { startServeServer } from "./serve.js";

const PKG_PATH = fileURLToPath(new URL("../package.json", import.meta.url));
const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));

export const VERSION = pkg.version;

export const HELP_TEXT = `docdex ${VERSION} —— 本地文档索引 + MCP 服务（零第三方依赖）

用法：
  docdex add <path> [--name 名称]        注册资料库并首次建索引
  docdex remove <name>                  删除资料库与索引
  docdex list                            列出资料库
  docdex stats                           输出各库统计
  docdex index [name] [--force]          省略 name 时索引全部库
  docdex search <query...> [--library 名字] [--limit n] [--json]
  docdex mcp [--http] [--port 4318] [--host 127.0.0.1]
  docdex install [--targets a,b | --all] [--uninstall] [--print] [--dry-run]
                                  接入 AI 客户端（qoder-cn/workbuddy/codebuddy/cursor/claude-code/codex）
  docdex serve [--port 4319]             本地检索面板
  docdex --help / --version

说明：
  数据目录默认为 ~/.docdex，可用环境变量 DOCDEX_HOME 覆盖。
  所有数据只留在本机，绝不上传。`;

function fail(message, code = 1) {
  process.stderr.write(`错误：${message}\n`);
  process.exit(code);
}

/** 解析 flags：返回 { _: 位置参数, flags: {name: value} }
 *  值型 flag 白名单：只有列出的 flag 才消费下一个 token；
 *  布尔 flag（--json / --force / --http 等）不吞位置参数（docdex search --json BM25） */
const VALUE_FLAGS = new Set(["name", "library", "limit", "port", "host", "targets", "path-prefix"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      if (eq !== -1) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else if (body.startsWith("no-")) {
        flags[body.slice(3)] = false;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--") && VALUE_FLAGS.has(body)) {
          flags[body] = next;
          i += 1;
        } else {
          flags[body] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function loadAllLibraries(home) {
  return listLibraries(home).map((entry) => {
    const loaded = readIndexWithSize(home, entry.name);
    return { name: entry.name, entry, index: loaded ? loaded.index : null, indexSize: loaded ? loaded.size : 0 };
  });
}

function cmdAdd(positional, flags) {
  const home = docdexHome();
  const [folder] = positional;
  if (!folder) fail("缺少参数：docdex add <path>（例如 docdex add D:\\\\docs --name 工作笔记）", 2);
  let entry;
  try {
    entry = addLibrary(home, folder, flags.name);
  } catch (err) {
    fail(err.message);
  }
  const result = buildIndex(home, entry.name, entry.path);
  process.stdout.write(
    `已注册资料库「${entry.name}」：${entry.path}\n` +
    `索引完成：新增 ${result.added}，更新 ${result.updated}，删除 ${result.removed}，未变 ${result.unchanged}，跳过 ${describeSkipped(result.skipped)}\n`
  );
}

function describeSkipped(skipped) {
  if (!skipped) return "0";
  const parts = [];
  for (const [k, v] of Object.entries(skipped)) if (v > 0) parts.push(`${k} ${v}`);
  return parts.length ? parts.join("，") : "0";
}

function cmdRemove(positional) {
  const home = docdexHome();
  const [name] = positional;
  if (!name) fail("缺少参数：docdex remove <名称>", 2);
  try {
    removeLibrary(home, name);
  } catch (err) {
    fail(err.message);
  }
  process.stdout.write(`已删除资料库「${name}」及其索引。\n`);
}

function cmdList() {
  const libs = listLibraries();
  if (!libs.length) {
    process.stdout.write("还没有注册任何资料库。用法：docdex add <文件夹路径>\n");
    return;
  }
  process.stdout.write("已注册资料库：\n");
  for (const lib of libs) {
    process.stdout.write(`  ${lib.name}\t${lib.path}\n`);
  }
}

function cmdStats() {
  const home = docdexHome();
  const libs = loadAllLibraries(home);
  if (!libs.length) {
    process.stdout.write("还没有注册任何资料库。用法：docdex add <文件夹路径>\n");
    return;
  }
  for (const lib of libs) {
    if (!lib.index) {
      process.stdout.write(`「${lib.name}」：索引不存在（先运行 docdex index ${lib.name}）\n`);
      continue;
    }
    let chunks = 0;
    for (const rel of Object.keys(lib.index.files)) chunks += (lib.index.files[rel].chunks || []).length;
    const skipped = lib.index.skipped || {};
    process.stdout.write(
      `「${lib.name}」\n` +
      `  路径：${lib.entry.path}\n` +
      `  文件：${Object.keys(lib.index.files).length}，chunk：${chunks}，索引大小：${lib.indexSize} 字节\n` +
      `  构建时间：${lib.index.builtAt}\n` +
      `  跳过：${describeSkipped(skipped)}\n`
    );
  }
}

function cmdIndex(positional, flags) {
  const home = docdexHome();
  const libs = listLibraries(home);
  if (!libs.length) fail("还没有注册任何资料库。用法：docdex add <文件夹路径>");
  const targets = positional.length ? positional : libs.map((l) => l.name);
  for (const name of targets) {
    const entry = resolveLibrary(home, name);
    if (!entry) fail(`没有名为 ${name} 的资料库（现有：${libs.map((l) => l.name).join("、")}）`);
    const result = buildIndex(home, name, entry.path, { force: Boolean(flags.force) });
    process.stdout.write(
      `「${name}」：新增 ${result.added}，更新 ${result.updated}，删除 ${result.removed}，未变 ${result.unchanged}，跳过 ${describeSkipped(result.skipped)}\n`
    );
  }
}

function cmdSearch(positional, flags) {
  const home = docdexHome();
  const query = positional.join(" ").trim();
  if (!query) fail("缺少查询词：docdex search <关键词...>（例如 docdex search BM25 检索）", 2);
  const libs = loadAllLibraries(home);
  if (!libs.length) fail("还没有注册任何资料库。用法：docdex add <文件夹路径>");
  const wanted = flags.library ? [String(flags.library)] : null;
  if (wanted) {
    const entry = resolveLibrary(home, wanted[0]);
    if (!entry) fail(`没有名为 ${wanted[0]} 的资料库（现有：${libs.map((l) => l.name).join("、")}）`);
  }
  const searchLibs = libs.filter((l) => !wanted || l.name === wanted[0]);
  const results = searchDocs(
    searchLibs.map((l) => ({ name: l.name, index: l.index })),
    { query, library: flags.library ? String(flags.library) : undefined, limit: flags.limit ? Number(flags.limit) : undefined, pathPrefix: flags["path-prefix"] ? String(flags["path-prefix"]) : undefined }
  );
  if (flags.json) {
    process.stdout.write(JSON.stringify(results, null, 2) + "\n");
    return;
  }
  if (!results.length) {
    process.stdout.write("没有找到匹配的文档。可以换个关键词，或用 docdex list 查看已索引文件。\n");
    return;
  }
  results.forEach((r, i) => {
    process.stdout.write(`${i + 1}. [${r.library}] ${r.path} · ${r.title} · L${r.lineStart}-L${r.lineEnd} · ${r.score.toFixed(2)}\n`);
    process.stdout.write(`   > ${r.snippet}\n`);
  });
  process.stdout.write("\n提示：可运行 docdex search --json 查看结构化结果；AI 客户端可调用 read_doc 读取原文。\n");
}

function cmdInstall(positional, flags) {
  // 注意：客户端配置写在用户 HOME（~/.qoder-cn 等），与 DOCDEX_HOME 无关
  const home = os.homedir();
  const mode = flags.uninstall ? "remove" : "install";
  let ids;
  try {
    ids = resolveTargets(flags);
  } catch (err) {
    fail(err.message, 2);
  }
  if (!ids.length) fail("请指定接入目标：--all 全部客户端，或 --targets qoder-cn,cursor 等（运行 docdex install --help 查看）", 2);
  const dryRun = Boolean(flags["dry-run"]) || Boolean(flags.print);
  const results = applyTargets(home, ids, mode, { dryRun });
  for (const r of results) {
    if (r.action === "skipped") {
      process.stderr.write(`跳过「${r.target}」：${r.reason}\n`);
    } else if (dryRun) {
      process.stdout.write(`[预览] ${r.target}：将${mode === "remove" ? "移除" : "写入"} ${r.file}\n`);
    } else {
      process.stdout.write(`已${mode === "remove" ? "卸载" : "写入"}「${r.target}」：${r.file}\n`);
    }
  }
}

function cmdServe(positional, flags) {
  const port = flags.port ? Number(flags.port) : 4319;
  startServeServer({ port }).then((server) => {
    const addr = server.address();
    process.stdout.write(`docdex 本地检索面板已启动：http://127.0.0.1:${addr.port}/ （按 Ctrl+C 退出）\n`);
  });
}

function cmdMcp(positional, flags) {
  if (flags.http) {
    const port = flags.port ? Number(flags.port) : 4318;
    const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
    startHttpServer({ port, host }).then((server) => {
      const addr = server.address();
      process.stdout.write(`docdex MCP HTTP 服务已启动：http://${host}:${addr.port}/mcp（健康检查 /health）\n`);
      process.stdout.write("按 Ctrl+C 退出。\n");
    });
    return;
  }
  startStdioServer();
}

export function run(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(HELP_TEXT + "\n");
    return;
  }
  if (command === "--version" || command === "-v") {
    process.stdout.write(`docdex ${VERSION}\n`);
    return;
  }
  const { positional, flags } = parseArgs(rest);
  switch (command) {
    case "add": return cmdAdd(positional, flags);
    case "remove": return cmdRemove(positional);
    case "list": return cmdList();
    case "stats": return cmdStats();
    case "index": return cmdIndex(positional, flags);
    case "search": return cmdSearch(positional, flags);
    case "install": return cmdInstall(positional, flags);
    case "serve": return cmdServe(positional, flags);
    case "mcp": return cmdMcp(positional, flags);
    default:
      fail(`暂不支持的命令：${command}（运行 docdex --help 查看用法）`, 2);
  }
}
