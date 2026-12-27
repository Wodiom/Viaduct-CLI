import { test } from "node:test";
import assert from "node:assert/strict";
import { extension, plain } from "./fixtures/relay-realms.js";

// WebKit answers a native message with whatever the first listener promise resolves to,
// undefined included (measured). So an `async` listener that returns early for messages
// meant for another listener answered a content script before the listener that had
// returned true could: the page got undefined where Chrome delivers the reply.

// What WebKit does with one message: every listener in turn, microtasks running between
// them, and the first sendResponse call or settled promise is the reply.
async function deliver(realm, msg, wait = 50) {
  const out = { state: "waiting" };
  const settle = (state, v) => { if (out.state === "waiting") Object.assign(out, { state, value: plain(v) }); };
  let handled = false;
  for (const fn of [...realm.onMessage.fns]) {
    let ret;
    try { ret = fn(plain(msg), { url: "https://a.test/", tab: { id: 1 } }, (v) => settle("replied", v)); } catch (e) {}
    if (ret === true) handled = true;
    else if (ret && typeof ret.then === "function") { handled = true; ret.then((v) => settle("replied", v), (e) => settle("rejected", e && e.message)); }
    for (let i = 0; i < 5; i++) await null;
  }
  if (!handled) settle("replied", undefined);
  await new Promise((r) => setTimeout(r, wait));
  return out;
}
const bgPage = () => extension().open("/background.html");
const add = (bg, ...fns) => fns.forEach((f) => bg.chrome.runtime.onMessage.addListener(f));

test("an async listener without an answer leaves the reply to the one that has it", async () => {
  const bg = bgPage();
  add(bg, async () => {}, (m, s, send) => { setTimeout(() => send({ answer: 42 }), 20); return true; });
  assert.deepEqual(await deliver(bg, { type: "get" }), { state: "replied", value: { answer: 42 } });
  assert.deepEqual(await deliver(bg, { type: "get" }), { state: "replied", value: { answer: 42 } }, "and for the next message");
});

test("the order of the listeners does not matter, and a rejection is no answer either", async () => {
  const bg = bgPage();
  add(bg, () => new Promise((r) => setTimeout(() => r("value"), 20)), async () => {}, async () => { throw new Error("not mine"); });
  assert.deepEqual(await deliver(bg, {}), { state: "replied", value: "value" });
});

test("listeners that all end without a value still settle the message", async () => {
  const one = bgPage();
  add(one, async () => {});
  assert.deepEqual(await deliver(one, {}, 0), { state: "replied", value: undefined });
  const two = bgPage();
  add(two, async () => {}, () => new Promise((r) => setTimeout(r, 10)), () => {});
  assert.deepEqual(await deliver(two, {}), { state: "replied", value: undefined });
  const failing = bgPage();
  add(failing, async () => { throw new Error("boom"); });
  assert.deepEqual(await deliver(failing, {}), { state: "rejected", value: "boom" });
});

test("a removed listener is not waited for", async () => {
  const bg = bgPage(), gone = () => true;
  add(bg, async () => {}, gone);
  bg.chrome.runtime.onMessage.removeListener(gone);
  assert.deepEqual(await deliver(bg, {}), { state: "replied", value: undefined });
});

test("a listener that replaced another starts with a clean slate", async () => {
  const bg = bgPage(), old = async () => {};
  add(bg, old);
  assert.deepEqual(await deliver(bg, {}), { state: "replied", value: undefined });
  bg.chrome.runtime.onMessage.removeListener(old);
  add(bg, async () => {});
  assert.deepEqual(await deliver(bg, {}), { state: "replied", value: undefined });
  // One that claimed the last message does not hold this one open.
  const claims = bgPage(), always = () => true;
  add(claims, always);
  await deliver(claims, {}, 0);
  claims.chrome.runtime.onMessage.removeListener(always);
  add(claims, async () => {});
  assert.deepEqual(await deliver(claims, {}), { state: "replied", value: undefined });
});
