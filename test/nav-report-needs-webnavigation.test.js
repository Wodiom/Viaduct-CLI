import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The content-script half of the onHistoryStateUpdated emulation reports the page's URL
// to the background on every injection. Only an extension with the webNavigation
// permission gets the background half that consumes it, so for every other extension
// each page load in each frame woke the background and handed the bundle's own
// onMessage listeners a {__c2sNav} message they never asked for.

function contentScript(manifest) {
  const sent = [];
  const timers = new Set();
  const chrome = {
    runtime: {
      id: "test-ext", lastError: null,
      getURL: (p) => "safari-web-extension://TEST/" + String(p ?? ""),
      getManifest: () => manifest,
      onMessage: { addListener() {}, removeListener() {}, hasListener: () => false },
      sendMessage: (m) => { sent.push(m); },
      connect: () => ({ onDisconnect: { addListener() {} }, onMessage: { addListener() {} }, postMessage() {}, disconnect() {} }),
      onConnect: { addListener() {} },
    },
    storage: { local: { set() {}, get(_k, cb) { cb && cb({}); } } },
  };
  const sandbox = {
    chrome, console, Promise, JSON, Object, Array, Error, Date, Math, String, Number,
    Boolean, URL, Symbol, Proxy, Reflect, Map, Set, WeakMap, RegExp, TypeError,
    location: { href: "https://news.example/article", protocol: "https:", pathname: "/article", search: "" },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); timers.add(h); return h; },
    clearTimeout: (h) => { timers.delete(h); clearTimeout(h); },
    setInterval: (fn, ms) => { const h = setInterval(fn, ms); timers.add(h); return h; },
    clearInterval: (h) => { timers.delete(h); clearInterval(h); },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox; sandbox.top = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ origin: "", hosts: [] }), sandbox, { filename: "safari-compat-shim.js" });
  const navs = sent.filter((m) => m && m.__c2sNav);
  for (const h of timers) { clearTimeout(h); clearInterval(h); }
  return navs;
}

test("no webNavigation permission, no navigation report", () => {
  assert.equal(contentScript({ manifest_version: 3, permissions: ["storage"] }).length, 0);
});

test("a declared or optional webNavigation permission still gets the report", () => {
  assert.equal(contentScript({ manifest_version: 3, permissions: ["webNavigation"] }).length, 1);
  assert.equal(contentScript({ manifest_version: 3, optional_permissions: ["webNavigation"] }).length, 1);
});
