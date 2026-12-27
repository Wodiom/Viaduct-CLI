import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TEMPLATE_DIR } from "../dist/paths.js";

// The page bridge's relay shares its world with the extension's own content scripts. LavaMoat
// (MetaMask) replaces MessageEvent's `source` getter there, so a listener it didn't wrap gets
// a stand-in instead of the window, and every property of the global with one that throws. The
// relay took the page's messages for foreign ones and couldn't have answered them either.

const ORIGIN = "https://dapp.example";
const source = readFileSync(join(TEMPLATE_DIR, "page-bridge-cs.js"), "utf-8");

/** The relay's world: a window that delivers what is posted to it to its own listeners. */
function world() {
  const toBackground = [];
  const errors = [];
  const ctx = vm.createContext({
    setTimeout: (f, ms) => setTimeout(f, ms).unref(), clearTimeout,
    console: { log() {}, warn() {}, error: (...a) => errors.push(a.join(" ")) },
    location: { origin: ORIGIN, href: ORIGIN + "/" },
    chrome: { runtime: {
      id: "x", getURL: (p) => p, onMessage: { addListener() {} },
      sendMessage: (m) => { toBackground.push(m); return Promise.resolve(m.__bridgePing ? { ok: true } : { got: m.payload }); },
    } },
  });
  vm.runInContext(`(function () {
    var listeners = [], from = new WeakMap(), W = globalThis;
    W.window = W;
    W.MessageEvent = function (data, sender) { from.set(this, sender); this.data = data; this.origin = "${ORIGIN}"; };
    Object.defineProperty(W.MessageEvent.prototype, "source", { configurable: true, get: function () { return from.get(this); } });
    W.addEventListener = function (type, f) { if (type === "message") listeners.push(f); };
    var Ev = W.MessageEvent;
    W.deliver = function (data, sender) { var ev = new Ev(data, sender); listeners.forEach(function (f) { f(ev); }); };
    var posted = W.posted = [];
    W.postMessage = function (data) { posted.push(data); };
  })()`, ctx);
  const { deliver, posted } = ctx;
  const self = vm.runInContext("window", ctx);
  vm.runInContext(source, ctx);
  return { ctx, toBackground, errors, posted, deliver: (data, sender = self) => deliver(data, sender) };
}

/** What LavaMoat's runtime does to the world once the bundle in it has booted. */
function harden(ctx) {
  vm.runInContext(`(function () {
    var G = globalThis, E = Error, define = Object.defineProperty, describe = Object.getOwnPropertyDescriptor;
    var native = describe(MessageEvent.prototype, "source"), standIn = {};
    define(MessageEvent.prototype, "source", { configurable: true, get: function () {
      var s = native.get.call(this);
      return s === G ? standIn : s;
    } });
    Object.getOwnPropertyNames(G).forEach(function (n) {
      // window and location can't be redefined on a real window.
      if (n === "globalThis" || n === "window" || n === "location" || !describe(G, n).configurable) return;
      define(G, n, { configurable: false, get: function () { throw new E('property "' + n + '" of globalThis is inaccessible under scuttling mode'); }, set: function () {} });
    });
  })()`, ctx);
}

const plain = (v) => JSON.parse(JSON.stringify(v));
const settled = () => new Promise((r) => setTimeout(r, 50));

test("a page message is relayed and answered in a world a bundle has hardened", async () => {
  const w = world();
  harden(w.ctx);
  w.deliver({ __claudeBridge: "page", reqId: "r1", msg: { type: "hello" } });
  await settled();
  assert.deepEqual(plain(w.toBackground.filter((m) => m.__bridge)), [{ __bridge: true, payload: { type: "hello" } }]);
  assert.deepEqual(plain(w.posted.filter((m) => m.__claudeBridge === "cs")), [{ __claudeBridge: "cs", reqId: "r1", response: { got: { type: "hello" } }, error: null }]);
});

test("the relay hears there that the page has the bridge, and reports nothing missing", async () => {
  const w = world();
  harden(w.ctx);
  w.deliver({ __claudeBridge: "ready" });
  await new Promise((r) => setTimeout(r, 1700));
  assert.deepEqual(w.errors, []);
});

test("a message from another window is still ignored there", async () => {
  const w = world();
  harden(w.ctx);
  w.deliver({ __claudeBridge: "page", reqId: "r1", msg: { type: "hello" } }, { other: "window" });
  await settled();
  assert.deepEqual(w.toBackground.filter((m) => m.__bridge), []);
});
