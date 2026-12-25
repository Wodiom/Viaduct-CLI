import { test } from "node:test";
import assert from "node:assert/strict";
import { extension, track } from "./fixtures/relay-realms.js";

// sendMessage(id, message) to another extension went into the storage relay like any
// other message, so the extension's own listeners received what was meant for (say) a
// companion extension it was probing for. Only the extension's own id may be relayed.

const OWN = "abcdefghijklmnopabcdefghijklmnop", OTHER = "ponmlkjihgfedcbaponmlkjihgfedcba";

test("a message to another extension is not delivered at home", async () => {
  const { clk, open } = extension({ chromeId: OWN });
  const bg = open("/background.html");
  const popup = open("/popup.html", { sendMessage: () => ({ error: "Extension not found" }) });
  const got = [];
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { got.push(m.type); reply(m.type); });
  const foreign = track(clk, popup.chrome.runtime.sendMessage(OTHER, { type: "probe" }));
  const own = [OWN, popup.chrome.runtime.id, "", null].map((id, i) => track(clk, popup.chrome.runtime.sendMessage(id, { type: "own" + i })));
  await clk.advance(500);
  assert.equal(foreign.state, "rejected");
  assert.deepEqual(popup.natives.map((a) => a[0]), [OTHER]);
  assert.deepEqual(own.map((p) => p.value), ["own0", "own1", "own2", "own3"]);
  assert.deepEqual(got.sort(), ["own0", "own1", "own2", "own3"]);
});

test("without a known id of its own, a Chrome id may be the extension's and is relayed", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { reply("home"); });
  const p = track(clk, popup.chrome.runtime.sendMessage(OWN, { type: "x" }));
  await clk.advance(500);
  assert.equal(p.value, "home");
});
