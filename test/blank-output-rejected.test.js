import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// An empty output path resolves to the current directory, and with --clean that
// directory was emptied. `-o "$OUT"` with OUT unset, or a blank config field, is
// enough to do it, so a blank output is refused before anything runs.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args, config) {
  const root = mkdtempSync(join(tmpdir(), "viaduct-blank-out-"));
  const cwd = join(root, "proj");
  mkdirSync(join(cwd, "important"), { recursive: true });
  writeFileSync(join(cwd, "README.md"), "keep\n");
  writeFileSync(join(cwd, "important", "notes.txt"), "keep\n");
  mkdirSync(join(root, "ext"));
  writeFileSync(join(root, "ext", "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Blank", version: "1.0" }));
  if (config) writeFileSync(join(cwd, "viaduct.config.json"), JSON.stringify(config));
  try {
    const r = spawnSync(process.execPath, [cli, join(root, "ext"), "--temp-load", "--clean", ...args], {
      cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" },
    });
    return { status: r.status, stderr: r.stderr, kept: existsSync(join(cwd, "README.md")) && existsSync(join(cwd, "important", "notes.txt")) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const args of [["-o", ""], ["--output", "   "], ["--output="]]) {
  test(`${JSON.stringify(args)} exits 2 and leaves the current directory alone`, () => {
    const r = run(args);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /✗ --output needs a directory \(got an empty value\)\./);
    assert.ok(r.kept, "files in the current directory were deleted");
  });
}

test('a config "output": "" exits 2 and names the config', () => {
  const r = run([], { output: "" });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /✗ Config "output" in viaduct\.config\.json is empty/);
  assert.ok(r.kept, "files in the current directory were deleted");
});
