import { test } from "node:test";
import assert from "node:assert/strict";
import { extension, track, mailboxKeys } from "./fixtures/relay-realms.js";

// Chrome settles runtime.sendMessage as soon as every listener has returned without
// answering, and rejects it when nobody listens. The storage relay had no way to say
// "heard it, no answer", so a popup sending {type:"log"} and a background broadcasting
// progress with no popup open both waited out the 30 s deadline.

const NO_RECEIVER = /Receiving end does not exist/;

test("a message the background ignores resolves undefined at once", async () => {
  const { clk, stored, open } = extension();
  const bg = open("/background.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener(() => {});
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "log" }));
  let calls = 0;
  popup.chrome.runtime.sendMessage({ type: "log" }, () => { calls++; });
  await clk.advance(1000);
  assert.equal(p.state, "resolved");
  assert.equal(p.value, undefined);
  assert.ok(p.ms < 500, `took ${p.ms} ms`);
  assert.equal(calls, 1);
  assert.deepEqual(mailboxKeys(stored), []);
});

test("a broadcast nobody receives rejects, and is not delivered to a page opened later", async () => {
  const { clk, stored, open } = extension();
  const bg = open("/background.html");
  const p = track(clk, bg.chrome.runtime.sendMessage({ progress: 1 }));
  const errors = [];
  bg.chrome.runtime.sendMessage({ progress: 2 }, () => { errors.push(bg.chrome.runtime.lastError && bg.chrome.runtime.lastError.message); });
  await clk.advance(2000);
  assert.equal(p.state, "rejected");
  assert.match(p.error, NO_RECEIVER);
  assert.equal(errors.length, 1);
  assert.match(errors[0], NO_RECEIVER);
  const popup = open("/popup.html"), got = [];
  popup.chrome.runtime.onMessage.addListener((m) => { got.push(m); });
  await clk.advance(5000);
  assert.deepEqual(got, []);
  assert.deepEqual(mailboxKeys(stored), []);
});

test("an extension with no background gets the same answer from its pages", async () => {
  const { clk, open } = extension({ manifest: { manifest_version: 3 } });
  const popup = open("/popup.html");
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "x" }));
  await clk.advance(2000);
  assert.match(p.error, NO_RECEIVER);
});

test("a broadcast reaches an open page and carries its answer", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), popup = open("/popup.html");
  popup.chrome.runtime.onMessage.addListener((m, s, reply) => { popup.timers.setTimeout(() => reply({ seen: m.n }), 5000); return true; });
  const p = track(clk, bg.chrome.runtime.sendMessage({ n: 1 }));
  await clk.advance(6000);
  assert.deepEqual(p.value, { seen: 1 });
});

test("another page's silence does not beat the background's slow answer", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), options = open("/options.html"), popup = open("/popup.html");
  options.chrome.runtime.onMessage.addListener(() => {});
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { bg.timers.setTimeout(() => reply("late"), 5000); return true; });
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(6000);
  assert.equal(p.value, "late");
});

test("the background's silence does not beat another page's slow answer", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), panel = open("/panel.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener(() => {});
  panel.chrome.runtime.onMessage.addListener((m, s, reply) => { panel.timers.setTimeout(() => reply("panel"), 5000); return true; });
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(6000);
  assert.equal(p.value, "panel");
});

test("a background claiming every message does not overwrite another page's answer", async () => {
  const { clk, stored, open } = extension();
  const panel = open("/panel.html"), bg = open("/background.html"), popup = open("/popup.html");
  panel.chrome.runtime.onMessage.addListener((m, s, reply) => { reply("panel"); });
  bg.chrome.runtime.onMessage.addListener(() => true);
  popup.chrome.storage.onChanged.removeListener = () => {};
  popup.onChanged.fns.length = 0; // no storage events for the sender: it only polls
  popup.onChanged.addListener = () => {};
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(1000);
  assert.equal(p.value, "panel");
  assert.ok(stored);
});

test("a background still asleep is waited for", async () => {
  const { clk, open } = extension();
  const popup = open("/popup.html");
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(6000);
  assert.equal(p.state, "waiting");
  const bg = open("/background.html");
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { reply("awake"); });
  await clk.advance(1000);
  assert.equal(p.value, "awake");
});

test("a background that listens for nothing rejects, once it has booted", async () => {
  const { clk, open } = extension();
  open("/background.html");
  const popup = open("/popup.html");
  const booting = track(clk, popup.chrome.runtime.sendMessage({ type: "early" }));
  await clk.advance(12_000);
  assert.match(booting.error, NO_RECEIVER);
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(2000);
  assert.match(p.error, NO_RECEIVER);
});

// Chrome closes the channel once every listener has returned without true or a promise,
// so a bundle that works there never relies on a sendResponse made after that.
test("a sendResponse made later without returning true is not waited for", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { bg.timers.setTimeout(() => reply("late"), 900); });
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(2000);
  assert.equal(p.state, "resolved");
  assert.equal(p.value, undefined);
  assert.ok(p.ms < 500, `took ${p.ms} ms`);
});
