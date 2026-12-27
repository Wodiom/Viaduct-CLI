import vm from "node:vm";
import { shimSource } from "../../dist/runtime/shim.js";

// Several extension contexts running the real shim against one storage.local, with
// storage.onChanged delivered across them a few milliseconds after each write, on a
// clock the test drives. `chrome.runtime` answers like WebKit's: callback or promise. The
// contexts share the extension's Web Locks, except one opened with `framed`, a frame in a
// website, which has a list of its own.

const ORIGIN = "safari-web-extension://E3AEF829-D4B2-4F9F-8CCA-AA2D0F1CD13A";

export const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
export const mailboxKeys = (stored) => Object.keys(stored).filter((k) => /^__c2sMbx(Req|Rsp|Ack):/.test(k));

export function fakeClock() {
  let now = 1_800_000_000_000, seq = 0;
  const busy = new Map(); // owner -> when its main thread is free again
  const q = [];
  const add = (owner, fn, ms, rep) => { const h = { id: ++seq, owner, at: now + Math.max(0, ms || 0), fn, rep: rep ? Math.max(1, ms || 0) : 0 }; q.push(h); return h; };
  const clear = (h) => { const i = q.indexOf(h); if (i >= 0) q.splice(i, 1); };
  const turn = () => new Promise((r) => setImmediate(r));
  return {
    now: () => now,
    tick: (ms) => { now += ms; },
    timers: (owner) => ({ setTimeout: (fn, ms) => add(owner, fn, ms, false), setInterval: (fn, ms) => add(owner, fn, ms, true), clear }),
    freeAt: (owner) => Math.max(now, busy.get(owner) || 0),
    block: (owner, ms) => { busy.set(owner, now + ms); },
    close: (owner) => { for (let i = q.length - 1; i >= 0; i--) if (q[i].owner === owner) q.splice(i, 1); },
    async advance(ms) {
      const end = now + ms;
      await turn();
      for (;;) {
        q.sort((a, b) => a.at - b.at || a.id - b.id);
        const h = q[0];
        if (!h || h.at > end) break;
        if ((busy.get(h.owner) || 0) > h.at) { h.at = busy.get(h.owner); continue; }
        now = h.at;
        if (h.rep) h.at += h.rep; else q.shift();
        try { h.fn(); } catch (e) {}
        await turn();
      }
      now = end;
    },
  };
}

function event() {
  const fns = [];
  return {
    fns,
    addListener(fn) { fns.push(fn); },
    removeListener(fn) { const i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); },
    hasListener: (fn) => fns.includes(fn),
  };
}

