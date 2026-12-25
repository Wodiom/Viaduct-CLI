import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The emulated offscreen document is an iframe of the background page, and Safari never
// delivers a runtime.connect to the page it came from, frames included. A port the
// offscreen document opened (Tampermonkey's offscreen.js does) disconnected within
// milliseconds and the background's onConnect never fired. In Chrome it connects.

function realm(href, extra) {
  const nativeConnects = [];
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    EventTarget, MessageEvent, MessageChannel, structuredClone, JSON,
    location: { href, protocol: "safari-web-extension:", origin: "safari-web-extension://TEST", pathname: new URL(href).pathname },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + String(p).replace(/^\//, ""),
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
        connect(info) {
          nativeConnects.push(info);
          const ev = () => ({ addListener() {}, removeListener() {} });
          return { name: info?.name, onMessage: ev(), onDisconnect: ev(), postMessage() {}, disconnect() {} };
        },
      },
    },
    ...extra,
  };
  const target = new EventTarget();
  sandbox.addEventListener = target.addEventListener.bind(target);
  sandbox.removeEventListener = target.removeEventListener.bind(target);
  sandbox.dispatchEvent = target.dispatchEvent.bind(target);
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { sandbox, nativeConnects };
}

async function bootPair() {
  const frames = [];
  const bg = realm("safari-web-extension://TEST/background.html", {
    navigator: { userAgent: "test" },
    document: {
      body: { appendChild(f) { f.parentNode = { removeChild() {} }; setTimeout(() => f._listeners.load?.(), 0); } },
      createElement() {
        const f = { style: {}, _listeners: {}, setAttribute() {}, addEventListener(t, fn) { f._listeners[t] = fn; } };
        frames.push(f);
        return f;
      },
    },
  });
  await bg.sandbox.chrome.offscreen.createDocument({ url: "offscreen.html" });
  const off = realm("safari-web-extension://TEST/offscreen.html", {
    navigator: { userAgent: "test", serviceWorker: new EventTarget() },
    parent: bg.sandbox,
  });
  // contentWindow is the frame's own `window`; inside a vm context that is the
  // global proxy, not the sandbox object passed in.
  frames[0].contentWindow = vm.runInContext("this", off.sandbox);
  return { bg, off };
}

// A reply takes a timer each way, set one after the other, so wait in steps: a single
// longer timer can fire before the second is even queued on a busy machine.
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1)); };

test("a port the offscreen document opens reaches the background's onConnect", async () => {
  const { bg, off } = await bootPair();
  let port = null;
  const got = [];
  bg.sandbox.chrome.runtime.onConnect.addListener((p) => {
    port = p;
    p.onMessage.addListener((m) => { got.push(m); p.postMessage({ echo: m.n }); });
  });

  const mine = off.sandbox.chrome.runtime.connect({ name: "from-offscreen" });
  const replies = [];
  mine.onMessage.addListener((m) => replies.push(m));
  mine.postMessage({ n: 1 });
  await tick();

  assert.ok(port, "the background listener must be handed the port");
  assert.equal(port.name, "from-offscreen");
  assert.equal(port.sender.url, "safari-web-extension://TEST/offscreen.html");
  assert.equal(port.sender.id, "test-ext");
  assert.deepEqual(got, [{ n: 1 }]);
  assert.deepEqual(replies, [{ echo: 1 }]);
  assert.equal(off.nativeConnects.length, 0, "a delivered port must not also go out natively");
});

test("either end's disconnect reaches the other", async () => {
  const { bg, off } = await bootPair();
  const gone = [];
  bg.sandbox.chrome.runtime.onConnect.addListener((p) => {
    p.onDisconnect.addListener(() => gone.push("background told"));
    if (p.name === "refused") p.disconnect();
  });
  off.sandbox.chrome.runtime.connect({ name: "a" }).disconnect();
  await tick();
  assert.deepEqual(gone, ["background told"]);

  off.sandbox.chrome.runtime.connect({ name: "refused" }).onDisconnect.addListener(() => gone.push("offscreen told"));
  await tick();
  assert.deepEqual(gone, ["background told", "offscreen told"]);
});

test("closing the offscreen document disconnects the ports it held", async () => {
  const { bg, off } = await bootPair();
  const gone = [];
  bg.sandbox.chrome.runtime.onConnect.addListener((p) => p.onDisconnect.addListener(() => gone.push(p.name)));
  off.sandbox.chrome.runtime.onConnect.addListener(() => {});
  off.sandbox.chrome.runtime.connect({ name: "theirs" });
  bg.sandbox.chrome.runtime.connect({ name: "ours" }).onDisconnect.addListener(() => gone.push("ours"));
  await bg.sandbox.chrome.offscreen.closeDocument();
  await tick();
  assert.deepEqual(gone.sort(), ["ours", "theirs"]);
});

test("with no listener in the background the port goes out natively", async () => {
  const { off } = await bootPair();
  off.sandbox.chrome.runtime.connect({ name: "popup-only" });
  assert.equal(off.nativeConnects.length, 1);
});

test("a frame that is not the offscreen document connects natively", async () => {
  const { bg } = await bootPair();
  let seen = false;
  bg.sandbox.chrome.runtime.onConnect.addListener(() => { seen = true; });
  const stray = realm("safari-web-extension://TEST/frame.html", { navigator: { userAgent: "test" }, parent: bg.sandbox });
  stray.sandbox.chrome.runtime.connect({ name: "x" });
  assert.ok(!seen);
  assert.equal(stray.nativeConnects.length, 1);
});
