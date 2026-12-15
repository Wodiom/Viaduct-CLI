import { test } from "node:test";
import assert from "node:assert/strict";
import { shimSource } from "../dist/runtime/shim.js";
import { makeDevice, makeICloud, settle } from "./fixtures/icloud-sync-sandbox.js";

// --icloud-sync: chrome.storage.sync keeps a replica in storage.local under
// "__c2sSync:<key>" (the value's JSON), so a content script and a popup read and
// write it with no native access, and the background page reconciles it with
// iCloud. Both Chrome call forms keep working, the replica stays out of what the
// extension sees in storage.local, and a build without the flag is untouched.

test("without --icloud-sync the shim carries none of it", () => {
  const src = shimSource();
  assert.ok(!src.includes("__c2sSync"), "default shim must not contain the iCloud sync code");
  assert.ok(src.includes("// __C2S_ICLOUD_SYNC__"));
  assert.ok(shimSource({ icloudSync: true }).includes('ITEM = "__c2sSync:"'));
});

test("without --icloud-sync storage.sync still maps onto storage.local flat", async () => {
  const device = makeDevice(makeICloud());
  const cs = device.context("content", { icloudSync: false });
  await cs.run(`chrome.storage.sync.set({ theme: "dark" })`);
  assert.equal(device.data.theme, "dark");
  assert.ok(!Object.keys(device.data).some((k) => k.startsWith("__c2sSync")));
});

test("sync.set/get round-trip through the replica, Promise and callback forms", async () => {
  const device = makeDevice(makeICloud());
  const cs = device.context("content");
  await cs.run(`chrome.storage.sync.set({ theme: "dark", n: 3, nested: { a: [1, 2] } })`);
  assert.equal(device.data["__c2sSync:theme"], '"dark"');
  assert.equal(device.data["__c2sSync:nested"], '{"a":[1,2]}');
  assert.equal(device.data.theme, undefined, "nothing written under the bare key");

  assert.deepEqual(await cs.eval(`chrome.storage.sync.get("theme")`), { theme: "dark" });
  assert.deepEqual(await cs.eval(`chrome.storage.sync.get(["n", "missing"])`), { n: 3 });
  assert.deepEqual(await cs.eval(`chrome.storage.sync.get({ n: 0, other: "def" })`), { n: 3, other: "def" });
  assert.deepEqual(await cs.eval(`chrome.storage.sync.get(null)`), { theme: "dark", n: 3, nested: { a: [1, 2] } });

  const viaCallback = await cs.eval(`new Promise((resolve) => {
    const ret = chrome.storage.sync.get(["theme"], (items) => resolve({ items, ret: ret === undefined }));
  })`);
  assert.deepEqual(viaCallback, { items: { theme: "dark" }, ret: true });
  const all = await cs.eval(`new Promise((resolve) => chrome.storage.sync.get((items) => resolve(items)))`);
  assert.equal(all.theme, "dark");

  // Another context on the same Mac reads it straight away.
  const popup = device.context("popup");
  assert.deepEqual(await popup.eval(`chrome.storage.sync.get("theme")`), { theme: "dark" });

  await popup.run(`new Promise((r) => chrome.storage.sync.remove("theme", r))`);
  assert.equal(device.data["__c2sSync:theme"], undefined);
  await popup.run(`chrome.storage.sync.clear()`);
  assert.deepEqual(await cs.eval(`chrome.storage.sync.get(null)`), {});
  assert.equal(await cs.eval(`chrome.storage.sync.getBytesInUse(null)`), 0);
});

test("getBytesInUse counts key plus JSON bytes, like Chrome", async () => {
  const device = makeDevice(makeICloud());
  const cs = device.context("content");
  await cs.run(`chrome.storage.sync.set({ ab: "é", c: 12 })`);
  // "ab" + "\\"é\\"" = 2 + 4 bytes; "c" + "12" = 1 + 2 bytes.
  assert.equal(await cs.eval(`chrome.storage.sync.getBytesInUse("ab")`), 6);
  assert.equal(await cs.eval(`chrome.storage.sync.getBytesInUse(null)`), 9);
  const cb = await cs.eval(`new Promise((r) => chrome.storage.sync.getBytesInUse(["c"], r))`);
  assert.equal(cb, 3);
});

test("the replica stays out of storage.local's get(null) and clear()", async () => {
  const device = makeDevice(makeICloud());
  const bg = device.context("background");
  await bg.run(`chrome.storage.sync.set({ theme: "dark" })`);
  await bg.run(`chrome.storage.local.set({ cache: 1 })`);
  await settle();
  const local = await bg.eval(`chrome.storage.local.get(null)`);
  assert.equal(local.cache, 1);
  assert.ok(!Object.keys(local).some((k) => k.startsWith("__c2sSync")), JSON.stringify(local));
  const viaCb = await bg.eval(`new Promise((r) => chrome.storage.local.get(r))`);
  assert.ok(!Object.keys(viaCb).some((k) => k.startsWith("__c2sSync")));

  await bg.run(`chrome.storage.local.clear()`);
  assert.equal(device.data.cache, undefined);
  assert.deepEqual(await bg.eval(`chrome.storage.sync.get(null)`), { theme: "dark" });
  // Named reads of ordinary keys go straight to the native area.
  await bg.run(`chrome.storage.local.set({ x: 2 })`);
  assert.deepEqual(await bg.eval(`chrome.storage.local.get("x")`), { x: 2 });
});
