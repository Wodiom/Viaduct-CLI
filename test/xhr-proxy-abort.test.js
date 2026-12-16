import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// A proxied XHR (a declared backend host, answered through fetch) is never sent
// natively, so the native abort() had nothing to cancel: no abort event, readyState
// stayed 1, and the fetch result still arrived later as a load. A search box that
// aborts the previous request on each keystroke then applied the stale response.

function makeXHRClass() {
  function FakeXHR() { this.readyState = 0; this.responseType = ""; this.timeout = 0; }
  FakeXHR.prototype.open = function () { this.readyState = 1; };
  FakeXHR.prototype.setRequestHeader = function () {};
  FakeXHR.prototype.getResponseHeader = function () { return null; };
  FakeXHR.prototype.getAllResponseHeaders = function () { return ""; };
  FakeXHR.prototype.send = function () { throw new Error("the proxied request must not reach the native send"); };
  // An opened, never-sent XHR: abort() changes nothing and fires nothing.
  FakeXHR.prototype.abort = function () {};
  FakeXHR.prototype.addEventListener = function (type, fn) { ((this._ls ||= {})[type] ||= []).push(fn); };
  FakeXHR.prototype.dispatchEvent = function (ev) {
    const run = (fn) => { try { fn.call(this, ev); } catch (e) { /* reported, not rethrown */ } };
    if (typeof this["on" + ev.type] === "function") run(this["on" + ev.type]);
    for (const fn of ((this._ls || {})[ev.type] || []).slice()) run(fn);
    return true;
  };
  return FakeXHR;
}

function boot() {
  const signals = [];
  const nativeCalls = [];
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
    Response, Headers, URL, Event, Promise, JSON, Object, Array, Error, Number, String,
    location: { href: "safari-web-extension://TEST/popup.html", origin: "safari-web-extension://TEST", host: "TEST", protocol: "safari-web-extension:", pathname: "/popup.html" },
    navigator: { userAgent: "test" },
    // A slow backend that honors the request's signal, like the platform fetch.
    fetch: (_url, init) => new Promise((resolve, reject) => {
      const signal = init && init.signal;
      signals.push(signal);
      const t = setTimeout(() => resolve(new Response("stale", { status: 200 })), 40);
      if (signal) signal.addEventListener("abort", () => { clearTimeout(t); reject(new DOMException("aborted", "AbortError")); });
    }),
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {}, hasListener() { return false; } },
        sendNativeMessage(_app, msg) { nativeCalls.push(msg); return Promise.resolve({ status: 200, bodyB64: "" }); },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  sandbox.XMLHttpRequest = makeXHRClass();
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ proxyHosts: ["example.com"] }), sandbox);
  return { sandbox, signals, nativeCalls };
}

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

test("abort() on an in-flight proxied XHR fires abort and drops the late response", async () => {
  const { sandbox, signals, nativeCalls } = boot();
  const seen = [];
  const xhr = new sandbox.XMLHttpRequest();
  xhr.open("GET", "https://example.com/search?q=a", true);
  xhr.onreadystatechange = () => seen.push("readystatechange:" + xhr.readyState);
  xhr.onabort = () => seen.push("abort");
  xhr.onload = () => seen.push("load");
  xhr.onerror = () => seen.push("error");
  xhr.onloadend = () => seen.push("loadend");
  xhr.send();
  xhr.abort();
  await settle(100);

  assert.deepEqual(seen, ["readystatechange:4", "abort", "loadend"]);
  assert.equal(xhr.readyState, 0, "an aborted request ends UNSENT");
  assert.equal(xhr.status, 0);
  assert.equal(xhr.responseText, "");
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true, "the fetch behind it is cancelled");
  assert.equal(nativeCalls.length, 0, "a cancelled request is not retried through the native host");
});

test("abort() after the load only resets the request, as on a real XHR", async () => {
  const { sandbox } = boot();
  const seen = [];
  const xhr = new sandbox.XMLHttpRequest();
  xhr.open("GET", "https://example.com/search?q=b", true);
  xhr.onabort = () => seen.push("abort");
  xhr.onloadend = () => seen.push("loadend");
  xhr.send();
  await settle(100);
  assert.equal(xhr.readyState, 4);
  assert.equal(xhr.responseText, "stale");
  xhr.abort();
  assert.deepEqual(seen, ["loadend"], "no abort event once the request is done");
  assert.equal(xhr.readyState, 0);
  assert.equal(xhr.status, 0);
});
