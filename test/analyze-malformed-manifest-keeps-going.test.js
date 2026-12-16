import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A manifest that parses as JSON but has a field of the wrong type can make the
// analysis throw partway through. --analyze --json must still print one parseable
// object, and in a batch the remaining inputs are still analyzed.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const MALFORMED = {
  "a number for name": { name: 5 },
  "a number for version": { version: 1 },
  "a number for default_locale": { default_locale: 5 },
  "an object for permissions": { permissions: { a: 1 } },
};

function withExtensions(manifests, fn) {
  const cwd = mkdtempSync(join(tmpdir(), "viaduct-analyze-throw-"));
  try {
    for (const [dir, fields] of Object.entries(manifests)) {
      mkdirSync(join(cwd, dir));
      writeFileSync(join(cwd, dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "A", version: "1.0", ...fields }));
    }
    return fn((args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } }));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const [label, fields] of Object.entries(MALFORMED)) {
  test(`--analyze --json prints parseable JSON for ${label}`, () => {
    withExtensions({ bad: fields }, (run) => {
      const r = run(["bad", "--analyze", "--json"]);
      let out;
      assert.doesNotThrow(() => { out = JSON.parse(r.stdout); }, `stdout was not JSON: ${JSON.stringify(r.stdout)}\n${r.stderr}`);
      if ("error" in out) {
        assert.equal(out.convertible, false);
        assert.equal(r.status, 1);
      }
    });
  });
}

test("a malformed manifest doesn't end an --analyze batch", () => {
  const manifests = { good: {} };
  for (const [i, fields] of Object.values(MALFORMED).entries()) manifests[`bad${i}`] = fields;
  withExtensions(manifests, (run) => {
    const r = run([...Object.keys(manifests).filter((d) => d !== "good"), "good", "--analyze"]);
    assert.match(r.stderr, /── good ──/);
    assert.match(r.stderr, /Batch (finished|complete)/);
  });
});
