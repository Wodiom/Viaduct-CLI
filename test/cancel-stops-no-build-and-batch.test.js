import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A cancel only reached a run that was building. --no-build, --temp-load and --analyze
// never gave the event loop a turn, so the signal waited until everything was done:
// Ctrl-C in a batch failed the current input and converted all the others, and a
// cancelled --analyze exited 0. The packager runs killable now, and a run looks for a
// pending signal between its steps and before the next input.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Never finishes by itself, and leaves the half-written project a killed packager does.
const XCRUN_STUB = `#!/bin/sh
loc=""; app=""; prev=""
for a in "$@"; do
  [ "$prev" = "--project-location" ] && loc="$a"
  [ "$prev" = "--app-name" ] && app="$a"
  prev="$a"
done
mkdir -p "$loc/$app/$app.xcodeproj"
echo $$ > "$PID_FILE"
exec sleep 60
`;

function setup(names) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-cancel-steps-"));
  for (const d of ["bin", "tmp", ...names]) mkdirSync(join(dir, d));
  writeFileSync(join(dir, "bin", "xcrun"), XCRUN_STUB);
  chmodSync(join(dir, "bin", "xcrun"), 0o755);
  for (const n of names) {
    writeFileSync(join(dir, n, "manifest.json"), JSON.stringify({ manifest_version: 3, name: n, version: "1.0", background: { service_worker: "bg.js" } }));
    writeFileSync(join(dir, n, "bg.js"), "console.log(1);\n");
  }
  const pidFile = join(dir, "packager.pid");
  const child = (args) => {
    const c = spawn(process.execPath, [cli, ...args], {
      cwd: dir,
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, NO_COLOR: "1", TMPDIR: join(dir, "tmp"), PID_FILE: pidFile },
    });
    c.log = "";
    c.out = "";
    c.stdout.on("data", (d) => { c.out += d; });
    c.stderr.on("data", (d) => { c.log += d; });
    c.exited = new Promise((r) => c.once("close", (code, sig) => r(code ?? sig)));
    return c;
  };
  return { dir, pidFile, child };
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`${signal} during the packager of a --no-build batch exits 130 and starts no other input`, { timeout: 30_000 }, async () => {
    const { dir, pidFile, child } = setup(["one", "two"]);
    // An earlier run's project, with a file of the developer's in it.
    mkdirSync(join(dir, "one_Safari", "one", "one.xcodeproj"), { recursive: true });
    writeFileSync(join(dir, "one_Safari", "one", "Mine.swift"), "enum Mine {}\n");
    const c = child(["one", "two", "--no-build"]);
    try {
      for (let i = 0; i < 150 && !existsSync(pidFile); i++) await sleep(100);
      assert.ok(existsSync(pidFile), `the packager never started:\n${c.log}`);
      const pid = Number(readFileSync(pidFile, "utf-8"));
      c.kill(signal);
      assert.equal(await Promise.race([c.exited, sleep(10_000).then(() => "timeout")]), 130);
      assert.equal(alive(pid), false, "the packager outlived the cancelled run");
      assert.doesNotMatch(c.log, /── two ──/);
      assert.equal(existsSync(join(dir, "two_Safari")), false);
      assert.deepEqual(readdirSync(join(dir, "one_Safari", "one")).sort(), ["Mine.swift", "one.xcodeproj"], "the previous project is back");
      assert.equal(existsSync(join(dir, "one_Safari", ".one.previous")), false);
      assert.deepEqual(readdirSync(join(dir, "tmp")), [], "scratch left behind");
    } finally {
      c.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const [mode, args] of [["--analyze", ["--analyze"]], ["--temp-load", ["--temp-load"]]]) {
  test(`a signal in the first input of a ${mode} batch exits 130 before the second`, { timeout: 30_000 }, async () => {
    const { dir, child } = setup(["one", "two"]);
    // Enough script for the first input to be busy when its header has been printed.
    writeFileSync(join(dir, "one", "bg.js"), 'function f(a){return a.b("x")}\n'.repeat(300_000));
    const c = child(["one", "two", ...args]);
    try {
      for (let i = 0; i < 500 && !c.log.includes("── one ──"); i++) await sleep(10);
      assert.match(c.log, /── one ──/);
      c.kill("SIGTERM");
      assert.equal(await Promise.race([c.exited, sleep(15_000).then(() => "timeout")]), 130);
      assert.doesNotMatch(c.log, /── two ──/);
      assert.deepEqual(readdirSync(join(dir, "tmp")), [], "scratch left behind");
    } finally {
      c.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a cancelled single --analyze --json exits 130, not 0", { timeout: 30_000 }, async () => {
  const { dir, child } = setup(["one"]);
  writeFileSync(join(dir, "one", "bg.js"), 'function f(a){return a.b("x")}\n'.repeat(300_000));
  const c = child(["one", "--analyze", "--json"]);
  try {
    for (let i = 0; i < 500 && !/› viaduct /.test(c.log); i++) await sleep(10);
    c.kill("SIGTERM");
    assert.equal(await Promise.race([c.exited, sleep(15_000).then(() => "timeout")]), 130);
    assert.deepEqual(readdirSync(join(dir, "tmp")), [], "scratch left behind");
  } finally {
    c.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