export function extension({ manifest = { background: { page: "background.html" } }, id = "com.viaduct.Test.Extension", chromeId = "", quota = Infinity } = {}) {
  const clk = fakeClock(), stored = {}, realms = [], shared = new Map();
  const changed = (changes) => {
    for (const r of realms) r.timers.setTimeout(() => { for (const fn of [...r.onChanged.fns]) fn(plain(changes), "local"); }, 3);
  };
  function open(path, { tab, sendMessage, extra, framed = false } = {}) {
    clk.tick(7); // contexts never start in the same millisecond; the relay's ids rely on it
    class FakeDate extends Date {
      constructor(...a) { if (a.length) super(...a); else super(clk.now()); }
      static now() { return clk.now(); }
    }
    const url = new URL(ORIGIN + path), timers = clk.timers(path), onChanged = event(), onMessage = event(), natives = [];
    // A native call answers later, with lastError set only while its callback runs.
    const answer = (cb, value, error) => {
      if (typeof cb !== "function") return error ? Promise.reject(new Error(error)) : Promise.resolve(value);
      timers.setTimeout(() => { runtime.lastError = error ? { message: error } : null; try { cb(value); } finally { runtime.lastError = null; } }, 1);
      return undefined;
    };
    // What a page does while its main thread is blocked happens once it is free.
    const whenFree = (fn) => { if (clk.freeAt(path) > clk.now()) timers.setTimeout(fn, 0); else fn(); };
    // WebKit settles a native send nobody answers once every page with a listener has run it.
    const knock = (msg) => Promise.all(realms.filter((r) => r !== realm && r.onMessage.fns.length).map((r) => new Promise((done) => {
      r.ending.push(done);
      r.timers.setTimeout(() => {
        for (const fn of [...r.onMessage.fns]) { try { fn(plain(msg), {}, () => {}); } catch (e) {} }
        r.timers.setTimeout(done, 0);
      }, 1);
    }))).then(() => undefined);
    const held = framed ? new Map() : shared;
    const locks = {
      request: (name, fn) => { held.set(name, path); return Promise.resolve(fn({ name })).then((v) => { held.delete(name); return v; }); },
      query: () => Promise.resolve({ held: [...held.keys()].map((name) => ({ name })), pending: [] }),
    };
    const runtime = {
      id, lastError: null, onMessage, onConnect: event(),
      getURL: (p) => ORIGIN + "/" + String(p == null ? "" : p).replace(/^\//, ""),
      getManifest: () => manifest,
      sendMessage(...a) {
        const cb = typeof a[a.length - 1] === "function" ? a.pop() : undefined;
        if (a[0] && a[0].__c2sMbxKnock) return knock(a[0]);
        natives.push(a);
        const r = sendMessage ? sendMessage(...a) : {};
        return answer(cb, r.value, r.error);
      },
    };
    const local = {
      get(keys, cb) {
        if (typeof keys === "function") { cb = keys; keys = null; }
        const out = keys == null ? plain(stored) : {};
        if (keys != null) for (const k of [].concat(keys)) if (k in stored) out[k] = plain(stored[k]);
        if (cb) { cb(out); return undefined; }
        return Promise.resolve(out);
      },
      set(o, cb) {
        if (JSON.stringify(o).length > quota) return answer(cb, undefined, "exceeded storage quota");
        o = plain(o);
        whenFree(() => {
          const ch = {};
          for (const k of Object.keys(o)) { ch[k] = { oldValue: stored[k], newValue: o[k] }; stored[k] = o[k]; }
          changed(ch);
        });
        return answer(cb);
      },
      remove(keys, cb) {
        whenFree(() => {
          const ch = {};
          for (const k of [].concat(keys)) if (k in stored) { ch[k] = { oldValue: stored[k] }; delete stored[k]; }
          if (Object.keys(ch).length) changed(ch);
        });
        return answer(cb);
      },
    };
    const chrome = {
      runtime, storage: { local, onChanged },
      tabs: { query: () => Promise.resolve([]), getCurrent: (cb) => answer(cb, tab), onUpdated: event(), onRemoved: event() },
      ...extra,
    };
    const sandbox = {
      chrome, browser: chrome, console, URL, Date: FakeDate,
      setTimeout: timers.setTimeout, clearTimeout: timers.clear, setInterval: timers.setInterval, clearInterval: timers.clear,
      location: { href: url.href, protocol: url.protocol, origin: ORIGIN.toLowerCase(), pathname: url.pathname, search: url.search },
      navigator: { userAgent: "test", locks }, history: { state: null, pushState() {}, replaceState() {} },
      addEventListener() {}, removeEventListener() {},
      document: { addEventListener() {}, removeEventListener() {} },
    };
    sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox; sandbox.top = framed ? { location: { protocol: "https:" } } : sandbox;
    vm.createContext(sandbox);
    const ending = []; // called when the context closes
    const realm = { ending, chrome, natives, timers, onChanged, onMessage, sandbox,
      block: (ms) => clk.block(path, ms), // the page's main thread, from here on
      close() { clk.close(path); realms.splice(realms.indexOf(realm), 1); for (const [n, p] of held) if (p === path) held.delete(n); for (const fn of ending) fn(); },
    };
    realms.push(realm);
    vm.runInContext(shimSource({ chromeOrigin: chromeId ? "chrome-extension://" + chromeId : "" }), sandbox);
    natives.length = 0; // the shim's own boot traffic
    return realm;
  }
  return { clk, stored, open };
}

// Track a sendMessage promise: { state, value | error, ms }.
export function track(clk, p) {
  const t = clk.now(), out = { state: "waiting" };
  p.then((v) => { Object.assign(out, { state: "resolved", value: plain(v), ms: clk.now() - t }); },
    (e) => { Object.assign(out, { state: "rejected", error: String((e && e.message) || e), ms: clk.now() - t }); });
  return out;
}
