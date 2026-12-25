import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// session.get(callback) is get with no keys: everything, handed to the callback. The
// background's session wrapper passed it on as get(callback, undefined), and WebKit reads
// a trailing undefined as the callback and the function as the keys. During startup the
// callback never ran, later the call threw.

const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };
const plain = (v) => JSON.parse(JSON.stringify(v));

function boot() {
  const makeArea = () => {
    const store = {};
    return {
      // WebKit's check: a function is only valid as the last argument given.
      get(...a) {
        const cb = typeof a.at(-1) === "function" ? a.pop() : null;
        if (typeof a[0] === "function") throw new TypeError("Invalid call to storageArea.get(). The 'items' value is invalid, because an object is expected, but a function was provided.");
        const v = a[0] == null ? { ...store } : Object.fromEntries([].concat(a[0]).filter((k) => k in store).map((k) => [k, store[k]]));
        if (!cb) return Promise.resolve(v);
        setTimeout(() => cb(v), 1);
      },
      set(o, cb) { Object.assign(store, plain(o)); if (!cb) return Promise.resolve(); setTimeout(cb, 1); },
      remove(k, cb) { for (const n of [].concat(k)) delete store[n]; if (!cb) return Promise.resolve(); setTimeout(cb, 1); },
      clear(cb) { for (const n in store) delete store[n]; if (!cb) return Promise.resolve(); setTimeout(cb, 1); },
    };
  };
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: "safari-web-extension://T/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: "safari-web-extension://t", search: "" },
    navigator: { userAgent: "test" },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    chrome: {
      runtime: { id: "x", getURL: (p) => "safari-web-extension://T/" + p, onMessage: event(), onConnect: event(), sendMessage() {} },
      storage: { local: makeArea(), session: makeArea(), onChanged: event() },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome.storage.session;
}
const answered = (run) => Promise.race([new Promise(run), new Promise((r) => setTimeout(r, 300, "no answer"))]);

test("session.get(callback) calls back with everything, at startup and later", async () => {
  const session = boot();
  assert.deepEqual(plain(await answered((r) => session.get(r))), {});
  await session.set({ a: 1 });
  assert.deepEqual(plain(await answered((r) => session.get(r))), { a: 1 });
});
