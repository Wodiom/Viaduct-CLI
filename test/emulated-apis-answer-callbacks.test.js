import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// chrome.sidePanel, chrome.tabGroups and the chrome.identity stub returned a promise and
// ignored a trailing callback. Callback-form code then waited forever:
//   chrome.tabs.group({ tabIds }, (id) => chrome.tabGroups.update(id, { title }, done))
//   chrome.sidePanel.setOptions({ path }, next)
//   chrome.identity.getAuthToken({ interactive }, (token) => …)
// Chrome answers both forms, with runtime.lastError set for a call that failed.

const unref = (fn) => (...a) => { const t = fn(...a); t?.unref?.(); return t; };

function boot(chromeExtra = {}) {
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const tabs = [{ id: 1, windowId: 5 }];
  const sandbox = {
    console, URL, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval,
    navigator: { userAgent: "test" },
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    chrome: {
      runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p, getManifest: () => ({}), onMessage: event(), onConnect: event(), sendMessage() {} },
      tabs: {
        query: (q, cb) => { if (cb) cb(tabs); return Promise.resolve(tabs); },
        get: (id, cb) => { if (cb) cb(tabs[0]); return Promise.resolve(tabs[0]); },
        create: () => Promise.resolve({ id: 9 }),
        onRemoved: event(), onUpdated: event(),
      },
      ...chromeExtra,
    },
  };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

// Calls fn with a callback; resolves with what the callback saw, and fails if it never runs.
const viaCallback = (chrome, fn) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("the callback never ran")), 1000);
  const returned = fn((value) => {
    clearTimeout(timer);
    resolve({ value, error: chrome.runtime.lastError?.message, returned });
  });
});

test("sidePanel methods answer their callback", async () => {
  const chrome = boot();
  assert.equal((await viaCallback(chrome, (cb) => chrome.sidePanel.setOptions({ path: "a.html" }, cb))).error, undefined);
  assert.equal((await viaCallback(chrome, (cb) => chrome.sidePanel.getOptions({}, cb))).value.path, "a.html");
  await viaCallback(chrome, (cb) => chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }, cb));
  await viaCallback(chrome, (cb) => chrome.sidePanel.getPanelBehavior(cb));
  await viaCallback(chrome, (cb) => chrome.sidePanel.open({ windowId: 5 }, cb));
  const withPopover = boot({ action: { openPopup: () => Promise.resolve() } });
  await viaCallback(withPopover, (cb) => withPopover.sidePanel.open({ windowId: 5 }, cb));
});

test("tabGroups methods answer their callback", async () => {
  const chrome = boot();
  const { value: id } = await viaCallback(chrome, (cb) => chrome.tabs.group({ tabIds: [1] }, cb));
  assert.equal((await viaCallback(chrome, (cb) => chrome.tabGroups.update(id, { title: "Work" }, cb))).value.title, "Work");
  assert.equal((await viaCallback(chrome, (cb) => chrome.tabGroups.get(id, cb))).value.title, "Work");
  assert.equal((await viaCallback(chrome, (cb) => chrome.tabGroups.query({}, cb))).value.length, 1);
  assert.equal((await viaCallback(chrome, (cb) => chrome.tabGroups.move(id, { index: 0 }, cb))).value.id, id);
});

test("a call that fails sets lastError for its callback only", async () => {
  const chrome = boot();
  assert.match((await viaCallback(chrome, (cb) => chrome.tabGroups.get(77, cb))).error, /No group with id: 77/);
  assert.match((await viaCallback(chrome, (cb) => chrome.identity.getAuthToken({ interactive: true }, cb))).error, /unsupported in Safari/);
  assert.match((await viaCallback(chrome, (cb) => chrome.identity.launchWebAuthFlow({ url: "https://a.example/" }, cb))).error, /unsupported in Safari/);
  assert.ok(!chrome.runtime.lastError, "lastError must not outlive the callback");
});

test("without a callback the promise carries the answer", async () => {
  const chrome = boot();
  await assert.rejects(chrome.tabGroups.get(77), /No group with id: 77/);
  await assert.rejects(chrome.identity.getAuthToken({}), /unsupported in Safari/);
  assert.equal((await chrome.sidePanel.getOptions({})).enabled, true);
});
