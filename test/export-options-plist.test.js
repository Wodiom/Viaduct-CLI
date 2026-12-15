import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { exportOptionsPlist, exportMethodName } from "../dist/build/archive.js";

// --export writes the ExportOptions.plist `xcodebuild -exportArchive` signs with. The
// method decides the certificate and where the build can go, so a wrong key ships the
// wrong kind of build: a testflight export that external testers and App Store review
// can see, or an upload whose build number Xcode quietly rewrites.

const XCODE_27 = [27, 2];

// Parse it the way xcodebuild does, so a malformed plist fails here too.
function parse(xml) {
  const r = spawnSync("plutil", ["-convert", "json", "-o", "-", "-"], { input: xml, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("app-store exports for App Store Connect and keeps the archive's build number", () => {
  assert.deepEqual(parse(exportOptionsPlist({ method: "app-store", teamId: "AB12CD34EF", upload: false, xcode: XCODE_27 })), {
    method: "app-store-connect",
    teamID: "AB12CD34EF",
    signingStyle: "automatic",
    destination: "export",
    manageAppVersionAndBuildNumber: false,
  });
});

test("testflight is an App Store Connect export limited to internal testers", () => {
  const p = parse(exportOptionsPlist({ method: "testflight", teamId: "AB12CD34EF", upload: false, xcode: XCODE_27 }));
  assert.equal(p.method, "app-store-connect");
  assert.equal(p.testFlightInternalTestingOnly, true);
  assert.equal(p.manageAppVersionAndBuildNumber, false);
});

test("app-store never limits the build to internal testers", () => {
  const p = parse(exportOptionsPlist({ method: "app-store", teamId: "AB12CD34EF", upload: true, xcode: XCODE_27 }));
  assert.equal(p.testFlightInternalTestingOnly, undefined);
});

test("--upload switches the destination to upload", () => {
  for (const method of ["app-store", "testflight"]) {
    assert.equal(parse(exportOptionsPlist({ method, teamId: "AB12CD34EF", upload: true, xcode: XCODE_27 })).destination, "upload");
  }
});

test("developer-id and development export locally with automatic signing for the team", () => {
  for (const [method, name] of [["developer-id", "developer-id"], ["development", "debugging"]]) {
    assert.deepEqual(parse(exportOptionsPlist({ method, teamId: "V8K8L3ZSD5", upload: false, xcode: XCODE_27 })), {
      method: name,
      teamID: "V8K8L3ZSD5",
      signingStyle: "automatic",
      destination: "export",
    });
  }
});

test("Xcode before 15.3 gets the method names it knows", () => {
  assert.equal(exportMethodName("app-store", [15, 2]), "app-store");
  assert.equal(exportMethodName("testflight", [14, 3]), "app-store");
  assert.equal(exportMethodName("development", [15, 2]), "development");
  assert.equal(exportMethodName("developer-id", [14, 0]), "developer-id");
  assert.equal(exportMethodName("app-store", [15, 3]), "app-store-connect");
  assert.equal(exportMethodName("development", [16, 0]), "debugging");
});
