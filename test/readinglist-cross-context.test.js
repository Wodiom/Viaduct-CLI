import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// chrome.readingList is emulated over one storage.local record shared by every
// context. Each context loaded it once and wrote its own copy back whole on every
// change, so a background that had loaded before the popup added an entry overwrote
// the popup's entry with its next write, and the entry was gone everywhere.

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

const urls = (entries) => Array.from(entries, (e) => e.url).sort();

test("an entry one context adds survives another context's later write", async () => {
  const storage = makeStorage();
  const bg = boot("/background.html", storage);
  const popup = boot("/popup.html", storage);
  assert.deepEqual(urls(await bg.readingList.query({})), []);

  await popup.readingList.addEntry({ url: "https://x.com/", title: "X", hasBeenRead: false });
  await bg.readingList.addEntry({ url: "https://y.com/", title: "Y", hasBeenRead: false });

  assert.deepEqual(Object.keys(storage.store.__viaduct_readinglist__).sort(), ["https://x.com/", "https://y.com/"]);
  assert.deepEqual(urls(await bg.readingList.query({})), ["https://x.com/", "https://y.com/"]);
  assert.deepEqual(urls(await popup.readingList.query({})), ["https://x.com/", "https://y.com/"]);

  await bg.readingList.removeEntry({ url: "https://x.com/" });
  assert.deepEqual(urls(await popup.readingList.query({})), ["https://y.com/"]);
});

test("back-to-back calls in one context see each other", async () => {
  const storage = makeStorage();
  const bg = boot("/background.html", storage);
  const errs = [];
  await Promise.all([
    bg.readingList.addEntry({ url: "https://a.com/", title: "A" }),
    bg.readingList.addEntry({ url: "https://b.com/", title: "B" }),
    bg.readingList.addEntry({ url: "https://a.com/", title: "A again" }).catch((e) => errs.push(e.message)),
  ]);
  assert.deepEqual(errs, ["Duplicate URL."]);
  assert.deepEqual(urls(await bg.readingList.query({})), ["https://a.com/", "https://b.com/"]);
  const viaCb = await new Promise((r) => bg.readingList.query({ url: "https://b.com/" }, r));
  assert.deepEqual(urls(viaCb), ["https://b.com/"]);
});
