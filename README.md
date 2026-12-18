# docdex（本地资料柜）

> **一句话定位**：把本地文件夹注册成"资料库"，一键接入支持 MCP 的 AI 客户端（豆包 / Qoder CN / WorkBuddy / CodeBuddy / Cursor / Claude Code / Codex 等），让 AI 检索你的本地文档、带出处引用、读原文。
>
> **零第三方依赖**（`package.json` 无 `dependencies`，全部 Node 内置模块），**所有数据只留在本机，绝不上传**。

## 为什么用 docdex

- **本地优先**：索引、配置、检索全在本机完成，不经过任何云服务。
- **带出处**：检索结果永远带 `文件路径 · L起-L止 · 分数`，AI 回答时可以引用"文件 第X行"。
- **零依赖**：不需要 npm install，Node ≥ 18.18 直接跑。
- **一键接入**：一条命令把 MCP 配置写进 6 个主流 AI 客户端，幂等可重装。

## 安装与 3 步上手

前置：Node.js ≥ 18.18（本仓库无需 `npm install`）。

```bash
# 1) 注册资料库并首次建索引（name 缺省取文件夹名）
docdex add D:\我的文档 --name 工作笔记

# 2) 一键接入 AI 客户端（可选 --targets qoder-cn,cursor 指定子集）
docdex install --all

# 3) 在 AI 客户端里直接问，例如：
#    "在我的资料库里搜一下 BM25 检索的说明，并引用文件和行号"
```

常用命令：

| 命令 | 作用 |
| --- | --- |
| `docdex add <path> [--name 名称]` | 注册资料库并首次建索引 |
| `docdex remove <名称>` | 删除资料库与索引 |
| `docdex list` | 列出资料库 |
| `docdex stats` | 各库统计（文件 / chunk / 索引大小 / 跳过） |
| `docdex index [名称] [--force]` | 增量重建索引（省略名称 = 全部库） |
| `docdex search <关键词...> [--library 库] [--limit n] [--json]` | 命令行检索 |
| `docdex mcp [--http] [--port 4318] [--host 127.0.0.1]` | 启动 MCP 服务（stdio 或 HTTP） |
| `docdex install [--targets a,b \| --all] [--uninstall] [--print] [--dry-run]` | 接入 / 卸载 AI 客户端 |
| `docdex serve [--port 4319]` | 本地检索面板（浏览器打开） |

## DOCDEX_HOME：数据目录约定

- 默认数据目录：`~/.docdex`（Windows：`%USERPROFILE%\.docdex`）。
- 可用环境变量 **`DOCDEX_HOME`** 覆盖（目录不存在会自动创建），例如本机约定：

```bash
DOCDEX_HOME=D:\docdex-data docdex add D:\我的文档
```

- 目录结构：`<DOCDEX_HOME>/config.json`（资料库注册表）+ `<DOCDEX_HOME>/index/<库名>.json`（各库索引）。

## 隐私默认跳过

索引时默认跳过（按文件名匹配，不区分大小写，词边界匹配避免误伤）：

`.env` `.env.*` `*.pem` `*.key` `*.p12` `*.pfx`，以及文件名含 `secret` / `token` / `password` / `credential` / `apikey` / `api-key` / `access-key` / `private-key` / `id_rsa` / `id_ed25519` 等常见凭据文件名（如 `secret.md`、`token.md`、`aws-credentials.md`）

以及：>2MB 的文件、含 NUL 字节的二进制文件、无法解析的 docx、所有以 `.` 开头的隐藏目录/文件、符号链接、`node_modules` / `.git` / `dist` / `build` 等目录。单个文件解析失败只记入 skipped 统计，不中断整体索引。**确需索引凭据文件时**：`DOCDEX_INCLUDE_SENSITIVE=1 docdex index`（仅本次生效）。

## 6 个 MCP 工具

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `search_docs` | `query`（必填）、`library?`、`limit?`（默认 8，最大 20）、`path_prefix?` | 文本列表：`序号. [library] path · 标题 · L起-L止 · 分数` + `> snippet` |
| `read_doc` | `path`（必填）、`library?`、`start_line?`、`end_line?` | 行号文本 `12\| 原文`（行号基准 = 抽取文本，与 search_docs 一致）；默认 200 行，上限 400 行 / 24000 字符 |
| `outline_doc` | `path`（必填）、`library?` | Markdown 标题树（含行号）或段落大纲 |
| `list_docs` | `library?`、`path_prefix?`、`limit?`（默认 50，最大 200） | 已索引文件列表 |
| `library_stats` | 无 | 各库路径、文件数、chunk 数、索引大小、builtAt、skipped |
| `reindex` | `library?`、`force?` | `{ added, updated, removed, unchanged }` |

调用示例（AI 客户端里）：

```
search_docs(query="BM25 检索", library="工作笔记", limit=5)
read_doc(path="guide.md", start_line=10, end_line=30)
```

详见 [docs/mcp-tools.md](docs/mcp-tools.md)。

## 客户端接入表

| 目标 | 配置位置 | 格式 |
| --- | --- | --- |
| qoder-cn | `~/.qoder-cn/mcp.json` | `mcpServers.docdex` |
| workbuddy | `~/.workbuddy/mcp.json` | `mcpServers.docdex` |
| codebuddy | `~/.codebuddy/mcp.json` | `mcpServers.docdex` |
| cursor | `~/.cursor/mcp.json` | `mcpServers.docdex` |
| claude-code | `~/.claude.json` | 顶层 `mcpServers.docdex` |
| codex | `~/.codex/config.toml` | `# >>> docdex` 托管块内 `[mcp_servers.docdex]` |

规则：幂等合并、保留其他 server 项；首次修改前备份为 `<文件>.docdex.bak`（已有备份不覆盖）；父目录不存在或 JSON 非法则跳过不破坏原文件；`--uninstall` 只移除 docdex 项；不写任何密钥。

## 已知限制

- 不支持 PDF、图片、Office 旧格式（.doc/.xls）；仅 md / markdown / txt / html / htm / docx。
- 无向量检索（BM25 关键词级），无 embedding；中文按二元组分词（单字查询按正文子串兜底召回），适合精确词命中而非语义召回。
- 非 UTF-8 文档（常见为 Windows 中文环境的 GBK）按「UTF-8 校验失败 → GBK 兜底」解码收录；既非 UTF-8 也非 GBK 的文件记入 skipped。
- HTTP 模式校验 Origin 头（仅放行 localhost / 127.0.0.1 来源，防 DNS rebinding）。
- 无 watch 模式：文件变化需手动 `docdex index`（增量很快，未变的文件跳过）。
- HTTP 模式为无状态 Streamable JSON 响应（不做 SSE 流式与会话管理）。

## 路线图

- PDF / 图片 OCR 抽取
- 语义检索（可选本地 embedding）
- 文件监听自动增量索引
- 更多客户端（opencode / windsurf 等）

## 开发

```bash
node --test tests/*.test.js     # 全量测试（Windows 下可改用 node --test tests/）
```

MIT © 2026 docdex contributors
