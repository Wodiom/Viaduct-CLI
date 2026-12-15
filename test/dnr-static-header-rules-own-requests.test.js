import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { shimSource } from "../dist/runtime/shim.js";
import { collectStaticHeaderRules } from "../dist/manifest/dnr.js";

// Safari never applies a modifyHeaders rule, so applyDnr drops them from static
// rulesets on disk. The shim applies the header rules an extension registers at
// runtime to its own fetch/XHR (dnr-own-request-headers.test.js), and static rules
// stamping headers on the extension's own API calls deserve the same: the build
// carries them into the shim, which applies them on the same path.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

function boot(config) {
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
  vm.runInContext(shimSource(config), sandbox);
  return { sandbox, calls };
}

const stampRule = {
  id: 1,
  priority: 1,
  action: { type: "modifyHeaders", requestHeaders: [{ header: "x-client", operation: "set", value: "static" }] },
  condition: { urlFilter: "||api.example.com^", resourceTypes: ["xmlhttprequest"] },
};
const pageRule = {
  id: 2,
  priority: 1,
  action: { type: "modifyHeaders", requestHeaders: [{ header: "x-page", operation: "set", value: "1" }] },
  condition: { urlFilter: "||api.example.com^", resourceTypes: ["main_frame", "sub_frame"] },
};
const blockRule = { id: 3, priority: 1, action: { type: "block" }, condition: { urlFilter: "||ads.example", resourceTypes: ["script"] } };

function stage(rules) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-static-hdr-"));
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rules), "utf-8");
  const manifest = { declarative_net_request: { rule_resources: [{ id: "api", enabled: true, path: "rules.json" }] } };
  return collectStaticHeaderRules(dir, manifest);
}

test("a static header rule is carried into the shim and stamps the extension's own request", async () => {
  const { rulesets } = stage([stampRule, pageRule, blockRule]);
  assert.deepEqual(rulesets.map((r) => [r.id, r.enabled, r.rules.map((x) => x.id)]), [["api", true, [1]]],
    "only the header rule that can match an own request is carried");
  const { sandbox, calls } = boot({ staticHeaderRules: rulesets });
  await sandbox.fetch("https://api.example.com/v1", { headers: { "content-type": "application/json" } });
  await sandbox.fetch("https://other.example.com/v1");
  assert.equal(calls[0].headers["x-client"], "static");
  assert.equal(calls[0].headers["x-page"], undefined, "a navigation-only rule never touches an own request");
  assert.equal(calls[0].headers["content-type"], "application/json", "the caller's own headers survive");
  assert.deepEqual(calls[1].headers, {}, "a request the urlFilter excludes is left alone");
});

test("a dynamic rule of the same id and priority wins over a static one", async () => {
  const { rulesets } = stage([stampRule]);
  const { sandbox, calls } = boot({ staticHeaderRules: rulesets });
  await sandbox.chrome.declarativeNetRequest.updateDynamicRules({
    addRules: [{ ...stampRule, action: { type: "modifyHeaders", requestHeaders: [{ header: "x-client", operation: "set", value: "dynamic" }] } }],
  });
  await sandbox.fetch("https://api.example.com/v1");
  assert.equal(calls[0].headers["x-client"], "dynamic");
  await sandbox.chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [1] });
  await sandbox.fetch("https://api.example.com/v1");
  assert.equal(calls[1].headers["x-client"], "static", "removing dynamic rule 1 leaves static rule 1 alone");
});
