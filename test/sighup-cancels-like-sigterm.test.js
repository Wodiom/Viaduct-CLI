import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// SIGHUP (a closed terminal, a dropped ssh session) cancels a run the way SIGINT and
// SIGTERM do. Only those two used to reach the run's cleanup: a hangup mid-download
// killed node and left the download's scratch dir, and a hangup mid-build exited
// without removing the conversion's scratch dir.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("SIGHUP during a download exits 130 and removes the download's scratch dir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-hup-dl-"));
  const runTmp = join(dir, "tmp");
  mkdirSync(runTmp);
  // Accepts the connection and never answers, so the TLS handshake hangs.
  const sockets = [];
  const server = createServer((s) => sockets.push(s));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const child = spawn(process.execPath, [cli, `https://127.0.0.1:${server.address().port}/x.zip`, "--temp-load", "-o", join(dir, "out")], {
    env: { ...process.env, NO_COLOR: "1", TMPDIR: runTmp },
    stdio: "ignore",
  });
  const exited = new Promise((r) => child.once("exit", (code, sig) => r(code ?? sig)));
  try {
    for (let i = 0; i < 100 && !readdirSync(runTmp).some((n) => n.startsWith("c2s-dl-")); i++) await sleep(100);
    assert.ok(readdirSync(runTmp).some((n) => n.startsWith("c2s-dl-")), "the download never started");
    child.kill("SIGHUP");
    assert.equal(await Promise.race([exited, sleep(10_000).then(() => "timeout")]), 130);
    assert.deepEqual(readdirSync(runTmp), [], "the cancelled download left scratch behind");
  } finally {
    child.kill("SIGKILL");
    for (const s of sockets) s.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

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

const XCODEBUILD_STUB = `#!/bin/sh
case "$*" in
  *-version*) echo "Xcode 15.0"; exit 0;;
  *-list*) echo '{ "project": { "schemes": ["App"] } }'; exit 0;;
esac
echo $$ > "$PID_FILE"
exec sleep 60
`;

test("SIGHUP during the build exits 130 and removes the conversion's scratch dir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-hup-build-"));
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
  const child = spawn(process.execPath, [cli, ext, "-o", join(dir, "out")], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NO_COLOR: "1", TMPDIR: runTmp, PID_FILE: pidFile },
    stdio: "ignore",
  });
  const exited = new Promise((r) => child.once("exit", (code, sig) => r(code ?? sig)));
  try {
    for (let i = 0; i < 150 && !existsSync(pidFile); i++) await sleep(100);
    assert.ok(existsSync(pidFile), "the build never started");
    assert.ok(Number(readFileSync(pidFile, "utf-8")) > 0);
    child.kill("SIGHUP");
    assert.equal(await Promise.race([exited, sleep(10_000).then(() => "timeout")]), 130);
    assert.deepEqual(readdirSync(runTmp), [], "the cancelled run left scratch behind");
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
