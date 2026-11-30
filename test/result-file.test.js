import { test } from "node:test";
import assert from "node:assert/strict";
import { buildResult } from "../dist/build/ios-result.js";

// --result is the contract Viaduct for macOS reads after every iOS install.

const device = { udid: "00008130-0000000000000B1C", name: "iPhone 15 Pro" };

test("a successful install reports version, team, account and expiry", () => {
  assert.deepEqual(
    buildResult({
      device,
      bundleId: "com.viaduct.DarkReader",
      version: "4.9.125",
      provision: { expires: "2026-12-07T10:00:00.000Z", account: "free", teamId: "ABCDE12345" },
    }),
    {
      ok: true,
      bundleId: "com.viaduct.DarkReader",
      version: "4.9.125",
      teamId: "ABCDE12345",
      account: "free",
      profileExpires: "2026-12-07T10:00:00.000Z",
      device,
    },
  );
});

test("an install whose profile can't be read still succeeds, with no expiry", () => {
  const r = buildResult({ device, bundleId: "com.viaduct.X", version: "1.0", provision: null });
  assert.equal(r.ok, true);
  assert.equal(r.profileExpires, null);
  assert.equal(r.account, null);
});

test("a failure carries its kind, one sentence, and the device when one was picked", () => {
  assert.deepEqual(buildResult({ device, failure: { kind: "locked", error: "Unlock it and re-run." } }), {
    ok: false,
    errorKind: "locked",
    error: "Unlock it and re-run.",
    device,
  });
  assert.deepEqual(buildResult({ failure: { kind: "unreachable", error: "No match." } }), {
    ok: false,
    errorKind: "unreachable",
    error: "No match.",
    device: null,
  });
});
