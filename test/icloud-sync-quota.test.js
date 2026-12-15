import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDevice, makeICloud } from "./fixtures/icloud-sync-sandbox.js";

// With --icloud-sync, storage.sync enforces Chrome's quotas with Chrome's own error
// text: settings-sync libraries chunk their values against QUOTA_BYTES_PER_ITEM and
// catch "QUOTA_BYTES_PER_ITEM quota exceeded". A write over a quota writes nothing,
// rejects the Promise, and sets runtime.lastError for the callback's duration.

function setup() {
  const device = makeDevice(makeICloud());
  return { device, cs: device.context("content") };
}

const attempt = (expr) => `(${expr}).then(() => "ok", (e) => e.message)`;

test("the quota constants are Chrome's", async () => {
  const { cs } = setup();
  assert.deepEqual(
    await cs.eval(`({ b: chrome.storage.sync.QUOTA_BYTES, i: chrome.storage.sync.QUOTA_BYTES_PER_ITEM, m: chrome.storage.sync.MAX_ITEMS })`),
    { b: 102400, i: 8192, m: 512 },
  );
});

test("an item over QUOTA_BYTES_PER_ITEM is refused and nothing is written", async () => {
  const { cs, device } = setup();
  // key "k" (1) + JSON of an 8189-char string (8191) = 8192: exactly at the limit.
  assert.equal(await cs.eval(attempt(`chrome.storage.sync.set({ k: "x".repeat(8189) })`)), "ok");
  assert.equal(
    await cs.eval(attempt(`chrome.storage.sync.set({ k: "x".repeat(8190), other: 1 })`)),
    "QUOTA_BYTES_PER_ITEM quota exceeded",
  );
  assert.equal(device.data["__c2sSync:k"].length, 8191, "old value kept");
  assert.equal(device.data["__c2sSync:other"], undefined, "no partial write");
  // Bytes, not characters: "é" is two.
  assert.equal(
    await cs.eval(attempt(`chrome.storage.sync.set({ k: "é".repeat(4095) })`)),
    "QUOTA_BYTES_PER_ITEM quota exceeded",
  );
});

test("the callback form sets lastError only for the callback", async () => {
  const { cs } = setup();
  const r = await cs.eval(`new Promise((resolve) => {
    chrome.storage.sync.set({ big: "x".repeat(9000) }, function () {
      resolve({ during: chrome.runtime.lastError && chrome.runtime.lastError.message, args: arguments.length });
    });
  }).then((r) => ({ ...r, after: chrome.runtime.lastError === null || chrome.runtime.lastError === undefined }))`);
  assert.deepEqual(r, { during: "QUOTA_BYTES_PER_ITEM quota exceeded", args: 0, after: true });
});

test("QUOTA_BYTES counts every item already stored", async () => {
  const { cs, device } = setup();
  // 12 items of ~8 KB = ~98 KB stored; the 13th crosses 102400.
  await cs.run(`chrome.storage.sync.set(Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["k" + i, "x".repeat(8180)])))`);
  assert.equal(
    await cs.eval(attempt(`chrome.storage.sync.set({ k12: "x".repeat(8180) })`)),
    "QUOTA_BYTES quota exceeded",
  );
  assert.equal(device.data["__c2sSync:k12"], undefined);
  // Replacing an existing item with one of the same size still fits.
  assert.equal(await cs.eval(attempt(`chrome.storage.sync.set({ k0: "y".repeat(8180) })`)), "ok");
});

test("MAX_ITEMS caps the number of keys", async () => {
  const { cs, device } = setup();
  await cs.run(`chrome.storage.sync.set(Object.fromEntries(Array.from({ length: 512 }, (_, i) => ["k" + i, i])))`);
  assert.equal(await cs.eval(attempt(`chrome.storage.sync.set({ one_more: 1 })`)), "MAX_ITEMS quota exceeded");
  assert.equal(device.data["__c2sSync:one_more"], undefined);
  assert.equal(await cs.eval(attempt(`chrome.storage.sync.set({ k5: "changed" })`)), "ok");
});
