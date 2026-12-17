# Changelog

## v0.1.0（2026-12-17）

首个 MVP。

- T0 脚手架：package.json（零依赖、ESM）、LICENSE(MIT)、AGENTS.md、CI（Node 20/22/24 矩阵）、CLI 入口（--help / --version）
- T1 文本抽取层：zip.js（零依赖 ZIP 读取：stored + deflate、路径穿越与大条目防护）；extract.js（md/markdown/txt 原样规范化、html 去脚本/样式/标签、docx 取 word/document.xml）；统一去 BOM、CRLF/CR → LF
- T2 扫描与索引：paths.js（DOCDEX_HOME 覆盖，默认 ~/.docdex）；indexer.js（忽略规则：隐藏目录、node_modules、隐私文件、二进制、>2MB、损坏 docx；按标题与空行分块 ≤1200 字符、保留行号与标题路径；增量更新 mtime+size+sha256；原子写）
- T3 检索：search.js（英文/数字切词 + 中日韩重叠二元组；双引号短语；BM25 k1=1.2 b=0.75，标题 ×2.5、heading ×1.6；snippet 命中词前后约 60 字；1 万 chunk 秒级）
- T4 库管理与 CLI：libraries.js（add/remove/list/resolve）；cli.js（add/remove/list/index/search/stats、--json、中文报错、非 0 退出码）
- T5 MCP 服务：mcp.js（stdio + Streamable HTTP POST /mcp；initialize 协商、tools/list 暴露 6 个工具、tools/call；错误码 -32700/-32601/-32602；未知工具/坏参数 isError；GET /health；默认 127.0.0.1:4318，非 POST 405）
- T6 多客户端接入：install.js（qoder-cn/workbuddy/codebuddy/cursor/claude-code/codex 6 目标；幂等合并、保留其他项、首次备份 .docdex.bak、codex 托管块替换、--uninstall、--print/--dry-run）
- T7 本地检索面板：serve.js（GET / 单页零依赖原生 CSS/JS、深浅色、命中高亮、点击展开原文、textContent 防 XSS；/api/search、/api/read JSON 接口与参数校验）
- T8 文档：README、docs/mcp-tools.md、本文件
