import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// A listener that returns true tells the storage relay an answer is coming, and the
// receiver keeps a "pending" record fresh every 10 s so the sender waits. Bundles often
// return true for every message, answered or not (`switch (msg.type) {…} return true`),
// and nothing ever stopped that heartbeat: each unanswered message left an interval
// writing storage.local in the background forever, recreating a reply record that the
// sweep could then never remove. It now lasts only while the sender is still waiting.

const REQ = "__c2sMbxReq:", RSP = "__c2sMbxRsp:";

function fakeClock() {
  let now = 1_800_000_000_000, seq = 0;
  const q = [];
  const add = (owner, fn, ms, rep) => { const h = { id: ++seq, owner, at: now + Math.max(0, ms || 0), fn, rep: rep ? Math.max(1, ms || 0) : 0 }; q.push(h); return h; };
  return {
    now: () => now,
    tick: (ms) => { now += ms; },
    timers: (owner) => ({
      setTimeout: (fn, ms) => add(owner, fn, ms, false),
      setInterval: (fn, ms) => add(owner, fn, ms, true),
      clear: (h) => { const i = q.indexOf(h); if (i >= 0) q.splice(i, 1); },
    }),
    // A closed page runs nothing more.
    close: (owner) => { for (let i = q.length - 1; i >= 0; i--) if (q[i].owner === owner) q.splice(i, 1); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        q.sort((a, b) => a.at - b.at || a.id - b.id);
        const h = q[0];
        if (!h || h.at > end) break;
        now = h.at;
        if (h.rep) h.at += h.rep; else q.shift();
        try { h.fn(); } catch (e) {}
        await new Promise((r) => setImmediate(r));
      }
      now = end;
    },
  };
}

function realm(path, clk, stored, writes) {
  clk.tick(7);
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(clk.now()); }
    static now() { return clk.now(); }
  }
  const t = clk.timers(path);
  const sandbox = {
    console, Promise, Proxy, Date: FakeDate,
    setTimeout: t.setTimeout, clearTimeout: t.clear, setInterval: t.setInterval, clearInterval: t.clear,
    location: { href: "safari-web-extension://TEST" + path, origin: "safari-web-extension://test", protocol: "safari-web-extension:", pathname: path },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + String(p == null ? "" : p).replace(/^\//, ""),
        onMessage: { addListener() {}, removeListener() {}, hasListener() { return false; } },
        onConnect: { addListener() {}, removeListener() {}, hasListener() { return false; } },
        sendMessage() {},
      },
      storage: {
        local: {
          get(keys, cb) { const all = JSON.parse(JSON.stringify(stored)); if (typeof keys === "function") keys(all); else cb && cb(all); },
          set(o, cb) { writes.push({ from: path, keys: Object.keys(o) }); Object.assign(stored, JSON.parse(JSON.stringify(o))); cb && cb(); },
          remove(k) { [].concat(k).forEach((x) => { delete stored[x]; }); },
        },
        onChanged: { addListener() {}, removeListener() {} },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox;
}

test("a claimed but never answered message stops its heartbeat once the sender is gone", async () => {
  const clk = fakeClock(), stored = {}, writes = [];
  const bg = realm("/background.html", clk, stored, writes);
  const popup = realm("/popup.html", clk, stored, writes);
  bg.chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg.type === "known") reply(1);
    return true;
  });
  for (let n = 0; n < 3; n++) popup.chrome.runtime.sendMessage({ type: "unknown", n });
  await clk.advance(5_000);
  assert.equal(Object.keys(stored).filter((k) => k.startsWith(RSP)).length, 3, "the background says the answers are coming");

  clk.close("/popup.html");
  await clk.advance(120_000);
  assert.equal(Object.keys(stored).filter((k) => k.startsWith(REQ) || k.startsWith(RSP)).length, 0, "no mailbox records left behind");
  const beats = () => writes.filter((w) => w.from === "/background.html" && w.keys.some((k) => k.startsWith(RSP))).length;
  const before = beats();
  await clk.advance(120_000);
  assert.equal(beats(), before, "no more heartbeat writes");
});

test("a sender still waiting keeps the heartbeat, and a late answer still arrives", async () => {
  const clk = fakeClock(), stored = {}, writes = [];
  const bg = realm("/background.html", clk, stored, writes);
  const page = realm("/sidepanel.html", clk, stored, writes);
  bg.chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    clk.timers("/background.html").setTimeout(() => reply({ done: msg.n }), 200_000);
    return true;
  });
  let got = "unset";
  page.chrome.runtime.sendMessage({ n: 7 }, (r) => { got = r; });
  await clk.advance(190_000);
  assert.equal(got, "unset");
  await clk.advance(20_000);
  assert.deepEqual(JSON.parse(JSON.stringify(got)), { done: 7 });
});
