import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TEMPLATE_DIR } from "../dist/paths.js";
import { extension, track } from "./fixtures/relay-realms.js";

// A request can sit in the relay's mailbox before the background's bundle has run: the
// popup woke the background, whose module script is deferred. The relay held it only
// while there were no listeners at all, but the shim registers a few of its own first,
// so the request went to those, counted as delivered, and the bundle never saw it.

test("a request made while the background boots reaches the bundle's listener", async () => {
  const { clk, open } = extension();
  const popup = open("/popup.html");
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "getState" }));
  await clk.advance(500);
  const bg = open("/background.html");
  vm.runInContext(readFileSync(join(TEMPLATE_DIR, "identity-polyfill.js"), "utf8"), bg.sandbox);
  await clk.advance(50);
  let calls = 0;
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { calls++; reply({ got: m.type }); });
  await clk.advance(2000);
  assert.deepEqual(p.value, { got: "getState" });
  assert.equal(calls, 1);
});

test("a listener registered during a slow async init still gets it", async () => {
  const { clk, open } = extension();
  const popup = open("/popup.html");
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "getState" }));
  const bg = open("/background.html");
  await clk.advance(6000);
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { reply("ready"); });
  await clk.advance(1000);
  assert.equal(p.value, "ready");
});

test("the OAuth relay's ping is answered before the bundle registers", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), popup = open("/popup.html");
  vm.runInContext(readFileSync(join(TEMPLATE_DIR, "identity-polyfill.js"), "utf8"), bg.sandbox);
  const p = track(clk, popup.chrome.runtime.sendMessage({ __bridgePing: true }));
  await clk.advance(500);
  assert.deepEqual(p.value, { ok: true });
});
