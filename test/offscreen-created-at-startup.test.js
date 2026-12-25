import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The converted service worker is a script in the background page's <head>, so a worker
// that creates its offscreen document in top-level code does so before document.body
// exists. createDocument took that for "no DOM", resolved, and created nothing.

test("createDocument works while the background page is still being parsed", async () => {
  const mounted = [];
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    document: {
      body: null,
      documentElement: { appendChild(f) { mounted.push(f); setTimeout(() => f._load?.(), 0); } },
      createElement: () => ({ style: {}, setAttribute() {}, addEventListener(t, fn) { if (t === "load") this._load = fn; } }),
    },
    chrome: { runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + String(p).replace(/^\//, "") } },
  };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  await sandbox.chrome.offscreen.createDocument({ url: "offscreen.html" });
  assert.equal(mounted.length, 1);
  assert.equal(mounted[0].src, "safari-web-extension://TEST/offscreen.html");
  assert.equal(await sandbox.chrome.offscreen.hasDocument(), true);
});
