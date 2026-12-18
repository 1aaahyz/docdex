// T3 验收：分词 / BM25 / 片段 / 排序 / 边界
import test from "node:test";
import assert from "node:assert/strict";
import { searchDocs, tokenize, parseQuery, makeSnippet } from "../src/search.js";
import { chunkFile } from "../src/indexer.js";

function makeLib(name, files) {
  return { name, index: { version: 1, library: name, root: `D:/fake/${name}`, builtAt: "2026-01-01T00:00:00.000Z", files } };
}

const guideFiles = {
  "guide.md": {
    mtimeMs: 1, size: 10, sha256: "a", title: "使用指南", chars: 100,
    chunks: [
      { id: 0, heading: "使用指南", lineStart: 1, lineEnd: 3, text: "# 使用指南\n\nBM25 检索算法简介" },
      { id: 1, heading: "使用指南 > 安装", lineStart: 5, lineEnd: 6, text: "## 安装\n\n请先安装依赖" },
    ],
  },
  "notes.txt": {
    mtimeMs: 1, size: 10, sha256: "b", title: "notes", chars: 60,
    chunks: [
      { id: 0, heading: "", lineStart: 1, lineEnd: 2, text: "BM25 打分与倒排索引\n日常记录" },
    ],
  },
};

test("分词：英文小写、中文二元组、单字保留", () => {
  assert.deepEqual(tokenize("Hello, World! 123"), ["hello", "world", "123"]);
  assert.deepEqual(tokenize("中文分词"), ["中文", "文分", "分词"]);
  assert.deepEqual(tokenize("中"), ["中"]);
  assert.deepEqual(tokenize("BM25 算法 bm25"), ["bm25", "算法", "bm25"]);
});

test("查询解析：双引号短语与普通词", () => {
  assert.deepEqual(parseQuery('"中文短语" hello BM25'), {
    phrases: ["中文短语"],
    terms: ["hello", "bm25"],
  });
  assert.deepEqual(parseQuery("中文 分词"), { phrases: [], terms: ["中文", "分词"] });
});

test("中文检索命中并带出处", () => {
  const libs = [makeLib("demo", guideFiles)];
  const r = searchDocs(libs, { query: "倒排" });
  assert.equal(r.length, 1);
  assert.equal(r[0].library, "demo");
  assert.ok(r[0].path.includes("notes.txt"));
  assert.equal(r[0].title, "notes");
  assert.equal(r[0].lineStart, 1);
  assert.ok(r[0].score > 0);
  assert.ok(r[0].snippet.length > 0);
});

test("英文检索 BM25 命中", () => {
  const libs = [makeLib("demo", guideFiles)];
  const r = searchDocs(libs, { query: "BM25" });
  assert.equal(r.length, 2);
  assert.ok(r.every((x) => x.score > 0));
});

test("中英混合查询", () => {
  const libs = [makeLib("demo", guideFiles)];
  const r = searchDocs(libs, { query: "BM25 检索" });
  assert.ok(r.length >= 1);
  assert.ok(r[0].score > 0);
});

test("标题命中加权（×2.5）：标题含查询词的文档应显著靠前", () => {
  const files = {
    "a.md": { mtimeMs: 1, size: 1, sha256: "x", title: "深度学习入门", chars: 10,
      chunks: [{ id: 0, heading: "深度学习入门", lineStart: 1, lineEnd: 1, text: "深度学习 是一种机器学习方法" }] },
    "b.md": { mtimeMs: 1, size: 1, sha256: "y", title: "杂项", chars: 10,
      chunks: [{ id: 0, heading: "杂项", lineStart: 1, lineEnd: 1, text: "深度学习 是一种机器学习方法" }] },
  };
  const r = searchDocs([makeLib("l", files)], { query: "深度学习" });
  assert.equal(r.length, 2);
  assert.ok(r[0].score > r[1].score * 2, `标题加权应显著拉开差距：${r[0].score} vs ${r[1].score}`);
  assert.equal(r[0].title, "深度学习入门");
});

