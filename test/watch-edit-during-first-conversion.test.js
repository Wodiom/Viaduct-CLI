import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// --watch starts watching only after the first conversion. A file saved while that
// conversion ran (a build takes minutes) used to land in the baseline as if it had
// been converted, so no run ever picked it up. The packager stub below holds the
// first conversion after staging until the test has edited the source.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const XCRUN_STUB = `#!/bin/sh
if [ "$1" = "safari-web-extension-packager" ]; then
  touch "$PACKAGER_STARTED"
  while [ ! -f "$PACKAGER_RELEASE" ]; do sleep 0.1; done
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

test("an edit saved during the first conversion is converted once watching starts", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-watch-first-"));
  const bin = join(dir, "bin");
  const ext = join(dir, "ext");
  mkdirSync(bin);
  mkdirSync(ext);
  writeFileSync(join(bin, "xcrun"), XCRUN_STUB);
  chmodSync(join(bin, "xcrun"), 0o755);
  writeFileSync(join(ext, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Watch First", version: "1.0", background: { service_worker: "bg.js" } }));
  writeFileSync(join(ext, "bg.js"), 'console.log("v1");\n');
  const started = join(dir, "packager-started");
  const release = join(dir, "packager-release");
  const child = spawn(process.execPath, [cli, ext, "-o", join(dir, "out"), "--no-build", "--watch"], {
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NO_COLOR: "1", PACKAGER_STARTED: started, PACKAGER_RELEASE: release },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  const staged = join(dir, "out", "staged_extension", "bg.js");
  try {
    for (let i = 0; i < 200 && !existsSync(started); i++) await sleep(100);
    assert.ok(existsSync(started), `the first conversion never reached the packager:\n${log}`);
    assert.match(readFileSync(staged, "utf-8"), /v1/);
    // Saved after staging copied the source, before the watcher exists.
    writeFileSync(join(ext, "bg.js"), 'console.log("v2-edited");\n');
    writeFileSync(release, "");
    for (let i = 0; i < 100 && !/v2-edited/.test(readFileSync(staged, "utf-8")); i++) await sleep(100);
    assert.match(readFileSync(staged, "utf-8"), /v2-edited/, `the edit never reached the staged copy:\n${log}`);
    assert.match(log, /↻ changed bg\.js/);
    child.kill("SIGTERM");
    assert.equal(await exited, 130);
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
