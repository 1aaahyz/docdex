// T6 验收：多客户端接入（临时 HOME 同时改 HOME 与 USERPROFILE）
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BIN = fileURLToPath(new URL("../bin/docdex.js", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function runCli(args, env) {
  const r = spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, encoding: "utf8" });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "docdex-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function homeEnv(home) {
  return { HOME: home, USERPROFILE: home };
}

test("install --all 写入 6 个目标，command/args 正确", async (t) => {
  const home = tmpHome(t);
  // 预置各客户端目录（模拟已安装）
  for (const dir of [".qoder-cn", ".workbuddy", ".codebuddy", ".cursor", ".codex"]) {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  }
  const r = runCli(["install", "--all"], homeEnv(home));
  assert.equal(r.code, 0);

  const binPath = path.join(REPO_ROOT, "bin", "docdex.js");
  for (const file of [".qoder-cn/mcp.json", ".workbuddy/mcp.json", ".codebuddy/mcp.json", ".cursor/mcp.json", ".claude.json"]) {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, file), "utf8"));
    assert.deepEqual(cfg.mcpServers.docdex, { command: process.execPath, args: [binPath, "mcp"] }, file);
  }
  // codex 托管块
  const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.ok(toml.includes("# >>> docdex (managed by `docdex install`) >>>"));
  assert.ok(toml.includes("# <<< docdex <<<"));
  assert.ok(toml.includes("[mcp_servers.docdex]"));
  assert.ok(toml.includes(`command = ${JSON.stringify(process.execPath)}`));
  assert.ok(toml.includes(`args = [${JSON.stringify(binPath)}, ${JSON.stringify("mcp")}]`));
});

test("幂等重跑不破坏其他 server 项", async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
  fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), JSON.stringify({
    mcpServers: { other: { command: "node", args: ["x.js"] }, docdex: { command: "old", args: [] } },
  }, null, 2));
  const r1 = runCli(["install", "--targets", "cursor"], homeEnv(home));
  assert.equal(r1.code, 0);
  const cfg = JSON.parse(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8"));
  assert.deepEqual(cfg.mcpServers.other, { command: "node", args: ["x.js"] }, "其他 server 项应保留");
  assert.deepEqual(cfg.mcpServers.docdex, { command: process.execPath, args: [path.join(REPO_ROOT, "bin", "docdex.js"), "mcp"] });

  // 再次运行：内容不变
  const before = fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8");
  runCli(["install", "--targets", "cursor"], homeEnv(home));
  const after = fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8");
  assert.equal(after, before, "幂等重跑不应改变文件");
});

test("首次修改前备份，且备份不被覆盖", async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  const claudeJson = path.join(home, ".claude.json");
  fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { keep: { command: "k" } } }, null, 2));
  runCli(["install", "--targets", "claude-code"], homeEnv(home));
  const bak = `${claudeJson}.docdex.bak`;
  assert.ok(fs.existsSync(bak), "应存在备份");
  assert.deepEqual(JSON.parse(fs.readFileSync(bak, "utf8")), { mcpServers: { keep: { command: "k" } } }, "备份应为首次修改前内容");

  // 修改原文件后重跑：备份不被覆盖
  fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { keep: { command: "k" }, docdex: { command: "x", args: [] } } }, null, 2));
  fs.writeFileSync(bak, JSON.stringify({ mcpServers: { keep: { command: "k" } } }, null, 2));
  runCli(["install", "--targets", "claude-code"], homeEnv(home));
  assert.deepEqual(JSON.parse(fs.readFileSync(bak, "utf8")), { mcpServers: { keep: { command: "k" } } }, "已有备份不覆盖");
});

