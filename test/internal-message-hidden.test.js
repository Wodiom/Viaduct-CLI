import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The shim sends messages of its own over runtime.sendMessage: the wake ping a page
// fires every 150 ms while it waits for a sleeping background ({__c2s_wake__:1}), the
// side-panel close ({__c2sClosePanel}), navigation reports ({__c2sNav}), the session
// store and frame relays. Chrome would never deliver those to the extension, but they
// reached its runtime.onMessage listeners, and a strict router throws (or answers an
// error) on each one: "Unknown message {"__c2s_wake__":1}" on every popup open. The
// onConnect wrap already hides the shim's ports; messages get the same treatment.

const ORIGIN = "safari-web-extension://e3aef829-d4b2-4f9f-8cca-aa2d0f1cd13a";
const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };

function boot() {
  const store = {};
  const changeListeners = [];
  const nativeMsg = [];
  const local = {
    get: (k, cb) => { const r = k == null ? { ...store } : ([].concat(k).reduce((o, x) => (x in store ? { ...o, [x]: store[x] } : o), {})); if (cb) { cb(r); return; } return Promise.resolve(r); },
    set: (o, cb) => {
      const changes = {};
      for (const [k, v] of Object.entries(o)) { changes[k] = { newValue: v }; store[k] = v; }
      for (const l of [...changeListeners]) l(changes, "local");
      if (cb) { cb(); return; }
      return Promise.resolve();
    },
    remove: (k, cb) => { for (const x of [].concat(k)) delete store[x]; if (cb) { cb(); return; } return Promise.resolve(); },
  };
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: ORIGIN + "/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: ORIGIN, search: "" },
    navigator: { userAgent: "test" },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    chrome: {
      runtime: {
        id: "x", getURL: (p) => ORIGIN + "/" + p, getManifest: () => ({ manifest_version: 3, version: "1.0" }),
        onMessage: {
          addListener(fn) { nativeMsg.push(fn); },
          removeListener(fn) { const i = nativeMsg.indexOf(fn); if (i >= 0) nativeMsg.splice(i, 1); },
          hasListener: (fn) => nativeMsg.includes(fn),
        },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() { return Promise.resolve(); },
      },
      storage: { local, onChanged: { addListener(l) { changeListeners.push(l); }, removeListener() {} } },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  // What Safari does on delivery: call every listener the native event holds.
  const deliver = (msg, sender) => {
    const thrown = [];
    for (const fn of [...nativeMsg]) { try { fn(msg, sender || { url: ORIGIN + "/popup.html" }, () => {}); } catch (e) { thrown.push(e.message); } }
    return thrown;
  };
  return { chrome: sandbox.chrome, deliver, local };
}

test("the extension's onMessage listeners never see the shim's own messages", () => {
  const { chrome, deliver } = boot();
  const seen = [];
  const router = (msg) => {
    seen.push(msg);
    if (!msg || !msg.type) throw new Error("Unknown message " + JSON.stringify(msg));
  };
  chrome.runtime.onMessage.addListener(router);

  const thrown = [
    ...deliver({ __c2s_wake__: 1 }),
    ...deliver({ __c2sClosePanel: true }),
    ...deliver({ __c2sNav: { url: "https://example.com/" } }),
    ...deliver({ __c2sProxyRelay: true, req: {} }),
    ...deliver({ type: "ping" }),
    ...deliver({ __c2sSess: "__c2sSessionStore", op: "get", arg: null }),
  ];
  assert.deepEqual(thrown, []);
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [{ type: "ping" }]);
  assert.equal(chrome.runtime.onMessage.hasListener(router), true);
});

test("nor through the storage relay", async () => {
  const { chrome, local } = boot();
  const seen = [];
  chrome.runtime.onMessage.addListener((msg) => { seen.push(msg); });
  const t = Date.now();
  await local.set({ "__c2sMbxReq:a": { id: "a", from: "page", sender: {}, msg: { __c2s_wake__: 1 }, t } });
  await local.set({ "__c2sMbxReq:b": { id: "b", from: "page", sender: {}, msg: { type: "ping" }, t } });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [{ type: "ping" }]);
});
