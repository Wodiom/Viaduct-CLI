import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// fetch(new URL(...)) is as common as fetch("..."): LastPass builds its API urls that
// way. A URL object has no .url, so the shim saw an empty address and skipped the
// native-host retry, the extension's own DNR header rules and the Anthropic header.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

function boot() {
  const sent = [], hostCalls = [];
  const sandbox = {
    console,
    setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams, atob, btoa,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    fetch(input, init) {
      sent.push({ input, headers: Object.fromEntries(new Headers((init && init.headers) || {})) });
      return /blocked/.test(String(input)) ? Promise.reject(new TypeError("Load failed")) : Promise.resolve(new Response("ok"));
    },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
        sendNativeMessage(_app, msg) { hostCalls.push(msg); return Promise.resolve({ status: 200, bodyB64: btoa("from host") }); },
      },
      declarativeNetRequest: { updateSessionRules: () => Promise.resolve() },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ proxyHosts: ["blocked.com"] }), sandbox);
  return { sandbox, sent, hostCalls };
}

test("a blocked fetch(new URL()) is retried through the native host", async () => {
  const { sandbox, hostCalls } = boot();
  const r = await sandbox.fetch(new URL("https://api.blocked.com/key?a=1"), { method: "POST", body: "x" });
  assert.equal(await r.text(), "from host");
  assert.deepEqual(hostCalls.map((m) => [m.url, m.method, m.body]), [["https://api.blocked.com/key?a=1", "POST", "x"]]);
});

test("a URL object gets the extension's header rules and the Anthropic header", async () => {
  const { sandbox, sent } = boot();
  await sandbox.chrome.declarativeNetRequest.updateSessionRules({ addRules: [{
    id: 1, action: { type: "modifyHeaders", requestHeaders: [{ header: "x-client", operation: "set", value: "ext" }] }, condition: { urlFilter: "||a.com^" },
  }] });
  await sandbox.fetch(new URL("https://a.com/x"));
  await sandbox.fetch(new URL("https://api.anthropic.com/v1/me"));
  assert.equal(sent[0].headers["x-client"], "ext");
  assert.equal(sent[1].headers["anthropic-dangerous-direct-browser-access"], "true");
});
