import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A batch puts each extension in ./<App>_Safari, so two inputs with one name shared a
// folder: the second conversion replaced the first and the run reported both as done.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function batch(names, args) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-batch-name-"));
  try {
    names.forEach((name, n) => {
      mkdirSync(join(dir, `in${n}`));
      writeFileSync(join(dir, `in${n}`, "manifest.json"), JSON.stringify({ manifest_version: 3, name, version: `1.${n}` }));
    });
    const r = spawnSync(process.execPath, [cli, ...args, "--temp-load"], { cwd: dir, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } });
    const version = (app) => JSON.parse(readFileSync(join(dir, `${app}_Safari`, "staged_extension", "manifest.json"), "utf-8")).version;
    return { status: r.status, stderr: r.stderr, versions: Object.fromEntries([...new Set(names)].map((n) => [n, version(n)])) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the second extension of the same name fails and the first one's output stays", () => {
  const r = batch(["Same", "Same", "Other"], ["in0", "in1", "in2"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /✗ in1 would overwrite .*Same_Safari, where this run already converted in0\. Convert it by itself with -o <dir>\./);
  assert.deepEqual(r.versions, { Same: "1.0", Other: "1.2" });
});

test("the same input given twice is refused the second time", () => {
  const r = batch(["Same"], ["in0", "in0"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /would overwrite/);
});
