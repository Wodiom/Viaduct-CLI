import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The shim applies the extension's stripped modifyHeaders rules to its own fetch/XHR
// (dnr-own-request-headers.test.js). Most rules name their host through
// condition.requestDomains rather than a urlFilter; a matcher that ignored it applied
// a rule meant for one API to every request the extension made.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

function boot() {
  const calls = [];
  const sandbox = {
    console,
    setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    fetch(input, init) {
      const h = {};
      new Headers((init && init.headers) || {}).forEach((v, k) => { h[k] = v; });
      calls.push({ url: typeof input === "string" ? input : input.url, headers: h });
      return Promise.resolve(new Response("ok", { status: 200 }));
    },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
      },
      declarativeNetRequest: { updateDynamicRules() { return Promise.resolve(); } },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { sandbox, calls };
}

test("a header rule scoped by requestDomains only touches requests to those hosts", async () => {
  const { sandbox, calls } = boot();
  await sandbox.chrome.declarativeNetRequest.updateDynamicRules({
    addRules: [{
      id: 1,
      action: { type: "modifyHeaders", requestHeaders: [{ header: "x-client", operation: "set", value: "ext" }] },
      condition: { requestDomains: ["api.example.com"], excludedRequestDomains: ["beta.api.example.com"], resourceTypes: ["xmlhttprequest"] },
    }],
  });
  await sandbox.fetch("https://api.example.com/v1");
  await sandbox.fetch("https://eu.api.example.com/v1");
  await sandbox.fetch("https://beta.api.example.com/v1");
  await sandbox.fetch("https://cdn.other.com/lib.js");
  await sandbox.fetch("https://notapi.example.com/v1");
  assert.deepEqual(calls.map((c) => c.headers["x-client"]), ["ext", "ext", undefined, undefined, undefined]);
});
