import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// chrome.power.requestKeepAwake takes a screen wake lock. Two requests took two locks and
// a release gave back one; a release that came before the lock arrived gave back none. The
// screen then stayed on until the page went away. Chrome keeps one request per extension.

function boot(extra = {}, chrome = {}) {
  const sandbox = { console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, ...extra,
    chrome: { runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p }, ...chrome } };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

const tick = () => new Promise((r) => setTimeout(r, 5));

function power() {
  const locks = { held: 0, taken: 0 };
  const request = async () => { locks.held++; locks.taken++; return { release: async () => { locks.held--; } }; };
  return { power: boot({ navigator: { userAgent: "test", wakeLock: { request } } }).power, locks };
}

test("one release undoes any number of requests", async () => {
  const { power: p, locks } = power();
  p.requestKeepAwake("display");
  p.requestKeepAwake("display");
  await tick();
  p.requestKeepAwake("system");
  await tick();
  assert.equal(locks.held, 1);
  p.releaseKeepAwake();
  await tick();
  assert.equal(locks.held, 0);
});

test("a release that beats the lock still lets the screen sleep", async () => {
  const { power: p, locks } = power();
  p.requestKeepAwake("display");
  p.releaseKeepAwake();
  await tick();
  assert.equal(locks.held, 0);
  p.requestKeepAwake("display");
  await tick();
  assert.equal(locks.held, 1);
});
