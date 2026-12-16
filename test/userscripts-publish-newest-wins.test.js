import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The background publishes the userScripts registry to storage for the page injector,
// reading file-backed scripts first. A publish waiting on those reads finished after
// a later publish with nothing to read, and wrote its older snapshot over the newer
// one: register([A from a file]) then unregister({ids:["a"]}) left A published, so the
// page kept running a script the extension had removed.

const STORE_KEY = "__viaductUserScripts";

function background() {
  const stored = {};
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    // A file read that takes a while, as an extension resource fetch does.
    fetch: (u) => new Promise((r) => setTimeout(() => r({ text: () => Promise.resolve(`/* ${u} */`) }), 30)),
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage() {},
      },
      storage: {
        local: {
          set(obj, cb) { Object.assign(stored, JSON.parse(JSON.stringify(obj))); cb && cb(); },
          get(key, cb) { cb({ [key]: stored[key] }); },
        },
      },
      scripting: { executeScript: () => Promise.resolve([]) },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { us: sandbox.chrome.userScripts, published: () => stored[STORE_KEY] };
}

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

test("an unregistered script is not republished by an earlier, slower publish", async () => {
  const { us, published } = background();
  await us.register([{ id: "a", matches: ["https://example.com/*"], js: [{ file: "a.user.js" }] }]);
  await us.unregister({ ids: ["a"] });
  await settle(100);
  assert.equal((await us.getScripts()).length, 0);
  assert.deepEqual(Array.from(published(), (s) => s.id), []);
});

test("an update made while a publish reads files is the one the page gets", async () => {
  const { us, published } = background();
  await us.register([{ id: "a", matches: ["https://example.com/*"], js: [{ file: "a.user.js" }] }]);
  await us.update([{ id: "a", js: [{ code: "window.v = 2;" }] }]);
  await settle(100);
  assert.deepEqual(Array.from(published(), (s) => s.code), ["window.v = 2;"]);
});
