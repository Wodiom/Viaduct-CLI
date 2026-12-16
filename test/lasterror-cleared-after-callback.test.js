import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The shim reports an emulated API's failure the Chrome way, runtime.lastError set
// while the callback runs. Three paths set it and never cleared it afterwards: the
// native-messaging one-shot send, a native port closing with an error, and the
// emulated bookmarks store. The stale error then showed up in the next callback that
// doesn't reset it, and a stale lastError at init is what broke Grammarly's startup.

function boot() {
  const timers = new Set();
  const chrome = {
    runtime: {
      id: "test-ext",
      lastError: null,
      getURL: (p) => "safari-web-extension://TEST/" + p,
      getManifest: () => ({ manifest_version: 3 }),
      onMessage: { addListener() {}, removeListener() {}, hasListener: () => false },
      // The containing app's handler, with no such host installed.
      sendNativeMessage: (_app, env) => Promise.resolve(
        env && env.op === "once" ? { error: "native host 'com.x' not found" }
          : env && env.op === "post" ? { error: "native host 'com.x' not found" }
          : {},
      ),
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
  return { chrome: sandbox.chrome, dispose: () => { for (const h of timers) { clearTimeout(h); clearInterval(h); } } };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

test("a failed native one-shot send clears lastError once its callback returns", async (t) => {
  const { chrome, dispose } = boot();
  t.after(dispose);
  let during;
  await new Promise((resolve) => {
    chrome.runtime.__viaductSendNativeMessage("com.x", {}, () => { during = chrome.runtime.lastError; resolve(); });
  });
  await tick();
  assert.equal(during && during.message, "native host 'com.x' not found");
  assert.equal(chrome.runtime.lastError, null);
});

test("a native port that closes with an error clears lastError after onDisconnect", async (t) => {
  const { chrome, dispose } = boot();
  t.after(dispose);
  const port = chrome.runtime.__viaductConnectNative("com.x");
  let during;
  await new Promise((resolve) => {
    port.onDisconnect.addListener(() => { during = chrome.runtime.lastError; resolve(); });
    port.postMessage({ hello: 1 });
  });
  await tick();
  assert.equal(during && during.message, "native host 'com.x' not found");
  assert.equal(chrome.runtime.lastError, null);
});

test("a failed emulated bookmarks call clears lastError once its callback returns", async (t) => {
  const { chrome, dispose } = boot();
  t.after(dispose);
  let during;
  await new Promise((resolve) => {
    chrome.bookmarks.remove("999", () => { during = chrome.runtime.lastError; resolve(); });
  });
  await tick();
  assert.equal(during && during.message, "Can't find bookmark for id.");
  assert.equal(chrome.runtime.lastError, null);
});
