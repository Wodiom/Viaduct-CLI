import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The native-host retry travels as JSON, so a request body that isn't text has to be
// carried as base64. It used to be dropped (an ArrayBuffer, Blob or FormData arrived as
// null, and the caller got a 200 for an empty upload) or mangled (a binary Request was
// decoded as UTF-8). A body that can't be read twice must not be retried at all.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

function boot({ answer = () => Promise.reject(new TypeError("Load failed")) } = {}) {
  const hostCalls = [];
  const sandbox = {
    console,
    setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams, Blob, FormData, TextDecoder, TextEncoder, atob, btoa,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    fetch(input, init) {
      // The platform reads the body while the call runs.
      if (input instanceof Request) input.arrayBuffer().catch(() => {});
      return answer(input, init);
    },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
        sendNativeMessage(_app, msg) { hostCalls.push(JSON.parse(JSON.stringify(msg))); return Promise.resolve({ status: 200, bodyB64: "" }); },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ proxyHosts: ["a.com"] }), sandbox);
  return { fetch: sandbox.fetch, hostCalls };
}

const URL_ = "https://a.com/upload";
const BYTES = [0, 255, 1, 128, 254];
const decoded = (msg) => [...Buffer.from(msg.bodyB64, "base64")];

test("ArrayBuffer, typed array, DataView and Blob bodies reach the host byte for byte", async () => {
  const padded = new Uint8Array([9, ...BYTES, 9]);
  const bodies = [
    new Uint8Array(BYTES).buffer,
    padded.subarray(1, 6),
    new DataView(padded.buffer, 1, 5),
    new Blob([new Uint8Array(BYTES)], { type: "image/png" }),
  ];
  for (const body of bodies) {
    const { fetch, hostCalls } = boot();
    await fetch(URL_, { method: "POST", body });
    assert.equal(hostCalls.length, 1);
    assert.equal(hostCalls[0].body, null);
    assert.deepEqual(decoded(hostCalls[0]), BYTES, body.constructor.name);
    assert.equal(hostCalls[0].headers["content-type"], body instanceof Blob ? "image/png" : "application/octet-stream");
  }
});

test("a large body survives the encoding", async () => {
  const { fetch, hostCalls } = boot();
  const big = new Uint8Array(100_001).map((_, i) => i % 251);
  await fetch(URL_, { method: "POST", body: big });
  assert.ok(Buffer.from(hostCalls[0].bodyB64, "base64").equals(Buffer.from(big)));
});

test("the bytes sent are the ones the caller passed, not what the buffer holds later", async () => {
  const { fetch, hostCalls } = boot();
  const buf = new Uint8Array(BYTES);
  const done = fetch(URL_, { method: "POST", body: buf });
  buf.fill(7);
  await done;
  assert.deepEqual(decoded(hostCalls[0]), BYTES);
});

test("FormData goes out as multipart with the boundary the body uses", async () => {
  const { fetch, hostCalls } = boot();
  const form = new FormData();
  form.append("name", "value");
  form.append("file", new Blob([new Uint8Array(BYTES)]), "f.bin");
  await fetch(URL_, { method: "POST", body: form });
  const parsed = await new Response(Buffer.from(hostCalls[0].bodyB64, "base64"), { headers: { "content-type": hostCalls[0].headers["content-type"] } }).formData();
  assert.equal(parsed.get("name"), "value");
  assert.deepEqual([...new Uint8Array(await parsed.get("file").arrayBuffer())], BYTES);
});

test("a Request keeps its bytes, and its text stays text", async () => {
  const { fetch, hostCalls } = boot();
  await fetch(new Request(URL_, { method: "POST", body: new Uint8Array(BYTES) }));
  await fetch(new Request(URL_, { method: "POST", body: "héllo" }));
  assert.deepEqual(decoded(hostCalls[0]), BYTES);
  assert.equal(hostCalls[1].body, "héllo");
  assert.equal("bodyB64" in hostCalls[1], false);
});

test("string and URLSearchParams bodies stay plain text on the wire", async () => {
  const { fetch, hostCalls } = boot();
  await fetch(URL_, { method: "POST", body: "a=1" });
  await fetch(URL_, { method: "POST", body: new URLSearchParams({ b: "2" }) });
  await fetch(URL_);
  assert.deepEqual(hostCalls.map((m) => [m.body, "bodyB64" in m]), [["a=1", false], ["b=2", false], [null, false]]);
});

test("a stream body is not retried: the original failure or answer surfaces", async () => {
  const stream = () => new Blob(["x"]).stream();
  const failed = boot();
  await assert.rejects(failed.fetch(URL_, { method: "POST", body: stream(), duplex: "half" }), /Load failed/);
  assert.equal(failed.hostCalls.length, 0);
  const refused = boot({ answer: () => Promise.resolve(new Response("no", { status: 401 })) });
  assert.equal((await refused.fetch(URL_, { method: "POST", body: stream(), duplex: "half" })).status, 401);
  assert.equal(refused.hostCalls.length, 0);
});
