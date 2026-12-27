import { test } from "node:test";
import assert from "node:assert/strict";
import { extension, track, mailboxKeys } from "./fixtures/relay-realms.js";

// A `background.scripts` list never gets the shim, so nothing there reads the storage
// relay's mailbox. The popup did get the shim and wrote every runtime.sendMessage into
// that mailbox: the background never heard it and the popup waited 30 s for undefined.
// Measured in WebKit: the native send reaches such a background from a popup, wakes it
// when it is suspended, and carries an answer that takes seconds. So use it.

const SCRIPTS = [
  ["MV2 scripts", { manifest_version: 2, background: { scripts: ["bg.js"], persistent: false } }],
  ["MV3 scripts", { manifest_version: 3, background: { scripts: ["bg.js"] } }],
];

for (const [name, manifest] of SCRIPTS) {
  test(`${name}: an extension page messages the background natively`, async () => {
    const { clk, stored, open } = extension({ manifest });
    const popup = open("/popup.html", { sendMessage: (m) => ({ value: { pong: m.type } }) });
    const p = track(clk, popup.chrome.runtime.sendMessage({ type: "ping" }));
    let viaCallback;
    popup.chrome.runtime.sendMessage({ type: "cb" }, (r) => { viaCallback = r; });
    await clk.advance(50);
    assert.deepEqual(p.value, { pong: "ping" });
    assert.deepEqual(viaCallback, { pong: "cb" });
    assert.deepEqual(mailboxKeys(stored), []);
  });
}

test("the shim's own messages stay out of a background that cannot hide them", async () => {
  const { clk, open } = extension({ manifest: SCRIPTS[1][1] });
  const popup = open("/popup.html"), options = open("/options.html");
  const seen = [];
  const listener = (m) => { if (m.__c2sClosePanel) seen.push(m); };
  listener.__c2sInternal = true;
  options.chrome.runtime.onMessage.addListener(listener);
  popup.chrome.runtime.sendMessage({ __c2sClosePanel: true }).catch(() => {});
  await clk.advance(50);
  assert.deepEqual(popup.natives, []);
  assert.equal(seen.length, 1, "another shimmed page still gets it");
});

test("storage.session does not wait for an owner that is not there", async () => {
  const { clk, open } = extension({ manifest: SCRIPTS[0][1] });
  const session = { get: (k, cb) => { const o = { a: 1 }; if (cb) { cb(o); return undefined; } return Promise.resolve(o); }, set() {}, remove() {}, clear() {} };
  const popup = open("/popup.html");
  const withSession = open("/options.html", { extra: { storage: { ...popup.chrome.storage, session } } });
  const got = track(clk, withSession.chrome.storage.session.get("a"));
  await clk.advance(50);
  assert.deepEqual(got.value, { a: 1 });
});

test("a background page, which runs the shim, keeps the relay", async () => {
  const { clk, open } = extension({ manifest: { manifest_version: 3, background: { page: "background.html" } } });
  const bg = open("/background.html"), popup = open("/popup.html");
  bg.chrome.runtime.onMessage.addListener((m, s, reply) => { reply({ pong: m.type }); });
  const p = track(clk, popup.chrome.runtime.sendMessage({ type: "ping" }));
  await clk.advance(300);
  assert.deepEqual(p.value, { pong: "ping" });
  assert.deepEqual(popup.natives, []);
});

test("the shim's own unanswered message never reaches such a background natively", async () => {
  const { clk, open } = extension({ manifest: { background: { scripts: ["bg.js"] } } });
  const popup = open("/popup.html"), page = open("/options.html");
  // Stands for the background: it has no shim, so its listener sees whatever is sent.
  const got = [];
  page.onMessage.fns.length = 0;
  page.onMessage.fns.push((m) => { got.push(m); });
  popup.chrome.runtime.sendMessage({ __c2sNav: { url: "x" } }).catch(() => {});
  await clk.advance(35_000);
  assert.deepEqual(got, []);
});
