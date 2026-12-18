# AGENTS.md —— docdex 项目约定与接口契约

> 本文件是 docdex（本地资料柜）的开发约定、接口契约与任务清单。任何改动代码前先读这里；
> 若实现与契约冲突，**先更新本文件并说明原因**，再改代码。

## 1. 项目定位

docdex 是一个**零第三方依赖**的 Node.js 本地文档索引 + MCP 服务：

- 一条命令把本地文件夹注册成"资料库"（`docdex add <path>`），自动建立全文索引；
- 一键写入豆包 / Qoder CN / WorkBuddy / CodeBuddy / Cursor / Claude Code / Codex 等
  支持 MCP 的 AI 客户端配置（`docdex install --all`）；
- AI 通过 MCP 工具检索本地文档、带出处引用、读原文；
- **所有数据留在本机，绝不上传。**

## 2. 硬性约束

1. **零第三方运行时依赖**：`package.json` 的 `dependencies` 必须为空，只用 Node 内置模块。
2. **ESM**：`"type": "module"`；兼容 **Node ≥ 18.18**：
   禁用 `import.meta.dirname`、`node:sqlite`、`Array.prototype.group` 等高版本/实验 API。
3. 跨平台、Windows 优先；代码标识符用英文，文档 / CLI 提示 / 报错用中文。
4. 测试用 `node:test` + `node:assert/strict`，不联网；
   用环境变量 `DOCDEX_HOME` 与临时 HOME（Windows 测试里同时设置 `HOME` 与 `USERPROFILE`）隔离。
5. 日志与报错走 **stderr**；MCP stdio 模式 stdout **只能输出协议 JSON**（一行一条，禁止杂讯）。
6. 仓库根为 `D:\docdex`（本机）；本地 git commit，**不 push**，不写任何密钥。
7. 本机运行时索引数据放 `D:\docdex-data`，通过 `DOCDEX_HOME=D:\docdex-data` 指定
   （不存在则自动创建）。产品代码默认值仍为 `~/.docdex`，**不得写死 D 盘路径**；
   `DOCDEX_HOME` 可覆盖默认值这一点必须在 `src/paths.js` 实现并写进 README。
8. 可参考（但不得 import、不得复制成依赖）本机 `pingshentuan` 项目的
   `src/agent.js`（多客户端 MCP 配置）、`src/zip.js`、`src/collection.js`（zip / 文本抽取）。
9. 遇到歧义选更保守、更简单的方案，并写进本文件"决策记录"。

## 3. 目录与模块边界

```
bin/docdex.js       CLI 入口（第一行 #!/usr/bin/env node）
src/paths.js        DOCDEX_HOME（默认 ~/.docdex，可被环境变量覆盖）；config.json / index/<library>.json 路径；ensureHome
src/libraries.js    资料库注册表（add / remove / list / resolve）
src/extract.js      md / markdown / txt / html / htm / docx 文本抽取
src/zip.js          零依赖 zip 读取（stored + deflate；路径穿越与大条目防护）
src/indexer.js      扫描、忽略规则、分块、增量索引、统计
src/search.js       分词 + BM25 + 片段（snippet）
src/mcp.js          MCP stdio 服务 + Streamable HTTP（POST /mcp 无状态 JSON 响应）
src/install.js      多客户端 MCP 配置一键写入 / 卸载
src/serve.js        （P1）本地检索面板
src/cli.js          参数解析与命令分发
tests/*.test.js     单元 / 集成测试
AGENTS.md           项目约定 + 接口契约 + 任务清单 + 决策记录
README.md  LICENSE(MIT)  .gitignore  CHANGELOG.md  docs/mcp-tools.md  .github/workflows/tests.yml
```

## 4. 数据契约

1. 配置 `<DOCDEX_HOME>/config.json`：

```json
{
  "version": 1,
  "libraries": {
    "<name>": { "name": "...", "path": "绝对路径", "addedAt": "ISO 时间" }
  }
}
```

2. 索引 `<DOCDEX_HOME>/index/<library>.json`：

```json
{
  "version": 1,
  "library": "name",
  "root": "绝对路径",
  "builtAt": "ISO 时间",
  "files": {
    "<相对路径（统一用 / 分隔）>": {
      "mtimeMs": 0, "size": 0, "sha256": "…", "title": "…", "chars": 0,
      "chunks": [ { "id": 0, "heading": "父标题 > 子标题", "lineStart": 1, "lineEnd": 20, "text": "…" } ]
    }
  }
}
```

