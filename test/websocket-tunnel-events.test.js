import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The sockets the shim emulates (a loopback ws:// tunnel, and the failover wrapper
// around a declared wss:// backend) called the on* handlers before dispatching the
// event, so event.target was null there: `ws.onopen = (e) => e.target.send(...)`, a
// common way to write it, threw, and the error was swallowed.

// A socket left open by a failed assertion polls forever; don't let it hold the runner.
const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

const CloseEvent = globalThis.CloseEvent ?? class CloseEvent extends Event {
  constructor(type, init = {}) { super(type, init); this.code = init.code ?? 0; this.reason = init.reason ?? ""; this.wasClean = !!init.wasClean; }
};

// Platform socket whose handshake always succeeds. Its url and readyState live on the
// prototype as getters, like the real ones.
class NativeWS extends EventTarget {
  #url; #state = 0;
  constructor(url) { super(); this.#url = String(url); setTimeout(() => { this.#state = 1; this.dispatchEvent(new Event("open")); }, 1); }
  get url() { return this.#url; }
  get readyState() { return this.#state; }
  get protocol() { return ""; }
  get onopen() { return null; }
  send(d) { NativeWS.sent.push(d); }
  close() {}
}

function boot() {
  const sent = NativeWS.sent = [], inbox = [];
  const sandbox = {
    console, setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    URL, URLSearchParams, atob, btoa, Event, MessageEvent, CloseEvent, EventTarget, Blob, TextDecoder, TextEncoder,
    location: { href: "safari-web-extension://TEST/panel.html", origin: "safari-web-extension://TEST", host: "TEST", protocol: "safari-web-extension:", pathname: "/panel.html", search: "" },
    navigator: { userAgent: "test" },
    WebSocket: NativeWS,
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        sendNativeMessage(_app, m) {
          if (m.op === "wssend") sent.push(m.text);
          return Promise.resolve(m.op === "wspoll" ? { open: true, messages: inbox.splice(0) } : { ok: true });
        },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ proxyHosts: ["a.com"] }), sandbox);
  return { WebSocket: sandbox.WebSocket, sent, inbox };
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

for (const url of ["ws://127.0.0.1:9/x", "wss://a.com/x"]) {
  test(`${url}: a handler gets the socket as event.target, and it is a WebSocket`, async () => {
    const { WebSocket, sent } = boot();
    const ws = new WebSocket(url);
    const seen = [];
    ws.addEventListener("open", () => seen.push("first"));
    ws.onopen = (e) => { seen.push("handler", e.target === ws); e.target.send("x"); };
    ws.addEventListener("open", () => seen.push("last"));
    assert.ok(ws instanceof WebSocket);
    assert.equal(ws.readyState, 0);
    assert.equal(ws.url, url);
    await tick();
    assert.deepEqual(seen, ["first", "handler", true, "last"]);
    assert.equal(ws.readyState, 1);
    assert.deepEqual(sent, ["x"]);
    ws.close();
  });
}

test("a handler can be replaced and removed", async () => {
  const { WebSocket, inbox } = boot();
  const ws = new WebSocket("ws://localhost:9/x");
  const got = [];
  assert.equal(ws.onmessage, null);
  ws.onmessage = () => got.push("old");
  const fn = (e) => got.push(e.data);
  ws.onmessage = fn;
  assert.equal(ws.onmessage, fn);
  inbox.push({ kind: "text", text: "1" });
  await tick();
  ws.onmessage = null;
  inbox.push({ kind: "text", text: "2" });
  await tick(120);
  assert.deepEqual(got, ["1"]);
  assert.equal(inbox.length, 0);
  ws.close();
});
