import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// --archive / --export / --upload build a team-signed release archive in place of the
// dev build. A combination that can't do what it says is a usage error (exit 2)
// before anything runs, never an archive that quietly skips part of the request.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args) {
  const cwd = mkdtempSync(join(tmpdir(), "aq-archive-flags-"));
  try {
    // No viaduct.config.json in cwd, so only these flags count.
    const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } });
    return { status: r.status, stderr: r.stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const CASES = [
  ["an unknown --export method", ["x.zip", "--export", "ad-hoc"], /Invalid --export "ad-hoc"\. Use app-store \| testflight \| developer-id \| development\./],
  ["--upload without --export", ["x.zip", "--archive", "--upload"], /--upload sends an export to App Store Connect; add --export app-store or --export testflight\./],
  ["--upload with a development export", ["x.zip", "--export", "development", "--upload"], /takes app-store and testflight exports only; a development export stays on this Mac\./],
  ["--upload with a developer-id export", ["x.zip", "--export", "developer-id", "--upload"], /a developer-id export stays on this Mac\./],
  ["--build-number without an archive", ["x.zip", "--build-number", "4"], /--build-number and --app-category apply to a release archive; add --archive or --export\./],
  ["--app-category without an archive", ["x.zip", "--app-category", "utilities"], /add --archive or --export\./],
  ["--archive with --install", ["x.zip", "--archive", "--install"], /--archive builds a team-signed release archive instead of a dev build; remove --install\./],
  ["--export with --no-build", ["x.zip", "--export", "development", "--no-build"], /--export builds a team-signed release archive instead of a dev build; remove --no-build\./],
  ["--archive with --temp-load", ["x.zip", "--archive", "--temp-load"], /remove --temp-load\./],
  ["--archive with --unsigned", ["x.zip", "--archive", "--platforms", "ios", "--unsigned"], /remove --unsigned\./],
  ["--archive with --ipa", ["x.zip", "--archive", "--platforms", "ios", "--ipa", "a.ipa"], /remove --ipa\./],
  ["--archive with --device", ["x.zip", "--archive", "--platforms", "ios", "--device", "My iPhone"], /remove --device\./],
  ["--archive with --watch", ["x", "--archive", "--watch"], /--archive builds a team-signed release archive instead of a dev build; remove --watch\./],
  ["a developer-id export for iOS", ["x.zip", "--export", "developer-id", "--platforms", "all"], /--export developer-id signs Mac apps only; add --platforms macos\./],
  ["a --debug build exported for the App Store", ["x.zip", "--export", "app-store", "--debug"], /A --debug build must never be distributed; remove --debug, or use --export development\./],
  ["a --debug build exported for TestFlight", ["x.zip", "--export", "testflight", "--debug"], /must never be distributed/],
  ["a build number that isn't a number", ["x.zip", "--archive", "--build-number", "4a"], /Invalid --build-number "4a"\. Use 1 to 3 dot-separated numbers/],
  ["a four-part build number", ["x.zip", "--archive", "--build-number", "1.2.3.4"], /Invalid --build-number "1\.2\.3\.4"/],
  ["a category that isn't one", ["x.zip", "--archive", "--app-category", "my stuff"], /Invalid --app-category "my stuff"/],
];

for (const [name, args, message] of CASES) {
  test(`usage error: ${name}`, () => {
    const { status, stderr } = run(args);
    assert.equal(status, 2, stderr);
    assert.match(stderr, message);
  });
}

for (const args of [
  ["--export", "testflight", "--upload", "--build-number", "1.0.42"],
  ["--export", "developer-id", "--app-category", "developer-tools"],
  ["--archive", "--platforms", "all", "--debug", "--app-category", "public.app-category.utilities"],
  ["--export", "development", "--platforms", "ios", "--debug"],
]) {
  test(`${args.join(" ")} passes validation`, () => {
    // --team with an id keeps detection out of it; the missing input is what stops it.
    const { status, stderr } = run(["x.zip", ...args, "--team", "AB12CD34EF"]);
    assert.match(stderr, /✗ Input not found: x\.zip/);
    assert.equal(status, 1);
  });
}
