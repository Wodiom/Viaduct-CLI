import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// --analyze --json and --test --json print one object on stdout however the run
// ends. A missing input, a failed download and the --test pre-checks used to exit 1
// with stdout empty.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args) {
  const cwd = mkdtempSync(join(tmpdir(), "viaduct-json-early-"));
  try {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } });
    let json;
    try { json = JSON.parse(r.stdout); } catch { assert.fail(`stdout was not one JSON object: ${JSON.stringify(r.stdout)}\n${r.stderr}`); }
    return { status: r.status, json };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("--analyze --json on a missing input prints {error, convertible:false}", () => {
  const { status, json } = run(["nope", "--analyze", "--json"]);
  assert.equal(status, 1);
  assert.deepEqual(json, { error: "Input not found: nope", convertible: false });
});

test("--analyze --json on a failed download prints {error, convertible:false}", () => {
  const { status, json } = run(["https://127.0.0.1:9/x.zip", "--analyze", "--json"]);
  assert.equal(status, 1);
  assert.equal(json.convertible, false);
  assert.equal(typeof json.error, "string");
});

test("--test --json that stops before the conversion prints {ok:false, error}", () => {
  // Depending on this Mac it stops at the Safari Technology Preview checks, the team
  // lookup or the missing input; each must print the object.
  const { status, json } = run(["nope", "--test", "--json"]);
  assert.equal(status, 1);
  assert.equal(json.ok, false);
  assert.equal(typeof json.error, "string");
});
