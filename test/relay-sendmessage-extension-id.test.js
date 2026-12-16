import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Chrome's runtime.sendMessage takes ([extensionId], message, [options], [callback]).
// The storage relay every extension page uses always sent arguments[0], so
// sendMessage(chrome.runtime.id, {type:"ping"}) delivered the id string to the
// background and the bundle's handler never saw its message.

function fakeClock() {
  let now = 1_800_000_000_000, seq = 0;
  const q = [];
  const add = (fn, ms, rep) => { const h = { id: ++seq, at: now + Math.max(0, ms || 0), fn, rep: rep ? Math.max(1, ms || 0) : 0 }; q.push(h); return h; };
  return {
    now: () => now,
    tick: (ms) => { now += ms; },
    setTimeout: (fn, ms) => add(fn, ms, false),
    setInterval: (fn, ms) => add(fn, ms, true),
    clear: (h) => { const i = q.indexOf(h); if (i >= 0) q.splice(i, 1); },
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

function realm(path, clk, stored) {
  clk.tick(7);
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(clk.now()); }
    static now() { return clk.now(); }
  }
  const sandbox = {
    console, Promise, Proxy, Date: FakeDate,
    setTimeout: clk.setTimeout, clearTimeout: clk.clear, setInterval: clk.setInterval, clearInterval: clk.clear,
    location: { href: "safari-web-extension://TEST" + path, origin: "safari-web-extension://test", protocol: "safari-web-extension:", pathname: path },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: {
        id: "com.viaduct.Test.Extension",
        getURL: (p) => "safari-web-extension://TEST/" + String(p == null ? "" : p).replace(/^\//, ""),
        onMessage: { addListener() {}, removeListener() {}, hasListener() { return false; } },
        onConnect: { addListener() {}, removeListener() {}, hasListener() { return false; } },
        sendMessage() {},
      },
      storage: {
        local: {
          get(keys, cb) { const all = JSON.parse(JSON.stringify(stored)); if (typeof keys === "function") keys(all); else cb && cb(all); },
          set(o, cb) { Object.assign(stored, JSON.parse(JSON.stringify(o))); cb && cb(); },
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

test("every Chrome argument form relays the message itself", async () => {
  const clk = fakeClock(), stored = {};
  const bg = realm("/background.html", clk, stored);
  const popup = realm("/popup.html", clk, stored);
  const got = [];
  bg.chrome.runtime.onMessage.addListener((msg, sender, reply) => { got.push(JSON.parse(JSON.stringify(msg))); reply("ok"); });

  const replies = [];
  const rt = popup.chrome.runtime;
  rt.sendMessage(rt.id, { type: "id+message" }, (r) => replies.push(r));
  rt.sendMessage(undefined, { type: "undefined id+message" });
  rt.sendMessage({ type: "message+options" }, { includeTlsChannelId: false }, (r) => replies.push(r));
  rt.sendMessage(rt.id, { type: "id+message+options" }, {});
  rt.sendMessage({ type: "message" });
  await clk.advance(3_000);

  assert.deepEqual(got.map((m) => m.type).sort(), [
    "id+message", "id+message+options", "message", "message+options", "undefined id+message",
  ]);
  assert.deepEqual(replies, ["ok", "ok"], "the trailing callback still gets the reply");
});
