import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scuttlesGlobals, shimSource } from "../dist/runtime/shim.js";

// LavaMoat (MetaMask) "scuttles" its realm once it has booted: every property of
// globalThis becomes an accessor that throws. The shim's timers and listeners looked up
// setTimeout, console and chrome when they ran, so from then on they threw, a message from
// the popup was never answered and the extension stayed blank.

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

function boot(path, disk, changed, debug, config) {
  const url = new URL(ORIGIN + path);
  const area = {
    get: (k, cb) => {
      const out = k == null ? { ...disk } : Object.fromEntries([].concat(k).filter((n) => n in disk).map((n) => [n, disk[n]]));
      if (typeof cb === "function") { cb(out); return; }
      return Promise.resolve(out);
    },
    set: (o, cb) => {
      Object.assign(disk, JSON.parse(JSON.stringify(o)));
      const changes = Object.fromEntries(Object.keys(o).map((k) => [k, { newValue: disk[k] }]));
      queueMicrotask(() => changed.fire(changes, "local"));
      if (typeof cb === "function") { cb(); return; }
      return Promise.resolve();
    },
    remove: (k, cb) => { for (const n of [].concat(k)) delete disk[n]; if (typeof cb === "function") { cb(); return; } return Promise.resolve(); },
  };
  const chrome = {
    runtime: {
      id: "x", getURL: (p) => ORIGIN + "/" + p, getManifest: () => ({ manifest_version: 3, version: "1" }),
      onMessage: fakeEvent(), onConnect: fakeEvent(), sendMessage: () => Promise.resolve(),
    },
    storage: { local: area, onChanged: changed },
  };
  const errors = [];
  const g = {
    console: { log() {}, warn() {}, error(...a) { errors.push(a); } },
    // unref: the shim's standing timers must not keep the test process alive.
    setTimeout: (f, ms) => setTimeout(f, ms).unref(), clearTimeout,
    setInterval: (f, ms) => setInterval(f, ms).unref(), clearInterval, URL, navigator: { userAgent: "test" },
    location: { href: url.href, protocol: url.protocol, origin: url.origin, pathname: url.pathname, search: "" },
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    chrome, browser: chrome,
  };
  g.window = g.self = g.top = g;
  const ctx = vm.createContext(g);
  vm.runInContext(shimSource({ ...config, debug, debugRpcToken: debug ? "t" : undefined }), ctx);
  return { chrome: g.chrome, ctx };
}

function scuttle(ctx) {
  vm.runInContext(`(function () {
    var names = Object.getOwnPropertyNames(globalThis), define = Object.defineProperty, describe = Object.getOwnPropertyDescriptor, G = globalThis, E = Error;
    names.forEach(function (n) {
      if (n === "globalThis" || !describe(G, n).configurable) return;
      define(G, n, { configurable: false, get: function () { throw new E('property "' + n + '" of globalThis is inaccessible under scuttling mode'); }, set: function () {} });
    });
  })()`, ctx);
}

for (const debug of [false, true]) {
  test(`messages still go round after both ends scuttle their globals${debug ? " (--debug)" : ""}`, async () => {
    const disk = {};
    const changed = fakeEvent();
    const bg = boot("/background.html", disk, changed, debug);
    bg.chrome.runtime.onMessage.addListener((m, _s, reply) => { setTimeout(() => reply({ pong: m.n }), 20); return true; });
    const popup = boot("/popup.html", disk, changed, debug);
    const send = popup.chrome.runtime.sendMessage;
    scuttle(bg.ctx);
    scuttle(popup.ctx);
    assert.throws(() => vm.runInContext("setTimeout", popup.ctx), undefined, "the globals are gone");
    const answer = await Promise.race([send({ n: 7 }), sleep(3000).then(() => "no answer")]);
    assert.deepEqual(JSON.parse(JSON.stringify(answer)), { pong: 7 });
  });
}

test("chrome and browser stay on the global of a bundle that scuttles", () => {
  // WebKit reads one of them for every event it delivers to the page.
  const { ctx } = boot("/background.html", {}, fakeEvent(), false, { scuttlesGlobals: true });
  scuttle(ctx);
  assert.throws(() => vm.runInContext("setTimeout", ctx));
  assert.equal(vm.runInContext("typeof chrome.runtime.sendMessage + typeof browser.runtime.sendMessage", ctx), "functionfunction");
  vm.runInContext("globalThis.browser = { mine: true }", ctx);
  assert.equal(vm.runInContext("browser.mine", ctx), true, "a polyfill can still assign it");
});

test("scuttling is read from LavaMoat's own options", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-scuttle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.js"), 'e.options={scuttleGlobalThis:{enabled:!1,exceptions:["chrome"]}}');
  assert.equal(scuttlesGlobals(dir), false);
  writeFileSync(join(dir, "b.js"), 'e.options={scuttleGlobalThis:{enabled:!0,exceptions:["browser"]}}');
  assert.equal(scuttlesGlobals(dir), true);
});
