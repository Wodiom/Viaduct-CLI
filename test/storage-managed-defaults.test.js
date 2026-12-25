import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Safari has no storage.managed, so the shim answers reads from an empty one. Passed an
// object, get() in Chrome returns its values for every key with no policy set; the shim
// returned {}, and an extension reading `{policy: "default"}` got undefined.

const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };
const plain = (v) => JSON.parse(JSON.stringify(v));

function boot() {
  const area = () => ({ get: () => Promise.resolve({}), set: () => Promise.resolve(), remove: () => Promise.resolve(), clear: () => Promise.resolve() });
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: "safari-web-extension://T/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: "safari-web-extension://t" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: { id: "x", getURL: (p) => "safari-web-extension://T/" + p, onMessage: event(), onConnect: event(), sendMessage() {} },
      storage: { local: area(), session: area(), onChanged: event() },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome.storage.managed;
}

test("managed.get returns the defaults it was given", async () => {
  const managed = boot();
  const defaults = { policy: "default", list: [1] };
  const got = await managed.get(defaults);
  assert.deepEqual(plain(got), defaults);
  got.list.push(2);
  assert.deepEqual(defaults.list, [1], "a copy, as from any storage area");
  assert.deepEqual(plain(await new Promise((r) => managed.get({ policy: "default" }, r))), { policy: "default" });
});

test("managed.get without defaults comes back empty", async () => {
  const managed = boot();
  assert.deepEqual(plain(await managed.get("policy")), {});
  assert.deepEqual(plain(await managed.get(["policy"])), {});
  assert.deepEqual(plain(await managed.get(null)), {});
  assert.deepEqual(plain(await new Promise((r) => managed.get(r))), {});
});