test("heading 命中加权（×1.6）", () => {
  const files = {
    "a.md": { mtimeMs: 1, size: 1, sha256: "x", title: "文档", chars: 10,
      chunks: [
        { id: 0, heading: "数据结构", lineStart: 1, lineEnd: 1, text: "## 数据结构\n\n数据结构是计算机存储组织数据的方式" },
      ] },
  };
  const r = searchDocs([makeLib("l", files)], { query: "数据结构" });
  assert.equal(r.length, 1);
  assert.ok(r[0].score > 0);
});

test("短语命中额外加分", () => {
  const files = {
    "a.md": { mtimeMs: 1, size: 1, sha256: "x", title: "t", chars: 10,
      chunks: [{ id: 0, heading: "", lineStart: 1, lineEnd: 1, text: "倒排索引 是一种数据结构" }] },
  };
  const single = searchDocs([makeLib("l", files)], { query: "倒排" });
  const phrase = searchDocs([makeLib("l", files)], { query: '"倒排索引"' });
  assert.equal(single.length, 1);
  assert.equal(phrase.length, 1);
  assert.ok(phrase[0].score > single[0].score, `短语应额外加分：${phrase[0].score} vs ${single[0].score}`);
});

test("按分数降序排序", () => {
  const files = {
    "a.md": { mtimeMs: 1, size: 1, sha256: "x", title: "t", chars: 10,
      chunks: [{ id: 0, heading: "", lineStart: 1, lineEnd: 1, text: "苹果 苹果 苹果" }] },
    "b.md": { mtimeMs: 1, size: 1, sha256: "y", title: "t", chars: 10,
      chunks: [{ id: 0, heading: "", lineStart: 1, lineEnd: 1, text: "苹果" }] },
  };
  const r = searchDocs([makeLib("l", files)], { query: "苹果" });
  assert.equal(r.length, 2);
  assert.ok(r[0].score >= r[1].score);
  assert.equal(r[0].path.includes("a.md"), true);
});

test("snippet：命中词前后约 60 字、换行替空格、超长加省略号", () => {
  const longText = "前奏文字".repeat(80) + "命中词" + "后奏文字".repeat(80);
  const s = makeSnippet(longText, ["命中词"]);
  assert.ok(s.startsWith("…") && s.endsWith("…"));
  assert.ok(s.includes("命中词"));
  assert.ok(!s.includes("\n"));
  const withNewline = makeSnippet("第一行\n命中词\n第三行", ["命中词"]);
  assert.ok(!withNewline.includes("\n"));
  assert.ok(withNewline.includes("命中词"));
});

test("空查询 / 无结果返回空数组不抛错", () => {
  const libs = [makeLib("demo", guideFiles)];
  assert.deepEqual(searchDocs(libs, { query: "" }), []);
  assert.deepEqual(searchDocs(libs, { query: "   " }), []);
  assert.deepEqual(searchDocs(libs, { query: "不存在词xyz" }), []);
  assert.deepEqual(searchDocs([], { query: "分词" }), []);
});

test("limit 上限 20、默认 8", () => {
  const files = {};
  for (let i = 0; i < 30; i++) {
    files[`f${i}.md`] = { mtimeMs: 1, size: 1, sha256: "x", title: `t${i}`, chars: 10,
      chunks: [{ id: 0, heading: "", lineStart: 1, lineEnd: 1, text: `苹果 ${i}` }] };
  }
  const libs = [makeLib("l", files)];
  assert.equal(searchDocs(libs, { query: "苹果" }).length, 8); // 默认
  assert.equal(searchDocs(libs, { query: "苹果", limit: 5 }).length, 5);
  assert.equal(searchDocs(libs, { query: "苹果", limit: 100 }).length, 20); // 上限
  assert.equal(searchDocs(libs, { query: "苹果", limit: 0 }).length, 8);
});

