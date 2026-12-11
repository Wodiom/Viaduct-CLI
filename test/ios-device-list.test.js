import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseDeviceList, parseLockState, devicectlError, parseInstalledApp } from "../dist/build/ios-device.js";

// `--platforms ios --install` picks its device from `xcrun devicectl list devices
// --json-output`. The fixtures are real devicectl 651 output (Xcode 27) with the
// identifiers replaced: one iPad that is paired but out of reach, one iPhone reachable
// over Wi-Fi, and two simulators.

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/devicectl/${name}`, import.meta.url), "utf-8"));

test("only physical iPhones and iPads are listed, simulators are not", () => {
  const devices = parseDeviceList(fixture("list-devices.json"));
  assert.deepEqual(
    devices.map((d) => [d.name, d.udid, d.deviceType]),
    [
      ["iPad Air", "00008112-0000000000000A1E", "iPad"],
      ["iPhone 15 Pro", "00008130-0000000000000B1C", "iPhone"],
    ],
  );
});

test("a paired device devicectl can't reach is not available; one on Wi-Fi is", () => {
  const [ipad, iphone] = parseDeviceList(fixture("list-devices.json"));
  // The iPad's connection state is "unavailable"; the iPhone's is "disconnected",
  // which devicectl shows as "available (paired)": no tunnel yet, but reachable.
  assert.equal(ipad.paired, true);
  assert.equal(ipad.available, false);
  assert.equal(iphone.paired, true);
  assert.equal(iphone.available, true);
  assert.equal(iphone.transport, "localNetwork");
  assert.equal(iphone.osVersion, "27.3");
  assert.equal(iphone.model, "iPhone 15 Pro");
  assert.equal(iphone.identifier, "BBBBBBBB-2222-4222-8222-BBBBBBBBBBBB");
  // Lock state comes from a second devicectl call, not from the list.
  assert.equal(iphone.locked, null);
});

test("output with only the deprecated fields (older Xcode) parses the same", () => {
  const json = fixture("list-devices.json");
  for (const d of json.result.devices) delete d.properties;
  const devices = parseDeviceList(json);
  assert.deepEqual(
    devices.map((d) => [d.name, d.udid, d.available, d.osVersion]),
    [
      ["iPad Air", "00008112-0000000000000A1E", false, "27.2"],
      ["iPhone 15 Pro", "00008130-0000000000000B1C", true, "27.3"],
    ],
  );
});

test("a watch or a Mac in the list is not an install target", () => {
  const json = fixture("list-devices.json");
  const watch = structuredClone(json.result.devices[1]);
  watch.properties.hardware.platform = "watchOS";
  watch.hardwareProperties.platform = "watchOS";
  const mac = structuredClone(json.result.devices[1]);
  mac.properties.hardware.platform = "macOS";
  mac.hardwareProperties.platform = "macOS";
  json.result.devices = [watch, mac];
  assert.deepEqual(parseDeviceList(json), []);
});

test("a failed or empty listing yields no devices instead of throwing", () => {
  assert.deepEqual(parseDeviceList(null), []);
  assert.deepEqual(parseDeviceList({ info: { outcome: "failed" }, result: null }), []);
});

test("passcodeRequired is read as the device being locked", () => {
  assert.equal(parseLockState(fixture("lock-state-locked.json")), true);
  const unlocked = fixture("lock-state-locked.json");
  unlocked.result.passcodeRequired = false;
  assert.equal(parseLockState(unlocked), false);
  assert.equal(parseLockState({ result: {} }), null);
});

test("a devicectl failure reads as what failed, why, and what to do", () => {
  // A locked iPhone fails the install with the cause three errors down the chain.
  assert.equal(
    devicectlError(fixture("install-locked.json")),
    "The developer disk image could not be mounted on this device. " +
      "The operation failed because the device was still locked. " +
      "Unlock the device and try again.",
  );
});

test("a failure with no JSON falls back to devicectl's ERROR line", () => {
  const output = "Using verbose logging.\nERROR: Something went wrong (com.apple.dt.CoreDeviceError error 1)\n   more\n";
  assert.equal(devicectlError(null, output), "Something went wrong (com.apple.dt.CoreDeviceError error 1)");
  assert.equal(devicectlError(null, ""), "devicectl failed with no output.");
});

test("--verify finds the app by its bundle id in `device info apps`", () => {
  const json = {
    info: { outcome: "success" },
    result: {
      apps: [
        { bundleIdentifier: "com.other.app", name: "Other", version: "2.0", bundleVersion: "7" },
        { bundleIdentifier: "com.viaduct.Lighthouse", name: "Lighthouse", version: "1.0.1234", bundleVersion: "1764400000" },
      ],
    },
  };
  assert.deepEqual(parseInstalledApp(json, "com.viaduct.Lighthouse"), {
    name: "Lighthouse",
    version: "1.0.1234",
    build: "1764400000",
  });
  assert.equal(parseInstalledApp(json, "com.viaduct.Missing"), null);
  assert.equal(parseInstalledApp({ result: { apps: [] } }, "com.viaduct.Lighthouse"), null);
});

test("Developer Mode is read from the state dictionary, then the deprecated field", () => {
  const json = fixture("list-devices.json");
  assert.deepEqual(parseDeviceList(json).map((d) => d.developerMode), [true, true]);

  const off = fixture("list-devices.json");
  off.result.devices[1].properties.state.developerModeStatus = { disabled: {} };
  off.result.devices[1].deviceProperties.developerModeStatus = "disabled";
  assert.equal(parseDeviceList(off)[1].developerMode, false);

  const legacy = fixture("list-devices.json");
  for (const d of legacy.result.devices) delete d.properties;
  legacy.result.devices[1].deviceProperties.developerModeStatus = "disabled";
  assert.deepEqual(parseDeviceList(legacy).map((d) => d.developerMode), [true, false]);

  const unknown = fixture("list-devices.json");
  delete unknown.result.devices[1].properties.state.developerModeStatus;
  delete unknown.result.devices[1].deviceProperties.developerModeStatus;
  assert.equal(parseDeviceList(unknown)[1].developerMode, null);
});
