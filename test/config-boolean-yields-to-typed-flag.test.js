import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Config keys are defaults and CLI flags override them. A boolean the config turns
// on (test, install, verify, debug, archive) that can't run with a mode typed on the
// command line is dropped with a note, the way a config "team" is under --unsigned.
// It used to exit 2 telling the user to remove a flag they never typed.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(config, args) {
  const cwd = mkdtempSync(join(tmpdir(), "viaduct-config-yield-"));
  try {
    writeFileSync(join(cwd, "viaduct.config.json"), JSON.stringify(config));
    mkdirSync(join(cwd, "ext"));
    writeFileSync(join(cwd, "ext", "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Yield", version: "1.0" }));
    const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } });
    return { status: r.status, stderr: r.stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const YIELDS = [
  [{ test: true }, ["ext", "--analyze"], /Config "test" ignored: it can't run with --analyze\./, 0],
  [{ test: true }, ["missing", "--temp-load"], /Config "test" ignored: it can't run with --temp-load\./, 1],
  [{ install: true, verify: true }, ["missing", "--no-build"], /Config "install" ignored: it can't run with --no-build\.[\s\S]*Config "verify" ignored/, 1],
  [{ debug: true }, ["ext", "--no-shim", "--analyze"], /Config "debug" ignored: it can't run with --no-shim\./, 0],
  [{ archive: true }, ["missing", "--temp-load"], /Config "archive" ignored: it can't run with --temp-load\./, 1],
];

for (const [config, args, warning, status] of YIELDS) {
  test(`config ${JSON.stringify(config)} gives way to ${args.slice(1).join(" ")}`, () => {
    const r = run(config, args);
    assert.match(r.stderr, warning);
    assert.doesNotMatch(r.stderr, /✗ .*remove --/);
    assert.equal(r.status, status, r.stderr);
  });
}

test("the same conflict typed on the command line is still a usage error", () => {
  const r = run({}, ["ext", "--test", "--analyze"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /✗ --test runs the converted build; remove --analyze\./);
});

test("a conflict inside the config itself is still a usage error", () => {
  const r = run({ install: true, "no-build": true }, ["missing"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /✗ --install requires a build/);
});
