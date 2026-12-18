// T4 验收：CLI 全流程（临时 DOCDEX_HOME 下 add→index→search --json→stats→remove 与错误路径）
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BIN = fileURLToPath(new URL("../bin/docdex.js", import.meta.url));

function runCli(args, env) {
  const fullEnv = { ...process.env, ...env };
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], { env: fullEnv, encoding: "utf8" });
    return { code: 0, stdout };
  } catch (err) {
    return { code: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function makeLibDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `docdex-lib-${name}-`));
  fs.writeFileSync(path.join(dir, "指南.md"), "# 使用指南\n\nBM25 检索算法简介\n\n## 安装\n\n请先安装依赖\n");
  fs.writeFileSync(path.join(dir, "笔记.txt"), "倒排索引 日常记录\n");
  return dir;
}

test("add → index → search --json → stats → remove 全流程", async (t) => {
  const home = tmpHome(t);
  const env = { DOCDEX_HOME: home };
  const lib = makeLibDir("demo");

  const add = runCli(["add", lib, "--name", "demo"], env);
  assert.equal(add.code, 0);
  assert.ok(add.stdout.includes("已注册资料库「demo」"));

  // 首次 add 已建索引；增量无变化
  const again = runCli(["index", "demo"], env);
  assert.equal(again.code, 0);
  assert.ok(again.stdout.includes("未变 2"));

  const search = runCli(["search", "BM25", "--json"], env);
  assert.equal(search.code, 0);
  const results = JSON.parse(search.stdout);
  assert.ok(Array.isArray(results) && results.length >= 1);
  assert.ok(results[0].library === "demo");
  assert.ok(results[0].path.includes("指南.md"));
  assert.ok(results[0].score > 0);
  assert.ok(results[0].snippet.length > 0);

  const cn = runCli(["search", "倒排", "--json"], env);
  assert.equal(cn.code, 0);
  const cnResults = JSON.parse(cn.stdout);
  assert.ok(cnResults.some((r) => r.path.includes("笔记.txt")));

  const stats = runCli(["stats"], env);
  assert.equal(stats.code, 0);
  assert.ok(stats.stdout.includes("demo"));
  assert.ok(stats.stdout.includes("文件：2"));

  const list = runCli(["list"], env);
  assert.equal(list.code, 0);
  assert.ok(list.stdout.includes("demo"));

  const remove = runCli(["remove", "demo"], env);
  assert.equal(remove.code, 0);
  assert.ok(remove.stdout.includes("已删除资料库「demo」"));
  assert.ok(!fs.existsSync(path.join(home, "index", "demo.json")));
  const after = runCli(["list"], env);
  assert.ok(after.stdout.includes("还没有注册任何资料库"));
});

test("add 默认名称取文件夹名", async (t) => {
  const home = tmpHome(t);
  const lib = makeLibDir("mydocs");
  const r = runCli(["add", lib], { DOCDEX_HOME: home });
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes(`「${path.basename(lib)}」`), "默认名称应取文件夹名");
  assert.ok(fs.existsSync(path.join(home, "config.json")));
});

test("重复名称报错且退出码非 0", async (t) => {
  const home = tmpHome(t);
  const lib = makeLibDir("dup");
  runCli(["add", lib, "--name", "x"], { DOCDEX_HOME: home });
  const r = runCli(["add", lib, "--name", "x"], { DOCDEX_HOME: home });
  assert.notEqual(r.code, 0);
  assert.ok(r.stderr.includes("已存在"));
});

test("未知资料库报错（index / search --library / remove）", async (t) => {
  const home = tmpHome(t);
  const lib = makeLibDir("l1");
  runCli(["add", lib, "--name", "l1"], { DOCDEX_HOME: home });
  assert.notEqual(runCli(["index", "nope"], { DOCDEX_HOME: home }).code, 0);
  const s = runCli(["search", "BM25", "--library", "nope"], { DOCDEX_HOME: home });
  assert.notEqual(s.code, 0);
  assert.ok(s.stderr.includes("没有名为 nope"));
  const rm = runCli(["remove", "nope"], { DOCDEX_HOME: home });
  assert.notEqual(rm.code, 0);
});

test("空查询报错", async (t) => {
  const home = tmpHome(t);
  const lib = makeLibDir("q1");
  runCli(["add", lib, "--name", "q1"], { DOCDEX_HOME: home });
  const r = runCli(["search"], { DOCDEX_HOME: home });
  assert.notEqual(r.code, 0);
  assert.ok(r.stderr.includes("缺少查询词"));
});

test("add 不存在的路径报错", async (t) => {
  const home = tmpHome(t);
  const r = runCli(["add", "Z:/not-exist-xyz"], { DOCDEX_HOME: home });
  assert.notEqual(r.code, 0);
  assert.ok(r.stderr.includes("找不到路径"));
});

test("未知命令报错", async (t) => {
  const home = tmpHome(t);
  const r = runCli(["frobnicate"], { DOCDEX_HOME: home });
  assert.notEqual(r.code, 0);
  assert.ok(r.stderr.includes("暂不支持的命令"));
});

test("--help / --version 正常输出", () => {
  const help = runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.ok(help.stdout.includes("docdex add"));
  const ver = runCli(["--version"]);
  assert.equal(ver.code, 0);
  assert.ok(ver.stdout.includes("docdex "));
});

test("search --limit 生效", async (t) => {
  const home = tmpHome(t);
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-many-"));
  for (let i = 0; i < 12; i++) {
    fs.writeFileSync(path.join(lib, `f${i}.md`), `# 文档${i}\n\n苹果 检索 ${i}\n`);
  }
  runCli(["add", lib, "--name", "many"], { DOCDEX_HOME: home });
  const r = runCli(["search", "苹果", "--limit", "3", "--json"], { DOCDEX_HOME: home });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).length, 3);
});

test("search --json 置于位置参数之前：布尔 flag 不吞查询词", async (t) => {
  const home = tmpHome(t);
  const lib = makeLibDir("flagorder");
  runCli(["add", lib, "--name", "flagorder"], { DOCDEX_HOME: home });
  const r = runCli(["search", "--json", "BM25"], { DOCDEX_HOME: home });
  assert.equal(r.code, 0, `--json 在前不应吞掉查询词（stderr: ${r.stderr || ""}）`);
  const results = JSON.parse(r.stdout);
  assert.ok(Array.isArray(results) && results.length >= 1);
  assert.ok(results[0].path.includes("指南.md"));
});
