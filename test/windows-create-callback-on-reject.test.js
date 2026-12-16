import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The windows.create wrapper (tabs backfill, popup→normal retry) swallowed a rejection
// when called with a callback, so the callback never ran. Chrome calls it with
// runtime.lastError set. A caller that promisifies it, new Promise(r =>
// windows.create(o, r)), hung on exactly the login-window flows where Safari refuses
// a window type and the retry can fail too.

function boot() {
  const timers = new Set();
  const chrome = {
    runtime: { id: "abc", lastError: null, getURL: (p) => "safari-web-extension://abc/" + p, getManifest: () => ({}) },
    tabs: { query: () => Promise.resolve([]), create: () => Promise.resolve({ id: 1 }) },
    windows: {
      create: () => Promise.reject(new Error("Window creation is not allowed")),
      get: () => Promise.resolve({ id: 7 }),
      getCurrent: () => Promise.resolve({ id: 7 }),
      getLastFocused: () => Promise.resolve({ id: 7 }),
      getAll: () => Promise.resolve([{ id: 7 }]),
      update: () => Promise.resolve({ id: 7 }),
      remove: () => Promise.resolve(),
      onCreated: { addListener() {}, removeListener() {}, hasListener: () => false },
      onRemoved: { addListener() {}, removeListener() {}, hasListener: () => false },
      onFocusChanged: { addListener() {}, removeListener() {}, hasListener: () => false },
    },
  };
  const sandbox = {
    chrome, browser: chrome, console, Promise, JSON, Object, Array, Error, Date, Math,
    String, Number, Boolean, URL, Symbol, Proxy, Reflect, Map, Set, WeakMap, RegExp, TypeError,
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); timers.add(h); return h; },
    clearTimeout: (h) => { timers.delete(h); clearTimeout(h); },
    setInterval: (fn, ms) => { const h = setInterval(fn, ms); timers.add(h); return h; },
    clearInterval: (h) => { timers.delete(h); clearInterval(h); },
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ origin: "", hosts: [] }), sandbox, { filename: "safari-compat-shim.js" });
  return { chrome, dispose: () => { for (const h of timers) { clearTimeout(h); clearInterval(h); } } };
}

test("a rejected windows.create still calls back, with lastError set during the call only", async (t) => {
  const { chrome, dispose } = boot();
  t.after(dispose);
  const result = await new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error("the callback never ran")), 1000);
    chrome.windows.create({ url: "https://login.example/", type: "popup" }, (w) => {
      clearTimeout(guard);
      resolve({ w, err: chrome.runtime.lastError && chrome.runtime.lastError.message });
    });
  });
  assert.equal(result.w, undefined);
  assert.equal(result.err, "Window creation is not allowed");
  assert.equal(chrome.runtime.lastError, null, "cleared once the callback returns");
});
