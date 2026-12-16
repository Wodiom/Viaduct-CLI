import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// An async XHR to a declared backend host is answered through fetch, and the shim plays
// the result back as XHR events. It used to call xhr.on<type> itself and then also
// dispatch the event, and WebKit's dispatchEvent runs the on<type> handler too: onload,
// onloadend and onreadystatechange all ran twice per request (measured in a WKWebView),
// so a handler that appends a result or resolves a queue did it twice.

function makeXHRClass() {
  function FakeXHR() { this.readyState = 0; this.responseType = ""; this.timeout = 0; }
  FakeXHR.prototype.open = function () { this.readyState = 1; };
  FakeXHR.prototype.setRequestHeader = function () {};
  FakeXHR.prototype.getResponseHeader = function () { return null; };
  FakeXHR.prototype.getAllResponseHeaders = function () { return ""; };
  FakeXHR.prototype.send = function () { throw new Error("the proxied request must not reach the native send"); };
  FakeXHR.prototype.abort = function () {};
  // WebKit: dispatchEvent runs the on<type> handler, then the addEventListener ones.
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
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
    Response, Headers, URL, Event, Promise, JSON, Object, Array, Error, Number, String,
    location: { href: "safari-web-extension://TEST/popup.html", origin: "safari-web-extension://TEST", host: "TEST", protocol: "safari-web-extension:", pathname: "/popup.html" },
    navigator: { userAgent: "test" },
    fetch: () => Promise.resolve(new Response("{\"ok\":true}", { status: 200, headers: { "content-type": "application/json" } })),
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {}, hasListener() { return false; } },
        // Proxying is only enabled where the native host is reachable.
        sendNativeMessage() { return Promise.resolve({ error: "unused" }); },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  sandbox.XMLHttpRequest = makeXHRClass();
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ proxyHosts: ["example.com"] }), sandbox);
  return sandbox;
}

test("a proxied XHR runs each on* handler once per event", async () => {
  const sandbox = boot();
  const counts = { onload: 0, onloadend: 0, done: 0, listenerLoad: 0 };
  await new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error("XHR never settled")), 2000);
    const xhr = new sandbox.XMLHttpRequest();
    xhr.open("GET", "https://example.com/api/data", true);
    xhr.onreadystatechange = () => { if (xhr.readyState === 4) counts.done++; };
    xhr.onload = () => { counts.onload++; };
    xhr.addEventListener("load", () => { counts.listenerLoad++; });
    xhr.onloadend = () => {
      counts.onloadend++;
      // Let a second dispatch of the same events land before counting.
      setTimeout(() => { clearTimeout(guard); resolve(); }, 20);
    };
    xhr.send();
  });
  assert.deepEqual(counts, { onload: 1, onloadend: 1, done: 1, listenerLoad: 1 });
});
