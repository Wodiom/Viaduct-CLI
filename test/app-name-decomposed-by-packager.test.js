import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";

// safari-web-extension-packager decomposes the app name (NFD) in every file and target
// it writes, so xcodebuild lists an NFD scheme and builds an NFD-named .app. The name
// viaduct derives from the manifest is NFC. An exact string compare against what
// readdir returned never matched, and a build that succeeded was reported as failed,
// for any name with an accented letter, Hangul, or voiced kana.

const NFC = "Caf\u00e9 \ud55c\uad6d\uc5b4";
const NFD = NFC.normalize("NFD");

// Stub xcodebuild: one scheme named like the packager names it, and a build that
// puts <NFD name>.app where xcodebuild would for the requested platform.
const XCODEBUILD_STUB = `#!/bin/sh
for arg in "$@"; do
  [ "$arg" = "-list" ] && { printf '{ "project": { "schemes": ["%s"] } }' "$APP"; exit 0; }
done
derived=""
dir="Release"
prev=""
for arg in "$@"; do
  [ "$prev" = "-derivedDataPath" ] && derived="$arg"
  [ "$arg" = "generic/platform=iOS" ] && dir="Release-iphoneos"
  prev="$arg"
done
mkdir -p "$derived/Build/Products/$dir/$APP.app/Contents"
exit 0
`;

function build(call) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-nfd-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "xcodebuild"), XCODEBUILD_STUB);
    chmodSync(join(bin, "xcodebuild"), 0o755);
    const packager = fileURLToPath(new URL("../dist/build/packager.js", import.meta.url));
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { buildXcodeProject, buildIosApp } from ${JSON.stringify(packager)};
         const r = await ${call};
         process.stdout.write(JSON.stringify(r));`,
      ],
      { encoding: "utf-8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, APP: NFD } },
    );
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    if (result?.derivedDir) rmSync(result.derivedDir, { recursive: true, force: true });
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the macOS build finds the app the packager named in NFD", () => {
  const result = build(`buildXcodeProject("/tmp/p/x.xcodeproj", ${JSON.stringify(NFC)}, "macos")`);
  assert.ok(result?.builtApp, "a successful build was reported as failed");
  assert.equal(basename(result.builtApp).normalize("NFC"), `${NFC}.app`);
});

test("the iOS build finds the app the packager named in NFD", () => {
  const result = build(`buildIosApp("/tmp/p/x.xcodeproj", ${JSON.stringify(NFC)}, { unsigned: true })`);
  assert.ok(result?.builtApp, "a successful build was reported as failed");
  assert.equal(basename(result.builtApp).normalize("NFC"), `${NFC}.app`);
});
