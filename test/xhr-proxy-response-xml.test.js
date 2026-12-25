import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// A proxied XHR answers from members the shim defines on it, and responseXML wasn't one
// of them, so a feed or SOAP client reading it got the never-sent native request's null.

// Stands in for the browser's parser: a document that remembers its text, with a
// <parsererror> in it when the text isn't an element.
class DOMParser {
  parseFromString(text, mime) {
    return { text, mime, getElementsByTagName: (n) => (n === "parsererror" && !/^<(\w+)>.*<\/\1>$/.test(text) ? [{}] : []) };
  }
}

function load(body, contentType, responseType = "") {
  function FakeXHR() { this.responseType = ""; this.timeout = 0; }
  Object.defineProperty(FakeXHR.prototype, "responseXML", { configurable: true, get: () => null });
  FakeXHR.prototype.open = () => {};
  FakeXHR.prototype.setRequestHeader = () => {};
  FakeXHR.prototype.getResponseHeader = () => null;
  FakeXHR.prototype.getAllResponseHeaders = () => "";
  FakeXHR.prototype.abort = () => {};
  FakeXHR.prototype.send = () => {};
  FakeXHR.prototype.dispatchEvent = function (ev) { if (typeof this["on" + ev.type] === "function") this["on" + ev.type](ev); return true; };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, Response, Headers, URL, Event, DOMParser,
    location: { href: "safari-web-extension://TEST/popup.html", origin: "safari-web-extension://TEST", host: "TEST", protocol: "safari-web-extension:", pathname: "/popup.html" },
    navigator: { userAgent: "test" },
    fetch: () => Promise.resolve(new Response(new TextEncoder().encode(body), { headers: contentType ? { "content-type": contentType } : {} })),
    XMLHttpRequest: FakeXHR,
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {}, hasListener() { return false; } },
        sendNativeMessage: () => Promise.resolve({}),
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ proxyHosts: ["a.com"] }), sandbox);
  return new Promise((resolve) => {
    const xhr = new sandbox.XMLHttpRequest();
    xhr.onload = () => resolve(xhr);
    xhr.open("GET", "https://a.com/feed");
    xhr.responseType = responseType;
    xhr.send();
    if (responseType === "") assert.equal(xhr.responseXML, null, "nothing before the response");
  });
}

test("an XML reply is parsed, once", async () => {
  for (const type of ["text/xml", "application/rss+xml; charset=utf-8", null]) {
    const xhr = await load("<a>hi</a>", type);
    assert.equal(xhr.responseXML.text, "<a>hi</a>", String(type));
    assert.equal(xhr.responseXML, xhr.responseXML);
  }
});

test("a reply that isn't XML, or is broken XML, has no document", async () => {
  assert.equal((await load("<a>hi</a>", "text/html")).responseXML, null);
  assert.equal((await load("<a>hi</a>", "application/vnd.openxmlformats-officedocument")).responseXML, null);
  assert.equal((await load("<a>hi", "text/xml")).responseXML, null);
});

test("with a responseType it follows the response, or throws like the platform", async () => {
  const doc = await load("<a>hi</a>", "text/xml", "document");
  assert.equal(doc.responseXML, doc.response);
  const json = await load("{}", "application/json", "json");
  assert.throws(() => json.responseXML, /only available/);
});
