import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { convert } from "../dist/convert.js";

// Native-messaging calls and (with --icloud-sync) storage.sync are pointed at members only
// the shim defines. A background.scripts list runs without the shim on purpose, and
// --no-shim writes none at all. Rewritten there, `chrome.runtime.connectNative("x")` threw
// "__viaductConnectNative is not a function" at load and every listener below it was lost.

const FILES = {
  "bg.js": 'var port = chrome.runtime.connectNative("com.x");\nchrome.storage.sync.get("a");\nchrome.runtime.onMessage.addListener(function () {});\n',
  "popup.html": '<!doctype html><html><head></head><body><script src="popup.js"></script></body></html>',
  "popup.js": 'chrome.runtime.sendNativeMessage("com.x", {});\nchrome.storage.sync.set({ a: 1 });\n',
};
const MV2 = { manifest_version: 2, background: { scripts: ["bg.js"] }, browser_action: { default_popup: "popup.html" } };

async function staged(manifest, opts, fn, files = FILES) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-bridge-shim-"));
  try {
    const src = join(dir, "src");
    const all = { "manifest.json": JSON.stringify({ name: "B", version: "1.0", permissions: ["nativeMessaging", "storage"], ...manifest }), ...files };
    for (const [rel, body] of Object.entries(all)) {
      mkdirSync(dirname(join(src, rel)), { recursive: true });
      writeFileSync(join(src, rel), body);
    }
    const output = join(dir, "out");
    const result = await convert({ input: src, output, stageOnly: true, build: false, generateShim: true, ...opts });
    assert.equal(result.success, true);
    fn((rel) => readFileSync(join(output, "staged_extension", rel), "utf-8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an MV2 background script keeps the native calls, its popup uses the bridge", async () => {
  await staged(MV2, {}, (read) => {
    const listeners = [];
    vm.runInNewContext(read("bg.js"), {
      chrome: {
        runtime: { connectNative: () => ({}), onMessage: { addListener: (f) => listeners.push(f) } },
        storage: { sync: { get() {} } },
      },
    });
    assert.equal(listeners.length, 1);
    assert.match(read("popup.js"), /runtime\.__viaductSendNativeMessage\(/);
  });
});

test("--icloud-sync leaves storage.sync alone everywhere when the background can't follow", async () => {
  await staged(MV2, { icloudSync: true }, (read) => {
    assert.match(read("bg.js"), /chrome\.storage\.sync\.get/);
    assert.match(read("popup.js"), /chrome\.storage\.sync\.set/);
  });
  const quiet = { ...FILES, "bg.js": "chrome.runtime.onMessage.addListener(function () {});\n" };
  await staged(MV2, { icloudSync: true }, (read) => assert.match(read("popup.js"), /storage\.__viaductSync\.set/), quiet);
});

test("a module the background script imports is left alone too", async () => {
  const files = { ...FILES, "bg.js": 'import "./lib/native.js";\n', "lib/native.js": 'chrome.runtime.connectNative("com.x");\n' };
  await staged({ manifest_version: 3, background: { scripts: ["bg.js"], type: "module" } }, {}, (read) => {
    assert.equal(read("lib/native.js"), files["lib/native.js"]);
  }, files);
});

test("a service worker gets the bridge, and nothing does without the shim", async () => {
  const mv3 = { manifest_version: 3, background: { service_worker: "bg.js" } };
  await staged(mv3, { icloudSync: true }, (read) => {
    assert.match(read("bg.js"), /runtime\.__viaductConnectNative\(/);
    assert.match(read("bg.js"), /storage\.__viaductSync\.get/);
  });
  await staged(mv3, { generateShim: false }, (read) => {
    assert.match(read("bg.js"), /runtime\.connectNative\(/);
    assert.match(read("popup.js"), /runtime\.sendNativeMessage\(/);
  });
});
