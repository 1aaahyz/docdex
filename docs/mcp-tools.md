# docdex MCP 工具参考

docdex 通过 MCP 暴露 6 个工具。所有内容型工具的 description 均要求 AI"回答时请引用 文件路径 第X行"。
协议：JSON-RPC 2.0（initialize / notifications/initialized / ping / tools/list / tools/call）；
stdio 按行读写 JSON（stdout 只有协议 JSON）；HTTP 为 `POST /mcp` 无状态 JSON 响应，`GET /health` 健康检查。

---

## search_docs

全文检索，返回带出处的片段。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | | --- |
| `query` | string | ✅ | 关键词，多个词空格分隔；双引号内为精确短语 |
| `library` | string | | 限定资料库名（省略 = 全部库） |
| `limit` | integer | | 返回条数，默认 8，最大 20 |
| `path_prefix` | string | | 只检索路径包含该前缀的文件 |

返回（文本）：

```
1. [工作笔记] docs/guide.md · 使用指南 · L3-L3 · 4.28
   > BM25 检索算法简介……

提示：可用 read_doc 读取原文（回答时请引用 文件路径 第X行）。
```

（`path` 为相对路径，统一用 `/` 分隔；`read_doc` 同时接受相对路径与绝对路径。）

打分：BM25（k1=1.2, b=0.75），标题命中 ×2.5，heading 命中 ×1.6，短语命中额外加分；单字 CJK 查询（如「检」）在 BM25 未命中时按正文子串兜底召回（固定分 1，标题含该字 ×2.5）。

## read_doc

按行读取文档原文（带行号，格式「行号| 原文」）。

> **行号基准 = 抽取文本**：`.docx` / `.html` / `.htm` 按抽取层文本计行（与 `search_docs` 引用口径一致）；`.md` / `.txt` 按编码探测后的原文计行。AI 引用「文件 第X行」时按此口径读取，内容与检索命中一致。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | | --- |
| `path` | string | ✅ | 文档路径（search_docs 结果中的 path） |
| `library` | string | | 多库匹配同一路径时需指定 |
| `start_line` | integer | | 起始行号，默认 1 |
| `end_line` | integer | | 结束行号，默认最多 200 行；**显式传入同样受单次 400 行上限约束**，超出截断并提示 |

返回（文本）：

```
1| # 使用指南
2|
3| BM25 检索算法简介
```

限制：单次上限 400 行 / 24000 字符，超出截断并提示分段读取；文件不存在返回 `isError`。

## outline_doc

文档大纲。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | | --- |
| `path` | string | ✅ | 文档路径 |
| `library` | string | | 多库匹配时需指定 |

返回：Markdown 文件为标题树（`## 安装（第 5 行）`）；其他文件为段落 / 前若干行首句大纲（`首句…（L1）`）。

## list_docs

列出已索引文件。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | | --- |
| `library` | string | | 限定资料库 |
| `path_prefix` | string | | 路径前缀过滤 |
| `limit` | integer | | 默认 50，最大 200 |

返回（文本）：`  guide.md · 使用指南 · 120 字符 · 2026-…`（每库一组）。

## library_stats

各资料库统计。无参数。

返回（文本）：

```
「工作笔记」 D:\docs
  文件 12 · chunk 86 · 索引 45032 字节
  构建时间 2026-12-17T09:00:00.000Z
  跳过 privacy 2，tooLarge 1
  GBK 解码收录 1 个文件（UTF-8 校验失败后按 GBK 兜底解码）
```

> `GBK 解码收录 N`：N 个文件不是 UTF-8，按 GBK 兜底解码后正常收录（仅统计展示，不属于跳过）。

## reindex

增量重建索引。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | | --- |
| `library` | string | | 省略 = 全部库 |
| `force` | boolean | | true 时强制全量重建 |

返回（JSON 文本）：

```json
{
  "added": 1,
  "updated": 0,
  "removed": 0,
  "unchanged": 11,
  "libraries": ["工作笔记：+1 ~0 -0 =11"]
}
```

## library 省略规则

- `search_docs` / `list_docs` / `library_stats` / `reindex`：library 省略时覆盖全部库。
- `read_doc` / `outline_doc`：在所有库按 path 匹配，唯一才生效；多个匹配返回 `isError` 并提示指定 library。

## 错误约定

- 解析失败：JSON-RPC 错误码 `-32700`；未知方法 `-32601`；参数错误 `-32602`。
- 未知工具 / 工具参数校验失败：返回**结果**（非 JSON-RPC error），`isError: true`，text 以"参数错误："或"找不到文档："开头。
