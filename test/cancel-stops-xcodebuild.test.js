import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The Viaduct app cancels a conversion with SIGTERM to node and nothing else.
// xcodebuild used to run under spawnSync, which holds that signal until the child
// finishes on its own, so a cancelled build kept compiling for minutes, and the run
// only noticed afterwards. Now the signal reaches xcodebuild's process group at once,
// the run exits 130, and the build's DerivedData goes with it.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The packager writes an empty project; every patch step skips a project without a
// project file, so the conversion reaches the build without real Xcode.
const XCRUN_STUB = `#!/bin/sh
if [ "$1" = "safari-web-extension-packager" ]; then
  loc=""; app=""; prev=""
  for a in "$@"; do
    [ "$prev" = "--project-location" ] && loc="$a"
    [ "$prev" = "--app-name" ] && app="$a"
    prev="$a"
  done
  mkdir -p "$loc/$app/$app.xcodeproj"
  exit 0
fi
exit 1
`;

// -version and -list answer at once; the build itself never ends on its own.
const XCODEBUILD_STUB = `#!/bin/sh
case "$*" in
  *-version*) echo "Xcode 15.0"; exit 0;;
  *-list*) echo '{ "project": { "schemes": ["App"] } }'; exit 0;;
esac
derived=""; prev=""
for a in "$@"; do [ "$prev" = "-derivedDataPath" ] && derived="$a"; prev="$a"; done
mkdir -p "$derived/Build/Intermediates.noindex"
echo "$derived" > "$DERIVED_FILE"
echo $$ > "$PID_FILE"
exec sleep 60
`;

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`${signal} during the build stops xcodebuild, exits 130 and leaves no DerivedData`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "aq-cancel-build-"));
    const bin = join(dir, "bin");
    const runTmp = join(dir, "tmp");
    const ext = join(dir, "ext");
    for (const d of [bin, runTmp, ext]) mkdirSync(d);
    writeFileSync(join(bin, "xcrun"), XCRUN_STUB);
    writeFileSync(join(bin, "xcodebuild"), XCODEBUILD_STUB);
    chmodSync(join(bin, "xcrun"), 0o755);
    chmodSync(join(bin, "xcodebuild"), 0o755);
    writeFileSync(join(ext, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "App", version: "1.0" }));
    const pidFile = join(dir, "xcodebuild.pid");
    const derivedFile = join(dir, "derived.txt");
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const child = spawn(process.execPath, [cli, ext, "-o", join(dir, "out")], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        NO_COLOR: "1",
        TMPDIR: runTmp,
        PID_FILE: pidFile,
        DERIVED_FILE: derivedFile,
      },
      stdio: "ignore",
    });
    const exited = new Promise((r) => child.once("exit", (code) => r(code)));
    try {
      for (let i = 0; i < 150 && !existsSync(pidFile); i++) await sleep(100);
      assert.ok(existsSync(pidFile), "the build never started");
      const pid = Number(readFileSync(pidFile, "utf-8"));
      const derived = readFileSync(derivedFile, "utf-8").trim();
      assert.ok(existsSync(derived));
      child.kill(signal);
      const code = await Promise.race([exited, sleep(10000).then(() => "timeout")]);
      assert.equal(code, 130);
      for (let i = 0; i < 20 && alive(pid); i++) await sleep(100);
      assert.equal(alive(pid), false, "xcodebuild outlived the cancelled run");
      assert.equal(existsSync(derived), false, "the cancelled build's DerivedData was left behind");
      // The conversion's own scratch dir goes too.
      assert.deepEqual(readdirSync(runTmp), []);
    } finally {
      child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
