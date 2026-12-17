// T5 验收：MCP stdio（initialize/tools/list/tools/call/错误用例）+ HTTP 端到端
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const BIN = fileURLToPath(new URL("../bin/docdex.js", import.meta.url));

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-mcp-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function makeLib(home) {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-mcplib-"));
  fs.writeFileSync(path.join(lib, "指南.md"), "# 使用指南\n\nBM25 检索算法简介\n\n## 安装\n\n请先安装依赖\n");
  fs.writeFileSync(path.join(lib, "笔记.txt"), "倒排索引 日常记录\n");
  return lib;
}

class StdioClient {
  constructor(home) {
    this.proc = spawn(process.execPath, [BIN, "mcp"], { env: { ...process.env, DOCDEX_HOME: home } });
    this.lines = [];
    this.waiters = [];
    this.buffer = "";
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (d) => {
      this.buffer += d;
      let idx;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        const w = this.waiters.shift();
        if (w) w.resolve(line);
        else this.lines.push(line);
      }
    });
    this.proc.stderr.on("data", () => {}); // 丢弃 stderr
  }
  send(obj) {
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }
  sendRaw(line) {
    this.proc.stdin.write(line + "\n");
  }
  next() {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve) => this.waiters.push({ resolve }));
  }
  close() {
    this.proc.stdin.end();
    this.proc.on("exit", () => {});
  }
}

function request(client, obj) {
  client.send(obj);
  return client.next().then((line) => JSON.parse(line));
}

test("stdio：initialize / notifications / ping / tools/list / tools/call 全流程", async (t) => {
  const home = tmpHome(t);
  const lib = makeLib(home);
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 1,
    libraries: { demo: { name: "demo", path: lib, addedAt: new Date().toISOString() } },
  }));
  // 预先建索引（通过 CLI index）
  await new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, "index", "demo"], { env: { ...process.env, DOCDEX_HOME: home } });
    p.on("close", resolve);
  });

  const client = new StdioClient(home);
  const init = await request(client, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal(init.result.serverInfo.name, "docdex");
  assert.equal(init.result.serverInfo.version, "0.1.0");
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.ok(init.result.capabilities.tools);

  client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const ping = await request(client, { jsonrpc: "2.0", id: 2, method: "ping" });
  assert.deepEqual(ping.result, {});

  const tools = await request(client, { jsonrpc: "2.0", id: 3, method: "tools/list" });
  const names = tools.result.tools.map((x) => x.name).sort();
  assert.deepEqual(names, ["library_stats", "list_docs", "outline_doc", "read_doc", "reindex", "search_docs"]);
  // 内容型工具 description 应含引用提示（list/library_stats/reindex 为元信息工具，不强制）
  for (const name of ["search_docs", "read_doc", "outline_doc"]) {
    const tool = tools.result.tools.find((x) => x.name === name);
    assert.ok(tool.description.includes("回答时请引用 文件路径 第X行"), `${name} description 应含引用提示`);
  }

  const search = await request(client, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search_docs", arguments: { query: "BM25" } } });
  assert.equal(search.result.isError, undefined);
  const text = search.result.content[0].text;
  assert.ok(text.includes("[demo]") && text.includes("指南.md"));
  assert.ok(text.includes("> "));
  assert.ok(text.includes("read_doc"));

  // search_docs 返回相对路径 → read_doc 用该路径能读到原文
  const searchJson = await request(client, {
    jsonrpc: "2.0", id: 4.5, method: "tools/call",
    params: { name: "search_docs", arguments: { query: "安装" } },
  });
  assert.ok(!/^[A-Za-z]:/i.test(searchJson.result.content[0].text), "search_docs 输出应为相对路径");
  const readByRel = await request(client, {
    jsonrpc: "2.0", id: 4.6, method: "tools/call",
    params: { name: "read_doc", arguments: { path: "指南.md" } },
  });
  assert.ok(readByRel.result.content[0].text.includes("1| # 使用指南"), "用相对路径 read_doc 应成功");

  const cnSearch = await request(client, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "search_docs", arguments: { query: "倒排" } } });
  assert.ok(cnSearch.result.content[0].text.includes("笔记.txt"));

  const read = await request(client, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "read_doc", arguments: { path: "指南.md" } } });
  const readText = read.result.content[0].text;
  assert.ok(/1\| # 使用指南/.test(readText));
  assert.ok(readText.includes("2| "));
  assert.ok(readText.includes("BM25 检索算法简介"));

  const readRange = await request(client, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read_doc", arguments: { path: "指南.md", start_line: 5, end_line: 5 } } });
  assert.ok(readRange.result.content[0].text.includes("5| ## 安装"));

  // 未知工具 → isError
  const unknown = await request(client, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "no_such_tool", arguments: {} } });
  assert.equal(unknown.result.isError, true);

  // 坏参数 → isError
  const badArgs = await request(client, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "search_docs", arguments: {} } });
  assert.equal(badArgs.result.isError, true);
  assert.ok(badArgs.result.content[0].text.includes("参数错误"));

  // 坏 JSON → -32700
  client.sendRaw("{not json");
  const parseErr = await client.next();
  assert.equal(JSON.parse(parseErr).error.code, -32700);

  // 未知方法 → -32601
  const unknownMethod = await request(client, { jsonrpc: "2.0", id: 10, method: "resources/list" });
  assert.equal(unknownMethod.error.code, -32601);

  // stdout 只输出协议 JSON
  assert.ok(client.lines.every((l) => { try { JSON.parse(l); return true; } catch { return false; } }));

  client.close();
});