test("卸载只移除 docdex 项（codex 删托管块）", async (t) => {
  const home = tmpHome(t);
  for (const dir of [".qoder-cn", ".codex"]) fs.mkdirSync(path.join(home, dir), { recursive: true });
  fs.writeFileSync(path.join(home, ".qoder-cn", "mcp.json"), JSON.stringify({
    mcpServers: { other: { command: "node", args: ["o.js"] }, docdex: { command: "c", args: ["a"] } },
  }, null, 2));
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), [
    "model = \"gpt-5\"",
    "",
    "# >>> docdex (managed by `docdex install`) >>>",
    "[mcp_servers.docdex]",
    `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(path.join(REPO_ROOT, "bin", "docdex.js"))}, ${JSON.stringify("mcp")}]`,
    "# <<< docdex <<<",
    "",
    "other_setting = 1",
    "",
  ].join("\n"));

  const r = runCli(["install", "--all", "--uninstall"], homeEnv(home));
  assert.equal(r.code, 0);
  const qoder = JSON.parse(fs.readFileSync(path.join(home, ".qoder-cn", "mcp.json"), "utf8"));
  assert.equal(qoder.mcpServers.docdex, undefined, "docdex 项应移除");
  assert.ok(qoder.mcpServers.other, "其他项应保留");

  const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.ok(!toml.includes("docdex"), "codex 托管块应删除");
  assert.ok(toml.includes("model ="), "其他配置应保留");
});

test("非法 JSON 跳过不破坏原文件", async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
  const bad = path.join(home, ".cursor", "mcp.json");
  fs.writeFileSync(bad, "{ 不是合法json");
  const r = runCli(["install", "--targets", "cursor"], homeEnv(home));
  assert.equal(r.code, 0);
  assert.equal(fs.readFileSync(bad, "utf8"), "{ 不是合法json", "原文件不应被破坏");
  assert.ok(r.stderr.includes("跳过"));
});

test("父目录不存在则跳过并报告", async (t) => {
  const home = tmpHome(t);
  const r = runCli(["install", "--targets", "workbuddy"], homeEnv(home));
  assert.equal(r.code, 0);
  assert.ok(r.stderr.includes("跳过"), "应报告跳过");
  assert.ok(!fs.existsSync(path.join(home, ".workbuddy")));
});

test("--print / --dry-run 不写盘", async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
  const r = runCli(["install", "--targets", "cursor", "--print"], homeEnv(home));
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes("[预览]"), "应输出预览");
  assert.ok(!fs.existsSync(path.join(home, ".cursor", "mcp.json")), "不应写盘");

  const r2 = runCli(["install", "--all", "--dry-run"], homeEnv(home));
  assert.equal(r2.code, 0);
  assert.ok(!fs.existsSync(path.join(home, ".claude.json")));
});

test("未知目标报错", async (t) => {
  const home = tmpHome(t);
  const r = runCli(["install", "--targets", "vscode"], homeEnv(home));
  assert.notEqual(r.code, 0);
  assert.ok(r.stderr.includes("未知客户端目标"));
});

test("未指定目标报错", async (t) => {
  const home = tmpHome(t);
  const r = runCli(["install"], homeEnv(home));
  assert.notEqual(r.code, 0);
  assert.ok(r.stderr.includes("请指定接入目标"));
});

test("codex 重复安装只替换托管块内容", async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  const tomlPath = path.join(home, ".codex", "config.toml");
  fs.writeFileSync(tomlPath, "model = \"a\"\n\n# >>> docdex (managed by `docdex install`) >>>\n[mcp_servers.docdex]\ncommand = \"old\"\nargs = []\n# <<< docdex <<<\n\nnotify = true\n");
  const r = runCli(["install", "--targets", "codex"], homeEnv(home));
  assert.equal(r.code, 0);
  const toml = fs.readFileSync(tomlPath, "utf8");
  assert.ok(!toml.includes('command = "old"'), "旧托管内容应被替换");
  assert.ok(toml.includes("notify = true"), "块外内容应保留");
  assert.equal(toml.split("# >>> docdex").length - 1, 1, "托管块应只有一个");
});
