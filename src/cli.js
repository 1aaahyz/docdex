// docdex CLI：参数解析与命令分发（T0 仅实现 --help / --version，其余命令在后续任务接入）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  docdex serve [--port 4319]             本地检索面板
  docdex --help / --version

说明：
  数据目录默认为 ~/.docdex，可用环境变量 DOCDEX_HOME 覆盖。
  所有数据只留在本机，绝不上传。`;

function usageError(message) {
  process.stderr.write(`错误：${message}\n`);
  process.stderr.write(`运行 docdex --help 查看用法。\n`);
  process.exit(2);
}

export function run(argv = process.argv.slice(2)) {
  const [first, ...rest] = argv;
  if (first === "--help" || first === "-h" || first === undefined && argv.length === 0) {
    process.stdout.write(HELP_TEXT + "\n");
    return;
  }
  if (first === "--version" || first === "-v") {
    process.stdout.write(`docdex ${VERSION}\n`);
    return;
  }
  usageError(`暂不支持的参数或命令：${first}`);
}
