import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyIosError } from "../dist/build/ios-result.js";
import { parseDeviceList, devicectlError } from "../dist/build/ios-device.js";

// Viaduct for macOS retries a locked or unreachable device quietly and tells the
// user about everything else, so each failure has to land in the right kind.

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/devicectl/${name}`, import.meta.url), "utf-8"));
const iphone = () => parseDeviceList(fixture("list-devices.json"))[1];

test("before the build, the device's own state decides", () => {
  assert.equal(classifyIosError("device", "", null), "unreachable");
  assert.equal(classifyIosError("device", "", { ...iphone(), available: false }), "unreachable");
  assert.equal(classifyIosError("device", "", { ...iphone(), locked: true }), "locked");
  assert.equal(classifyIosError("device", "", { ...iphone(), locked: false, developerMode: false }), "developerModeOff");
});

test("a locked phone fails the install with devicectl's disk image error", () => {
  // Real devicectl output from an install onto a locked iPhone 15 Pro.
  assert.equal(classifyIosError("install", devicectlError(fixture("install-locked.json"))), "locked");
});

test("install failures that need the user are told apart", () => {
  // Apple's wording, not recorded from a device yet.
  assert.equal(classifyIosError("install", "The maximum number of apps for free development profiles has been reached."), "appLimit");
  assert.equal(classifyIosError("install", "To use iPhone for development, enable Developer Mode in Settings → Privacy & Security."), "developerModeOff");
  assert.equal(classifyIosError("install", "The device is not connected. Timed out while attempting to establish tunnel."), "unreachable");
  assert.equal(classifyIosError("install", "Something unexpected."), "other");
});

test("build failures are signing, the free App ID limit, or a plain build error", () => {
  assert.equal(classifyIosError("build", "error: No Accounts: Add a new account in Accounts settings."), "signing");
  assert.equal(classifyIosError("build", "error: No profiles for 'com.viaduct.X' were found"), "signing");
  assert.equal(
    classifyIosError("build", "error: Failed to register bundle identifier. Your maximum App ID limit has been reached. You may create up to 10 App IDs every 7 days."),
    "appLimit",
  );
  assert.equal(classifyIosError("build", "error: Build input file cannot be found: '/x/Provisioning Profiles/a.mobileprovision'"), "signing");
  assert.equal(classifyIosError("build", "SwiftCompile failed"), "build");
});
