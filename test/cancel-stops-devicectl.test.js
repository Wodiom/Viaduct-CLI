import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The Viaduct app cancels a run with SIGTERM to node and nothing else. The commands
// that run for minutes (xcodebuild, devicectl) used to be started with spawnSync,
// which holds that signal until the child finishes on its own, so a cancelled build
// or device install kept going in the background. They now run through runKillable,
// which passes the signal on to the child's whole process group.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`${signal} to node stops a running devicectl and exits 130`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "aq-cancel-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // The run's own TMPDIR, so whatever scratch it leaves behind is visible here.
    const runTmp = join(dir, "tmp");
    mkdirSync(runTmp);
    const pidFile = join(dir, "devicectl.pid");
    // --doctor's devicectl listing hangs; every other check answers at once.
    writeFileSync(
      join(bin, "xcrun"),
      `#!/bin/sh
if [ "$1 $2 $3" = "devicectl list devices" ]; then
  echo $$ > "${pidFile}"
  exec sleep 60
fi
exit 0
`,
    );
    chmodSync(join(bin, "xcrun"), 0o755);
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const child = spawn(process.execPath, [cli, "--doctor"], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NO_COLOR: "1", TMPDIR: runTmp },
      stdio: "ignore",
    });
    const exited = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })));
    try {
      for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(100);
      assert.ok(existsSync(pidFile), "devicectl never started");
      const pid = Number(readFileSync(pidFile, "utf-8"));
      assert.ok(alive(pid));
      child.kill(signal);
      const { code } = await Promise.race([exited, sleep(10000).then(() => ({ code: "timeout" }))]);
      assert.equal(code, 130);
      for (let i = 0; i < 20 && alive(pid); i++) await sleep(100);
      assert.equal(alive(pid), false, "devicectl outlived the cancelled run");
      // devicectl's JSON scratch dir belongs to a call the cancel never let return.
      assert.deepEqual(readdirSync(runTmp), [], "the cancelled run left scratch behind");
    } finally {
      child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
