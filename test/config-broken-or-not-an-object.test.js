import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// --version and --help always exit 0: a version probe must not fail because of the
// directory it runs in. A config that is valid JSON but not an object of options is
// a usage error (exit 2), not a TypeError.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(config, args) {
  const cwd = mkdtempSync(join(tmpdir(), "viaduct-config-"));
  try {
    writeFileSync(join(cwd, "viaduct.config.json"), config);
    mkdirSync(join(cwd, "ext"));
    writeFileSync(join(cwd, "ext", "manifest.json"), JSON.stringify({ manifest_version: 3, name: "C", version: "1.0" }));
    const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const flag of ["--version", "--help"]) {
  test(`${flag} exits 0 next to a config that doesn't parse`, () => {
    const r = run("{ bad json", [flag]);
    assert.equal(r.status, 0, r.stderr);
    assert.notEqual(r.stdout.trim(), "");
  });
}

for (const [label, body] of [["null", "null"], ["an array", '["team"]'], ["a string", '"auto"'], ["a number", "5"]]) {
  test(`a config holding ${label} exits 2 and says it must be an object`, () => {
    const r = run(body, ["ext", "--analyze"]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, new RegExp(`✗ Could not use viaduct\\.config\\.json: it must be a JSON object of options.*\\(got ${label}\\)`));
  });
}
