import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The emulated bookmarks store answered an unknown id with an empty list where Chrome
// fails the call, let removeTree delete a root folder (and every bookmark in it), and put
// a bookmark created without a parentId on the Bookmarks Bar instead of in Other Bookmarks.

function boot() {
  const timers = new Set();
  const chrome = {
    runtime: {
      id: "test-ext", lastError: null,
      getURL: (p) => "safari-web-extension://TEST/" + p,
      getManifest: () => ({ manifest_version: 3 }),
      onMessage: { addListener() {}, removeListener() {}, hasListener: () => false },
    },
  };
  const sandbox = {
    chrome, console, Promise, JSON, Object, Array, Error, Date, Math, String, Number, Boolean,
    URL, Symbol, Proxy, Reflect, Map, Set, WeakMap, RegExp, TypeError,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", origin: "safari-web-extension://TEST", pathname: "/background.html", search: "" },
    navigator: { userAgent: "test" },
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); timers.add(h); return h; },
    clearTimeout: (h) => { timers.delete(h); clearTimeout(h); },
    setInterval: (fn, ms) => { const h = setInterval(fn, ms); timers.add(h); return h; },
    clearInterval: (h) => { timers.delete(h); clearInterval(h); },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ origin: "", hosts: [] }), sandbox, { filename: "safari-compat-shim.js" });
  return { bm: sandbox.chrome.bookmarks, dispose: () => { for (const h of timers) { clearTimeout(h); clearInterval(h); } } };
}

test("reading an id that isn't there fails", async (t) => {
  const { bm, dispose } = boot();
  t.after(dispose);
  const missing = { message: "Can't find bookmark for id." };
  await assert.rejects(bm.get("99"), missing);
  await assert.rejects(bm.get(["1", "99"]), missing);
  await assert.rejects(bm.getChildren("99"), missing);
  await assert.rejects(bm.getSubTree("99"), missing);
  assert.equal((await bm.get("1"))[0].title, "Bookmarks Bar");
});

test("the root folders can't be removed or renamed, nor hold loose bookmarks beside them", async (t) => {
  const { bm, dispose } = boot();
  t.after(dispose);
  const { id } = await bm.create({ parentId: "1", title: "A", url: "https://a.example/" });
  const special = { message: "Can't modify the root bookmark folders." };
  await assert.rejects(bm.removeTree("1"), special);
  await assert.rejects(bm.remove("2"), special);
  await assert.rejects(bm.update("1", { title: "x" }), special);
  await assert.rejects(bm.create({ parentId: "0", title: "x" }), special);
  await assert.rejects(bm.create({ parentId: id, title: "x" }), { message: "Parameter 'parentId' does not specify a folder." });
  assert.equal((await bm.get(id))[0].title, "A");
});

test("a bookmark created without a parent goes to Other Bookmarks", async (t) => {
  const { bm, dispose } = boot();
  t.after(dispose);
  const { parentId } = await bm.create({ title: "A", url: "https://a.example/" });
  assert.equal((await bm.get(parentId))[0].title, "Other Bookmarks");
});
