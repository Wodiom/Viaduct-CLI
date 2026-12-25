import { test } from "node:test";
import assert from "node:assert/strict";
import { extension, plain } from "./fixtures/relay-realms.js";

// An extension page open in a tab is a sender with a `tab`, in Chrome and in WebKit's
// native delivery (measured). The relay built its sender from location alone, so a
// background answering `tabs.update(sender.tab.id, …)` threw on every message.

async function senderFrom(path, opts) {
  const { clk, open } = extension();
  const bg = open("/background.html"), page = open(path, opts);
  let sender;
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { sender = plain(s); reply(1); });
  await clk.advance(50);
  page.chrome.runtime.sendMessage({ type: "x" });
  await clk.advance(500);
  return sender;
}

test("a message from a page in a tab says which tab", async () => {
  const tab = { id: 41, index: 2, windowId: 7, url: "safari-web-extension://E3AEF829-D4B2-4F9F-8CCA-AA2D0F1CD13A/options.html" };
  const s = await senderFrom("/options.html", { tab });
  assert.deepEqual(s.tab, tab);
  assert.equal(s.frameId, 0);
});

test("a popup's message has no tab", async () => {
  const front = { id: 3, windowId: 7, url: "https://a.test/" };
  const s = await senderFrom("/popup.html", { tab: front });
  assert.ok(s && !("tab" in s));
});
