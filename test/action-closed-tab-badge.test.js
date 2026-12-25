import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Safari rejects a badge, title or icon set for a tab that is gone. An awaited one in
// the background's init chain aborted init, so the shim swallows that. It also retried
// without the tabId, which made the closed tab's value the global one: a blocker's count
// or "off" icon then showed on every tab without its own. Chrome changes nothing.

const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };

function boot() {
  const calls = [];
  const setter = (name) => (d) => {
    calls.push([name, JSON.parse(JSON.stringify(d))]);
    return d.tabId === 98765 ? Promise.reject(new Error(`Invalid call to action.${name}(). Tab not found.`)) : Promise.resolve();
  };
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: "safari-web-extension://T/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: "safari-web-extension://t" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: { id: "x", getURL: (p) => "safari-web-extension://T/" + p, onMessage: { addListener() {} }, onConnect: { addListener() {} }, sendMessage() {} },
      action: Object.fromEntries(["setBadgeText", "setBadgeBackgroundColor", "setTitle", "setIcon"].map((n) => [n, setter(n)])),
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { action: sandbox.chrome.action, calls };
}

test("a value set for a closed tab changes nothing else, and the call still settles", async () => {
  const { action, calls } = boot();
  await action.setBadgeText({ tabId: 98765, text: "17" });
  await action.setTitle({ tabId: 98765, title: "off" });
  await new Promise((r) => action.setIcon({ tabId: 98765, path: "off.png" }, r));
  await new Promise((r) => action.setBadgeBackgroundColor({ tabId: 98765, color: "red" }, r));
  assert.deepEqual(calls.filter(([, d]) => !("tabId" in d)), []);
});

test("open tabs and the global value are set as asked", async () => {
  const { action, calls } = boot();
  await action.setBadgeText({ tabId: 1, text: "3" });
  await action.setBadgeText({ text: "9" });
  assert.deepEqual(calls, [["setBadgeText", { tabId: 1, text: "3" }], ["setBadgeText", { text: "9" }]]);
});
