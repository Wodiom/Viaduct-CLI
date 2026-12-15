import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// --watch watches an unpacked extension directory. Anything it can't watch (an
// archive, a URL, several inputs) or a combination it can't honor is a usage error
// (exit 2) before anything is converted.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args, setup) {
  const cwd = mkdtempSync(join(tmpdir(), "viaduct-watch-flags-"));
  try {
    if (setup) setup(cwd);
    // No viaduct.config.json in cwd, so only these flags count.
    const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" }, timeout: 20_000 });
    return { status: r.status, stderr: r.stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const zip = (cwd) => writeFileSync(join(cwd, "ext.zip"), "PK\x03\x04");

const CASES = [
  ["an archive input", ["ext.zip", "--watch", "--temp-load"], /--watch needs an unpacked extension directory to watch \(got "ext\.zip"\)/, zip],
  ["a URL input", ["https://example.com/ext.crx", "--watch"], /--watch needs an unpacked extension directory/],
  ["a batch", ["a", "b", "--watch"], /--watch takes a single extension directory; omit it for batch runs\./],
  ["--analyze", ["dir", "--watch", "--analyze"], /--watch re-converts on every change; --analyze only reports/],
  ["--result", ["dir", "--watch", "--platforms", "ios", "--install", "--result", "r.json"], /--result describes one install; omit it with --watch\./],
];

for (const [name, args, message, setup] of CASES) {
  test(`usage error: --watch with ${name}`, () => {
    const { status, stderr } = run(args, setup);
    assert.equal(status, 2, stderr);
    assert.match(stderr, message);
  });
}

test("--watch on a directory gets past validation", () => {
  // A missing directory is the same "Input not found" (exit 1) as without --watch,
  // not a usage error.
  const { status, stderr } = run(["missing-dir", "--watch", "--temp-load"]);
  assert.doesNotMatch(stderr, /--watch/);
  assert.match(stderr, /✗ Input not found: missing-dir/);
  assert.equal(status, 1);
});
