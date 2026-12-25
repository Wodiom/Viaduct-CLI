import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Safari refuses a match pattern with a port wherever an API takes one, measured in WebKit
// 27.3: "Invalid call to permissions.contains(). The 'origins' value is invalid, because
// 'http://127.0.0.1:8977/*' is not a valid pattern." Chrome takes them. 1Password and
// Octotree ask permissions.contains about the page in front, so on any local dev server
// the call threw and the rest of their setup for that tab never ran.

const ORIGIN = "safari-web-extension://e3aef829-d4b2-4f9f-8cca-aa2d0f1cd13a";
const plain = (v) => JSON.parse(JSON.stringify(v));

function check(patterns) {
  for (const p of [].concat(patterns ?? [])) if (/^[a-z*]+:\/\/[^/]+:(\*|\d+)\//.test(p)) throw new Error(`'${p}' is not a valid pattern.`);
}

function runShim() {
  const calls = [];
  const ev = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const record = (name, answer, patternsOf) => (arg) => { check(patternsOf(arg)); calls.push([name, plain(arg)]); return Promise.resolve(answer); };
  const area = { get: () => Promise.resolve({}), set: () => Promise.resolve(), remove: () => Promise.resolve() };
  const tabs = [{ id: 1, url: "http://localhost:3000/a" }, { id: 2, url: "http://localhost:4000/b" }, { id: 3, url: "http://localhost/c" }];
  const chrome = {
    runtime: {
      id: "x", getURL: (p) => ORIGIN + "/" + p, getManifest: () => ({ manifest_version: 3, name: "N", content_scripts: [{ js: ["a.js"] }] }),
      onMessage: ev(), onConnect: ev(), sendMessage: () => Promise.resolve(),
    },
    storage: { local: area, onChanged: ev() },
    permissions: { contains: record("contains", true, (p) => p.origins), request: record("request", true, (p) => p.origins), remove: record("remove", true, (p) => p.origins) },
    tabs: { query: record("query", tabs, (q) => q.url), onUpdated: ev(), onRemoved: ev() },
    menus: { create: (p) => { check(p.documentUrlPatterns); calls.push(["menu", plain(p)]); return p.id; } },
    scripting: {
      registerContentScripts: record("register", undefined, (l) => l.flatMap((c) => [...c.matches, ...(c.excludeMatches ?? [])])),
      updateContentScripts: record("update", undefined, (l) => l.flatMap((c) => c.matches ?? [])),
      getRegisteredContentScripts: () => Promise.resolve([]),
    },
    webRequest: { onBeforeRequest: { ...ev(), addListener(_fn, filter) {
      check(filter.urls);
      for (const t of filter.types ?? []) if (t === "webbundle" || t === "webtransport") throw new Error(`'${t}' is an unknown resource type.`);
      calls.push(["webRequest", plain(filter)]);
    } } },
  };
  chrome.contextMenus = chrome.menus;
  const g = {
    console, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, URL, navigator: { userAgent: "test" },
    location: { href: ORIGIN + "/background.html", protocol: "safari-web-extension:", origin: ORIGIN, pathname: "/background.html", search: "" },
    addEventListener() {}, removeEventListener() {}, document: { addEventListener() {}, removeEventListener() {} },
    chrome, browser: chrome,
  };
  g.window = g.self = g.top = g;
  vm.runInContext(shimSource(), vm.createContext(g));
  return { chrome: g.chrome, last: (name) => calls.filter((c) => c[0] === name).pop()?.[1], calls };
}

test("permissions are asked about the host without its port", async () => {
  const { chrome, last } = runShim();
  const asked = { origins: ["http://127.0.0.1:8977/*", "https://a.com/*"] };
  assert.equal(await chrome.permissions.contains(asked), true);
  assert.deepEqual(last("contains").origins, ["http://127.0.0.1/*", "https://a.com/*"]);
  assert.equal(asked.origins[0], "http://127.0.0.1:8977/*", "the caller's object is untouched");
});

test("tabs.query keeps to the port the pattern names", async () => {
  const { chrome } = runShim();
  const ids = async (url) => plain(await chrome.tabs.query({ url })).map((t) => t.id);
  assert.deepEqual(await ids("http://localhost:3000/*"), [1]);
  assert.deepEqual(await ids(["http://localhost:4000/*", "http://localhost:80/*"]), [2, 3]);
  assert.deepEqual(await ids("http://localhost:*/*"), [1, 2, 3]);
});

test("menus and dynamic content scripts register without the port", async () => {
  const { chrome, last } = runShim();
  chrome.contextMenus.create({ id: "m", title: "t", documentUrlPatterns: ["http://localhost:3000/*"] });
  assert.deepEqual(last("menu").documentUrlPatterns, ["http://localhost/*"]);
  await chrome.scripting.registerContentScripts([{ id: "c", js: ["a.js"], matches: ["http://localhost:3000/*"], excludeMatches: ["http://localhost:4000/*", "https://b.com/*"] }]);
  assert.deepEqual(last("register")[0].matches, ["http://localhost/*"]);
  assert.deepEqual(last("register")[0].excludeMatches, ["https://b.com/*"], "excluding one port must not exclude the site");
  await chrome.scripting.updateContentScripts([{ id: "c", js: ["b.js"] }]);
  assert.deepEqual(last("update"), [{ id: "c", js: ["b.js"] }]);
});

test("a webRequest filter keeps the types and hosts Safari knows", () => {
  const { chrome, last, calls } = runShim();
  chrome.webRequest.onBeforeRequest.addListener(() => {}, { urls: ["http://localhost:3000/*"], types: ["script", "webbundle", "webtransport", "other"] });
  assert.deepEqual(last("webRequest"), { urls: ["http://localhost/*"], types: ["script", "other"] });
  const before = calls.length;
  chrome.webRequest.onBeforeRequest.addListener(() => {}, { urls: ["<all_urls>"], types: ["webbundle"] });
  assert.equal(calls.length, before, "a filter for types Safari never reports must not match everything");
});

test("chrome.app.getDetails returns the extension's own manifest", () => {
  const details = runShim().chrome.app.getDetails();
  assert.equal(details.id, "x");
  assert.deepEqual(plain(details.content_scripts), [{ js: ["a.js"] }]);
});
