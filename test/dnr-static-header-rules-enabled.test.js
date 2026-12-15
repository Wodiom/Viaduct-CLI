import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Static header rules carried into the shim (dnr-static-header-rules-own-requests)
// belong to a ruleset, and a ruleset only applies while it is enabled: off when the
// manifest says `enabled: false`, and following updateEnabledRulesets at runtime,
// including in contexts that have no DNR API and only see the storage mirror.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };
const settle = () => new Promise((r) => setImmediate(r));

// One extension: a shared storage.local with change events, and Safari's own
// enabled-ruleset state. A context booted with `dnr: false` is a content script.
function extension(enabled) {
  const store = {};
  const listeners = [];
  const safari = { enabled: new Set(enabled) };
  const storage = {
    local: {
      get: (k) => Promise.resolve(store[k] === undefined ? {} : { [k]: structuredClone(store[k]) }),
      set: (o) => {
        const changes = {};
        for (const k of Object.keys(o)) { changes[k] = { oldValue: store[k], newValue: structuredClone(o[k]) }; store[k] = o[k]; }
        for (const l of listeners) l(structuredClone(changes), "local");
        return Promise.resolve();
      },
    },
    onChanged: { addListener: (l) => listeners.push(l) },
  };
  return { store, safari, storage };
}

function boot(ext, config, { dnr = true } = {}) {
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
      storage: ext.storage,
    },
  };
  if (dnr) {
    sandbox.chrome.declarativeNetRequest = {
      updateDynamicRules() { return Promise.resolve(); },
      getEnabledRulesets() { return Promise.resolve([...ext.safari.enabled]); },
      updateEnabledRulesets(opts) {
        for (const id of opts.disableRulesetIds ?? []) ext.safari.enabled.delete(id);
        for (const id of opts.enableRulesetIds ?? []) ext.safari.enabled.add(id);
        return Promise.resolve();
      },
    };
  }
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(config), sandbox);
  return { sandbox, calls };
}

const rule = (id, value) => ({
  id,
  action: { type: "modifyHeaders", requestHeaders: [{ header: "x-ruleset", operation: "set", value }] },
  condition: { urlFilter: "||api.example.com^" },
});
const config = {
  staticHeaderRules: [
    { id: "main", enabled: true, rules: [rule(1, "main")] },
    { id: "beta", enabled: false, rules: [rule(1, "beta")] },
  ],
};

test("a ruleset the manifest disables is not applied", async () => {
  const ext = extension([]);
  // No DNR API and nothing stored: only the manifest flags can decide.
  const { sandbox, calls } = boot(ext, config, { dnr: false });
  await settle();
  await sandbox.fetch("https://api.example.com/v1");
  assert.equal(calls[0]["x-ruleset"], "main", "beta is off; applied, its later rule would have won");
});

test("Safari's enabled-ruleset state outranks the manifest flag", async () => {
  const ext = extension(["beta"]);
  const { sandbox, calls } = boot(ext, config);
  await settle();
  await sandbox.fetch("https://api.example.com/v1");
  assert.equal(calls[0]["x-ruleset"], "beta");
});

test("updateEnabledRulesets switches the carried rules, in every context", async () => {
  const ext = extension(["main"]);
  const bg = boot(ext, config);
  const cs = boot(ext, config, { dnr: false });
  await settle();
  await bg.sandbox.chrome.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: ["main"], enableRulesetIds: ["beta"] });
  await settle();
  await bg.sandbox.fetch("https://api.example.com/v1");
  await cs.sandbox.fetch("https://api.example.com/v1");
  assert.equal(bg.calls[0]["x-ruleset"], "beta");
  assert.equal(cs.calls[0]["x-ruleset"], "beta", "a context without the DNR API follows the storage mirror");
  await bg.sandbox.chrome.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: ["beta"] });
  await settle();
  await bg.sandbox.fetch("https://api.example.com/v1");
  await cs.sandbox.fetch("https://api.example.com/v1");
  assert.equal(bg.calls[1]["x-ruleset"], undefined);
  assert.equal(cs.calls[1]["x-ruleset"], undefined);
  // A context started later reads the stored state when Safari can't tell it.
  const late = boot(ext, config, { dnr: false });
  await settle();
  await late.sandbox.fetch("https://api.example.com/v1");
  assert.equal(late.calls[0]["x-ruleset"], undefined);
});
