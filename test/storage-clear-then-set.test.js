import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// "Reset to defaults" is often clear() followed by set() with no await in between. The
// shim's local.clear() is a read of the whole area and then a remove of what it read,
// so its own records survive. The set landed between the two and the remove deleted the
// freshly written keys. Chrome runs the calls of one context in the order they were made.

const ORIGIN = "safari-web-extension://e3aef829-d4b2-4f9f-8cca-aa2d0f1cd13a";
const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };
const plain = (v) => JSON.parse(JSON.stringify(v ?? null));

// Like WebKit: every call is a round trip, answered in the order the calls were made.
function boot(store, { icloudSync = false } = {}) {
  let tail = Promise.resolve();
  const call = (run, cb) => {
    const p = tail.then(() => new Promise((r) => setTimeout(r, 1))).then(run);
    tail = p.catch(() => {});
    if (cb) { p.then(cb); return undefined; }
    return p;
  };
  const read = (k) => (k == null ? { ...store }
    : Object.fromEntries([].concat(typeof k === "object" && !Array.isArray(k) ? Object.keys(k) : k).filter((n) => n in store).map((n) => [n, store[n]])));
  const event = { addListener() {}, removeListener() {}, hasListener: () => false };
  const local = {
    get: (k, cb) => call(() => plain(read(k)), cb),
    set: (o, cb) => { const v = plain(o); return call(() => { Object.assign(store, v); }, cb); },
    remove: (k, cb) => call(() => { for (const n of [].concat(k)) delete store[n]; }, cb),
    clear: (cb) => call(() => { for (const n in store) delete store[n]; }, cb),
    getBytesInUse: (k, cb) => call(() => JSON.stringify(read(k)).length, cb),
  };
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: ORIGIN + "/options.html", protocol: "safari-web-extension:", pathname: "/options.html", origin: ORIGIN, search: "" },
    navigator: { userAgent: "test" },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    chrome: {
      runtime: {
        id: "x", getURL: (p) => ORIGIN + "/" + p, getManifest: () => ({ manifest_version: 3, version: "1.0" }),
        onMessage: { ...event }, onConnect: { ...event }, onInstalled: { ...event }, sendMessage() {},
      },
      storage: { local, onChanged: { ...event } },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ icloudSync }), sandbox);
  return sandbox.chrome.storage.local;
}

const userKeys = (store) => Object.fromEntries(Object.entries(store).filter(([k]) => !k.startsWith("__")));

for (const icloudSync of [false, true]) {
  const how = icloudSync ? " (iCloud sync build)" : "";

  test("what is set right after clear() is kept, promise form" + how, async () => {
    const store = { theme: "dark", old: 1, __c2sInstalledVersion: "1.0" };
    const local = boot(store, { icloudSync });
    local.clear();
    await local.set({ theme: "light" });
    assert.deepEqual(userKeys(store), { theme: "light" });
    assert.equal(store.__c2sInstalledVersion, "1.0");
  });

  test("what is set right after clear() is kept, callback form" + how, async () => {
    const store = { theme: "dark", old: 1 };
    const local = boot(store, { icloudSync });
    const order = [];
    await new Promise((done) => {
      local.clear(() => order.push("clear"));
      local.set({ theme: "light" }, () => { order.push("set"); done(); });
    });
    assert.deepEqual(userKeys(store), { theme: "light" });
    assert.deepEqual(order, ["clear", "set"]);
  });
}

test("reads and removes made after clear() see the cleared area", async () => {
  const store = { theme: "dark", old: 1 };
  const local = boot(store);
  local.clear();
  const [named, all, bytes] = await Promise.all([local.get({ theme: "default" }), local.get(null), local.getBytesInUse("theme")]);
  assert.equal(named.theme ?? "default", "default");
  assert.deepEqual(plain(all), {});
  assert.equal(bytes, 2, "an empty object");
});

test("overlapping clears and sets land in call order", async () => {
  const store = { a: 0 };
  const local = boot(store);
  const fromCallback = new Promise((r) => local.clear(() => local.set({ a: 3 }, r)));
  local.set({ a: 1, b: 1 });
  local.clear();
  local.set({ a: 2, c: 2 });
  local.remove("c");
  await fromCallback;
  await local.get(null);
  assert.deepEqual(userKeys(store), { a: 3 });
});

test("a set waiting behind clear() writes the values it was called with", async () => {
  const store = { theme: "dark" };
  const local = boot(store);
  const defaults = { opts: { a: 1 } };
  local.clear();
  const done = local.set(defaults);
  defaults.opts.a = 2;
  await done;
  assert.deepEqual(userKeys(store), { opts: { a: 1 } });
});
