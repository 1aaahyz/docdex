// T2 验收：扫描 / 忽略 / 分块 / 增量索引 / 原子写
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { docdexHome, ensureHome, indexPath } from "../src/paths.js";
import { buildIndex, loadIndex, chunkFile, scanLibrary } from "../src/indexer.js";
import { extractText } from "../src/extract.js";

// ---- 测试内现造最小 docx ----
function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const file of entries) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), "utf8");
    const payload = file.method === 0 ? data : zlib.deflateRawSync(data);
    const method = file.method === 0 ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, payload);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

function minimalDocx(paragraphXml) {
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${paragraphXml}</w:body></w:document>`;
  return buildZip([{ name: "word/document.xml", data: xml, method: 8 }]);
}

function withTempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-indexer-"));
  process.env.DOCDEX_HOME = home;
  t.after(() => {
    delete process.env.DOCDEX_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test("paths.js：DOCDEX_HOME 覆盖与默认值", async (t) => {
  const home = withTempHome(t);
  assert.equal(docdexHome(), home);
  delete process.env.DOCDEX_HOME;
  const def = docdexHome({});
  assert.ok(def.endsWith(path.join(".docdex")));
  process.env.DOCDEX_HOME = home;
});

test("扫描：忽略规则（隐藏目录、node_modules、隐私、二进制、超限、损坏 docx）", async (t) => {
  const home = withTempHome(t);
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-lib-"));
  fs.mkdirSync(path.join(lib, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(lib, ".hidden"), { recursive: true });
  fs.writeFileSync(path.join(lib, "node_modules", "pkg", "x.md"), "不应索引");
  fs.writeFileSync(path.join(lib, ".hidden", "h.md"), "不应索引");
  fs.writeFileSync(path.join(lib, ".env"), "SECRET=1");
  fs.writeFileSync(path.join(lib, "id_rsa.pem"), "fake");
  fs.writeFileSync(path.join(lib, "secrets.txt"), "fake");
  fs.writeFileSync(path.join(lib, "CREDENTIALS.json"), "fake");
  fs.writeFileSync(path.join(lib, "big.md"), Buffer.alloc(2 * 1024 * 1024 + 10, 65));
  fs.writeFileSync(path.join(lib, "binary.md"), Buffer.concat([Buffer.from("头部"), Buffer.from([0x00, 0x01]), Buffer.from("尾部")]));
  fs.writeFileSync(path.join(lib, "corrupt.docx"), Buffer.from("不是zip"));
  fs.writeFileSync(path.join(lib, "guide.md"), "# 指南\n\n正文\n");

  const { files, skipped } = scanLibrary(lib);
  assert.deepEqual(files.map((f) => f.rel), ["guide.md"]);
  assert.equal(skipped.privacy, 4); // .env、id_rsa.pem、secrets.txt、CREDENTIALS.json（credentials* 先于扩展名匹配）
  assert.equal(skipped.unsupported, 0);
  assert.equal(skipped.tooLarge, 1);
  assert.equal(skipped.binary, 1);
  assert.equal(skipped.parseError, 1);
});

test("隐私跳过加宽：secret/token/aws-credentials 默认跳过，词边界不误伤", async (t) => {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-privacy-"));
  fs.writeFileSync(path.join(lib, "secret.md"), "不应索引");
  fs.writeFileSync(path.join(lib, "token.md"), "不应索引");
  fs.writeFileSync(path.join(lib, "aws-credentials.md"), "不应索引");
  fs.writeFileSync(path.join(lib, "passwords.txt"), "不应索引");
  fs.writeFileSync(path.join(lib, "awesome.md"), "词边界不应误伤：应索引");
  fs.writeFileSync(path.join(lib, "flaws.md"), "词边界不应误伤：应索引");
  fs.writeFileSync(path.join(lib, "guide.md"), "# 指南\n\n正文\n");
  fs.writeFileSync(path.join(lib, "aws-guide.md"), "云服务笔记：应索引");
  fs.writeFileSync(path.join(lib, "github-actions.md"), "CI 笔记：应索引");

  const { files, skipped } = scanLibrary(lib);
  assert.deepEqual(files.map((f) => f.rel), ["awesome.md", "aws-guide.md", "flaws.md", "github-actions.md", "guide.md"]);
  assert.equal(skipped.privacy, 4); // secret.md / token.md / aws-credentials.md / passwords.txt
});

test("隐私覆盖开关：DOCDEX_INCLUDE_SENSITIVE=1 时敏感文件可索引", async (t) => {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-override-"));
  fs.writeFileSync(path.join(lib, "secret.md"), "内容");
  const prev = process.env.DOCDEX_INCLUDE_SENSITIVE;
  process.env.DOCDEX_INCLUDE_SENSITIVE = "1";
  try {
    const { files, skipped } = scanLibrary(lib);
    assert.deepEqual(files.map((f) => f.rel), ["secret.md"]);
    assert.equal(skipped.privacy, 0);
  } finally {
    if (prev === undefined) delete process.env.DOCDEX_INCLUDE_SENSITIVE;
    else process.env.DOCDEX_INCLUDE_SENSITIVE = prev;
  }
});

test("GBK 夹具：UTF-8 校验失败按 GBK 兜底解码并计入 gbk 统计", async (t) => {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-gbk-"));
  // "你好 BM25" 的 GBK 字节（你好 = C4 E3 BA C3）
  fs.writeFileSync(path.join(lib, "gbk.txt"), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x20, 0x42, 0x4d, 0x32, 0x35]));
  fs.writeFileSync(path.join(lib, "utf8.md"), "# 标题\n\n正文内容\n");

  const { files, skipped } = scanLibrary(lib);
  assert.deepEqual(files.map((f) => f.rel), ["gbk.txt", "utf8.md"]);
  assert.equal(skipped.gbk, 1);
  const gbkFile = files.find((f) => f.rel === "gbk.txt");
  assert.equal(gbkFile.title, "gbk");
  assert.ok(gbkFile.chunks[0].text.includes("你好 BM25"), "GBK 内容应正确解码");
});

test("分块：Markdown 按标题与空行切段（标题自成一块）、行号与标题路径正确", () => {
  const text = "# 使用指南\n\n第一段内容\n\n## 安装\n\n安装说明内容\n\n### 细节\n\n细节内容\n";
  const { title, chunks } = chunkFile("guide.md", text);
  assert.equal(title, "使用指南");
  assert.equal(chunks.length, 6);
  assert.deepEqual(
    chunks.map((c) => [c.lineStart, c.lineEnd, c.heading]),
    [
      [1, 1, "使用指南"],
      [3, 3, "使用指南"],
      [5, 5, "使用指南 > 安装"],
      [7, 7, "使用指南 > 安装"],
      [9, 9, "使用指南 > 安装 > 细节"],
      [11, 11, "使用指南 > 安装 > 细节"],
    ]
  );
  assert.equal(chunks[0].text, "# 使用指南");
  assert.equal(chunks[3].text, "安装说明内容");
});

test("分块：丢弃纯符号 chunk（---、***、___、=== 等分隔线），其余内容与行号不变", () => {
  const text = "# 标题\n\n正文内容\n\n---\n\n***\n\n___\n\n====\n\n真实段落内容\n";
  const { title, chunks } = chunkFile("noise.md", text);
  assert.equal(title, "标题");
  // 纯符号块被丢弃；标题块、正文块、真实段落保留
  assert.ok(chunks.length >= 3);
  for (const c of chunks) {
    assert.ok(/[\p{L}\p{N}]/u.test(c.text), `chunk 不应为纯符号：${JSON.stringify(c.text)}`);
  }
  const texts = chunks.map((c) => c.text);
  assert.ok(texts.some((t) => t.includes("正文内容")));
  assert.ok(texts.some((t) => t.includes("真实段落内容")));
  assert.ok(!texts.some((t) => /^[*=\-_#\s]+$/.test(t)), "不应有纯符号 chunk");
  // 保留 chunk 的行号不受丢弃影响（真实段落行号正确）
  const last = chunks[chunks.length - 1];
  assert.ok(last.text.includes("真实段落内容"));
  assert.ok(last.lineStart > 1 && last.lineEnd >= last.lineStart);
});

test("分块：无 H1 时标题取文件名；长段落硬切且行号连续", () => {
  const long = "x".repeat(800);
  const text = `${long}\n${long}\n${long}\n`;
  const { title, chunks } = chunkFile("notes.txt", text);
  assert.equal(title, "notes");
  assert.ok(chunks.length >= 2, "超过 1200 字符应切分为多个 chunk");
  assert.equal(chunks[0].lineStart, 1);
  assert.equal(chunks[chunks.length - 1].lineEnd, 3);
  for (let i = 1; i < chunks.length; i++) assert.equal(chunks[i].lineStart, chunks[i - 1].lineEnd + 1);
});

test("分块：docx 段落聚合与行号按段落顺序", () => {
  const docx = minimalDocx(
    "<w:p><w:r><w:t>段落一</w:t></w:r></w:p>" +
    "<w:p><w:r><w:t>段落二</w:t></w:r></w:p>"
  );
  const text = extractText("doc.docx", docx);
  const { title, chunks } = chunkFile("doc.docx", text);
  assert.equal(title, "doc");
  // 短段落聚合成一个 chunk，行号覆盖全部段落
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks.map((c) => [c.lineStart, c.lineEnd]), [[1, 2]]);
  assert.equal(chunks[0].text, "段落一\n段落二");
});

test("分块：docx 长文档按 1200 字符切分且行号连续", () => {
  const paras = Array.from({ length: 500 }, (_, i) => `<w:p><w:r><w:t>第${i}段内容文字</w:t></w:r></w:p>`).join("");
  const docx = minimalDocx(paras);
  const text = extractText("doc.docx", docx);
  const { chunks } = chunkFile("doc.docx", text);
  assert.ok(chunks.length > 1, "500 段应切分为多个 chunk");
  assert.equal(chunks[0].lineStart, 1);
  assert.equal(chunks[chunks.length - 1].lineEnd, 500);
  for (let i = 1; i < chunks.length; i++) assert.equal(chunks[i].lineStart, chunks[i - 1].lineEnd + 1);
});

test("增量索引：增 / 改 / 删 / 不变", async (t) => {
  const home = withTempHome(t);
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-lib-"));
  fs.writeFileSync(path.join(lib, "a.md"), "# A\n\n内容甲\n");
  fs.writeFileSync(path.join(lib, "b.txt"), "内容乙\n");
  fs.writeFileSync(path.join(lib, "c.docx"), minimalDocx("<w:p><w:r><w:t>内容丙</w:t></w:r></w:p>"));

  const first = buildIndex(home, "lib", lib);
  assert.equal(first.added, 3);
  assert.equal(first.updated, 0);
  assert.equal(first.removed, 0);
  assert.equal(first.unchanged, 0);

  // 第二次：无变化 → 全部 unchanged
  const second = buildIndex(home, "lib", lib);
  assert.equal(second.unchanged, 3);
  assert.equal(second.added, 0);

  // 修改 a.md → updated；删除 b.txt → removed
  const aPath = path.join(lib, "a.md");
  const before = fs.readFileSync(aPath);
  const modified = Buffer.from(before.toString().replace("内容甲", "内容甲改"), "utf8");
  fs.writeFileSync(aPath, modified);
  fs.rmSync(path.join(lib, "b.txt"));
  const third = buildIndex(home, "lib", lib);
  assert.equal(third.added, 0);
  assert.equal(third.updated, 1);
  assert.equal(third.removed, 1);
  assert.equal(third.unchanged, 1);

  // 索引可解析且契约字段齐全
  const index = loadIndex(home, "lib");
  assert.equal(index.version, 1);
  assert.equal(index.library, "lib");
  assert.equal(index.root, lib);
  assert.ok(index.builtAt);
  assert.ok(index.files["a.md"].sha256);
  assert.equal(index.files["a.md"].title, "A");
  assert.equal(index.files["b.txt"], undefined);
  assert.ok(Array.isArray(index.files["c.docx"].chunks));
});

test("原子写：写入后索引文件始终是合法 JSON", async (t) => {
  const home = withTempHome(t);
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-lib-"));
  fs.writeFileSync(path.join(lib, "x.md"), "内容\n");
  buildIndex(home, "lib", lib);
  const raw = fs.readFileSync(indexPath(home, "lib"), "utf8");
  const parsed = JSON.parse(raw); // 不抛错即原子写成功
  assert.equal(parsed.files["x.md"].chars, 3);
});

test("ensureHome 自动创建数据目录", async (t) => {
  const home = withTempHome(t);
  const fresh = path.join(home, "nested", "data");
  ensureHome(fresh);
  assert.ok(fs.statSync(fresh).isDirectory());
});
