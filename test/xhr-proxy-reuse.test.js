import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// One XHR object can send several requests, one open() after another. A proxied request
// is emulated with members defined on the object itself, and they used to stay there:
// the next request, to a host that isn't proxied, still reported the previous status and
// body, and its abort() never reached the platform.

function makeXHRClass(log) {
  function FakeXHR() { this.responseType = ""; this.timeout = 0; this._state = 0; }
  Object.defineProperty(FakeXHR.prototype, "readyState", { configurable: true, get() { return this._state; } });
  Object.defineProperty(FakeXHR.prototype, "status", { configurable: true, get() { return this._state === 4 ? 204 : 0; } });
  Object.defineProperty(FakeXHR.prototype, "responseText", { configurable: true, get() { return this._state === 4 ? "native" : ""; } });
  FakeXHR.prototype.open = function (_m, u) { this._url = u; this._state = 1; };
  FakeXHR.prototype.setRequestHeader = function () {};
  FakeXHR.prototype.getResponseHeader = function () { return "native-header"; };
  FakeXHR.prototype.getAllResponseHeaders = function () { return "x: native\r\n"; };
  FakeXHR.prototype.send = function () { log.push("send " + this._url); this._state = 4; this.dispatchEvent(new Event("load")); };
  FakeXHR.prototype.abort = function () { log.push("abort " + this._url); };
  FakeXHR.prototype.dispatchEvent = function (ev) { if (typeof this["on" + ev.type] === "function") this["on" + ev.type](ev); return true; };
  return FakeXHR;
}

function boot() {
  const log = [], signals = [];
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, Response, Headers, URL, Event,
    location: { href: "safari-web-extension://TEST/popup.html", origin: "safari-web-extension://TEST", host: "TEST", protocol: "safari-web-extension:", pathname: "/popup.html" },
    navigator: { userAgent: "test" },
    fetch: (url, init) => new Promise((resolve, reject) => {
      signals.push(init.signal);
      setTimeout(() => resolve(new Response("proxied " + url, { status: 200 })), 20);
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    }),
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {}, hasListener() { return false; } },
        sendNativeMessage: () => Promise.resolve({ status: 200, bodyB64: "" }),
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  sandbox.XMLHttpRequest = makeXHRClass(log);
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ proxyHosts: ["api.site.com"] }), sandbox);
  return { XHR: sandbox.XMLHttpRequest, log, signals };
}

const send = (xhr, url) => new Promise((r) => { xhr.onload = r; xhr.open("GET", url); xhr.send(); });
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

test("a request to another host on the same XHR is the platform's again", async () => {
  const { XHR, log } = boot();
  const xhr = new XHR();
  await send(xhr, "https://api.site.com/a");
  assert.equal(xhr.responseText, "proxied https://api.site.com/a");
  xhr.open("GET", "https://other.com/b");
  assert.equal(xhr.readyState, 1);
  assert.equal(xhr.status, 0);
  xhr.send();
  assert.equal(xhr.status, 204);
  assert.equal(xhr.responseText, "native");
  assert.equal(xhr.getResponseHeader("x"), "native-header");
  assert.equal(xhr.getAllResponseHeaders(), "x: native\r\n");
  xhr.abort();
  assert.deepEqual(log, ["send https://other.com/b", "abort https://other.com/b"]);
});

test("open() cancels a proxied request still in flight without firing its events", async () => {
  const { XHR, signals } = boot();
  const xhr = new XHR();
  const seen = [];
  xhr.onloadend = () => seen.push("loadend");
  xhr.onabort = () => seen.push("abort");
  xhr.open("GET", "https://api.site.com/old");
  xhr.send();
  await send(xhr, "https://api.site.com/new");
  assert.equal(xhr.responseText, "proxied https://api.site.com/new");
  await settle(40);
  assert.equal(signals[0].aborted, true);
  assert.deepEqual(seen, ["loadend"], "only the second request ends");
});

test("a member the page put on the object survives open()", async () => {
  const { XHR } = boot();
  const xhr = new XHR();
  await send(xhr, "https://api.site.com/a");
  const mine = () => "mine";
  xhr.abort = mine;
  xhr.open("GET", "https://other.com/b");
  assert.equal(xhr.abort, mine);
});
