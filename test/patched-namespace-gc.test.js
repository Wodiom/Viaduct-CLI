import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import v8 from "node:v8";
import { shimSource } from "../dist/runtime/shim.js";

// WebKit keeps the JS wrappers of extension namespaces weakly, and the shim's patches live
// on those wrappers. Once a collection ran, the next read of chrome.scripting or
// storage.sync handed out a fresh, unpatched one: a copied-out executeScript resolved
// undefined without running again, and storage.sync refused null-prototype items again
// (both measured in WebKit, after memory churn).

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc");
const settle = async () => { for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 0)); gc(); } };
const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };

/** A property read through WebKit's cache: the same wrapper while something holds it. */
function weakly(owner, name, make) {
  let cached = null;
  Object.defineProperty(owner, name, {
    get() { const alive = cached?.deref(); if (alive) return alive; const w = make(); cached = new WeakRef(w); return w; },
    enumerable: true, configurable: true,
  });
}

function boot() {
  const stored = {};
  const makeSync = () => ({
    get: (k) => Promise.resolve({ [k]: stored[k] }),
    set: (o) => {
      if (Object.getPrototypeOf(o) === null) return Promise.reject(new Error("The 'items' value is invalid, because an object is expected."));
      Object.assign(stored, o);
      return Promise.resolve();
    },
    remove: () => Promise.resolve(), clear: () => Promise.resolve(),
  });
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const storage = { local: { ...makeSync() }, onChanged: event() };
  weakly(storage, "sync", makeSync);
  const chrome = {
    runtime: { id: "x", getURL: (p) => "safari-web-extension://T/" + p, onMessage: event(), onConnect: event(), sendMessage() {} },
    storage,
  };
  // The prototype object is as weakly held as the wrapper it backs.
  weakly(chrome, "scripting", () => {
    // Called off anything but the namespace, it does nothing.
    const proto = { executeScript(o) { return Promise.resolve(proto.isPrototypeOf(this) ? [{ result: o.func() }] : undefined); } };
    return Object.create(proto);
  });
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: "safari-web-extension://T/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: "safari-web-extension://t" },
    navigator: { userAgent: "test" },
    chrome,
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox;
}

test("the patches on chrome.scripting and storage.sync outlive a collection", async () => {
  const sandbox = boot();
  await settle();
  const o = { executeScript: sandbox.chrome.scripting.executeScript };
  assert.equal((await o.executeScript({ target: { tabId: 1 }, func: () => 42 }))[0].result, 42);
  await sandbox.chrome.storage.sync.set(Object.assign(Object.create(null), { a: 1 }));
  assert.equal((await sandbox.chrome.storage.sync.get("a")).a, 1);
});

test("nothing the page enumerates shows for it", () => {
  assert.deepEqual(Object.keys(boot()).filter((k) => /pins/i.test(k)), []);
});
