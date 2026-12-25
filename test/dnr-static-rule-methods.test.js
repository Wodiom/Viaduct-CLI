import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Safari has no getDisabledRuleIds, updateStaticRules or getAvailableStaticRuleCount,
// and few of Chrome's DNR constants. A blocker that awaits getDisabledRuleIds before
// updateDynamicRules (AdGuard's order) threw there and never registered its own rules.
// A single static rule can't be turned off in Safari, so the shim only remembers which
// ones the extension turned off, and stops the header rules it applies itself.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };
const settle = () => new Promise((r) => setTimeout(r, 5));

const RULESETS = { "r1.json": 3, "r2.json": 5 };

function boot(store = {}, { config, natives = {} } = {}) {
  const calls = [], files = [], added = [];
  const sandbox = {
    console,
    setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    fetch(input, init) {
      const file = RULESETS[String(input).split("/").pop()];
      if (file) { files.push(input); return Promise.resolve(new Response(JSON.stringify(Array(file).fill({})))); }
      calls.push(new Headers((init && init.headers) || {}).get("x-static"));
      return Promise.resolve(new Response("ok"));
    },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        getManifest: () => ({ declarative_net_request: { rule_resources: [
          { id: "r1", enabled: true, path: "r1.json" }, { id: "r2", enabled: false, path: "r2.json" },
        ] } }),
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
      },
      storage: {
        local: {
          get: (k) => Promise.resolve(store[k] === undefined ? {} : { [k]: structuredClone(store[k]) }),
          set: (o) => { Object.assign(store, structuredClone(o)); return Promise.resolve(); },
        },
        onChanged: { addListener() {} },
      },
      declarativeNetRequest: {
        MAX_NUMBER_OF_ENABLED_STATIC_RULESETS: 7,
        updateDynamicRules: (o) => { added.push(...(o.addRules ?? [])); return Promise.resolve(); },
        getDynamicRules: () => Promise.resolve([]),
        getEnabledRulesets: () => Promise.resolve(["r1"]),
        ...natives,
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(config), sandbox);
  return { dnr: sandbox.chrome.declarativeNetRequest, sandbox, calls, files, added };
}

test("a blocker that asks for the disabled rules first still registers its own", async () => {
  const { dnr, added } = boot();
  const existing = await dnr.getDynamicRules();
  assert.deepEqual([...await dnr.getDisabledRuleIds({ rulesetId: "r1" })], []);
  await dnr.updateDynamicRules({ removeRuleIds: existing.map((r) => r.id), addRules: [{ id: 9, action: { type: "block" }, condition: { urlFilter: "x" } }] });
  assert.deepEqual(added.map((r) => r.id), [9]);
});

test("updateStaticRules is remembered per ruleset and across restarts, in both call styles", async () => {
  const store = {};
  const { dnr } = boot(store);
  dnr.updateStaticRules({ rulesetId: "r1", disableRuleIds: [1, 2] });
  await new Promise((r) => dnr.updateStaticRules({ rulesetId: "r1", enableRuleIds: [1], disableRuleIds: [3] }, r));
  assert.deepEqual([...await dnr.getDisabledRuleIds({ rulesetId: "r1" })], [2, 3]);
  assert.deepEqual([...await dnr.getDisabledRuleIds({ rulesetId: "r2" })], []);
  const again = boot(store).dnr;
  assert.deepEqual([...await new Promise((r) => again.getDisabledRuleIds({ rulesetId: "r1" }, r))], [2, 3]);
});

test("a static header rule turned off stops applying to the extension's own requests", async () => {
  const config = { staticHeaderRules: [{ id: "r1", enabled: true, rules: [{
    id: 4, action: { type: "modifyHeaders", requestHeaders: [{ header: "x-static", operation: "set", value: "yes" }] }, condition: { urlFilter: "||a.com^" },
  }] }] };
  const { dnr, sandbox, calls } = boot({}, { config });
  await settle();
  await sandbox.fetch("https://a.com/");
  await dnr.updateStaticRules({ rulesetId: "r1", disableRuleIds: [4] });
  await sandbox.fetch("https://a.com/");
  await dnr.updateStaticRules({ rulesetId: "r1", enableRuleIds: [4] });
  await sandbox.fetch("https://a.com/");
  assert.deepEqual(calls, ["yes", null, "yes"]);
});

test("getAvailableStaticRuleCount subtracts the enabled rulesets, reading each file once", async () => {
  const { dnr, files } = boot();
  assert.equal(await dnr.getAvailableStaticRuleCount(), 29997);
  assert.equal(await new Promise((r) => dnr.getAvailableStaticRuleCount(r)), 29997);
  assert.deepEqual(files, ["safari-web-extension://TEST/r1.json"]);
});

test("Chrome's constants are there, and what the platform provides is left alone", () => {
  const own = () => Promise.resolve([42]);
  const { dnr } = boot({}, { natives: { getDisabledRuleIds: own } });
  assert.equal(dnr.DYNAMIC_RULESET_ID, "_dynamic");
  assert.equal(dnr.SESSION_RULESET_ID, "_session");
  assert.equal(dnr.MAX_NUMBER_OF_DYNAMIC_RULES, 30000);
  assert.equal(dnr.MAX_NUMBER_OF_REGEX_RULES, 1000);
  assert.equal(dnr.MAX_NUMBER_OF_ENABLED_STATIC_RULESETS, 7);
  assert.equal(dnr.getDisabledRuleIds, own);
});
