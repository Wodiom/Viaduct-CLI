import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// abort() while the native host is working on a retried request did nothing: the
// promise stayed pending until the host answered, then resolved with its response, so a
// timeout built on AbortController never fired and stale results were applied.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function boot({ answer, cookieDelay = 0 }) {
  const hostCalls = [];
  const host = { answered: false };
  const sandbox = {
    console,
    setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams, DOMException, AbortController, atob, btoa,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    fetch: answer,
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
        sendNativeMessage: (_app, msg) => { hostCalls.push(msg); return wait(300).then(() => { host.answered = true; return { status: 200, bodyB64: btoa("late") }; }); },
      },
      cookies: { getAll: () => wait(cookieDelay).then(() => []) },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource({ proxyHosts: ["a.com"] }), sandbox);
  return { fetch: sandbox.fetch, hostCalls, host };
}

const blocked = () => Promise.reject(new TypeError("Load failed"));
const refused = () => Promise.resolve(new Response("no", { status: 401 }));

for (const [name, answer] of [["a blocked request", blocked], ["a refused request", refused]]) {
  test(`aborting the retry of ${name} rejects right away with AbortError`, async () => {
    const { fetch, hostCalls, host } = boot({ answer });
    const ctrl = new AbortController();
    const p = fetch("https://a.com/slow", { signal: ctrl.signal });
    await wait(15);
    assert.equal(hostCalls.length, 1);
    ctrl.abort();
    await assert.rejects(p, { name: "AbortError" });
    assert.equal(host.answered, false, "did not wait for the host");
  });
}

test("the signal of a Request counts, and its reason is the rejection", async () => {
  const { fetch } = boot({ answer: blocked });
  const ctrl = new AbortController();
  const p = fetch(new Request("https://a.com/slow", { signal: ctrl.signal }));
  await wait(15);
  const reason = new Error("took too long");
  ctrl.abort(reason);
  await assert.rejects(p, (e) => e === reason);
});

test("a request aborted before it reaches the host is not sent there", async () => {
  const { fetch, hostCalls } = boot({ answer: blocked, cookieDelay: 30 });
  const ctrl = new AbortController();
  const p = fetch("https://a.com/slow", { signal: ctrl.signal });
  await wait(10);
  ctrl.abort();
  await assert.rejects(p, { name: "AbortError" });
  await wait(40);
  assert.equal(hostCalls.length, 0);
});

test("a retry nobody aborts still delivers the host's answer", async () => {
  const { fetch } = boot({ answer: refused });
  assert.equal(await (await fetch("https://a.com/slow", { signal: new AbortController().signal })).text(), "late");
});
