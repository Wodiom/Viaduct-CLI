import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The shim wraps Safari's native contextMenus.create and alarms.create (to sanitize
// patterns and normalize arguments), and when the native call throws it tries once
// more without the callback. That retry dropped the callback: Chrome always calls it,
// with runtime.lastError set on failure, and a caller waiting on it
// (`await new Promise(r => chrome.contextMenus.create(props, r))`) hung forever, menu
// setup and everything chained after it included.

const unref = (fn) => (...a) => { const t = fn(...a); t?.unref?.(); return t; };

function boot({ menuThrows, alarmThrows }) {
  const calls = { menus: [], alarms: [] };
  const runtime = { id: "x", lastError: undefined, getURL: (p) => "safari-web-extension://T/" + p, onMessage: { addListener() {} }, onConnect: { addListener() {} }, sendMessage() {} };
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval,
    location: { href: "safari-web-extension://T/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime,
      contextMenus: {
        create(props, cb) {
          calls.menus.push(typeof cb);
          if (menuThrows(calls.menus.length)) throw new Error("menus.create failed");
          return props.id;
        },
        onClicked: { addListener() {} },
      },
      alarms: {
        create(name, info, cb) {
          calls.alarms.push(typeof cb);
          if (alarmThrows(calls.alarms.length)) throw new Error("alarms.create failed");
        },
        onAlarm: { addListener() {} },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  const answered = (call) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve("never called"), 200);
    call(() => { clearTimeout(timer); resolve({ lastError: runtime.lastError ? runtime.lastError.message : null }); });
  });
  return { chrome: sandbox.chrome, calls, answered };
}

test("the callback still runs when the create only went through on the retry", async () => {
  const { chrome, calls, answered } = boot({ menuThrows: (n) => n === 1, alarmThrows: (n) => n === 1 });
  assert.deepEqual(await answered((cb) => chrome.contextMenus.create({ id: "m", title: "M", contexts: ["page"] }, cb)), { lastError: null });
  assert.deepEqual(calls.menus, ["function", "undefined"]);
  assert.deepEqual(await answered((cb) => chrome.alarms.create("a", { delayInMinutes: 1 }, cb)), { lastError: null });
  assert.deepEqual(calls.alarms, ["function", "undefined"]);
});

test("a create that fails both times calls back with lastError set", async () => {
  const { chrome, answered } = boot({ menuThrows: () => true, alarmThrows: () => true });
  assert.deepEqual(await answered((cb) => chrome.contextMenus.create({ id: "m", title: "M" }, cb)), { lastError: "menus.create failed" });
  assert.deepEqual(await answered((cb) => chrome.alarms.create("a", {}, cb)), { lastError: "alarms.create failed" });
  assert.equal(chrome.runtime.lastError, null, "and clears it once the callback returns");
});

test("a create that works the first time keeps the native callback", async () => {
  const { chrome, calls } = boot({ menuThrows: () => false, alarmThrows: () => false });
  chrome.contextMenus.create({ id: "m", title: "M" }, () => {});
  assert.deepEqual(calls.menus, ["function"]);
});