test("stdio：read_doc 不存在返回 isError；list_docs / outline_doc / library_stats / reindex", async (t) => {
  const home = tmpHome(t);
  const lib = makeLib(home);
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 1,
    libraries: { demo: { name: "demo", path: lib, addedAt: new Date().toISOString() } },
  }));
  await new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, "index", "demo"], { env: { ...process.env, DOCDEX_HOME: home } });
    p.on("close", resolve);
  });

  const client = new StdioClient(home);
  const miss = await request(client, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_doc", arguments: { path: "没有.md" } } });
  assert.equal(miss.result.isError, true);

  const outline = await request(client, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "outline_doc", arguments: { path: "指南.md" } } });
  const outlineText = outline.result.content[0].text;
  assert.ok(outlineText.includes("# 使用指南"));
  assert.ok(outlineText.includes("第 1 行"));
  assert.ok(outlineText.includes("## 安装"));

  const outlineTxt = await request(client, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "outline_doc", arguments: { path: "笔记.txt" } } });
  assert.ok(outlineTxt.result.content[0].text.includes("L1"));

  const list = await request(client, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_docs", arguments: { library: "demo" } } });
  const listText = list.result.content[0].text;
  assert.ok(listText.includes("指南.md") && listText.includes("字符"));

  const stats = await request(client, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "library_stats", arguments: {} } });
  const statsText = stats.result.content[0].text;
  assert.ok(statsText.includes("「demo」"));
  assert.ok(statsText.includes("chunk"));

  const reindex = await request(client, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "reindex", arguments: { library: "demo" } } });
  const reindexText = JSON.parse(reindex.result.content[0].text);
  assert.deepEqual(reindexText, { added: 0, updated: 0, removed: 0, unchanged: 2, libraries: ["demo：+0 ~0 -0 =2"] });

  client.close();
});

function httpReq(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {} }, (res) => {
      let buf = "";
      res.on("data", (d) => (buf += d));
      res.on("end", () => resolve({ status: res.statusCode, body: buf, headers: res.headers }));
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

test("HTTP：POST /mcp、GET /health、非 POST 405", async (t) => {
  const home = tmpHome(t);
  const lib = makeLib(home);
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 1,
    libraries: { demo: { name: "demo", path: lib, addedAt: new Date().toISOString() } },
  }));
  await new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, "index", "demo"], { env: { ...process.env, DOCDEX_HOME: home } });
    p.on("close", resolve);
  });

  const proc = spawn(process.execPath, [BIN, "mcp", "--http", "--port", "0"], { env: { ...process.env, DOCDEX_HOME: home } });
  let port = null;
  const stdoutBuf = { s: "" };
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (d) => {
    stdoutBuf.s += d;
    const m = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(stdoutBuf.s);
    if (m && port === null) port = Number(m[1]);
  });
  await new Promise((resolve) => proc.on("spawn", resolve));
  const deadline = Date.now() + 10000;
  while (port === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.ok(port !== null, "应打印实际监听端口");

  try {
    const health = await httpReq(port, "GET", "/health");
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });

    const init = await httpReq(port, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    assert.equal(init.status, 200);
    assert.equal(init.headers["content-type"], "application/json");
    assert.equal(JSON.parse(init.body).result.serverInfo.name, "docdex");

    const tools = await httpReq(port, "POST", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(JSON.parse(tools.body).result.tools.length, 6);

    const call = await httpReq(port, "POST", "/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_docs", arguments: { query: "BM25" } } });
    const parsed = JSON.parse(call.body);
    assert.ok(parsed.result.content[0].text.includes("指南.md"));

    const stats = await httpReq(port, "POST", "/mcp", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "library_stats", arguments: {} } });
    assert.ok(JSON.parse(stats.body).result.content[0].text.includes("「demo」"));

    const badJson = await new Promise((resolve) => {
      const payload = "{bad json";
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, (res) => {
        let b = "";
        res.on("data", (d) => (b += d));
        res.on("end", () => resolve({ status: res.statusCode, body: b }));
      });
      req.write(payload);
      req.end();
    });
    assert.equal(JSON.parse(badJson.body).error.code, -32700);

    const notPost = await httpReq(port, "GET", "/mcp");
    assert.equal(notPost.status, 405);
    const put = await httpReq(port, "PUT", "/mcp", {});
    assert.equal(put.status, 405);
  } finally {
    proc.kill();
  }
});
