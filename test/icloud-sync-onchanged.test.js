import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDevice, makeICloud, settle } from "./fixtures/icloud-sync-sandbox.js";

// With --icloud-sync the sync replica lives in storage.local, so Safari reports its
// writes as "local" changes to "__c2sSync:<key>". The extension must instead see
// Chrome's events: storage.onChanged(changes, "sync") and storage.sync.onChanged
// (changes) with the real keys, exactly once per change, in the writing context, in
// the other contexts on the Mac, and when a change arrives from iCloud.

const RECORD = `
  self.__seen = [];
  chrome.storage.onChanged.addListener((changes, area) => { self.__seen.push({ via: "global", area, changes }); });
  chrome.storage.sync.onChanged.addListener((changes) => { self.__seen.push({ via: "sync", changes }); });
`;

test("a sync write fires onChanged once, as area sync, in the writing context", async () => {
  const device = makeDevice(makeICloud());
  const cs = device.context("content");
  cs.run(RECORD);
  await cs.run(`chrome.storage.sync.set({ theme: "dark" })`);
  await settle();
  assert.deepEqual(await cs.eval(`self.__seen`), [
    { via: "sync", changes: { theme: { newValue: "dark" } } },
    { via: "global", area: "sync", changes: { theme: { newValue: "dark" } } },
  ]);
  await cs.run(`self.__seen.length = 0; chrome.storage.sync.set({ theme: "dark" })`);
  await cs.run(`chrome.storage.sync.set({ theme: "light" }).then(() => chrome.storage.sync.remove("theme"))`);
  await settle();
  assert.deepEqual(await cs.eval(`self.__seen.filter((e) => e.via === "global")`), [
    { via: "global", area: "sync", changes: { theme: { oldValue: "dark", newValue: "light" } } },
    { via: "global", area: "sync", changes: { theme: { oldValue: "light" } } },
  ], "an unchanged set fires nothing; Safari's echo of each write is not delivered again");
});

test("local listeners never see the replica keys", async () => {
  const device = makeDevice(makeICloud());
  const cs = device.context("content");
  cs.run(RECORD);
  cs.run(`self.__local = []; chrome.storage.local.onChanged && chrome.storage.local.onChanged.addListener((c) => self.__local.push(Object.keys(c)));`);
  await cs.run(`chrome.storage.sync.set({ a: 1 }).then(() => chrome.storage.local.set({ b: 2 }))`);
  await settle();
  const seen = await cs.eval(`self.__seen`);
  assert.deepEqual(seen.filter((e) => e.area === "local"), [{ via: "global", area: "local", changes: { b: { newValue: 2 } } }]);
  for (const e of seen) assert.ok(!Object.keys(e.changes).some((k) => k.startsWith("__c2sSync")), JSON.stringify(e));
  assert.deepEqual(await cs.eval(`self.__local`), [["b"]]);
});

test("a write in another context reaches this one as a sync change", async () => {
  const device = makeDevice(makeICloud());
  const cs = device.context("content");
  const popup = device.context("popup");
  cs.run(RECORD);
  await popup.run(`chrome.storage.sync.set({ theme: "dark" })`);
  await settle();
  assert.deepEqual(await cs.eval(`self.__seen.map((e) => [e.via, e.area, e.changes])`), [
    ["sync", null, { theme: { newValue: "dark" } }],
    ["global", "sync", { theme: { newValue: "dark" } }],
  ]);
});

test("a change pulled from iCloud fires onChanged in the background and elsewhere", async () => {
  const icloud = makeICloud();
  icloud.kvs.theme = JSON.stringify(["theme", '"from-another-mac"']);
  const device = makeDevice(icloud);
  const cs = device.context("content");
  cs.run(RECORD);
  const bg = device.context("background");
  bg.run(RECORD);
  await settle(150);
  const expected = { theme: { newValue: "from-another-mac" } };
  assert.deepEqual(await bg.eval(`self.__seen.filter((e) => e.area === "sync")`), [{ via: "global", area: "sync", changes: expected }]);
  assert.deepEqual(await cs.eval(`self.__seen.filter((e) => e.area === "sync")`), [{ via: "global", area: "sync", changes: expected }]);
  assert.deepEqual(await cs.eval(`chrome.storage.sync.get("theme")`), { theme: "from-another-mac" });
});

test("removeListener and hasListener still work on a wrapped listener", async () => {
  const device = makeDevice(makeICloud());
  const cs = device.context("content");
  const r = await cs.eval(`(async () => {
    let n = 0;
    const fn = () => { n++; };
    chrome.storage.onChanged.addListener(fn);
    const had = chrome.storage.onChanged.hasListener(fn);
    await chrome.storage.sync.set({ a: 1 });
    await new Promise((r) => setTimeout(r, 20));
    chrome.storage.onChanged.removeListener(fn);
    await chrome.storage.sync.set({ a: 2 });
    await chrome.storage.local.set({ b: 1 });
    await new Promise((r) => setTimeout(r, 20));
    return { had, has: chrome.storage.onChanged.hasListener(fn), n };
  })()`);
  assert.deepEqual(r, { had: true, has: false, n: 1 });
});
