import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The shim keeps its own records in storage.local under __c2s…/__viaduct… keys. Every
// converted background writes __c2sInstalledVersion (the onInstalled reload
// correction), and the message relay, tabGroups and readingList emulations write more.
// The extension saw all of them: get(null) returned keys it never wrote (settings
// export, iterate-everything code), its storage.onChanged fired for the shim's writes,
// and a "reset" through local.clear() deleted the version record, so the next spurious
// Safari reload went through as a fresh install and re-ran first-run actions.

const ORIGIN = "safari-web-extension://e3aef829-d4b2-4f9f-8cca-aa2d0f1cd13a";
const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };
const plain = (v) => JSON.parse(JSON.stringify(v ?? null));

function makeStorage() {
  const store = {};
  const listeners = [];
  const fire = (changes) => { for (const l of [...listeners]) l(changes, "local"); };
  const pick = (k) => {
    if (k == null) return { ...store };
    const out = {};
    for (const x of [].concat(typeof k === "object" && !Array.isArray(k) ? Object.keys(k) : k)) if (x in store) out[x] = store[x];
    return out;
  };
  const local = {
    get: (k, cb) => { const r = plain(pick(k)); if (cb) { queueMicrotask(() => cb(r)); return; } return Promise.resolve(r); },
    set: (o, cb) => {
      const changes = {};
      for (const [k, v] of Object.entries(o)) { changes[k] = { oldValue: store[k], newValue: plain(v) }; store[k] = plain(v); }
      fire(changes);
      if (cb) { cb(); return; }
      return Promise.resolve();
    },
    remove: (k, cb) => {
      const changes = {};
      for (const x of [].concat(k)) if (x in store) { changes[x] = { oldValue: store[x] }; delete store[x]; }
      if (Object.keys(changes).length) fire(changes);
      if (cb) { cb(); return; }
      return Promise.resolve();
    },
    clear: (cb) => { const ks = Object.keys(store); return local.remove(ks, cb); },
  };
  return { store, local, onChanged: { addListener(l) { listeners.push(l); }, removeListener(l) { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); }, hasListener: (l) => listeners.includes(l) } };
}

function boot(path, storage) {
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: ORIGIN + path, protocol: "safari-web-extension:", pathname: path, origin: ORIGIN, search: "" },
    navigator: { userAgent: "test" },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    chrome: {
      runtime: {
        id: "x", getURL: (p) => ORIGIN + "/" + p, getManifest: () => ({ manifest_version: 3, version: "1.0" }),
        onMessage: { addListener() {}, removeListener() {} }, onConnect: { addListener() {} }, onInstalled: { addListener() {} },
        sendMessage() {},
      },
      storage: { local: storage.local, onChanged: storage.onChanged },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

test("get(null) leaves out the shim's keys and onChanged never reports them", async () => {
  const storage = makeStorage();
  storage.store.__c2sInstalledVersion = "1.0";
  const chrome = boot("/popup.html", storage);
  const seen = [];
  chrome.storage.onChanged.addListener((changes, area) => { seen.push(area + ":" + Object.keys(changes).join(",")); });
  const localSeen = [];
  chrome.storage.local.onChanged.addListener((changes) => { localSeen.push(Object.keys(changes).join(",")); });

  await chrome.storage.local.set({ theme: "dark" });
  await storage.local.set({ __c2sTabGroups: { groups: {} } });
  await storage.local.set({ __viaduct_readinglist__: {}, other: 1 });

  assert.deepEqual(Object.keys(await chrome.storage.local.get(null)).sort(), ["other", "theme"]);
  const viaCb = await new Promise((r) => chrome.storage.local.get(null, r));
  assert.deepEqual(Object.keys(viaCb).sort(), ["other", "theme"], "callback form too");
  assert.deepEqual(plain(await chrome.storage.local.get("__c2sInstalledVersion")), { __c2sInstalledVersion: "1.0" }, "a named read is untouched");
  assert.deepEqual(seen, ["local:theme", "local:other"]);
  assert.deepEqual(localSeen, ["theme", "other"]);
});

test("local.clear() keeps the installed-version record", async () => {
  const storage = makeStorage();
  storage.store.__c2sInstalledVersion = "1.0";
  storage.store.settings = { a: 1 };
  const chrome = boot("/options.html", storage);
  await new Promise((r) => chrome.storage.local.clear(r));
  assert.deepEqual(plain(storage.store), { __c2sInstalledVersion: "1.0" });
  await chrome.storage.local.clear();
  assert.deepEqual(plain(storage.store), { __c2sInstalledVersion: "1.0" });
});
