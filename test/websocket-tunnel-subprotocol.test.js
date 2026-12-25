import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// new WebSocket(url, protocols) names the subprotocols the client speaks, and a server
// such as a GraphQL one closes a connection that offers none. The native tunnel dropped
// them, and ws.protocol stayed empty.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

class CloseEvent extends Event { constructor(type, init) { super(type); Object.assign(this, init); } }

// A platform socket whose handshake is refused, which sends a declared backend's
// connection through the tunnel.
class RefusedWS extends EventTarget {
  constructor() { super(); setTimeout(() => this.dispatchEvent(new CloseEvent("close", { code: 1006 })), 1); }
}

function boot() {
  const opened = [];
  const sandbox = {
    console, setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    URL, URLSearchParams, atob, btoa, Event, MessageEvent, CloseEvent, EventTarget, Blob, DOMException,
    location: { href: "safari-web-extension://TEST/panel.html", origin: "safari-web-extension://TEST", host: "TEST", protocol: "safari-web-extension:", pathname: "/panel.html", search: "" },
    navigator: { userAgent: "test" },
    WebSocket: RefusedWS,
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        sendNativeMessage(_app, m) {
          if (m.op === "wsopen") opened.push(m);
          return Promise.resolve(m.op === "wspoll" ? { open: true, protocol: (opened[0].protocols ?? [""]).at(-1), messages: [] } : { ok: true });
        },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ proxyHosts: ["a.com"] }), sandbox);
  return { WebSocket: sandbox.WebSocket, opened };
}

const open = (ws) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("never opened")), 1000);
  ws.onopen = () => { clearTimeout(t); resolve(ws.protocol); };
});

for (const url of ["ws://127.0.0.1:9/x", "wss://a.com/x"]) {
  test(`${url}: the offered subprotocols reach the host, and the picked one the socket`, async () => {
    const { WebSocket, opened } = boot();
    const ws = new WebSocket(url, ["graphql-ws", "graphql-transport-ws"]);
    assert.equal(await open(ws), "graphql-transport-ws");
    assert.deepEqual([...opened[0].protocols], ["graphql-ws", "graphql-transport-ws"]);
    ws.close();
  });
}

test("a single name works as a string, and none sends none", async () => {
  const one = boot();
  assert.equal(await open(new one.WebSocket("ws://localhost:9/", "chat")), "chat");
  const none = boot();
  assert.equal(await open(new none.WebSocket("ws://localhost:9/")), "");
  assert.equal("protocols" in none.opened[0], false);
});

test("an invalid or repeated name throws, as on a platform socket", () => {
  const { WebSocket, opened } = boot();
  for (const bad of ["a b", "x\r\nOrigin: y", ["a", "a"], ""]) assert.throws(() => new WebSocket("ws://localhost:9/", bad), { name: "SyntaxError" });
  assert.equal(opened.length, 0);
});
