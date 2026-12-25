import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// unregister({ids: []}) removes nothing in Chrome: the filter names no script. The
// emulated userScripts and scripting registries read an empty list as "no filter" and
// dropped every registered script.

function boot() {
  const stored = {};
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const sandbox = {
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
    setInterval: (...a) => { const h = setInterval(...a); h.unref(); return h; }, clearInterval,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p, onMessage: event(), sendMessage() {} },
      storage: { local: {
        set(o, cb) { Object.assign(stored, JSON.parse(JSON.stringify(o))); if (cb) cb(); },
        get(k, cb) { cb({ [k]: stored[k] }); },
      } },
      scripting: { executeScript: () => Promise.resolve([]) },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}
const ids = (list) => Array.from(list, (s) => s.id);

test("userScripts.unregister with an empty ids list keeps every script", async () => {
  const { userScripts } = boot();
  await userScripts.register([{ id: "a", matches: ["<all_urls>"], js: [{ code: "1" }] }, { id: "b", matches: ["<all_urls>"], js: [{ code: "2" }] }]);
  await userScripts.unregister({ ids: [] });
  assert.deepEqual(ids(await userScripts.getScripts()), ["a", "b"]);
  await userScripts.unregister({ ids: ["a"] });
  assert.deepEqual(ids(await userScripts.getScripts()), ["b"]);
  await userScripts.unregister();
  assert.deepEqual(ids(await userScripts.getScripts()), []);
});

test("scripting.unregisterContentScripts with an empty ids list keeps every script", async () => {
  const { scripting } = boot();
  await scripting.registerContentScripts([{ id: "a", matches: ["<all_urls>"], js: ["a.js"] }]);
  await scripting.unregisterContentScripts({ ids: [] });
  assert.deepEqual(ids(await scripting.getRegisteredContentScripts()), ["a"]);
  await scripting.unregisterContentScripts({});
  assert.deepEqual(ids(await scripting.getRegisteredContentScripts()), []);
});
