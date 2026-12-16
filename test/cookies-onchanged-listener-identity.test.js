import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Safari's cookies.onChanged fires with a null changeInfo, so the shim registers each
// listener behind a guard that drops those. It registered a fresh guard on every
// addListener and left removeListener/hasListener alone, and the native event only
// ever held guards: removeListener(fn) left the listener firing, hasListener(fn) said
// false, and adding the same fn twice fired it twice where Chrome dedupes.

function nativeEvent() {
  const ls = [];
  return {
    ls,
    addListener(fn) { if (!ls.includes(fn)) ls.push(fn); },
    removeListener(fn) { const i = ls.indexOf(fn); if (i >= 0) ls.splice(i, 1); },
    hasListener(fn) { return ls.includes(fn); },
    fire(arg) { for (const fn of ls.slice()) fn(arg); },
  };
}

function boot() {
  const timers = new Set();
  const onChanged = nativeEvent();
  const chrome = {
    runtime: {
      id: "test-ext", lastError: null,
      getURL: (p) => "safari-web-extension://TEST/" + p,
      getManifest: () => ({ manifest_version: 3, permissions: ["cookies"] }),
      onMessage: { addListener() {}, removeListener() {}, hasListener: () => false },
    },
    cookies: {
      get: () => Promise.resolve(null), getAll: () => Promise.resolve([]), set: () => Promise.resolve(null),
      remove: () => Promise.resolve(null), getAllCookieStores: () => Promise.resolve([]), onChanged,
    },
  };
  const sandbox = {
    chrome, console, Promise, JSON, Object, Array, Error, Date, Math, String, Number, Boolean,
    URL, Symbol, Proxy, Reflect, Map, Set, WeakMap, RegExp, TypeError,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", origin: "safari-web-extension://TEST", pathname: "/background.html", search: "" },
    navigator: { userAgent: "test" },
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); timers.add(h); return h; },
    clearTimeout: (h) => { timers.delete(h); clearTimeout(h); },
    setInterval: (fn, ms) => { const h = setInterval(fn, ms); timers.add(h); return h; },
    clearInterval: (h) => { timers.delete(h); clearInterval(h); },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ origin: "", hosts: [] }), sandbox, { filename: "safari-compat-shim.js" });
  return { ev: sandbox.chrome.cookies.onChanged, native: onChanged, dispose: () => { for (const h of timers) { clearTimeout(h); clearInterval(h); } } };
}

test("cookies.onChanged keeps listener identity through the null-event guard", (t) => {
  const { ev, native, dispose } = boot();
  t.after(dispose);
  const seen = [];
  const fn = (info) => seen.push(info.cause);

  ev.addListener(fn);
  ev.addListener(fn);
  assert.equal(ev.hasListener(fn), true);
  native.fire(null);
  native.fire({ cause: "explicit", removed: false, cookie: {} });
  assert.deepEqual(seen, ["explicit"], "null dropped, and a repeat add fires once");

  ev.removeListener(fn);
  assert.equal(ev.hasListener(fn), false);
  native.fire({ cause: "overwrite", removed: false, cookie: {} });
  assert.deepEqual(seen, ["explicit"], "a removed listener stops firing");
  assert.equal(native.ls.length, 0);
});
