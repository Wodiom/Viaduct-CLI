import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The Viaduct app cancels with SIGTERM to node. An archive runs for minutes like any
// build, so the signal has to reach the xcodebuild doing it, the run has to exit 130,
// and the temp dir the archive is built in has to go with it.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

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

// The archive itself never ends on its own.
const XCODEBUILD_STUB = `#!/bin/sh
case "$*" in
  *-version*) echo "Xcode 27.2"; exit 0;;
  *-list*) echo '{ "project": { "schemes": ["App"] } }'; exit 0;;
esac
archive=""; prev=""
for a in "$@"; do [ "$prev" = "-archivePath" ] && archive="$a"; prev="$a"; done
mkdir -p "$archive"
echo "$archive" > "$ARCHIVE_FILE"
echo $$ > "$PID_FILE"
exec sleep 60
`;

test("SIGTERM during the archive stops xcodebuild, exits 130 and leaves no temp dir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aq-cancel-archive-"));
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
  const archiveFile = join(dir, "archive.txt");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const child = spawn(process.execPath, [cli, ext, "-o", join(dir, "out"), "--archive", "--team", "AB12CD34EF"], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NO_COLOR: "1", TMPDIR: runTmp, PID_FILE: pidFile, ARCHIVE_FILE: archiveFile },
    stdio: "ignore",
  });
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  try {
    for (let i = 0; i < 150 && !existsSync(pidFile); i++) await sleep(100);
    assert.ok(existsSync(pidFile), "the archive never started");
    const pid = Number(readFileSync(pidFile, "utf-8"));
    const archive = readFileSync(archiveFile, "utf-8").trim();
    assert.ok(existsSync(archive));
    child.kill("SIGTERM");
    const code = await Promise.race([exited, sleep(10000).then(() => "timeout")]);
    assert.equal(code, 130);
    for (let i = 0; i < 20 && alive(pid); i++) await sleep(100);
    assert.equal(alive(pid), false, "xcodebuild outlived the cancelled run");
    assert.equal(existsSync(archive), false, "the cancelled archive was left behind");
    assert.deepEqual(readdirSync(runTmp), []);
    assert.equal(existsSync(join(dir, "out", "App-macOS.xcarchive")), false);
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
