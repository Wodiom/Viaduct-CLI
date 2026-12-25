import { test } from "node:test";
import assert from "node:assert/strict";
import { extension, track, mailboxKeys } from "./fixtures/relay-realms.js";

// A message larger than what storage.local still has room for never reached the mailbox,
// and the sender waited 30 s for a reply to a request nobody could see.

const big = "x".repeat(5000);

test("a message storage has no room for is sent natively", async () => {
  const { clk, open } = extension({ quota: 4000 });
  const bg = open("/background.html");
  const popup = open("/popup.html", { sendMessage: (m) => ({ value: { got: m.data.length } }) });
  bg.chrome.runtime.onMessage.addListener(() => {});
  const p = track(clk, popup.chrome.runtime.sendMessage({ data: big }));
  let viaCallback;
  popup.chrome.runtime.sendMessage({ data: big }, (r) => { viaCallback = r; });
  await clk.advance(500);
  assert.deepEqual(p.value, { got: 5000 });
  assert.deepEqual(viaCallback, { got: 5000 });
});

test("a reply storage has no room for ends the wait", async () => {
  const { clk, stored, open } = extension({ quota: 4000 });
  const bg = open("/background.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { reply(big); });
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "dump" }));
  await clk.advance(1000);
  assert.equal(p.state, "resolved");
  assert.equal(p.value, undefined);
  assert.deepEqual(mailboxKeys(stored), []);
});
