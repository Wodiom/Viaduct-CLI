import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The shim strips modifyHeaders rules (Safari never applies them) and applies them to
// the extension's own requests itself. The stripped rules have to stay visible in
// getDynamicRules/getSessionRules, because the usual way to clear rules is to remove
// every id those return (Requestly does), and a dynamic and a session rule may share
// an id: Chrome scopes ids to their ruleset.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };
const settle = () => new Promise((r) => setTimeout(r, 5));

// One extension: storage.local with change events, shared by every context booted on it.
function extension(store = {}) {
  const listeners = [];
  return {
    store,
    local: {
      get: (k) => Promise.resolve(store[k] === undefined ? {} : { [k]: structuredClone(store[k]) }),
      set: (o) => {
        const changes = {};
        for (const k of Object.keys(o)) { store[k] = structuredClone(o[k]); changes[k] = { newValue: store[k] }; }
        for (const l of listeners) l(structuredClone(changes), "local");
        return Promise.resolve();
      },
    },
    onChanged: { addListener: (l) => listeners.push(l) },
  };
}

function boot(ext = extension(), page = "background.html") {
  const calls = [];
  const native = { dynamic: new Map(), session: new Map() };
  const update = (store) => (opts) => {
    for (const id of opts.removeRuleIds ?? []) native[store].delete(id);
    for (const r of opts.addRules ?? []) native[store].set(r.id, r);
    return Promise.resolve();
  };
  // Safari takes the filter argument and lists every rule anyway.
  const list = (store) => (filter, cb) => {
    if (typeof filter === "function") { cb = filter; }
    const out = [...native[store].values()];
    if (cb) { cb(out); return undefined; }
    return Promise.resolve(out);
  };
  const sandbox = {
    console,
    setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams,
    location: { href: "safari-web-extension://TEST/" + page, protocol: "safari-web-extension:", pathname: "/" + page },
    navigator: { userAgent: "test" },
    fetch(_input, init) {
      const h = {};
      new Headers((init && init.headers) || {}).forEach((v, k) => { h[k] = v; });
      calls.push(h);
      return Promise.resolve(new Response("ok"));
    },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
      },
      storage: { local: ext.local, onChanged: ext.onChanged },
      declarativeNetRequest: {
        updateDynamicRules: update("dynamic"),
        updateSessionRules: update("session"),
        getDynamicRules: list("dynamic"),
        getSessionRules: list("session"),
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  const sent = async () => { await sandbox.fetch("https://a.com/"); return calls.at(-1); };
  return { dnr: sandbox.chrome.declarativeNetRequest, sent };
}

const header = (id, name, value = "1") => ({
  id,
  action: { type: "modifyHeaders", requestHeaders: [{ header: name, operation: "set", value }] },
  condition: { urlFilter: "||a.com^" },
});
const block = (id) => ({ id, action: { type: "block" }, condition: { urlFilter: "||ads.com^" } });
const ids = (rules) => Array.from(rules, (r) => r.id).sort();

test("clearing every rule getDynamicRules lists clears the header rules too", async () => {
  const { dnr, sent } = boot();
  await dnr.updateDynamicRules({ addRules: [header(1, "x-dyn"), block(2)] });
  assert.deepEqual(ids(await dnr.getDynamicRules()), [1, 2]);
  assert.equal((await sent())["x-dyn"], "1");
  await dnr.updateDynamicRules({ removeRuleIds: (await dnr.getDynamicRules()).map((r) => r.id) });
  assert.deepEqual(ids(await dnr.getDynamicRules()), []);
  assert.deepEqual(await sent(), {});
});

test("the listing honors filter.ruleIds and the callback form, and hands out copies", async () => {
  const { dnr, sent } = boot();
  await dnr.updateDynamicRules({ addRules: [header(1, "x-dyn"), header(2, "x-two"), block(3)] });
  assert.deepEqual(ids(await dnr.getDynamicRules({ ruleIds: [2, 3] })), [2, 3]);
  const viaCb = await new Promise((r) => dnr.getDynamicRules({ ruleIds: [1] }, r));
  assert.deepEqual(ids(viaCb), [1]);
  assert.deepEqual(ids(await new Promise((r) => dnr.getDynamicRules(r))), [1, 2, 3]);
  viaCb[0].action.requestHeaders[0].value = "changed";
  assert.equal((await sent())["x-dyn"], "1");
});

test("a session update leaves a dynamic rule with the same id alone", async () => {
  const { dnr, sent } = boot();
  await dnr.updateDynamicRules({ addRules: [header(1, "x-dyn")] });
  await dnr.updateSessionRules({ addRules: [header(1, "x-ses")] });
  assert.deepEqual(await sent(), { "x-dyn": "1", "x-ses": "1" });
  assert.deepEqual(ids(await dnr.getSessionRules()), [1]);
  await dnr.updateSessionRules({ removeRuleIds: [1] });
  assert.deepEqual(await sent(), { "x-dyn": "1" });
});

test("another page of the extension applies and lists the rules the background registered", async () => {
  const ext = extension();
  const bg = boot(ext);
  await bg.dnr.updateSessionRules({ addRules: [header(1, "x-ses")] });
  await settle();
  const panel = boot(ext, "panel.html");
  await settle();
  assert.deepEqual(await panel.sent(), { "x-ses": "1" });
  assert.deepEqual(ids(await panel.dnr.getSessionRules()), [1]);
  await bg.dnr.updateSessionRules({ removeRuleIds: [1] });
  assert.deepEqual(await panel.sent(), {});
});

test("an update made before the stored rules were read is applied on top of them", async () => {
  const ext = extension({ __c2sDnrDynamicHeaderRules: { 1: header(1, "x-a", "old"), 2: header(2, "x-b") } });
  const { dnr, sent } = boot(ext);
  dnr.updateDynamicRules({ removeRuleIds: [2], addRules: [header(1, "x-a", "new")] });
  assert.deepEqual(ids(await dnr.getDynamicRules()), [1]);
  assert.deepEqual(await sent(), { "x-a": "new" });
  assert.deepEqual(Object.keys(ext.store.__c2sDnrDynamicHeaderRules), ["1"]);
});

test("session rules survive a background restart, not a browser session long gone", async () => {
  const hour = 60 * 60 * 1000;
  const stored = (age) => extension({ __c2sDnrSessionHeaderRules: { t: Date.now() - age, rules: { 1: header(1, "x-ses") } } });
  const recent = boot(stored(hour));
  await settle();
  assert.deepEqual(await recent.sent(), { "x-ses": "1" });
  const old = boot(stored(13 * hour));
  await settle();
  assert.deepEqual(await old.sent(), {});
});

// viaduct 3.2.0 kept the rules of both rulesets in one map, `__c2sDnrHeaderRules`, and
// nothing in it says where a rule came from.
const from320 = () => extension({ __c2sDnrHeaderRules: { 1: header(1, "x-token"), 2: header(2, "x-dyn") } });

test("a rule stored by 3.2.0 goes when either ruleset removes or replaces it", async () => {
  const ext = from320();
  const { dnr, sent } = boot(ext);
  await settle();
  assert.deepEqual(await sent(), { "x-dyn": "1", "x-token": "1" }, "both keep applying after the upgrade");
  await dnr.updateSessionRules({ removeRuleIds: [1] });
  assert.deepEqual(await sent(), { "x-dyn": "1" });
  await dnr.updateSessionRules({ addRules: [header(2, "x-ses")] });
  assert.deepEqual(await sent(), { "x-ses": "1" });
  const next = boot(ext);
  await settle();
  assert.deepEqual(await next.sent(), { "x-ses": "1" }, "and stays gone");
});

test("a removal made while the page starts reaches a rule stored by 3.2.0", async () => {
  const { dnr, sent } = boot(from320());
  dnr.updateSessionRules({ removeRuleIds: [1], addRules: [header(1, "x-token", "new")] });
  await settle();
  assert.deepEqual(await sent(), { "x-dyn": "1", "x-token": "new" });
  await dnr.updateSessionRules({ removeRuleIds: [1] });
  assert.deepEqual(await sent(), { "x-dyn": "1" });
});

test("a rule stored by 3.2.0 is listed as dynamic, so clearing the list clears it", async () => {
  const { dnr, sent } = boot(from320());
  assert.deepEqual(ids(await dnr.getDynamicRules()), [1, 2]);
  assert.deepEqual(ids(await dnr.getSessionRules()), []);
  await dnr.updateDynamicRules({ removeRuleIds: [1, 2] });
  assert.deepEqual(await sent(), {});
});
