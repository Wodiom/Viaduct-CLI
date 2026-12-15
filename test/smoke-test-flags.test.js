import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// --test builds, registers and runs the extension in Safari Technology Preview, so
// every combination it can't honour is a usage error (exit 2) before anything runs.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args) {
  const cwd = mkdtempSync(join(tmpdir(), "viaduct-test-flags-"));
  try {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } });
    return { status: r.status, stderr: r.stderr, stdout: r.stdout };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const CASES = [
  ["--test-url without --test", ["x.zip", "--test-url", "https://example.com/"], /--test-url picks the pages for --test; add --test\./],
  ["--test with --analyze", ["x.zip", "--test", "--analyze"], /--test runs the converted build; remove --analyze\./],
  ["--test with --no-build", ["x.zip", "--test", "--no-build"], /--test requires a build/],
  ["--test with --temp-load", ["x.zip", "--test", "--temp-load"], /--test requires a build/],
  ["--test for iOS", ["x.zip", "--test", "--platforms", "ios"], /use --platforms macos or all\./],
  ["--test with --install", ["x.zip", "--test", "--install"], /remove --install/],
  ["--test with --no-shim", ["x.zip", "--test", "--no-shim"], /through the shim's debug bridge; remove --no-shim\./],
  ["--test with --archive", ["x.zip", "--test", "--archive"], /--test runs the dev build in Safari Technology Preview; remove --archive\./],
  ["--test with --watch", [".", "--test", "--watch"], /--test runs once, after one build; remove --watch\./],
  ["a non-web --test-url", ["x.zip", "--test", "--test-url", "file:///etc/hosts"], /Invalid --test-url "file:\/\/\/etc\/hosts"\. Use an http:\/\/ or https:\/\/ URL\./],
  ["an unparseable --test-url", ["x.zip", "--test", "--test-url", "example.com"], /Invalid --test-url "example\.com"/],
  ["one bad --test-url among good ones", ["x.zip", "--test", "--test-url", "https://a.example/", "--test-url", "ftp://b.example/"], /Invalid --test-url "ftp:\/\/b\.example\/"/],
];

for (const [name, args, message] of CASES) {
  test(`usage error: ${name}`, () => {
    const { status, stderr } = run(args);
    assert.equal(status, 2, stderr);
    assert.match(stderr, message);
  });
}

test("--json is accepted with --test, and --test-url repeats", () => {
  // Gets past validation; what stops it (a missing input, or no STP on this Mac) is
  // not a usage error. --team with an id keeps team detection out of it.
  const { status, stderr } = run(["x.zip", "--test", "--json", "--test-url", "https://a.example/", "--test-url", "http://b.example/", "--team", "AB12CD34EF"]);
  assert.doesNotMatch(stderr, /--json is only valid/);
  assert.notEqual(status, 2, stderr);
});
