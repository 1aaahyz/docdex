// T1 验收：文本抽取层（md/txt/html/docx、BOM/CRLF、docx 现造最小包）
import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import {
  extractText,
  extractTextDetailed,
  htmlToText,
  normalizeText,
  parseDocxXml,
  decodeTextBuffer,
} from "../src/extract.js";
import { readZipEntries, isUnsafeZipEntryName, ZipError } from "../src/zip.js";

// ---- 测试内现造最小 ZIP（stored / deflate 均可） ----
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
    local.writeUInt32LE(0, 14); // crc（本测试不校验）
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
  return buildZip([
    { name: "[Content_Types].xml", data: "<types/>", method: 8 },
    { name: "word/document.xml", data: xml, method: 8 },
  ]);
}

test("md / txt 原样规范化（BOM、CRLF、CR）", () => {
  const md = extractText("a.md", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# 标题\r\n\r\n正文第一行\r第二行\r\n")]));
  assert.equal(md, "# 标题\n\n正文第一行\n第二行\n");
  const txt = extractText("notes.txt", Buffer.from("纯文本A\r\n纯文本B\r\n"));
  assert.equal(txt, "纯文本A\n纯文本B\n");
});

test("html 去 script/style/标签、块级转换行、实体解码", () => {
  const html =
    "<html><head><style>.x{color:red}</style><script>var a=1;</script></head>" +
    "<body><h1>标题&amp;副标题</h1><p>第一段&nbsp;内容</p><ul><li>项目一</li><li>项目二</li></ul>" +
    "<p>第二段 &lt;b&gt;加粗&lt;/b&gt; 与 &#x4e2d; &#25991;</p></body></html>";
  const text = extractText("page.html", Buffer.from(html, "utf8"));
  assert.ok(!text.includes("script") && !text.includes("style") && !text.includes("var a=1"));
  assert.ok(text.includes("标题&副标题"));
  assert.ok(text.includes("第一段 内容"));
  assert.ok(text.includes("项目一") && text.includes("项目二"));
  assert.ok(text.includes("第二段 <b>加粗</b> 与 中 文"));
  assert.ok(text.split("\n").length >= 5, "块级标签应转换行");
});

test("htm 与 BOM 处理", () => {
  const text = extractText("page.htm", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("<p>你好</p>")]));
  assert.equal(text, "你好");
});

test("docx：w:p 换段、w:t 取文字、w:tab 转空格", () => {
  const docx = minimalDocx(
    "<w:p><w:r><w:t>第一段</w:t></w:r></w:p>" +
    "<w:p><w:r><w:t>第二段</w:t><w:tab/><w:t>制表内容</w:t></w:r></w:p>" +
    "<w:p><w:r><w:t>第三段</w:t></w:r><w:r><w:tab/></w:r></w:p>"
  );
  const text = extractText("doc.docx", docx);
  assert.equal(text, "第一段\n第二段 制表内容\n第三段 ");
});

test("docx：嵌套 run 与 xml:space=preserve", () => {
  const docx = minimalDocx(
    '<w:p><w:r><w:t xml:space="preserve">  前后空格  </w:t></w:r><w:r><w:t>续</w:t></w:r></w:p>'
  );
  assert.equal(extractText("d.docx", docx), "  前后空格  续");
});

test("docx：实体解码", () => {
  const docx = minimalDocx('<w:p><w:r><w:t>a &amp; b &lt;c&gt;</w:t></w:r></w:p>');
  assert.equal(extractText("d.docx", docx), "a & b <c>");
});

test("docx：只有 document.xml 条目缺失时报错", () => {
  const zip = buildZip([{ name: "other.xml", data: "<x/>", method: 0 }]);
  assert.throws(() => extractText("d.docx", zip), /找不到条目/);
});

test("损坏的 docx（伪 zip）抛 ZipError，索引器据此记入 skipped", () => {
  assert.throws(() => extractText("d.docx", Buffer.from("这不是一个zip文件")), ZipError);
});

test("zip.js：stored 与 deflate 混合读取、wanted 过滤", () => {
  const zip = buildZip([
    { name: "a.txt", data: "hello", method: 0 },
    { name: "b.txt", data: "world", method: 8 },
    { name: "big.bin", data: Buffer.alloc(64, 1), method: 0 },
  ]);
  const all = readZipEntries(zip);
  assert.deepEqual(all.map((e) => e.name).sort(), ["a.txt", "b.txt", "big.bin"]);
  assert.equal(all[0].data.toString(), "hello");
  assert.equal(all[1].data.toString(), "world");
  const onlyA = readZipEntries(zip, { wanted: ["a.txt"] });
  assert.deepEqual(onlyA.map((e) => e.name), ["a.txt"]);
});

test("zip.js：路径穿越与绝对路径被拒绝", () => {
  assert.ok(isUnsafeZipEntryName("../evil.txt"));
  assert.ok(isUnsafeZipEntryName("/abs/evil.txt"));
  assert.ok(isUnsafeZipEntryName("C:/abs/evil.txt"));
  assert.ok(isUnsafeZipEntryName("docs/../../evil.txt"));
  assert.ok(!isUnsafeZipEntryName("word/document.xml"));
  assert.ok(!isUnsafeZipEntryName("docs/notes.md"));
  const zip = buildZip([{ name: "../evil.txt", data: "x", method: 0 }]);
  assert.throws(() => readZipEntries(zip), /路径不安全/);
});

test("zip.js：条目超限与损坏包报错", () => {
  const zip = buildZip([{ name: "a.txt", data: "x".repeat(9 * 1024 * 1024), method: 0 }]);
  assert.throws(() => readZipEntries(zip, { maxEntryBytes: 8 * 1024 * 1024 }), /条目过大/);
  assert.throws(() => readZipEntries(Buffer.from("garbage-not-a-zip")), /不是有效的 ZIP/);
});

test("normalizeText 与 htmlToText 可独立使用", () => {
  assert.equal(normalizeText("\uFEFFabc\r\n\r\ndef"), "abc\n\ndef");
  assert.equal(htmlToText("<p>one</p><p>two</p>"), "one\n\ntwo");
  assert.equal(parseDocxXml("<w:p><w:r><w:t>空</w:t></w:r></w:p><w:p/>"), "空");
});

test("编码探测：UTF-8 正常；GBK 兜底解码并记录 encoding", () => {
  // "你好 BM25" 的 GBK 字节（你好 = C4 E3 BA C3）
  const gbkBuf = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x20, 0x42, 0x4d, 0x32, 0x35]);
  const utf8 = decodeTextBuffer(Buffer.from("你好 BM25", "utf8"));
  assert.equal(utf8.text, "你好 BM25");
  assert.equal(utf8.encoding, "utf8");
  const gbk = decodeTextBuffer(gbkBuf);
  assert.equal(gbk.text, "你好 BM25");
  assert.equal(gbk.encoding, "gbk");
  // extractText 对 md/txt 走编码探测，html 走编码探测 + 抽取
  assert.equal(extractText("gbk.txt", gbkBuf), "你好 BM25");
  assert.equal(extractText("gbk.html", Buffer.concat([gbkBuf, Buffer.from("<p>!</p>")])), "你好 BM25!");
  const detailed = extractTextDetailed("any.txt", Buffer.from([0xff, 0xfe, 0xfd]));
  assert.equal(detailed.encoding, "gbk");
});
