import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// WebSocket.send() takes a Blob as well as text and buffers. The native tunnel sent a
// Blob as an empty frame. Its bytes can only be read asynchronously, so the frames sent
// after it, and the close, have to wait for it.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };
class CloseEvent extends Event { constructor(type, init) { super(type); Object.assign(this, init); } }

async function openSocket() {
  const ops = [];
  const sandbox = {
    console, setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    URL, URLSearchParams, atob, btoa, Event, MessageEvent, CloseEvent, EventTarget, Blob, DOMException,
    location: { href: "safari-web-extension://TEST/panel.html", origin: "safari-web-extension://TEST", host: "TEST", protocol: "safari-web-extension:", pathname: "/panel.html", search: "" },
    navigator: { userAgent: "test" },
    WebSocket: class extends EventTarget {},
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        sendNativeMessage(_app, m) {
          if (m.op === "wssend") ops.push(m.kind === "text" ? m.text : [...Buffer.from(m.b64, "base64")]);
          if (m.op === "wsclose") ops.push("close");
          return Promise.resolve(m.op === "wspoll" ? { open: true, messages: [] } : { ok: true });
        },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  const ws = new sandbox.WebSocket("ws://127.0.0.1:9/x");
  await new Promise((r) => { ws.onopen = r; });
  return { ws, ops };
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test("a Blob's bytes are sent, and later frames and the close wait for it", async () => {
  const { ws, ops } = await openSocket();
  ws.send("before");
  ws.send(new Blob([new Uint8Array([0, 255])]));
  ws.send("between");
  ws.send(new Blob([new Uint8Array([7])]));
  const buf = new Uint8Array([1, 2]);
  ws.send(buf);
  buf.fill(9);
  ws.close();
  assert.equal(ws.readyState, 3);
  await tick();
  assert.deepEqual(ops, ["before", [0, 255], "between", [7], [1, 2], "close"]);
});

test("a Blob that can't be read is dropped, not sent empty, and holds nothing up", async () => {
  const { ws, ops } = await openSocket();
  const bad = new Blob(["x"]);
  bad.arrayBuffer = () => Promise.reject(new Error("gone"));
  ws.send(bad);
  ws.send("after");
  await tick();
  ws.send("later");
  assert.deepEqual(ops, ["after", "later"]);
  ws.close();
});

test("buffers of any realm go out as bytes, anything else as text", async () => {
  const { ws, ops } = await openSocket();
  ws.send(new Uint8Array([5, 6]).buffer);
  ws.send(new DataView(new Uint8Array([1, 2, 3]).buffer, 1, 1));
  ws.send(42);
  assert.deepEqual(ops, [[5, 6], [2], "42"]);
  ws.close();
});
