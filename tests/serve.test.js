// T7 验收：本地检索面板（/、/api/search、/api/read、400/404、页面可用）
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-serve-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function get(port, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: urlPath }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
    }).on("error", reject);
  });
}

function post(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/" }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function startServe(home) {
  const proc = spawn(process.execPath, [BIN, "serve", "--port", "0"], { env: { ...process.env, DOCDEX_HOME: home } });
  let port = null;
  let buf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (d) => {
    buf += d;
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
    if (m && port === null) port = Number(m[1]);
  });
  const deadline = Date.now() + 10000;
  while (port === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.ok(port !== null, "serve 应打印端口");
  return { proc, port };
}

test("面板：GET / 返回单页 HTML（无外链、含搜索框与库下拉）", async (t) => {
  const home = tmpHome(t);
  const { proc, port } = await startServe(home);
  try {
    const page = await get(port, "/");
    assert.equal(page.status, 200);
    assert.ok(page.headers["content-type"].includes("text/html"));
    assert.ok(page.body.includes("docdex 本地检索面板"));
    assert.ok(page.body.includes('id="q"'), "应有搜索框");
    assert.ok(page.body.includes('id="library"'), "应有库下拉");
    assert.ok(page.body.includes("prefers-color-scheme"), "应支持深浅色");
    assert.ok(!/src="http|href="http/.test(page.body), "不应引用外链资源");
  } finally {
    proc.kill();
  }
});

test("面板：/api/search 检索结果、缺 q 400、未知库 404", async (t) => {
  const home = tmpHome(t);
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-savelib-"));
  fs.writeFileSync(path.join(lib, "指南.md"), "# 使用指南\n\nBM25 检索算法简介\n");
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 1,
    libraries: { demo: { name: "demo", path: lib, addedAt: new Date().toISOString() } },
  }));
  // 建索引（检索依赖索引）
  await new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, "index", "demo"], { env: { ...process.env, DOCDEX_HOME: home } });
    p.on("close", resolve);
  });
  const { proc, port } = await startServe(home);
  try {
    const missing = await get(port, "/api/search");
    assert.equal(missing.status, 400);
    const badLib = await get(port, "/api/search?q=BM25&library=nope");
    assert.equal(badLib.status, 404);
    const r = await get(port, "/api/search?q=BM25");
    assert.equal(r.status, 200);
    const data = JSON.parse(r.body);
    assert.ok(Array.isArray(data.results) && data.results.length >= 1);
    assert.ok(data.results[0].path.includes("指南.md"));
    assert.ok(data.results[0].snippet.length > 0);
    const limited = await get(port, "/api/search?q=BM25&limit=1");
    assert.equal(JSON.parse(limited.body).results.length, 1);
  } finally {
    proc.kill();
  }
});

test("面板：/api/read 返回带行号原文、缺 path 400、不存在 404", async (t) => {
  const home = tmpHome(t);
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-savelib-"));
  fs.writeFileSync(path.join(lib, "指南.md"), "# 使用指南\n\nBM25 检索算法简介\n");
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 1,
    libraries: { demo: { name: "demo", path: lib, addedAt: new Date().toISOString() } },
  }));
  // 需要索引存在：建索引
  await new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, "index", "demo"], { env: { ...process.env, DOCDEX_HOME: home } });
    p.on("close", resolve);
  });
  const { proc, port } = await startServe(home);
  try {
    const missing = await get(port, "/api/read");
    assert.equal(missing.status, 400);
    const notFound = await get(port, "/api/read?path=" + encodeURIComponent("没有.md"));
    assert.equal(notFound.status, 404);
    const r = await get(port, "/api/read?path=" + encodeURIComponent("指南.md") + "&start_line=1&end_line=2");
    assert.equal(r.status, 200);
    const data = JSON.parse(r.body);
    assert.equal(data.lines[0].n, 1);
    assert.equal(data.lines[0].text, "# 使用指南");
    assert.equal(data.lines[1].n, 2);
    assert.equal(data.lines[1].text, "");
  } finally {
    proc.kill();
  }
});

test("面板：未知路径 404、非 GET 405、/api/libraries 列表", async (t) => {
  const home = tmpHome(t);
  const { proc, port } = await startServe(home);
  try {
    const notFound = await get(port, "/whatever");
    assert.equal(notFound.status, 404);
    const postResp = await post(port);
    assert.equal(postResp.status, 405);
    const libs = await get(port, "/api/libraries");
    assert.equal(libs.status, 200);
    assert.deepEqual(JSON.parse(libs.body).libraries, []);
  } finally {
    proc.kill();
  }
});