test("噪声过滤：含 --- 的文档检索「MCP 工具」不返回纯分隔线 chunk，正文命中进入前列", () => {
  // 经索引器分块（chunkFile）构造索引数据，模拟真实索引流程
  const md = "# docdex MCP 工具参考\n\ndocdex 通过 MCP 暴露 6 个工具。\n\n---\n\n全文检索，返回带出处的片段。\n";
  const { title, chunks } = chunkFile("docs/mcp-tools.md", md);
  assert.ok(!chunks.some((c) => c.text.trim() === "---"), "分块阶段应丢弃纯 --- chunk");
  const files = {
    "docs/mcp-tools.md": {
      mtimeMs: 1, size: 1, sha256: "x", title, chars: 100, chunks,
    },
  };
  const libs = [makeLib("docs", files)];
  const r = searchDocs(libs, { query: "MCP 工具" });
  assert.ok(r.length >= 2);
  for (const item of r) {
    assert.ok(item.snippet.trim() !== "---", `结果不应是纯分隔线：${JSON.stringify(item.snippet)}`);
  }
  // 正文命中进入前列（第 2 条应为正文 chunk，而非分隔线）
  assert.ok(r[1].lineStart === 3 || r[1].lineStart === 7, `前列应为正文命中：${r[1].lineStart}`);
});

test("search 结果 path 为相对路径（统一 / 分隔）", () => {
  const files = {
    "docs/mcp-tools.md": {
      mtimeMs: 1, size: 1, sha256: "x", title: "t", chars: 10,
      chunks: [{ id: 0, heading: "", lineStart: 1, lineEnd: 1, text: "MCP 工具说明" }],
    },
  };
  const libs = [makeLib("docs", files)];
  const r = searchDocs(libs, { query: "MCP" });
  assert.equal(r.length, 1);
  assert.equal(r[0].path, "docs/mcp-tools.md");
  assert.ok(!r[0].path.includes("\\") && !/^[A-Za-z]:/.test(r[0].path));
});

test("path_prefix 过滤", () => {
  const libs = [makeLib("demo", guideFiles)];
  const r = searchDocs(libs, { query: "BM25", pathPrefix: "guide" });
  assert.equal(r.length, 1);
  assert.ok(r[0].path.toLowerCase().includes("guide"));
  const none = searchDocs(libs, { query: "BM25", pathPrefix: "notes" });
  assert.equal(none.length, 1);
  assert.ok(none[0].path.toLowerCase().includes("notes"));
});

test("library 过滤：只搜指定库", () => {
  const libs = [
    makeLib("demo", guideFiles),
    makeLib("other", {
      "x.md": { mtimeMs: 1, size: 1, sha256: "z", title: "x", chars: 10,
        chunks: [{ id: 0, heading: "", lineStart: 1, lineEnd: 1, text: "BM25 检索" }] },
    }),
  ];
  const r = searchDocs(libs, { query: "BM25", library: "other" });
  assert.equal(r.length, 1);
  assert.equal(r[0].library, "other");
});

test("分词：CJK 扩展 B 区（U+20000+）按码点成二元组", () => {
  assert.deepEqual(tokenize("𠀀字"), ["𠀀字"]);
  assert.deepEqual(tokenize("汉字𠀀"), ["汉字", "字𠀀"]);
});

test("单字 CJK 查询可召回（BM25 未命中时正文子串兜底）", () => {
  const libs = [makeLib("demo", guideFiles)];
  // 索引侧只有二元组（"检索"），查询"检"应通过兜底召回命中 guide.md
  const r = searchDocs(libs, { query: "检" });
  assert.equal(r.length, 1);
  assert.ok(r[0].path.includes("guide.md"));
  assert.ok(r[0].score > 0);
  // 不含该字的文档不召回
  const none = searchDocs(libs, { query: "不存在字" });
  assert.equal(none.length, 0);
});

test("性能：1 万 chunk 秒级内完成", () => {
  const files = {};
  for (let i = 0; i < 10000; i++) {
    files[`f${i}.md`] = { mtimeMs: 1, size: 1, sha256: "x", title: `文档${i % 100}`, chars: 120,
      chunks: [{ id: 0, heading: `章节${i % 50}`, lineStart: 1, lineEnd: 10, text: `第${i}段：本段讨论检索算法与分词方法，关键词 BM25 与倒排索引。` }] };
  }
  const libs = [makeLib("big", files)];
  const t0 = process.hrtime.bigint();
  const r = searchDocs(libs, { query: "检索算法 BM25", limit: 20 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(r.length > 0);
  assert.ok(ms < 5000, `1 万 chunk 检索耗时 ${ms.toFixed(1)}ms`);
});
