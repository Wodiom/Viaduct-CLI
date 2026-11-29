import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDeviceList, selectDevice } from "../dist/build/ios-device.js";

// Without --device, `--platforms ios --install` installs on the one paired iPhone or
// iPad that is connected and unlocked. Anything else stops the run before the build,
// on one ✗ line that names every candidate (the Viaduct app shows that line as the
// reason), so the user can tell which device to unlock or name.

const fixturePath = (name) => fileURLToPath(new URL(`./fixtures/devicectl/${name}`, import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(fixturePath(name), "utf-8"));

/** The fixture's iPad (out of reach) and iPhone (on Wi-Fi), lock state filled in. */
function devices({ iphoneLocked = false, ipadReachable = false } = {}) {
  const [ipad, iphone] = parseDeviceList(fixture("list-devices.json"));
  iphone.locked = iphoneLocked;
  if (ipadReachable) {
    ipad.available = true;
    ipad.transport = "wired";
    ipad.locked = false;
  }
  return [ipad, iphone];
}

test("the one connected, unlocked device is picked", () => {
  assert.equal(selectDevice(devices()).device?.name, "iPhone 15 Pro");
});

test("a device whose lock state couldn't be read is still a candidate", () => {
  const ds = devices();
  ds[1].locked = null;
  assert.equal(selectDevice(ds).device?.name, "iPhone 15 Pro");
});

test("no usable device lists every paired one with what's wrong with it", () => {
  const { error } = selectDevice(devices({ iphoneLocked: true }));
  assert.equal(
    error,
    'No connected, unlocked iPhone or iPad. Paired with this Mac: "iPad Air" (00008112-0000000000000A1E, not reachable), ' +
      '"iPhone 15 Pro" (00008130-0000000000000B1C, connected over Wi-Fi, locked). ' +
      "Connect one by USB or to this Mac's Wi-Fi network, unlock it, and re-run.",
  );
});

test("two usable devices is an error naming both, not a guess", () => {
  const { error } = selectDevice(devices({ ipadReachable: true }));
  assert.match(error, /^More than one iPhone or iPad is connected: /);
  assert.match(error, /"iPad Air" \(00008112-0000000000000A1E, connected by USB\)/);
  assert.match(error, /"iPhone 15 Pro" \(00008130-0000000000000B1C, connected over Wi-Fi\)/);
  assert.match(error, /--device <name\|UDID>/);
});

test("nothing paired says how to pair", () => {
  assert.match(selectDevice([]).error, /^No iPhone or iPad is paired with this Mac\. .*Devices and Simulators/);
});

test("--device matches a name in any case, a UDID, or the CoreDevice identifier", () => {
  const ds = devices({ ipadReachable: true });
  assert.equal(selectDevice(ds, "iphone 15 pro").device?.udid, "00008130-0000000000000B1C");
  assert.equal(selectDevice(ds, "00008112-0000000000000a1e").device?.name, "iPad Air");
  assert.equal(selectDevice(ds, "BBBBBBBB-2222-4222-8222-BBBBBBBBBBBB").device?.name, "iPhone 15 Pro");
});

test("--device does not pick a device by a partial name", () => {
  assert.match(selectDevice(devices(), "iPhone").error, /^No iPhone or iPad matches --device "iPhone"\. Paired with this Mac: /);
});

test("--device naming a device that can't take the install says why", () => {
  assert.match(selectDevice(devices(), "iPad Air").error, /^"iPad Air" \(00008112-0000000000000A1E\) is paired but not reachable\./);
  assert.equal(
    selectDevice(devices({ iphoneLocked: true }), "iPhone 15 Pro").error,
    '"iPhone 15 Pro" (00008130-0000000000000B1C) is locked. Unlock it and re-run.',
  );
});

test("--device matching two devices of the same name asks for the UDID", () => {
  const ds = devices({ ipadReachable: true });
  ds[0].name = "iPhone 15 Pro";
  assert.match(selectDevice(ds, "iPhone 15 Pro").error, /matches more than one device: .* Pass the UDID instead\.$/);
});

// End to end through the CLI, with devicectl and the team sources stubbed on PATH so
// no Xcode or device is needed. The input doesn't exist: device selection and team
// detection both happen before any input is touched.

const XCRUN_STUB = `#!/bin/sh
echo "$*" >> "$XCRUN_LOG"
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

function runCli(args, { team = true, unlocked = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aq-ios-select-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const stubs = {
      xcrun: XCRUN_STUB,
      defaults: team ? DEFAULTS_WITH_TEAM : "#!/bin/sh\nexit 1\n",
      security: "#!/bin/sh\nexit 1\n",
      openssl: "#!/bin/sh\nexit 1\n",
    };
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), body);
      chmodSync(join(bin, name), 0o755);
    }
    const lock = fixture("lock-state-locked.json");
    lock.result.passcodeRequired = !unlocked;
    writeFileSync(join(dir, "lock.json"), JSON.stringify(lock));
    const home = join(dir, "home");
    mkdirSync(home);
    const log = join(dir, "xcrun.log");
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const r = spawnSync(process.execPath, [cli, "missing.zip", ...args], {
      cwd: dir,
      encoding: "utf-8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        NO_COLOR: "1",
        XCRUN_LOG: log,
        LIST_FIXTURE: fixturePath("list-devices.json"),
        LOCK_FIXTURE: join(dir, "lock.json"),
      },
    });
    return { status: r.status, stderr: r.stderr, xcrun: existsSync(log) ? readFileSync(log, "utf-8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("--install with no usable device fails before the build, on one ✗ line", () => {
  const { status, stderr } = runCli(["--platforms", "ios", "--install"]);
  assert.equal(status, 1);
  const failures = stderr.split("\n").filter((l) => l.startsWith("✗"));
  assert.equal(failures.length, 1, stderr);
  assert.match(failures[0], /^✗ No connected, unlocked iPhone or iPad\. Paired with this Mac: "iPad Air" .*"iPhone 15 Pro" \(00008130-0000000000000B1C, connected over Wi-Fi, locked\)/);
  assert.doesNotMatch(stderr, /Extracting|Building/);
});

test("--install picks the unlocked iPhone and signs with the detected team", () => {
  const { stderr } = runCli(["--platforms", "ios", "--install"], { unlocked: true });
  assert.match(stderr, /Auto-detected Apple Team ID AB12CD34EF → signing the iOS app with it\./);
  assert.match(stderr, /✓ Device: "iPhone 15 Pro" \(00008130-0000000000000B1C, connected over Wi-Fi\)/);
  // Past selection, the run moves on to the (missing) input.
  assert.match(stderr, /✗ Input not found: missing\.zip/);
});

test("--install with no team that can sign stops before looking for a device or building", () => {
  const { status, stderr, xcrun } = runCli(["--platforms", "ios", "--install"], { team: false, unlocked: true });
  assert.equal(status, 1);
  assert.match(stderr, /✗ No Apple team on this Mac can sign the iOS app.*Xcode → Settings → Accounts/);
  assert.doesNotMatch(stderr, /ad-hoc/);
  assert.equal(xcrun, "", "devicectl ran although the run could never sign");
});

test("a signed --ipa with no team points at --unsigned", () => {
  const { status, stderr } = runCli(["--platforms", "ios", "--ipa", "out.ipa"], { team: false });
  assert.equal(status, 1);
  assert.match(stderr, /✗ No Apple team on this Mac can sign the iOS app,.* add --unsigned\./);
});