3. 索引写入**原子化**：先写同目录临时文件再 rename。
4. **增量更新**：`mtimeMs` + `size` 未变且有 `sha256` 则跳过；变化则重算 sha256 并重建该文件 chunks；
   已删除的文件从索引移除。

## 5. 扫描、忽略与分块规则

1. 默认索引：`.md` `.markdown` `.txt` `.html` `.htm` `.docx`
2. 跳过目录：`.git` `node_modules` `dist` `build` `.next` `coverage` `.venv` `venv` `.idea` `.vscode`，
   以及所有以 `.` 开头的隐藏目录/文件和符号链接。
3. 隐私默认跳过（按文件名匹配，不区分大小写，词边界子串匹配）：`.env` / `.env.*` /
   `*.pem` / `*.key` / `*.p12` / `*.pfx`，以及文件名含 secret / token / password /
   credential / apikey / api-key / api_key / access-key / access_key / private-key /
   private_key / id_rsa / id_ed25519 等常见凭据名（aws/azure/github 等普通笔记名不误伤；凭据类如 aws-credentials.md 由 credential 命中）
   （如 secret.md、token.md、aws-credentials.md）；环境变量 `DOCDEX_INCLUDE_SENSITIVE=1`
   可显式覆盖本次索引。
4. 跳过 >2MB 文件、二进制文件（含 NUL 字节）、无法解析的 docx/zip；
   单个文件解析失败只记入 skipped 统计，不中断整体索引。
5. 分块：按 Markdown 标题与空行切段，单个 chunk 约 ≤1200 字符，
   保留连续行号 `lineStart` / `lineEnd`（从 1 起）与最近标题路径 `heading`；
   txt/docx 按段落聚合；docx 段落以换行分隔，行号按段落顺序给出；
   文件 `title` 取首个 H1（没有则取文件名去扩展名）。

## 6. 检索规则（src/search.js）

1. 分词：英文/数字转小写按非字母数字切词；连续中日韩字符（含扩展 B 区 U+20000+，
   u 标志 + 码点迭代）切成**重叠二元组**（长度 1 时保留单字）。单字 CJK 查询在 BM25
   未命中时按正文子串兜底召回（查询侧方案，不改索引，排序不受影响）。
2. 查询解析：支持双引号短语（命中短语额外加分），其余按词处理。
3. 打分：BM25（k1=1.2, b=0.75），标题命中 ×2.5，heading 命中 ×1.6。
4. 返回结构（按分数降序）：
   `{ library, path, title, heading, lineStart, lineEnd, score, snippet }`；
   snippet 取首个命中词前后约 60 字，换行替空格，超长两端加省略号。
5. 空查询、无结果都不抛错（返回空数组）。
6. 性能：1 万 chunk 规模下内存检索应在秒级内完成（不做 O(n²) 扫描）。

## 7. MCP 工具契约（tools/list 必须暴露这 6 个；description 里写清
"回答时请引用 文件路径 第X行"）

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `search_docs` | `{ query, library?, limit?（默认 8，最大 20）, path_prefix? }` | 文本列表：`序号. [library] path · 标题 · L起-L止 · 分数`，下一行 `> snippet`；末尾提示可用 read_doc 读原文 |
| `read_doc` | `{ path, library?, start_line?, end_line? }` | 行号文本 `"12\| 原文"`；**行号基准 = 抽取文本**（docx/html 按抽取文本计行，与 search_docs 一致；md/txt 按编码探测后原文）；默认从第 1 行起最多 200 行；单次上限 400 行 / 24000 字符（显式 end_line 同样受限，超出截断并提示）；不存在返回 isError |
| `outline_doc` | `{ path, library? }` | Markdown 标题树（含行号）；非 md 文件返回段落 / 前若干行首句大纲 |
| `list_docs` | `{ library?, path_prefix?, limit?（默认 50，最大 200） }` | 已索引文件列表（library、path、title、chars、mtime） |
| `library_stats` | `{}` | 各库路径、文件数、chunk 数、索引大小、builtAt、skipped 摘要 |
| `reindex` | `{ library?, force? }` | `{ added, updated, removed, unchanged }` |

