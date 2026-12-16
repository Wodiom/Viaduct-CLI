import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TEMPLATE_DIR } from "../dist/paths.js";

// The page bridge turns an externally_connectable page's message into a runtime.onMessage
// carrying `{__bridge:true, payload}`, and the background polyfill re-dispatches it to the
// extension's onMessageExternal listeners. runtime.onMessage is reachable from every
// content script on every site, though, and many extensions forward window messages to it
// verbatim. In Chrome, onMessageExternal can't be reached from an origin
// externally_connectable doesn't list, and handlers rely on that. So a bridged message
// from any other origin must never reach those listeners.
const polyfill = readFileSync(join(TEMPLATE_DIR, "identity-polyfill.js"), "utf8");

function boot(manifest) {
  const ls = [];
  const onMessage = { addListener: (f) => ls.push(f), removeListener() {}, hasListener: () => false };
  const ext = { addListener() {}, removeListener() {}, hasListener: () => false };
  const bg = {
    console: { log() {}, warn() {}, error() {} },
    URL, Promise, setTimeout, clearTimeout,
    location: { href: "safari-web-extension://ABC/background.html", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: {
        id: "com.viaduct.Test.Extension",
        getURL: (p) => "safari-web-extension://ABC/" + p,
        getManifest: () => manifest,
        onMessage,
        onMessageExternal: ext,
        lastError: undefined,
      },
    },
  };
  bg.self = bg; bg.globalThis = bg;
  vm.createContext(bg);
  vm.runInContext(polyfill, bg);
  const calls = [];
  bg.chrome.runtime.onMessageExternal.addListener((msg, sender, respond) => {
    calls.push(sender.origin);
    respond({ token: "secret" });
  });
  const send = async (url) => {
    let out;
    const ret = ls[0]({ __bridge: true, payload: { type: "getToken" } }, { url, tab: { id: 3, url } }, (r) => { out = r; });
    if (ret && typeof ret.then === "function") await ret;
    return JSON.parse(JSON.stringify(out ?? null));
  };
  return { calls, send };
}

const BRIDGED = {
  content_scripts: [
    { js: ["page-bridge.js"], matches: ["https://app.example.com/*"], world: "MAIN" },
    { js: ["page-bridge-cs.js"], matches: ["https://app.example.com/*"] },
    { js: ["cs.js"], matches: ["<all_urls>"] },
  ],
};

test("a bridged message from an origin the relay doesn't serve is refused", async () => {
  const { calls, send } = boot(BRIDGED);
  const reply = await send("https://evil.example/");
  assert.deepEqual(calls, [], "onMessageExternal must not see it");
  assert.equal(reply.success, false);
  assert.equal(reply.token, undefined);
});

test("the relay's own origin still reaches onMessageExternal", async () => {
  const { calls, send } = boot(BRIDGED);
  assert.deepEqual(await send("https://app.example.com/login"), { token: "secret" });
  assert.deepEqual(calls, ["https://app.example.com"]);
});

test("externally_connectable.matches is honored when it is what the manifest reports", async () => {
  const { calls, send } = boot({ externally_connectable: { matches: ["https://*.example.org/*"] } });
  assert.deepEqual(await send("https://login.example.org/cb"), { token: "secret" });
  assert.equal((await send("https://example.net/")).success, false);
  assert.deepEqual(calls, ["https://login.example.org"]);
});
