import vm from "node:vm";
import { shimSource } from "../../dist/runtime/shim.js";

// A popup running the real shim over native ports the test drives: `connect` decides what
// each native runtime.connect() returns (attempt number, a fresh port) and may throw.

const ORIGIN = "safari-web-extension://e3aef829-d4b2-4f9f-8cca-aa2d0f1cd13a";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const ASLEEP = "Invalid call to runtime.connect(). No runtime.onConnect listeners found.";

export function fakeEvent() {
  const fns = [];
  return {
    fns,
    addListener(fn) { fns.push(fn); },
    removeListener(fn) { const i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); },
    hasListener: (fn) => fns.includes(fn),
    fire(...a) { for (const fn of [...fns]) fn(...a); },
  };
}

export function popup(connect = (n, port) => port) {
  const timers = new Set(), ports = [];
  let attempts = 0;
  const makePort = () => {
    const port = {
      name: "state", sent: [], open: true, onMessage: fakeEvent(), onDisconnect: fakeEvent(),
      postMessage(m) { if (!port.open) throw new Error("Invalid call to runtime.Port.postMessage(). The port is disconnected."); port.sent.push(m); },
      disconnect() { port.open = false; },
      die() { port.open = false; port.onDisconnect.fire(port); },
      say(m) { port.onMessage.fire(m, port); },
    };
    ports.push(port);
    return port;
  };
  const area = {
    get: (_k, cb) => { if (typeof cb === "function") cb({}); return Promise.resolve({}); },
    set: (_o, cb) => { if (typeof cb === "function") cb(); return Promise.resolve(); },
    remove: (_k, cb) => { if (typeof cb === "function") cb(); return Promise.resolve(); },
  };
  const url = new URL(ORIGIN + "/popup.html");
  const chrome = {
    runtime: {
      id: "com.viaduct.Test.Extension", lastError: null,
      getURL: (p) => ORIGIN + "/" + String(p == null ? "" : p).replace(/^\.?\//, ""),
      getManifest: () => ({ manifest_version: 3 }),
      sendMessage: () => Promise.resolve(),
      onMessage: fakeEvent(), onConnect: fakeEvent(),
      connect: () => connect(++attempts, makePort()),
    },
    storage: { local: area, sync: area, session: area, onChanged: fakeEvent() },
    tabs: { query: () => Promise.resolve([]), onUpdated: fakeEvent(), onRemoved: fakeEvent() },
  };
  const sandbox = {
    chrome, browser: chrome, console,
    location: { href: url.href, protocol: url.protocol, origin: url.origin, pathname: url.pathname, search: "" },
    navigator: { userAgent: "test" }, history: { state: null, pushState() {}, replaceState() {} },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); timers.add(h); return h; },
    clearTimeout: (h) => { timers.delete(h); clearTimeout(h); },
    setInterval: (fn, ms) => { const h = setInterval(fn, ms); timers.add(h); return h; },
    clearInterval: (h) => { timers.delete(h); clearInterval(h); },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { chrome, ports, dispose: () => { for (const h of timers) { clearTimeout(h); clearInterval(h); } timers.clear(); } };
}
