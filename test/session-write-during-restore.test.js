import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The background restores storage.session from the previous page's copy (Safari empties
// it on every page load). Reads waited for that, writes did not: a set, remove or clear
// made at the top level of the background ran first, the restore then put the old values
// over it, and the copy on disk had already been replaced by one holding that write
// alone, so the next restart lost everything else.

const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };
const plain = (v) => JSON.parse(JSON.stringify(v));

/** One background page load: its own session space, storage.local shared through `disk`. */
function backgroundPage(disk) {
  const areaOver = (store) => {
    let tail = Promise.resolve();
    const answer = (run, cb) => {
      const p = tail = tail.then(() => new Promise((r) => setTimeout(r, 1))).then(run);
      if (cb) { p.then(cb); return undefined; }
      return p;
    };
    return {
      get: (k, cb) => answer(() => plain(k == null ? store : Object.fromEntries([].concat(k).filter((n) => n in store).map((n) => [n, store[n]]))), cb),
      set: (o, cb) => { const v = plain(o); return answer(() => { Object.assign(store, v); }, cb); },
      remove: (k, cb) => answer(() => { for (const n of [].concat(k)) delete store[n]; }, cb),
      clear: (cb) => answer(() => { for (const n in store) delete store[n]; }, cb),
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
      storage: { local: areaOver(disk), session: areaOver({}), onChanged: event() },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome.storage.session;
}
const settle = () => new Promise((r) => setTimeout(r, 40));

async function restartWith(write) {
  const disk = {};
  await backgroundPage(disk).set({ k: "old", tok: 1 });
  await settle();
  const session = backgroundPage(disk);
  write(session);                       // top level of the background, nothing awaited
  const thisBoot = plain(await session.get(null));
  await settle();
  return { thisBoot, nextBoot: plain(await backgroundPage(disk).get(null)) };
}

for (const [name, write, want] of [
  ["set", (s) => s.set({ k: "new" }), { k: "new", tok: 1 }],
  ["set with a callback", (s) => s.set({ k: "new" }, () => {}), { k: "new", tok: 1 }],
  ["remove", (s) => s.remove("k"), { tok: 1 }],
  ["clear", (s) => s.clear(), {}],
  ["clear then set", (s) => { s.clear(); s.set({ k: "new" }); }, { k: "new" }],
]) {
  test(`${name} at the top level of the background applies to the restored session`, async () => {
    const { thisBoot, nextBoot } = await restartWith(write);
    assert.deepEqual(thisBoot, want, "this boot");
    assert.deepEqual(nextBoot, want, "the next boot");
  });
}

test("a write made at startup completes, promise and callback form", async () => {
  const session = backgroundPage({});
  const viaCallback = new Promise((r) => session.set({ a: 1 }, () => r("called")));
  await session.set({ b: 2 });
  assert.equal(await viaCallback, "called");
  assert.deepEqual(plain(await session.get(null)), { a: 1, b: 2 });
});

test("what is restored is what was set, not later edits to the same object", async () => {
  const disk = {};
  const first = backgroundPage(disk);
  await first.get(null);
  const o = { n: 1 };
  await first.set({ o });
  o.n = 99;
  await first.set({ z: 1 });
  await settle();
  assert.deepEqual(plain(await backgroundPage(disk).get(null)), { o: { n: 1 }, z: 1 });
});
