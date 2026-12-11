import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// --device, --ipa and --unsigned only mean something for an iOS device build. A
// combination that can't do what it says is a usage error (exit 2) before anything
// runs, never a build that quietly does something else.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args) {
  const cwd = mkdtempSync(join(tmpdir(), "aq-ios-flags-"));
  try {
    // No viaduct.config.json in cwd, so only these flags count.
    const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } });
    return { status: r.status, stderr: r.stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const CASES = [
  ["--ipa without --platforms ios", ["x.zip", "--ipa", "a.ipa"], /--ipa, --device and --unsigned build the iOS app for a device; add --platforms ios\./],
  ["--device under --platforms all", ["x.zip", "--platforms", "all", "--install", "--device", "My iPhone"], /add --platforms ios/],
  ["--unsigned on macOS", ["x.zip", "--unsigned"], /add --platforms ios/],
  ["an --ipa path that isn't an .ipa", ["x.zip", "--platforms", "ios", "--ipa", "out.zip"], /--ipa names the file to write and must end in \.ipa \(got "out\.zip"\)\./],
  ["--ipa with --install", ["x.zip", "--platforms", "ios", "--ipa", "a.ipa", "--install"], /pass --ipa or --install, not both\./],
  ["--ipa with --no-build", ["x.zip", "--platforms", "ios", "--ipa", "a.ipa", "--no-build"], /--ipa requires a build/],
  ["--device with neither --install nor --ipa", ["x.zip", "--platforms", "ios", "--device", "My iPhone"], /--device picks the device for --install or --ipa; add one of them\./],
  ["an empty --device", ["x.zip", "--platforms", "ios", "--install", "--device", " "], /--device needs a device name or UDID/],
  ["--unsigned without --ipa", ["x.zip", "--platforms", "ios", "--install", "--unsigned"], /--unsigned only applies to --ipa/],
  ["--unsigned with --team", ["x.zip", "--platforms", "ios", "--ipa", "a.ipa", "--unsigned", "--team", "auto"], /--unsigned builds without a team; remove --team\./],
  ["--unsigned with --device", ["x.zip", "--platforms", "ios", "--ipa", "a.ipa", "--unsigned", "--device", "My iPhone"], /remove --device\./],
  ["--ipa in a batch", ["x.zip", "y.zip", "--platforms", "ios", "--ipa", "a.ipa"], /--ipa names a single file; omit it for batch runs\./],
  ["--install with --no-build on iOS", ["x.zip", "--platforms", "ios", "--install", "--no-build"], /--install requires a build/],
];

for (const [name, args, message] of CASES) {
  test(`usage error: ${name}`, () => {
    const { status, stderr } = run(args);
    assert.equal(status, 2, stderr);
    assert.match(stderr, message);
  });
}

test("--platforms ios --install is no longer refused as a macOS-only flag", () => {
  // It gets past validation; the missing input is what stops it. --team with an id
  // keeps detection out of it, and an --ipa needs no device, so nothing here touches
  // Xcode or a device.
  const { status, stderr } = run(["x.zip", "--platforms", "ios", "--ipa", "a.ipa", "--team", "AB12CD34EF"]);
  assert.doesNotMatch(stderr, /targets macOS Safari/);
  assert.match(stderr, /✗ Input not found: x\.zip/);
  assert.equal(status, 1);
});

test("--devices with an input or another option is a usage error", () => {
  for (const args of [["--devices", "--json", "--analyze"], ["x.zip", "--devices"]]) {
    const r = run(args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--devices lists devices; it takes no input and no other options\./);
  }
});

test("--result only applies to an iOS install of one extension", () => {
  for (const [args, re] of [
    [["x.zip", "--result", "r.json"], /--result applies to --platforms ios --install; add both\./],
    [["x.zip", "--platforms", "ios", "--ipa", "a.ipa", "--result", "r.json"], /--result applies to --platforms ios --install; add both\./],
    [["x.zip", "y.zip", "--platforms", "ios", "--install", "--result", "r.json"], /--result describes one install; omit it for batch runs\./],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, re);
  }
});
