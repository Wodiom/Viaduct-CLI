import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDevice, makeICloud, settle } from "./fixtures/icloud-sync-sandbox.js";

// With --icloud-sync the background page reconciles the storage.local replica with
// iCloud key-value storage over the native handler's __c2sSync op: when it starts,
// shortly after a write in any context, and every minute. A change made on one Mac
// reaches another Mac's storage.sync; when both changed the same key, iCloud wins,
// so a fresh install's defaults never overwrite settings from another device.

const decode = (kvs) => Object.fromEntries(Object.values(kvs).map((v) => JSON.parse(v)).map(([k, j]) => [k, JSON.parse(j)]));

test("a write in a content script reaches iCloud through the background", async () => {
  const icloud = makeICloud();
  const mac = makeDevice(icloud);
  mac.context("background");
  const cs = mac.context("content");
  await cs.run(`chrome.storage.sync.set({ theme: "dark", count: 2 })`);
  await settle(150);
  assert.deepEqual(icloud.kvs, { theme: '["theme","\\"dark\\""]', count: '["count","2"]' });
  assert.ok(icloud.calls.every((c) => c.__c2sSync === 1));
  assert.deepEqual(mac.data.__c2sSyncBase, { theme: '"dark"', count: "2" });
  // Nothing on the native side outside the background.
  const calls = icloud.calls.length;
  await cs.run(`chrome.storage.sync.get(null)`);
  await settle(30);
  assert.equal(icloud.calls.length, calls);
});

test("a second Mac pulls the values, and a removal travels back", async () => {
  const icloud = makeICloud();
  const macA = makeDevice(icloud);
  const bgA = macA.context("background");
  await bgA.run(`chrome.storage.sync.set({ theme: "dark", lang: "en" })`);
  await settle(150);

  const macB = makeDevice(icloud);
  const bgB = macB.context("background");
  await settle(150);
  assert.deepEqual(await bgB.eval(`chrome.storage.sync.get(null)`), { theme: "dark", lang: "en" });

  await bgB.run(`chrome.storage.sync.remove("lang")`);
  await settle(150);
  assert.deepEqual(decode(icloud.kvs), { theme: "dark" });
  // Mac A notices on its next reconcile (a background wake).
  macA.context("background");
  await settle(150);
  assert.deepEqual(await bgA.eval(`chrome.storage.sync.get(null)`), { theme: "dark" });
});

test("when both sides changed a key, iCloud wins", async () => {
  const icloud = makeICloud();
  icloud.kvs.theme = JSON.stringify(["theme", '"user-choice"']);
  const mac = makeDevice(icloud);
  // A fresh install writing its defaults before the first reconcile.
  const cs = mac.context("content");
  await cs.run(`chrome.storage.sync.set({ theme: "default", onlyHere: true })`);
  const bg = mac.context("background");
  await settle(150);
  assert.deepEqual(await bg.eval(`chrome.storage.sync.get(null)`), { theme: "user-choice", onlyHere: true });
  assert.deepEqual(decode(icloud.kvs), { theme: "user-choice", onlyHere: true });
});

test("a key longer than iCloud's 64 bytes is stored under a hash and read back", async () => {
  const icloud = makeICloud();
  const long = "settings/" + "x".repeat(80);
  const macA = makeDevice(icloud);
  const bgA = macA.context("background");
  await bgA.run(`chrome.storage.sync.set({ ${JSON.stringify(long)}: 1, "#tag": 2 })`);
  await settle(150);
  for (const k of Object.keys(icloud.kvs)) assert.ok(Buffer.byteLength(k) <= 64, k);
  assert.ok(!(long in icloud.kvs));
  assert.ok(!("#tag" in icloud.kvs), "a key that looks like a hashed one is hashed too");
  const macB = makeDevice(icloud);
  const bgB = macB.context("background");
  await settle(150);
  assert.deepEqual(await bgB.eval(`chrome.storage.sync.get(null)`), { [long]: 1, "#tag": 2 });
});

test("entries iCloud holds in another format are left alone", async () => {
  const icloud = makeICloud();
  icloud.kvs.foreign = "not ours";
  icloud.kvs.spoof = JSON.stringify(["other", "1"]);
  const mac = makeDevice(icloud);
  const bg = mac.context("background");
  await settle(150);
  assert.deepEqual(await bg.eval(`chrome.storage.sync.get(null)`), {});
  assert.equal(icloud.kvs.foreign, "not ours");
});
