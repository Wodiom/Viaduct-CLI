import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// XMLHttpRequest.setRequestHeader joins repeated values. The shim applied the
// extension's DNR header rules on top of the headers the caller had set, so a rule that
// sets x-client to "chrome" sent "web, chrome", and one that removes a header did
// nothing. The Anthropic browser-access header came out as "true, true" the same way.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

function boot(config) {
  const sent = [], fetched = [];
  function FakeXHR() { this.withCredentials = false; this._state = 0; this.events = []; }
  FakeXHR.prototype.open = function (m, u, async) { this._req = { m, u, async }; this._h = new Map(); if (this._state !== 1) { this._state = 1; this.events.push(1); } };
  FakeXHR.prototype.setRequestHeader = function (k, v) {
    if (/\s/.test(k)) throw new SyntaxError("bad header name");
    k = k.toLowerCase();
    this._h.set(k, this._h.has(k) ? this._h.get(k) + ", " + v : String(v));
  };
  FakeXHR.prototype.getResponseHeader = () => null;
  FakeXHR.prototype.getAllResponseHeaders = () => "";
  FakeXHR.prototype.abort = () => {};
  FakeXHR.prototype.dispatchEvent = () => true;
  FakeXHR.prototype.send = function () { sent.push({ ...this._req, headers: Object.fromEntries(this._h) }); };
  const sandbox = {
    console,
    setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams, Event, AbortController,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    fetch: (_u, init) => { fetched.push(Object.fromEntries(new Headers(init.headers))); return Promise.resolve(new Response("ok")); },
    XMLHttpRequest: FakeXHR,
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
        sendNativeMessage: () => Promise.resolve({}),
      },
      declarativeNetRequest: { updateDynamicRules: () => Promise.resolve() },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(config), sandbox);
  return { XHR: sandbox.XMLHttpRequest, dnr: sandbox.chrome.declarativeNetRequest, sent, fetched };
}

const rule = (requestHeaders) => ({ id: 1, action: { type: "modifyHeaders", requestHeaders }, condition: { urlFilter: "||a.com^" } });

test("a rule replaces, removes and appends to the headers the caller set", async () => {
  const { XHR, dnr, sent } = boot();
  await dnr.updateDynamicRules({ addRules: [rule([
    { header: "X-Client", operation: "set", value: "chrome" },
    { header: "x-drop", operation: "remove" },
    { header: "x-list", operation: "append", value: "b" },
    { header: "x-new", operation: "set", value: "n" },
  ])] });
  const xhr = new XHR();
  xhr.open("PUT", "https://a.com/x", true);
  xhr.withCredentials = true;
  xhr.setRequestHeader("x-client", "web");
  xhr.setRequestHeader("X-Drop", "1");
  xhr.setRequestHeader("x-list", "a");
  xhr.setRequestHeader("x-keep", "k");
  xhr.send();
  assert.deepEqual(sent, [{ m: "PUT", u: "https://a.com/x", async: true, headers: { "x-client": "chrome", "x-list": "a, b", "x-keep": "k", "x-new": "n" } }]);
  assert.equal(xhr.withCredentials, true);
  assert.deepEqual(xhr.events, [1]);
});

test("headers no rule touches are sent as the caller set them", async () => {
  const { XHR, dnr, sent } = boot();
  await dnr.updateDynamicRules({ addRules: [rule([{ header: "x-new", operation: "set", value: "n" }])] });
  const xhr = new XHR();
  xhr.open("GET", "https://a.com/x");
  xhr.setRequestHeader("x-a", "1");
  xhr.setRequestHeader("X-A", "2");
  assert.throws(() => xhr.setRequestHeader("bad name", "1"), SyntaxError);
  xhr.send();
  assert.deepEqual(sent[0].headers, { "x-a": "1, 2", "x-new": "n" });
});

test("the Anthropic header is only added when the caller left it out", () => {
  const { XHR, sent } = boot();
  for (const set of [true, false]) {
    const xhr = new XHR();
    xhr.open("GET", "https://api.anthropic.com/v1/me");
    if (set) xhr.setRequestHeader("Anthropic-Dangerous-Direct-Browser-Access", "true");
    xhr.send();
  }
  assert.deepEqual(sent.map((r) => r.headers["anthropic-dangerous-direct-browser-access"]), ["true", "true"]);
});

test("a proxied XHR joins repeated headers too", () => {
  const { XHR, fetched } = boot({ proxyHosts: ["b.com"] });
  const xhr = new XHR();
  xhr.open("GET", "https://b.com/x");
  xhr.setRequestHeader("x-a", "1");
  xhr.setRequestHeader("X-A", "2");
  xhr.send();
  assert.deepEqual(fetched[0], { "x-a": "1, 2" });
});
