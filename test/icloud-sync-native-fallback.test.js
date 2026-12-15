import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDevice, makeICloud, settle } from "./fixtures/icloud-sync-sandbox.js";

// When the native side of --icloud-sync can't be reached (sendNativeMessage throws,
// the appex errors, the app lacks the entitlement) storage.sync must keep working on
// this Mac exactly like the local mapping it replaces: no throw, no rejected call,
// data kept. Once the native side answers again, what was written meanwhile is
// pushed to iCloud.

for (const mode of ["throw", "reject", "error"]) {
  test(`native failure (${mode}) leaves storage.sync working locally`, async () => {
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const icloud = makeICloud();
      icloud.fail = mode;
      const mac = makeDevice(icloud);
      const bg = mac.context("background");
      const r = await bg.eval(`(async () => {
        await chrome.storage.sync.set({ theme: "dark" });
        const viaCb = await new Promise((res) => chrome.storage.sync.get("theme", (v) => res({ v, err: chrome.runtime.lastError || null })));
        return { promise: await chrome.storage.sync.get(null), viaCb };
      })()`);
      assert.deepEqual(r, { promise: { theme: "dark" }, viaCb: { v: { theme: "dark" }, err: null } });
      await settle(150);
      assert.ok(icloud.calls.length > 0, "the background did try the native side");
      assert.deepEqual(icloud.kvs, {});
      assert.equal(mac.data.__c2sSyncBase, undefined, "nothing recorded as synced");
      assert.deepEqual(unhandled, []);

      // The native side comes back: the next reconcile (any write, or a wake) pushes.
      icloud.fail = null;
      await bg.run(`chrome.storage.sync.set({ lang: "en" })`);
      await settle(150);
      assert.deepEqual(Object.keys(icloud.kvs).sort(), ["lang", "theme"]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
}

test("a background with no sendNativeMessage still has a working storage.sync", async () => {
  const mac = makeDevice(null);
  const bg = mac.context("background");
  await bg.run(`chrome.storage.sync.set({ a: 1 })`);
  assert.deepEqual(await bg.eval(`chrome.storage.sync.get("a")`), { a: 1 });
});
