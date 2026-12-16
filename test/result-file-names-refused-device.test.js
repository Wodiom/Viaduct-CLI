import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDeviceList, selectDevice } from "../dist/build/ios-device.js";

// When the device pick fails, --result names the device that was refused and why,
// however the user named it. The CLI used to look the device up again by UDID and
// name only, so a CoreDevice identifier, or no --device at all, reported a locked
// iPhone as "unreachable" with no device. Several devices to choose from is a
// decision for the user ("other"), never something to retry quietly.

const fixturePath = (name) => fileURLToPath(new URL(`./fixtures/devicectl/${name}`, import.meta.url));
const IPHONE_UDID = "00008130-0000000000000B1C";
const IPHONE_IDENTIFIER = "BBBBBBBB-2222-4222-8222-BBBBBBBBBBBB";

function devices({ iphoneLocked = false, ipadReachable = false } = {}) {
  const [ipad, iphone] = parseDeviceList(JSON.parse(readFileSync(fixturePath("list-devices.json"), "utf-8")));
  iphone.locked = iphoneLocked;
  if (ipadReachable) Object.assign(ipad, { available: true, transport: "wired", locked: false });
  return [ipad, iphone];
}

test("a refusal carries the device it refused, whichever way it was named", () => {
  assert.equal(selectDevice(devices({ iphoneLocked: true }), IPHONE_IDENTIFIER).refused?.udid, IPHONE_UDID);
  assert.equal(selectDevice(devices({ iphoneLocked: true }), "iPhone 15 Pro").refused?.udid, IPHONE_UDID);
  // No --device: the only device in reach is the locked iPhone.
  assert.equal(selectDevice(devices({ iphoneLocked: true })).refused?.udid, IPHONE_UDID);
});

test("several usable devices is marked as a choice, with no device", () => {
  const choice = selectDevice(devices({ ipadReachable: true }));
  assert.equal(choice.several, true);
  assert.equal(choice.refused, undefined);
});

const XCRUN_STUB = `#!/bin/sh
out=""; prev=""
for a in "$@"; do [ "$prev" = "--json-output" ] && out="$a"; prev="$a"; done
case "$1 $2 $3" in
  "devicectl list devices") cp "$LIST_FIXTURE" "$out"; exit 0;;
  "devicectl device info") cp "$LOCK_FIXTURE" "$out"; exit 0;;
esac
exit 1
`;
const DEFAULTS_WITH_TEAM = `#!/bin/sh
if [ "$2" = "com.apple.dt.Xcode" ] && [ "$3" = "IDEProvisioningTeamByIdentifier" ]; then
  echo '{ x = ( { teamID = AB12CD34EF; } ); }'; exit 0
fi
exit 1
`;

function runWithResult(args) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-result-refused-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const [name, body] of Object.entries({ xcrun: XCRUN_STUB, defaults: DEFAULTS_WITH_TEAM, security: "#!/bin/sh\nexit 1\n", openssl: "#!/bin/sh\nexit 1\n" })) {
      writeFileSync(join(bin, name), body);
      chmodSync(join(bin, name), 0o755);
    }
    const home = join(dir, "home");
    mkdirSync(home);
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const r = spawnSync(process.execPath, [cli, "missing.zip", "--platforms", "ios", "--install", "--result", "r.json", ...args], {
      cwd: dir,
      encoding: "utf-8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        NO_COLOR: "1",
        LIST_FIXTURE: fixturePath("list-devices.json"),
        LOCK_FIXTURE: fixturePath("lock-state-locked.json"),
      },
    });
    const file = join(dir, "r.json");
    return { status: r.status, stderr: r.stderr, result: existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [label, args] of [["its CoreDevice identifier", ["--device", IPHONE_IDENTIFIER]], ["no --device", []]]) {
  test(`a locked iPhone named by ${label} is reported as locked, with the device`, () => {
    const { status, stderr, result } = runWithResult(args);
    assert.equal(status, 1, stderr);
    assert.ok(result, `no result file\n${stderr}`);
    assert.equal(result.errorKind, "locked");
    assert.equal(result.device?.udid, IPHONE_UDID);
  });
}
