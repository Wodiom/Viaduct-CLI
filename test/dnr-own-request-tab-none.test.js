import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";
import { appliesToOwnRequests } from "../dist/manifest/dnr-header-rules.js";

// The shim applies the extension's own modifyHeaders rules to its own fetch/XHR, since
// Safari applies none. It skipped any rule carrying tabIds or excludedInitiatorDomains,
// taking both for page-only conditions. But tabIds:[-1] (TAB_ID_NONE) is how Chrome
// scopes a rule to requests from no tab, which is exactly the extension's own
// background and popup requests, and an excluded-initiator list names web domains,
// never the extension. Chrome applies both to those requests; the shim dropped them.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

function boot() {
  const calls = [];
  const store = {};
  const sandbox = {
    console,
    setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    fetch(input, init) {
      const h = {};
      new Headers((init && init.headers) || {}).forEach((v, k) => { h[k] = v; });
      calls.push(h);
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
      storage: {
        local: {
          get: (k) => Promise.resolve(store[k] === undefined ? {} : { [k]: store[k] }),
          set: (o) => { Object.assign(store, o); return Promise.resolve(); },
        },
        onChanged: { addListener() {} },
      },
      declarativeNetRequest: { updateSessionRules() { return Promise.resolve(); } },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { sandbox, calls };
}

function rule(extra) {
  return {
    id: 1,
    priority: 1,
    action: { type: "modifyHeaders", requestHeaders: [{ header: "x-client", operation: "set", value: "ext" }] },
    condition: Object.assign({ urlFilter: "||api.example.com", resourceTypes: ["xmlhttprequest"] }, extra),
  };
}

async function headersSent(extra) {
  const { sandbox, calls } = boot();
  await sandbox.chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule(extra)] });
  await sandbox.fetch("https://api.example.com/v1/x");
  return calls[0]["x-client"];
}

test("a rule scoped to TAB_ID_NONE applies to the extension's own request", async () => {
  assert.equal(await headersSent({ tabIds: [-1] }), "ext");
});

test("excludedInitiatorDomains never excludes the extension itself", async () => {
  assert.equal(await headersSent({ excludedInitiatorDomains: ["example.org"] }), "ext");
});

test("a rule for real tabs, or one excluding TAB_ID_NONE, still leaves it alone", async () => {
  assert.equal(await headersSent({ tabIds: [42] }), undefined);
  assert.equal(await headersSent({ excludedTabIds: [-1] }), undefined);
});

test("the build carries the same static rules into the shim", () => {
  assert.equal(appliesToOwnRequests(rule({ tabIds: [-1] })), true);
  assert.equal(appliesToOwnRequests(rule({ excludedInitiatorDomains: ["example.org"] })), true);
  assert.equal(appliesToOwnRequests(rule({ tabIds: [42] })), false);
  assert.equal(appliesToOwnRequests(rule({ excludedTabIds: [-1] })), false);
});
