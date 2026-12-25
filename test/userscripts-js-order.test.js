import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// A user script's `js` entries run in the order they are listed: libraries first, then
// the code that needs them. The published code put every inline entry first and appended
// each file as its read finished, so MAIN() ran before the libraries it calls.

test("files and inline code are published in the listed order, whichever file reads first", async () => {
  const stored = {};
  const sandbox = {
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
    setInterval: (...a) => { const h = setInterval(...a); h.unref(); return h; }, clearInterval,
    // a.js is the slowest to read.
    fetch: (u) => new Promise((r) => setTimeout(() => r({ text: () => Promise.resolve(`ran.push("${u.split("/").pop()}")`) }), u.endsWith("a.js") ? 30 : 1)),
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p, onMessage: { addListener() {}, removeListener() {} }, sendMessage() {} },
      storage: { local: {
        set(o, cb) { Object.assign(stored, JSON.parse(JSON.stringify(o))); if (cb) cb(); },
        get(k, cb) { cb({ [k]: stored[k] }); },
      } },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  await sandbox.chrome.userScripts.register([{
    id: "u", matches: ["<all_urls>"],
    js: [{ code: 'ran.push("first")' }, { file: "a.js" }, { file: "b.js" }, { code: 'ran.push("MAIN")' }],
  }]);
  await new Promise((r) => setTimeout(r, 80));
  const ran = [];
  new Function("ran", stored.__viaductUserScripts[0].code)(ran);
  assert.deepEqual(ran, ["first", "a.js", "b.js", "MAIN"]);
});
