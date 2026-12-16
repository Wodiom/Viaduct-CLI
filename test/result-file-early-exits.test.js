import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// --result is written however an iOS install run ends. Three ways out skipped it: a
// cancel while the CLI was still looking for the device (most of a minute with a
// slow devicectl), a missing input, and a failed download. Viaduct for macOS reads
// this file, not the log. devicectl and the team lookup are stubbed on PATH.

const fixturePath = (name) => fileURLToPath(new URL(`./fixtures/devicectl/${name}`, import.meta.url));
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sandbox({ hangOnList = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-result-early-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, "home"));
  const lock = JSON.parse(readFileSync(fixturePath("lock-state-locked.json"), "utf-8"));
  lock.result.passcodeRequired = false;
  writeFileSync(join(dir, "lock.json"), JSON.stringify(lock));
  const stubs = {
    xcrun: `#!/bin/sh
out=""; prev=""
for a in "$@"; do [ "$prev" = "--json-output" ] && out="$a"; prev="$a"; done
case "$1 $2 $3" in
  "devicectl list devices") ${hangOnList ? `touch "${join(dir, "listing")}"; exec sleep 60` : `cp "${fixturePath("list-devices.json")}" "$out"; exit 0`};;
  "devicectl device info") cp "${join(dir, "lock.json")}" "$out"; exit 0;;
esac
exit 1
`,
    defaults: `#!/bin/sh
if [ "$2" = "com.apple.dt.Xcode" ] && [ "$3" = "IDEProvisioningTeamByIdentifier" ]; then
  echo '{ x = ( { teamID = AB12CD34EF; } ); }'; exit 0
fi
exit 1
`,
    security: "#!/bin/sh\nexit 1\n",
    openssl: "#!/bin/sh\nexit 1\n",
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(dir, "home"), NO_COLOR: "1" };
  const result = () => (existsSync(join(dir, "r.json")) ? JSON.parse(readFileSync(join(dir, "r.json"), "utf-8")) : null);
  return { dir, env, result };
}

for (const [label, input, error] of [
  ["a missing input", "missing.zip", /^Input not found: missing\.zip$/],
  ["a failed download", "https://127.0.0.1:9/x.zip", /./],
]) {
  test(`${label} writes a failed --result naming the device`, () => {
    const s = sandbox();
    try {
      const r = spawnSync(process.execPath, [cli, input, "--platforms", "ios", "--install", "--result", "r.json"], { cwd: s.dir, encoding: "utf-8", env: s.env });
      assert.equal(r.status, 1, r.stderr);
      const result = s.result();
      assert.ok(result, `no result file\n${r.stderr}`);
      assert.equal(result.ok, false);
      assert.equal(result.errorKind, "other");
      assert.match(result.error, error);
      assert.equal(result.device?.udid, "00008130-0000000000000B1C");
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });
}

test("SIGTERM while looking for the device exits 130 and writes --result", async () => {
  const s = sandbox({ hangOnList: true });
  const child = spawn(process.execPath, [cli, "missing.zip", "--platforms", "ios", "--install", "--result", "r.json"], { cwd: s.dir, env: s.env, stdio: "ignore" });
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  try {
    for (let i = 0; i < 100 && !existsSync(join(s.dir, "listing")); i++) await sleep(100);
    assert.ok(existsSync(join(s.dir, "listing")), "the device lookup never started");
    child.kill("SIGTERM");
    assert.equal(await Promise.race([exited, sleep(10_000).then(() => "timeout")]), 130);
    assert.deepEqual(s.result(), { ok: false, errorKind: "other", error: "Stopped by SIGTERM.", device: null });
  } finally {
    child.kill("SIGKILL");
    rmSync(s.dir, { recursive: true, force: true });
  }
});
