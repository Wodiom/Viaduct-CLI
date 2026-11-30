import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseDeviceList, devicesJson } from "../dist/build/ios-device.js";

// `viaduct --devices --json` is what Viaduct for macOS reads to decide whether an
// iPhone can be installed on right now. Its shape is a contract with the app.

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/devicectl/${name}`, import.meta.url), "utf-8"));

test("each device maps to udid, name, model, connection, locked and Developer Mode", () => {
  const devices = parseDeviceList(fixture("list-devices.json"));
  devices[1].locked = false;
  assert.deepEqual(devicesJson(devices), [
    { udid: "00008112-0000000000000A1E", name: "iPad Air", model: devices[0].model, connection: "unavailable", locked: null, developerMode: true },
    { udid: "00008130-0000000000000B1C", name: "iPhone 15 Pro", model: "iPhone 15 Pro", connection: "wifi", locked: false, developerMode: true },
  ]);
});

test("a reachable device on a cable reads as usb, and a locked one stays locked", () => {
  const devices = parseDeviceList(fixture("list-devices.json"));
  devices[1].transport = "wired";
  devices[1].locked = true;
  const [, iphone] = devicesJson(devices);
  assert.equal(iphone.connection, "usb");
  assert.equal(iphone.locked, true);
});

test("no devices is an empty array, not an error", () => {
  assert.deepEqual(devicesJson([]), []);
});
