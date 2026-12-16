import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Safari has no tab groups, so the shim emulates them. Chrome puts a new group in the
// window of the tabs being grouped; the emulation recorded windowId -1 unless the
// caller passed createProperties.windowId, which the common tabs.group({tabIds}) does
// not. tabGroups.get(gid).windowId then read -1 and tabGroups.query({windowId})
// never found the group.

const unref = (fn) => (...a) => { const t = fn(...a); t?.unref?.(); return t; };

function boot() {
  const store = {};
  const tabs = [
    { id: 1, windowId: 5, url: "https://a.example/" },
    { id: 2, windowId: 7, url: "https://b.example/" },
  ];
  const sandbox = {
    console,
    setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: { id: "test-ext", getURL: (p) => "safari-web-extension://TEST/" + p, onMessage: { addListener() {}, removeListener() {} }, onConnect: { addListener() {}, removeListener() {} }, sendMessage() {} },
      storage: {
        local: {
          get: (k, cb) => { const r = store[k] === undefined ? {} : { [k]: store[k] }; if (cb) queueMicrotask(() => cb(r)); return Promise.resolve(r); },
          set: (o, cb) => { Object.assign(store, JSON.parse(JSON.stringify(o))); if (cb) cb(); return Promise.resolve(); },
        },
        onChanged: { addListener() {} },
      },
      tabs: {
        query(q, cb) { const r = tabs.filter((t) => q.windowId == null || t.windowId === q.windowId).map((t) => ({ ...t })); if (cb) cb(r); return Promise.resolve(r); },
        get(id, cb) { const t = tabs.find((x) => x.id === id); const r = t ? { ...t } : undefined; if (cb) { cb(r); return; } return t ? Promise.resolve(r) : Promise.reject(new Error("No tab")); },
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

test("a new group takes the window of the tabs it groups", async () => {
  const chrome = boot();
  const gid = await chrome.tabs.group({ tabIds: [2] });
  assert.equal((await chrome.tabGroups.get(gid)).windowId, 7);
  assert.deepEqual(Array.from(await chrome.tabGroups.query({ windowId: 7 }), (g) => g.id), [gid]);
  assert.equal((await chrome.tabGroups.query({ windowId: 5 })).length, 0);

  const viaCb = await new Promise((r) => chrome.tabs.group({ tabIds: 1 }, r));
  assert.equal((await chrome.tabGroups.get(viaCb)).windowId, 5, "a single tab id and the callback form too");
});

test("createProperties.windowId still wins", async () => {
  const chrome = boot();
  const gid = await chrome.tabs.group({ tabIds: [2], createProperties: { windowId: 5 } });
  assert.equal((await chrome.tabGroups.get(gid)).windowId, 5);
});
