// T0 冒烟测试：占位用例，T8 会补充 --help / --version 真实冒烟
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("package.json 存在且零依赖", () => {
  const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  assert.equal(pkg.name, "docdex");
  assert.equal(pkg.type, "module");
  assert.deepEqual(pkg.dependencies, undefined);
});
