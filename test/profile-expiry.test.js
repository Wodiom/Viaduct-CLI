import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProvision } from "../dist/build/provision.js";

// An iOS install reports when its provisioning profile runs out, so Viaduct for
// macOS can re-sign a free team's install before the phone stops opening it.
// The input is what `plutil -extract <key> raw` prints for each key.

test("a 7-day profile is a free team's", () => {
  assert.deepEqual(
    parseProvision({ CreationDate: "2026-11-30T10:00:00Z", ExpirationDate: "2026-12-07T10:00:00Z", TeamIdentifier: "ABCDE12345" }),
    { expires: "2026-12-07T10:00:00.000Z", account: "free", teamId: "ABCDE12345" },
  );
});

test("a year-long profile is a paid team's", () => {
  const p = parseProvision({ CreationDate: "2026-11-29T16:10:07Z", ExpirationDate: "2027-11-29T16:10:07Z", TeamIdentifier: "V8K8L3ZSD5" });
  assert.equal(p.account, "paid");
  assert.equal(p.expires, "2027-11-29T16:10:07.000Z");
});

test("a profile missing either date gives nothing rather than a wrong expiry", () => {
  assert.equal(parseProvision({ ExpirationDate: "2026-12-07T10:00:00Z" }), null);
  assert.equal(parseProvision({ CreationDate: "2026-11-30T10:00:00Z", ExpirationDate: "not a date" }), null);
  assert.equal(parseProvision({}), null);
});