- library 省略规则：search / list / stats 覆盖全部库；read / outline 在所有库按 path 匹配，
  唯一才生效，多个匹配返回 isError 并提示指定 library。
- 协议要求（src/mcp.js）：
  - JSON-RPC 2.0：支持 `initialize`（协商并回显 protocolVersion，serverInfo
    `{ name: "docdex", version }`，capabilities.tools）、`notifications/initialized`、`ping`、
    `tools/list`、`tools/call`；错误码 -32700（解析失败）/ -32601（未知方法）/ -32602（参数错误）；
    未知工具 / 参数校验失败返回 **isError 结果**。
  - stdio 传输：按行读取 JSON；stdout 只输出协议 JSON；日志走 stderr。
  - Streamable HTTP：`POST /mcp` 无状态直接返回 `application/json`；
    `GET /health` 返回 `{ "ok": true }`；默认只绑 `127.0.0.1:4318`（可用 `--port` / `--host` 覆盖）；
    POST 以外的方法返回 405。
- 参数校验手写，不引第三方库。

## 8. CLI 命令（bin/docdex.js）

- `docdex add <path> [--name 名称]` 注册资料库并首次建索引；name 默认取文件夹名，重名报错
- `docdex remove <name>` 删除资料库与索引
- `docdex list` 列出资料库
- `docdex stats` 输出各库统计
- `docdex index [name] [--force]` 省略 name 时索引全部库
- `docdex search <query...> [--library 名字] [--limit n] [--json]`
- `docdex mcp [--http] [--port 4318] [--host 127.0.0.1]`
- `docdex install [--targets a,b | --all] [--uninstall] [--print] [--dry-run]`
- `docdex serve [--port 4319]`（P1）本地检索面板
- `docdex --help / --version`；错误信息中文、可操作，退出码非 0；未注册资料库时给引导提示。

## 9. 多客户端接入（src/install.js）

JSON 文件统一写入 `mcpServers.docdex = { command, args }`，其中 `command` 用
`process.execPath`，args 用 `[<入口文件绝对路径>, "mcp"]`（运行时取入口文件绝对路径）。

| 目标 | 配置位置 | 说明 |
| --- | --- | --- |
| qoder-cn | `~/.qoder-cn/mcp.json` | mcpServers |
| workbuddy | `~/.workbuddy/mcp.json` | mcpServers |
| codebuddy | `~/.codebuddy/mcp.json` | mcpServers |
| cursor | `~/.cursor/mcp.json` | mcpServers |
| claude-code | `~/.claude.json` | 顶层 mcpServers |
| codex | `~/.codex/config.toml` | 托管块：`# >>> docdex` 与 `# <<< docdex` 之间写 `[mcp_servers.docdex]` 的 command 与 args；重复安装只替换块内内容 |

规则：幂等合并，保留其他 server 项；首次修改前备份为 `<文件>.docdex.bak`（已有备份不覆盖）；
父目录不存在则跳过该目标并报告；JSON 非法则跳过不破坏原文件；`--uninstall` 只移除 docdex 项
（codex 删除托管块）；`--print` / `--dry-run` 不写盘只输出将要执行的动作；不写任何密钥。

## 10. 任务清单（严格按顺序执行；每项完成：更新本文件勾选 → 跑全量测试 → 本地 git commit）

- [x] T0 脚手架：package.json（name: docdex、type: module、bin、scripts.test）、LICENSE(MIT)、.gitignore、README 占位、本文件、.github/workflows/tests.yml（Node 20/22/24 矩阵）、bin/docdex.js + src/cli.js 最小入口（--help / --version）
- [x] T1 文本抽取层：src/extract.js + src/zip.js（tests/extract.test.js 覆盖 md/txt/html/docx、BOM/CRLF、zip 安全防护）
- [x] T2 扫描与增量索引：src/paths.js + src/indexer.js（tests/indexer.test.js 覆盖增/改/删增量、行号、隐私跳过、隐藏目录/二进制/超限/损坏 docx、原子写）
- [x] T3 检索引擎：src/search.js（tests/search.test.js 覆盖中文/英文/混合/短语/标题加权/排序/snippet/空结果/limit/path_prefix/性能）
- [x] T4 库管理 + CLI：src/libraries.js + 完整 src/cli.js（add/remove/list/index/search/stats、--json、中文报错；mcp/install/serve 占位）（tests/cli.test.js 子进程全流程）
- [x] T5 MCP 服务：src/mcp.js（stdio + HTTP POST /mcp，6 个工具与协议全部实现）（tests/mcp.test.js 子进程 stdio + HTTP 端到端）
- [x] T6 多客户端接入：src/install.js + cli install 命令（tests/install.test.js 临时 HOME 覆盖 6 目标、幂等、备份、卸载、非法 JSON、codex 托管块）
- [x] T7（P1）本地检索面板：src/serve.js + cli serve 命令（tests/serve.test.js 覆盖 /、/api/search、/api/read、400/404/405）
- [x] T8 文档与收尾：README.md、docs/mcp-tools.md、CHANGELOG.md（v0.1.0）、--help/--version 冒烟（tests/cli.test.js）、最终自检（63 测试全绿 + D:\docdex-data\smoke 真实冒烟通过并清理）

