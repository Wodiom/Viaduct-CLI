import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The shim's own storage records were kept out of get(null) and storage.onChanged, but
// WebKit also has an onChanged event and getKeys() on each area, and those showed them:
// one relayed message reported five __c2s… keys to a storage.local.onChanged listener,
// and a listener that broadcasts "settings changed" set itself off without end. The
// shim keeps records in storage.session too (the panel's open markers), all visible.

const ORIGIN = "safari-web-extension://e3aef829-d4b2-4f9f-8cca-aa2d0f1cd13a";
const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };
const plain = (v) => JSON.parse(JSON.stringify(v ?? null));

/** A storage namespace like WebKit's: per-area onChanged and getKeys, both call forms. */
function makeStorage({ session = true } = {}) {
  class Event {
    constructor() { Object.defineProperty(this, "ls", { value: [] }); }
    addListener(f) { this.ls.push(f); }
    removeListener(f) { const i = this.ls.indexOf(f); if (i >= 0) this.ls.splice(i, 1); }
    hasListener(f) { return this.ls.includes(f); }
    fire(...a) { for (const f of [...this.ls]) f(...a); }
  }
  const onChanged = new Event();
  const makeArea = (name) => {
    const store = {};
    const answer = (v, cb) => { const p = Promise.resolve(plain(v) ?? undefined); if (cb) { p.then(cb); return undefined; } return p; };
    const fire = (c) => { if (Object.keys(c).length) { onChanged.fire(c, name); area.onChanged.fire(c); } };
    const pick = (k) => (k == null ? store : Object.fromEntries([].concat(k).filter((n) => n in store).map((n) => [n, store[n]])));
    const area = {
      onChanged: new Event(),
      get: (k, cb) => (typeof k === "function" ? answer(store, k) : answer(pick(k), cb)),
      getKeys: (cb) => answer(Object.keys(store), cb),
      getBytesInUse: (k, cb) => answer(Object.entries(pick(k)).reduce((n, [a, b]) => n + a.length + JSON.stringify(b).length, 0), cb),
      set: (o, cb) => { const c = {}; for (const [k, v] of Object.entries(o)) { c[k] = { newValue: v }; store[k] = plain(v); } fire(c); return answer(undefined, cb); },
      remove: (k, cb) => { const c = {}; for (const n of [].concat(k)) if (n in store) { c[n] = { oldValue: store[n] }; delete store[n]; } fire(c); return answer(undefined, cb); },
      clear: (cb) => area.remove(Object.keys(store), cb),
    };
    return { area, store };
  };
  const local = makeArea("local"), sess = makeArea("session");
  return { ns: { local: local.area, ...(session ? { session: sess.area } : {}), onChanged }, local: local.store, session: sess.store, raw: { local: { ...local.area }, session: { ...sess.area } } };
}

function boot(storage) {
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    // The background page, which owns the extension's session store.
    location: { href: ORIGIN + "/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: ORIGIN, search: "" },
    navigator: { userAgent: "test" },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    chrome: {
      runtime: {
        id: "x", getURL: (p) => ORIGIN + "/" + p, getManifest: () => ({ manifest_version: 3, version: "1.0" }),
        onMessage: event(), onConnect: event(), onInstalled: event(), sendMessage() {},
      },
      storage: storage.ns,
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome.storage;
}
const callback = (area, name, ...args) => new Promise((r) => area[name](...args, r));

for (const areaName of ["local", "session"]) {
  test(`storage.${areaName} hides the shim's keys from every whole-area read and event`, async () => {
    const storage = makeStorage();
    const area = boot(storage)[areaName];
    const perArea = [], global = [];
    const onArea = (c) => perArea.push(Object.keys(c).join());
    area.onChanged.addListener(onArea);
    storage.ns.onChanged.addListener((c, name) => { if (name === areaName) global.push(Object.keys(c).join()); });

    await area.get("settle");
    await storage.raw[areaName].set({ "__c2sMbxReq:1": { id: 1 } });
    await area.set({ theme: "dark" });
    await storage.raw[areaName].set({ __viaductX: 1, other: 1 });

    assert.deepEqual(perArea, ["theme", "other"]);
    assert.deepEqual(global, ["theme", "other"]);
    assert.deepEqual(plain(await area.get(null)), { theme: "dark", other: 1 });
    assert.deepEqual(plain(await callback(area, "get", null)), { theme: "dark", other: 1 });
    assert.deepEqual(plain(await area.getKeys()), ["theme", "other"]);
    assert.deepEqual(plain(await callback(area, "getKeys")), ["theme", "other"]);
    assert.equal(await area.getBytesInUse(null), await area.getBytesInUse(["theme", "other"]));
    assert.deepEqual(plain(await area.get("__c2sMbxReq:1")), { "__c2sMbxReq:1": { id: 1 } }, "a named read is untouched");

    assert.equal(area.onChanged.hasListener(onArea), true);
    area.onChanged.removeListener(onArea);
    await area.set({ theme: "light" });
    assert.deepEqual(perArea, ["theme", "other"], "a removed listener stays removed");

    await area.clear();
    assert.deepEqual(plain(await area.getKeys()), []);
    assert.ok("__c2sMbxReq:1" in storage[areaName], "clear() leaves them in place");
  });
}

test("the extension's own side panel key is not one of the shim's", async () => {
  const storage = makeStorage();
  const { session } = boot(storage);
  const seen = [];
  session.onChanged.addListener((c) => seen.push(Object.keys(c).join()));
  await session.set({ codexSidePanelOpenWindowIds: [4] });
  assert.deepEqual(plain(await session.get(null)), { codexSidePanelOpenWindowIds: [4] });
  assert.deepEqual(seen, ["codexSidePanelOpenWindowIds"]);
  await session.clear();
  assert.deepEqual(storage.session.codexSidePanelOpenWindowIds, undefined);
});

test("where Safari has no storage.session, the in-memory one hides them too", async () => {
  const { session } = boot(makeStorage({ session: false }));
  await session.set({ __c2sPanelOpen: true, a: 1 });
  assert.deepEqual(plain(await session.get(null)), { a: 1 });
  assert.deepEqual(plain(await session.get("__c2sPanelOpen")), { __c2sPanelOpen: true });
});
