import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// In Safari runtime.lastError is a read-only slot: an assignment is ignored, and so is a
// defineProperty over it. Only Safari sets it, while the callback of one of its own calls
// that failed is running. Every failure the shim reported itself (an emulated API's error,
// a native-messaging host that isn't there) therefore read as success in the callback form.

const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };

/** `permissions` as WebKit's: a call that fails validation calls back at once, with lastError. */
function boot({ permissions = true } = {}) {
  let lastError = null;
  const removed = [];
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const runtime = {
    id: "x", getURL: (p) => "safari-web-extension://T/" + p, getManifest: () => ({ manifest_version: 3 }), onMessage: event(), onConnect: event(), sendMessage() {},
    sendNativeMessage: (_app, env) => Promise.resolve(env?.op === "once" || env?.op === "post" ? { error: "native host 'com.x' not found" } : {}),
  };
  Object.defineProperty(runtime, "lastError", { get: () => lastError, set() {}, configurable: false });
  const chrome = { runtime, declarativeNetRequest: { getDynamicRules: () => Promise.reject(new Error("rule store is gone")) } };
  if (permissions) {
    chrome.permissions = {
      contains: () => Promise.resolve(false),
      remove(details, cb) {
        removed.push(...details.permissions);
        lastError = new Error("Invalid call to permissions.remove(). The 'permissions' value is invalid.");
        try { cb(); } finally { lastError = null; }
      },
    };
  }
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: "safari-web-extension://T/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: "safari-web-extension://t", search: "" },
    navigator: { userAgent: "test" },
    chrome,
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { chrome: sandbox.chrome, removed };
}

test("a failure in an emulated API reaches the callback as lastError", async () => {
  const { chrome, removed } = boot();
  const failing = {
    "Can't find bookmark for id.": (cb) => chrome.bookmarks.remove("999", cb),
    "rule store is gone": (cb) => chrome.declarativeNetRequest.getDynamicRules(cb),
    "No script with id: nope": (cb) => chrome.userScripts.update([{ id: "nope" }], cb),
    "native host 'com.x' not found": (cb) => chrome.runtime.__viaductSendNativeMessage("com.x", {}, cb),
  };
  for (const [message, call] of Object.entries(failing)) {
    let calls = 0;
    const seen = await new Promise((r) => call(() => { calls++; r(chrome.runtime.lastError?.message); }));
    assert.equal(seen, message);
    assert.equal(calls, 1);
    assert.equal(chrome.runtime.lastError, null, "and only there");
  }
  assert.ok(removed.every((p) => p.startsWith("__c2s")), "no permission the extension could hold is touched");
});

test("a native port that dies tells onDisconnect why", async () => {
  const { chrome } = boot();
  const port = chrome.runtime.__viaductConnectNative("com.x");
  const seen = await new Promise((r) => {
    port.onDisconnect.addListener(() => r(chrome.runtime.lastError?.message));
    port.postMessage({ hello: 1 });
  });
  assert.equal(seen, "native host 'com.x' not found");
});

test("a success leaves lastError empty", async () => {
  const { chrome } = boot();
  const seen = await new Promise((r) => chrome.bookmarks.getTree(() => r(chrome.runtime.lastError)));
  assert.equal(seen, null);
});

test("where there is no such call, the callback still runs once", async () => {
  const { chrome } = boot({ permissions: false });
  let calls = 0;
  await new Promise((r) => chrome.bookmarks.remove("999", () => { calls++; r(); }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 1);
});
