import { test } from "node:test";
import assert from "node:assert/strict";
import { extension, track } from "./fixtures/relay-realms.js";

// Bundles register `async` listeners that return early for messages meant for another
// listener. Chrome ignores that undefined and waits for whoever returned true; the relay
// took the promise resolving to undefined for the reply, and the real one came too late.

test("an async listener that ignores the message does not answer it", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener(async (m) => { if (m.type !== "other") return; });
  bg.chrome.runtime.onMessage.addListener((m, s, send) => { bg.timers.setTimeout(() => send({ answer: 42 }), 300); return true; });
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(1500);
  assert.deepEqual(p.value, { answer: 42 });
});

test("nor one that rejects, nor one in another page", async () => {
  const { clk, open } = extension();
  const options = open("/options.html"), bg = open("/background.html"), popup = open("/popup.html");
  options.chrome.runtime.onMessage.addListener(async () => {});
  bg.chrome.runtime.onMessage.addListener(async () => { throw new Error("not mine"); });
  bg.chrome.runtime.onMessage.addListener(() => new Promise((r) => bg.timers.setTimeout(() => r("mine"), 300)));
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(1500);
  assert.equal(p.value, "mine");
});

test("when every promise ends without a value the sender gets undefined promptly", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener(() => new Promise((r) => bg.timers.setTimeout(r, 700)));
  bg.chrome.runtime.onMessage.addListener(async () => {});
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "save" }));
  await clk.advance(600);
  assert.equal(p.state, "waiting");
  await clk.advance(1000);
  assert.equal(p.state, "resolved");
  assert.equal(p.value, undefined);
});
