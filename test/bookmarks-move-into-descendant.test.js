import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The emulated bookmarks store accepted moving a folder into its own descendant. The
// folder and its subtree dropped off the root, were persisted that way, and getSubTree
// recursed on the parent cycle until the stack overflowed. Chrome refuses the move.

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

test("moving a folder into its own descendant is refused and the tree stays intact", async (t) => {
  const { bm, dispose } = boot();
  t.after(dispose);
  const a = await bm.create({ parentId: "1", title: "A" });
  const b = await bm.create({ parentId: a.id, title: "B" });
  await assert.rejects(bm.move(a.id, { parentId: b.id }), { message: "Can't move a folder to itself or its descendant." });
  await assert.rejects(bm.move(a.id, { parentId: a.id }), { message: "Can't move a folder to itself or its descendant." });
  const [sub] = await bm.getSubTree(a.id);
  assert.equal(sub.parentId, "1");
  assert.deepEqual(Array.from(sub.children, (c) => c.title), ["B"]);
  const [root] = await bm.getTree();
  assert.deepEqual(Array.from(root.children[0].children, (c) => c.title), ["A"]);
});

test("the root folders cannot be moved, nor can anything go under the root itself", async (t) => {
  const { bm, dispose } = boot();
  t.after(dispose);
  const a = await bm.create({ parentId: "1", title: "A" });
  await assert.rejects(bm.move("1", { parentId: "2" }), { message: "Can't modify the root bookmark folders." });
  await assert.rejects(bm.move(a.id, { parentId: "0" }), { message: "Can't modify the root bookmark folders." });
});

test("a legal move into another folder still works", async (t) => {
  const { bm, dispose } = boot();
  t.after(dispose);
  const a = await bm.create({ parentId: "1", title: "A" });
  const b = await bm.create({ parentId: "1", title: "B" });
  const moved = await bm.move(b.id, { parentId: a.id });
  assert.equal(moved.parentId, a.id);
});
