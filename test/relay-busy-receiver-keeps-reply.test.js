import { test } from "node:test";
import assert from "node:assert/strict";
import { extension, track, mailboxKeys } from "./fixtures/relay-realms.js";

// Chrome holds a message until every page that has it is through with it, however long a
// listener keeps the page's thread. The storage relay gave up after a short silence, and
// a page busy in its listener is silent: the reply it wrote a second later was lost, and
// the sender got undefined or "Receiving end does not exist".

const busyFor = (realm, ms, after) => (m, s, reply) => { realm.block(ms); return after(reply); };
const sync = (reply) => { reply("done"); };
const ignore = () => {};

for (const ms of [900, 5000]) {
  test(`the background waits for a page busy for ${ms} ms`, async () => {
    const { clk, open } = extension();
    const bg = open("/background.html"), page = open("/offscreen.html");
    page.chrome.runtime.onMessage.addListener(busyFor(page, ms, sync));
    const p = track(clk, bg.chrome.runtime.sendMessage({ type: "parse" }));
    await clk.advance(ms + 1000);
    assert.equal(p.value, "done", p.error);
  });

  test(`a page busy for ${ms} ms before it returns true still answers`, async () => {
    const { clk, open } = extension();
    const bg = open("/background.html"), page = open("/offscreen.html");
    page.chrome.runtime.onMessage.addListener(busyFor(page, ms, (reply) => { page.timers.setTimeout(() => reply("done"), 50); return true; }));
    const p = track(clk, bg.chrome.runtime.sendMessage({ type: "parse" }));
    await clk.advance(ms + 2000);
    assert.equal(p.value, "done", p.error);
  });

  test(`a page busy for ${ms} ms answers a message the background ignored`, async () => {
    const { clk, stored, open } = extension();
    const bg = open("/background.html"), page = open("/options.html"), popup = open("/popup.html");
    bg.chrome.runtime.onMessage.addListener(ignore);
    page.chrome.runtime.onMessage.addListener(busyFor(page, ms, sync));
    const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
    await clk.advance(ms + 1000);
    assert.equal(p.value, "done", p.error);
    assert.deepEqual(mailboxKeys(stored), []);
  });

  // It shares no list of open pages with the rest of the extension.
  test(`so does one framed in a website, busy for ${ms} ms`, async () => {
    const { clk, open } = extension();
    const bg = open("/background.html"), frame = open("/sidebar.html", { framed: true }), popup = open("/popup.html");
    bg.chrome.runtime.onMessage.addListener(ignore);
    frame.chrome.runtime.onMessage.addListener(busyFor(frame, ms, sync));
    const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
    await clk.advance(ms + 1000);
    assert.equal(p.value, "done", p.error);
  });
}

test("a page no storage event reaches is waited for until it reads the message", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), page = open("/options.html"), popup = open("/popup.html");
  await clk.advance(5000);
  bg.chrome.runtime.onMessage.addListener(ignore);
  const events = [];
  page.chrome.runtime.onMessage.addListener((m, s, reply) => { reply("late"); });
  // Safari has been seen delivering these about ten seconds late.
  page.onChanged.fns.splice(0).forEach((fn) => page.onChanged.fns.push((...a) => events.push(() => fn(...a))));
  page.onMessage.fns.length = 0; // and native messages not at all
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(4500);
  assert.equal(p.state, "waiting");
  events.forEach((run) => run());
  await clk.advance(1000);
  assert.equal(p.value, "late");
});

test("a page that closes without answering is not waited for", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), page = open("/options.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener(ignore);
  page.chrome.runtime.onMessage.addListener(busyFor(page, 60_000, () => {}));
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(1000);
  assert.equal(p.state, "waiting");
  page.close();
  await clk.advance(2500);
  assert.equal(p.state, "resolved");
});

test("a page without a listener is waited for only while it opens", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), page = open("/options.html");
  await clk.advance(11_000);
  const p = track(clk, bg.chrome.runtime.sendMessage({ type: "progress" }));
  await clk.advance(2000);
  assert.equal(p.state, "rejected");
  // It is counted again once it listens.
  page.chrome.runtime.onMessage.addListener(busyFor(page, 3000, sync));
  const q = track(clk, bg.chrome.runtime.sendMessage({ type: "progress" }));
  await clk.advance(4000);
  assert.equal(q.value, "done", q.error);
});

test("two pages working on one message don't hide each other", async () => {
  const { clk, open } = extension();
  const bg = open("/background.html"), a = open("/a.html"), b = open("/b.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener(ignore);
  a.chrome.runtime.onMessage.addListener((m, s, reply) => { a.timers.setTimeout(() => reply("a"), 45_000); return true; });
  b.chrome.runtime.onMessage.addListener(() => new Promise((r) => b.timers.setTimeout(r, 2000)));
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "get" }));
  await clk.advance(50_000);
  assert.equal(p.value, "a", p.error);
});