## 11. 决策记录

> 遇到歧义时在此记录最终选择与理由。格式：`日期 —— 决策：…（理由：…）`

- 2026-12-17 —— 决策：仓库根为本机 `D:\docdex`；运行时数据目录默认 `~/.docdex`，
  本机通过 `DOCDEX_HOME=D:\docdex-data` 覆盖（理由：满足约束 7，产品代码不写死盘符）。
- 2026-12-17 —— 决策：CLI 错误退出码统一为 2（用法/参数错误）与 1（运行时错误）（理由：可区分、可脚本化）。
- 2026-12-17 —— 决策：测试命令用 `node --test tests/`（目录参数）在本机 Windows 验证，
  package.json 脚本保持契约要求的 `node --test tests/*.test.js`（理由：cmd 不做 glob 展开，
  目录参数兼容 Node 18/20/22/24）。
- 2026-12-17 —— 决策：HTML 块级闭合标签转换为空行（\n\n）而非单换行（理由：空行分段与分块器一致，段落边界更干净）。
- 2026-12-17 —— 决策：docx 的 w:tab 按契约转空格而非 \t（理由：契约明确"w:tab 转空格"）。
- 2026-12-17 —— 决策：隐私文件名检查先于"隐藏文件"检查（理由：`.env` 既是隐私也是隐藏文件，计入 privacy 统计更有用）。
- 2026-12-17 —— 决策：Markdown 标题行自成一块（其后无空行的段落并入该块），块行号按真实行号记录（理由：契约"按标题与空行切段"，标题块与段落块分离可保留精确行号）。
- 2026-12-17 —— 决策：标题词以 0.5 半权重计入 chunk tf（理由：title 加权 ×2.5 由 titleTokenSets 判定，tf 半权重避免标题词主导长度归一化）。
- 2026-12-17 —— 决策：CLI 输出表格用制表符分隔而非复杂对齐（理由：Windows 控制台 CJK 对齐不可靠）。
- 2026-12-17 —— 决策：安装目标写在用户 HOME（os.homedir()，Windows 读 USERPROFILE），与 DOCDEX_HOME 无关（理由：契约规定 ~/.qoder-cn 等客户端级配置；测试通过 HOME+USERPROFILE 覆盖）。
- 2026-12-17 —— 决策：目标文件不存在时直接创建；文件存在但 JSON 非法则跳过不修改（理由：全新安装需要建文件；损坏文件不应被破坏）。
- 2026-12-17 —— 决策：面板页面 HTML 内嵌 JS 全部通过 createElement/textContent 写入（不做 innerHTML），防 XSS（理由：契约要求）。
- 2026-12-17 —— 决策：serve.js 的 404/405 分支统一走 sendJson（避免双重 writeHead 崩溃）（理由：实测崩溃修复）。
- 2026-12-17 —— 决策：分块阶段丢弃「没有任何可检索内容」的 chunk（trim 后为空，或去掉空白与纯符号后不含任何字母/数字/中日韩字符，如 `---`/`***`/`___`/`===` 分隔线）；其余 chunk 内容与行号不变（理由：分隔线 chunk 仅靠标题加权混入检索结果，snippet 无信息量）。
- 2026-12-17 —— 决策：search 结果 path 统一为相对路径（统一 `/` 分隔，如 `docs/mcp-tools.md`）；path_prefix 基于相对路径；read_doc / outline_doc 同时接受相对与绝对路径（locatePath 双匹配）（理由：结果跨库可移植、避免盘符混用斜杠）。
- （后续决策追加在此）
