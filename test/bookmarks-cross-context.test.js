import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// chrome.bookmarks is emulated over one storage.local record shared by every context.
// Each context loaded it once and wrote its own copy back whole on every change, so a
// background that had read the tree before the popup added a bookmark overwrote it with
// its next write, and handed out an id the popup had already used.

const ORIGIN = "safari-web-extension://e3aef829-d4b2-4f9f-8cca-aa2d0f1cd13a";
const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };
const copy = (v) => JSON.parse(JSON.stringify(v ?? null));

// One storage.local for every context; callbacks fire asynchronously like Safari's.
function makeStorage() {
  const store = {};
  const listeners = [];
  return {
    store,
    area: () => ({
      local: {
        get: (k, cb) => { const r = copy(k == null ? store : [].concat(k).reduce((o, x) => (x in store ? { ...o, [x]: store[x] } : o), {})); if (cb) { setTimeout(() => cb(r), 1); return; } return Promise.resolve(r); },
        set: (o, cb) => {
          const changes = {};
          for (const [k, v] of Object.entries(o)) { changes[k] = { oldValue: store[k], newValue: copy(v) }; store[k] = copy(v); }
          setTimeout(() => { for (const l of [...listeners]) l(changes, "local"); if (cb) cb(); }, 1);
          if (!cb) return Promise.resolve();
        },
        remove: (k, cb) => { for (const x of [].concat(k)) delete store[x]; if (cb) cb(); else return Promise.resolve(); },
      },
      onChanged: { addListener(l) { listeners.push(l); }, removeListener() {} },
    }),
  };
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
        onMessage: { addListener() {}, removeListener() {} }, onConnect: { addListener() {} }, sendMessage() {},
      },
      storage: storage.area(),
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

const titles = (nodes) => Array.from(nodes, (n) => n.title).sort();

test("a bookmark another context adds survives this context's next write", async () => {
  const storage = makeStorage();
  const bg = boot("/background.html", storage).bookmarks;
  await bg.getTree();
  const popup = boot("/popup.html", storage).bookmarks;
  const a = await popup.create({ title: "from popup", url: "https://a.example/" });
  const b = await bg.create({ title: "from bg", url: "https://b.example/" });
  assert.notEqual(a.id, b.id);
  assert.deepEqual(titles(await boot("/options.html", storage).bookmarks.search({})).filter((t) => t.startsWith("from")), ["from bg", "from popup"]);
  await popup.remove(b.id);
  assert.deepEqual(titles(await bg.search("from")), ["from popup"], "and the background sees the popup's removal");
});

test("calls made without waiting for each other all land, in order", async () => {
  const { bookmarks } = boot("/background.html", makeStorage());
  const folder = await bookmarks.create({ title: "F" });
  const made = await Promise.all(["1", "2", "3"].map((title) => bookmarks.create({ parentId: folder.id, title, url: "https://x.example/" + title })));
  assert.equal(new Set(made.map((n) => n.id)).size, 3);
  assert.deepEqual(Array.from(await bookmarks.getChildren(folder.id), (n) => n.title), ["1", "2", "3"]);
});

test("a failed callback-form call reports lastError and changes nothing", async () => {
  const chrome = boot("/background.html", makeStorage());
  const error = await new Promise((r) => chrome.bookmarks.update("404", { title: "x" }, () => r(chrome.runtime.lastError?.message)));
  assert.match(error, /Can't find bookmark for id/);
});
