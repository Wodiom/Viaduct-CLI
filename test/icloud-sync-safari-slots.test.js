import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDevice, makeICloud } from "./fixtures/icloud-sync-sandbox.js";

// Measured in Safari Technology Preview: storage.sync is a host slot that keeps
// reading back Safari's own local-only area whatever is assigned over it, and
// storage.onChanged can come back as a fresh wrapper whose methods live on a shared
// prototype. So with --icloud-sync the area is published as storage.__viaductSync
// (the bundle's `.storage.sync` is rewritten to it at conversion) and the onChanged
// translation also sits on the event prototype, limited to storage.onChanged.

test("the iCloud-backed area is reachable as storage.__viaductSync when sync can't be replaced", async () => {
  const device = makeDevice(makeICloud());
  const cs = device.context("content", { safari: true });
  assert.deepEqual(await cs.eval(`chrome.storage.sync.get()`), { native: true }, "Safari's slot is untouched");
  await cs.run(`chrome.storage.__viaductSync.set({ theme: "dark" })`);
  assert.equal(device.data["__c2sSync:theme"], '"dark"');
  assert.deepEqual(await cs.eval(`chrome.storage.__viaductSync.get("theme")`), { theme: "dark" });
});

test("a listener added through a fresh storage.onChanged wrapper gets sync events, not replica keys", async () => {
  const icloud = makeICloud();
  const device = makeDevice(icloud);
  const bg = device.context("background", { safari: true });
  bg.dropEventWrapper();
  assert.equal(await bg.eval(`Object.prototype.hasOwnProperty.call(chrome.storage.onChanged, "addListener")`), false);
  const r = await bg.eval(`(async () => {
    const seen = [];
    const fn = (changes, area) => seen.push([area, Object.keys(changes)]);
    chrome.storage.onChanged.addListener(fn);
    const has = chrome.storage.onChanged.hasListener(fn);
    await chrome.storage.__viaductSync.set({ a: 1 });
    await chrome.storage.local.set({ b: 2 });
    await new Promise((r) => setTimeout(r, 30));
    chrome.storage.onChanged.removeListener(fn);
    const before = seen.length;
    await chrome.storage.__viaductSync.set({ a: 3 });
    await new Promise((r) => setTimeout(r, 30));
    return { has, seen: seen.slice(0, before).filter(([area, keys]) => area === "sync" || keys.includes("b") || keys.some((k) => k.startsWith("__c2sSync"))), after: seen.slice(before).filter(([area]) => area === "sync").length };
  })()`);
  assert.deepEqual(r, { has: true, seen: [["sync", ["a"]], ["local", ["b"]]], after: 0 });
});
