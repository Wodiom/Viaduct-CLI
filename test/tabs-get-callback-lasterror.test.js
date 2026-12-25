import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Safari sets runtime.lastError only while a callback runs. The shim stamps groupId on
// what tabs.get and tabs.query return once the emulated tab groups are loaded, and called
// the extension back from there, after Safari had cleared the error: the usual
// `if (chrome.runtime.lastError) return;` passed for a closed tab and `tab.url` threw.

const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };

function boot() {
  let lastError = null;
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const runtime = { id: "x", getURL: (p) => "safari-web-extension://T/" + p, onMessage: event(), onConnect: event(), sendMessage() {} };
  // Read-only, and set for the duration of the callback alone, as in WebKit.
  Object.defineProperty(runtime, "lastError", { get: () => lastError });
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: "safari-web-extension://T/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: "safari-web-extension://t" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime,
      tabs: {
        get(id, cb) {
          const error = id === 1 ? null : new Error("Invalid call to tabs.get(). Tab not found.");
          if (!cb) return error ? Promise.reject(error) : Promise.resolve({ id, url: "https://a.com/" });
          setTimeout(() => { lastError = error; try { if (error) cb(); else cb({ id, url: "https://a.com/" }); } finally { lastError = null; } }, 1);
        },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

test("a tabs.get callback for a closed tab sees lastError", async () => {
  const chrome = boot();
  const [tab, message] = await new Promise((r) => chrome.tabs.get(98765, (t) => r([t, chrome.runtime.lastError?.message])));
  assert.equal(tab, undefined);
  assert.equal(message, "Invalid call to tabs.get(). Tab not found.");
  await assert.rejects(chrome.tabs.get(98765), /Tab not found/);
});

test("an open tab still comes back with its groupId, and no lastError", async () => {
  const chrome = boot();
  const [tab, error] = await new Promise((r) => chrome.tabs.get(1, (t) => r([t, chrome.runtime.lastError])));
  assert.equal(tab.url, "https://a.com/");
  assert.equal(tab.groupId, -1);
  assert.equal(error, null);
});
