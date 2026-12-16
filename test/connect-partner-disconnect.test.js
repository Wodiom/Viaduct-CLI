import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// runtime.connect from an extension page goes through a wrapper for Safari's
// asleep-background race: Safari hands back a port that dies a tick later, and the
// wrapper swaps in a proxy that wakes the background, reconnects and replays what the
// caller sent. It treated a port as "early" until the partner sent a message, with no
// time limit. So on a port the background only listens on (a log stream, a state
// reporter) every send was buffered forever, and when the healthy background later
// closed the port the caller never saw onDisconnect: the wrapper reconnected behind
// its back and replayed every message ever sent to a fresh onConnect.

const ORIGIN = "safari-web-extension://e3aef829-d4b2-4f9f-8cca-aa2d0f1cd13a";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeEvent() {
  const fns = [];
  return {
    addListener(fn) { fns.push(fn); },
    removeListener(fn) { const i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); },
    hasListener(fn) { return fns.includes(fn); },
    fire(...a) { for (const fn of [...fns]) fn(...a); },
  };
}

function runShim() {
  const timers = new Set();
  const ports = [];
  const delivered = [];
  const url = new URL(ORIGIN + "/popup.html");
  const area = {
    get: (_k, cb) => { if (typeof cb === "function") cb({}); return Promise.resolve({}); },
    set: (_o, cb) => { if (typeof cb === "function") cb(); return Promise.resolve(); },
    remove: (_k, cb) => { if (typeof cb === "function") cb(); return Promise.resolve(); },
  };
  const chrome = {
    runtime: {
      id: "com.viaduct.Test.Extension",
      lastError: null,
      getURL: (p) => ORIGIN + "/" + String(p == null ? "" : p).replace(/^\.?\//, ""),
      getManifest: () => ({ manifest_version: 3 }),
      sendMessage: () => Promise.resolve(),
      onMessage: fakeEvent(),
      onConnect: fakeEvent(),
      connect() {
        const port = { id: ports.length + 1, name: "log", onMessage: fakeEvent(), onDisconnect: fakeEvent(), postMessage(m) { delivered.push([port.id, m.i]); }, disconnect() {} };
        ports.push(port);
        return port;
      },
    },
    storage: { local: area, sync: area, session: area, onChanged: fakeEvent() },
    tabs: { query: () => Promise.resolve([]), onUpdated: fakeEvent(), onRemoved: fakeEvent() },
  };
  const sandbox = {
    chrome, browser: chrome, console,
    location: { href: url.href, protocol: url.protocol, origin: url.origin, pathname: url.pathname, search: "" },
    navigator: { userAgent: "test" },
    history: { state: null, pushState() {}, replaceState() {} },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); timers.add(h); return h; },
    clearTimeout: (h) => { timers.delete(h); clearTimeout(h); },
    setInterval: (fn, ms) => { const h = setInterval(fn, ms); timers.add(h); return h; },
    clearInterval: (h) => { timers.delete(h); clearInterval(h); },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ origin: "", hosts: [] }), sandbox);
  const dispose = () => { for (const h of timers) { clearTimeout(h); clearInterval(h); } timers.clear(); };
  return { chrome, ports, delivered, dispose };
}

test("a background that closes a long-lived port reaches the caller's onDisconnect", async (t) => {
  const { chrome, ports, delivered, dispose } = runShim();
  t.after(dispose);
  const port = chrome.runtime.connect({ name: "log" });
  let disconnects = 0;
  port.onDisconnect.addListener(() => { disconnects++; });
  for (let i = 0; i < 3; i++) port.postMessage({ i });
  await sleep(700);
  for (let i = 3; i < 5; i++) port.postMessage({ i });

  // The background has been listening all along, and now closes the port.
  ports[0].onDisconnect.fire(ports[0]);
  await sleep(400);

  assert.equal(disconnects, 1, "the caller hears the disconnect, as in Chrome");
  assert.equal(ports.length, 1, "no silent reconnect");
  assert.deepEqual(delivered, [[1, 0], [1, 1], [1, 2], [1, 3], [1, 4]], "each message delivered once, nothing replayed");
});

test("a port Safari kills right after connect is still swapped for a live one", async (t) => {
  const { chrome, ports, delivered, dispose } = runShim();
  t.after(dispose);
  const port = chrome.runtime.connect({ name: "log" });
  let disconnects = 0;
  port.onDisconnect.addListener(() => { disconnects++; });
  port.postMessage({ i: 0 });
  // Safari's asleep background: the first native port dies a tick later.
  setTimeout(() => ports[0].onDisconnect.fire(ports[0]), 0);
  await sleep(400);

  assert.equal(disconnects, 0, "the early death is absorbed");
  assert.ok(ports.length >= 2, "the wrapper reconnected");
  const last = ports[ports.length - 1].id;
  assert.deepEqual(delivered.filter(([id]) => id === last), [[last, 0]], "what the caller sent reaches the live port");
});
