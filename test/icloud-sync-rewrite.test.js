import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rewriteStorageSyncAccess, grantNativeMessaging } from "../dist/build/icloud-sync.js";

// With --icloud-sync the bundle's storage.sync references are pointed at the
// shim's storage.__viaductSync (Safari's own sync slot can't be replaced), and the
// staged manifest gains "nativeMessaging": without it Safari leaves
// runtime.sendNativeMessage undefined and the background can't reach iCloud.

test("storage.sync member accesses are rewritten, other text is left alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "icloud-rewrite-"));
  try {
    mkdirSync(join(dir, "js"));
    const src = [
      `chrome.storage.sync.get("a");`,
      `browser.storage.sync.set({ a: 1 });`,
      `const s = e?.storage?.sync; t.storage.sync.onChanged.addListener(f);`,
      `if (area === "sync") x.storage.syncState = 1; y.storage.synced();`,
      `const { sync } = chrome.storage;`,
    ].join("\n");
    writeFileSync(join(dir, "js", "bg.js"), src);
    writeFileSync(join(dir, "other.js"), "chrome.storage.local.get();");
    assert.equal(rewriteStorageSyncAccess(dir), 1);
    assert.equal(readFileSync(join(dir, "js", "bg.js"), "utf-8"), [
      `chrome.storage.__viaductSync.get("a");`,
      `browser.storage.__viaductSync.set({ a: 1 });`,
      `const s = e?.storage?.__viaductSync; t.storage.__viaductSync.onChanged.addListener(f);`,
      `if (area === "sync") x.storage.syncState = 1; y.storage.synced();`,
      `const { sync } = chrome.storage;`,
    ].join("\n"));
    assert.equal(readFileSync(join(dir, "other.js"), "utf-8"), "chrome.storage.local.get();");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nativeMessaging is added to the staged manifest once", () => {
  const m = { manifest_version: 3, permissions: ["storage"] };
  assert.equal(grantNativeMessaging(m), true);
  assert.deepEqual(m.permissions, ["storage", "nativeMessaging"]);
  assert.equal(grantNativeMessaging(m), false);
  const bare = { manifest_version: 3 };
  grantNativeMessaging(bare);
  assert.deepEqual(bare.permissions, ["nativeMessaging"]);
});
