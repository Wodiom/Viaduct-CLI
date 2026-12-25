import { test } from "node:test";
import assert from "node:assert/strict";
import { popup, sleep, ASLEEP } from "./fixtures/connect-realm.js";

// When the background has to be woken for a port, the shim waits 60 ms to see whether the
// new port survives before handing it over. Nothing listened on it meanwhile, and WebKit
// drops a port message nobody listens for, so a background that greets in onConnect
// (`port.postMessage(state)`) was never heard and the popup stayed blank.

test("what the background says first reaches the popup, in order and once", async (t) => {
  const { chrome, ports, dispose } = popup((n, port) => { if (n === 1) throw new Error(ASLEEP); return port; });
  t.after(dispose);
  const got = [];
  const port = chrome.runtime.connect({ name: "state" });
  port.onMessage.addListener((m) => got.push(m.i));
  port.postMessage({ q: 1 });
  await sleep(5);
  const live = ports[ports.length - 1];
  live.say({ i: 0 });
  live.say({ i: 1 });
  await sleep(100);
  live.say({ i: 2 });
  assert.deepEqual(got, [0, 1, 2]);
  assert.deepEqual(live.sent, [{ q: 1 }]);
});

test("a port the caller closes while it is still being confirmed is closed for real", async (t) => {
  const { chrome, ports, dispose } = popup((n, port) => { if (n === 1) throw new Error(ASLEEP); return port; });
  t.after(dispose);
  const port = chrome.runtime.connect({ name: "state" });
  port.disconnect();
  await sleep(300);
  assert.equal(ports.filter((p, i) => i > 0 && p.open).length, 0);
});
