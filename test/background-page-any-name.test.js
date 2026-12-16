import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// An MV2 bundle keeps whatever background page it declared, but three background-only
// behaviors still recognized only a page called background.html. In a background
// page with any other name, chrome.idle reported "idle" forever (the page is always
// hidden, so auto-lock extensions locked constantly), and the storage relay's
// keepalive and 200 ms doorbell never ran, so a popup's request waited on
// storage.onChanged, which Safari delays by seconds.

const ORIGIN = "safari-web-extension://TEST";

function boot(pagePath, manifest) {
  const intervals = [];
  const timers = new Set();
  const area = {
    get: (_k, cb) => { if (typeof cb === "function") cb({}); return Promise.resolve({}); },
    set: (_o, cb) => { if (typeof cb === "function") cb(); return Promise.resolve(); },
    remove: (_k, cb) => { if (typeof cb === "function") cb(); return Promise.resolve(); },
  };
  const ev = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const chrome = {
    runtime: {
      id: "test-ext",
      getURL: (p) => ORIGIN + "/" + String(p == null ? "" : p),
      getManifest: () => manifest,
      sendMessage: () => Promise.resolve(),
      onMessage: ev(), onConnect: ev(),
      connect: () => ({ onDisconnect: ev(), onMessage: ev(), postMessage() {} }),
    },
    storage: { local: area, onChanged: ev() },
  };
  const sandbox = {
    chrome, browser: chrome, console, Promise, JSON, Object, Array, Error, Date, Math,
    String, Number, Boolean, URL, URLSearchParams, Symbol, Proxy, Reflect, Map, Set,
    WeakMap, RegExp, TypeError, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    location: { href: ORIGIN + pagePath, protocol: "safari-web-extension:", origin: ORIGIN, pathname: pagePath, search: "" },
    navigator: { userAgent: "test" },
    history: { state: null, replaceState() {} },
    addEventListener() {}, removeEventListener() {},
    // A background page is a document that is never shown.
    document: { visibilityState: "hidden", hidden: true, addEventListener() {}, removeEventListener() {} },
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); timers.add(h); return h; },
    clearTimeout: (h) => { timers.delete(h); clearTimeout(h); },
    setInterval: (fn, ms) => { intervals.push(ms); const h = setInterval(fn, ms); timers.add(h); return h; },
    clearInterval: (h) => { timers.delete(h); clearInterval(h); },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox; sandbox.top = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ origin: "", hosts: [] }), sandbox, { filename: "safari-compat-shim.js" });
  return { chrome: sandbox.chrome, intervals, dispose: () => { for (const h of timers) { clearTimeout(h); clearInterval(h); } } };
}

const mv2 = (page) => ({ manifest_version: 2, background: { page } });

for (const page of ["bg.html", "pages/background-page.html"]) {
  test(`an MV2 background page named ${page} is treated as the background`, async (t) => {
    const { chrome, intervals, dispose } = boot("/" + page, mv2(page));
    t.after(dispose);
    assert.equal(await chrome.idle.queryState(60), "active");
    assert.ok(intervals.includes(200), "the relay doorbell polls");
    assert.ok(intervals.includes(20000), "the relay keepalive runs");
  });
}

test("a hidden page that is not the declared background is still not treated as one", async (t) => {
  const { chrome, intervals, dispose } = boot("/popup.html", mv2("bg.html"));
  t.after(dispose);
  assert.equal(await chrome.idle.queryState(60), "idle");
  assert.ok(!intervals.includes(200));
});
