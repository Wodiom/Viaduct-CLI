import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// WebKit writes in several steps and answers a read made meanwhile from the state before
// the write (measured: `set({a: 1}); get(null)` returns {} about half the time). The shim
// holds calls back while a clear() or the session restore is under way; letting them all
// go at once made a set and the get right behind it race every time, and a background
// that writes and reads at its top level read the previous run's value.

const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };
const plain = (v) => JSON.parse(JSON.stringify(v));

function area(store) {
  const after = (ms, run, cb) => {
    const p = new Promise((r) => setTimeout(r, ms)).then(run);
    if (cb) { p.then(cb); return undefined; }
    return p;
  };
  return {
    get: (k, cb) => after(1, () => plain(k == null ? store : Object.fromEntries([].concat(k).filter((n) => n in store).map((n) => [n, store[n]]))), cb),
    set: (o, cb) => { const v = plain(o); return after(10, () => { Object.assign(store, v); }, cb); },
    remove: (k, cb) => after(10, () => { for (const n of [].concat(k)) delete store[n]; }, cb),
    clear: (cb) => after(10, () => { for (const n in store) delete store[n]; }, cb),
  };
}

function background(disk) {
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: "safari-web-extension://T/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: "safari-web-extension://t", search: "" },
    navigator: { userAgent: "test" },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    chrome: {
      runtime: { id: "x", getURL: (p) => "safari-web-extension://T/" + p, onMessage: event(), onConnect: event(), sendMessage() {} },
      storage: { local: area(disk), session: area({}), onChanged: event() },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome.storage;
}

test("a read behind clear() and set() sees what was set", async () => {
  const { local } = background({ theme: "dark" });
  local.clear();
  local.set({ theme: "light" });
  assert.deepEqual(plain(await local.get("theme")), { theme: "light" });
});

test("a read behind a startup write to storage.session sees it", async () => {
  const disk = {};
  await background(disk).session.set({ k: "old", tok: 1 });
  await new Promise((r) => setTimeout(r, 40));
  const { session } = background(disk);
  session.set({ k: "new" }, () => {});
  session.remove("tok");
  assert.deepEqual(plain(await session.get(null)), { k: "new" });
});

test("a held call that fails does not hold up the ones behind it", async () => {
  const { local } = background({ a: 1 });
  const cleared = local.clear();
  const bad = local.set({ get x() { throw new Error("no"); } });
  const good = local.set({ b: 2 });
  await cleared;
  await assert.rejects(bad);
  await good;
  assert.deepEqual(plain(await local.get("b")), { b: 2 });
});
