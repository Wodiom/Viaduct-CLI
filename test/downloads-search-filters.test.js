import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The downloads emulation only looked at id, url, state and filename, so a search by
// text or pattern returned every download, and erase(), which takes the same query,
// erased them all.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

async function boot() {
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams, TextEncoder, atob, btoa,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
        sendNativeMessage: (_app, m) => Promise.resolve({ ok: true, path: "/d/" + m.filename }),
      },
    },
    fetch: () => Promise.reject(new TypeError("Load failed")),
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  const { downloads } = sandbox.chrome;
  await downloads.download({ url: "data:text/plain,hi", filename: "Report-May.pdf" });
  await downloads.download({ url: "data:text/csv,longer", filename: "report-june.csv" });
  await downloads.download({ url: "data:text/plain,x", filename: "photo.png" });
  return downloads;
}

const names = async (downloads, q) => Array.from(await downloads.search(q), (it) => it.filename.slice(3));

test("search honors query terms, patterns, sizes and times", async () => {
  const d = await boot();
  assert.deepEqual(await names(d, { query: ["report"] }), ["Report-May.pdf", "report-june.csv"]);
  assert.deepEqual(await names(d, { query: ["report", "-may"] }), ["report-june.csv"]);
  assert.deepEqual(await names(d, { query: ["text/csv"] }), ["report-june.csv"], "the url counts too");
  assert.deepEqual(await names(d, { filenameRegex: "\\.(png|csv)$" }), ["report-june.csv", "photo.png"]);
  assert.deepEqual(await names(d, { urlRegex: "^data:text/plain" }), ["Report-May.pdf", "photo.png"]);
  assert.deepEqual(await names(d, { totalBytesGreater: 2 }), ["report-june.csv"]);
  assert.deepEqual(await names(d, { mime: "text/csv" }), ["report-june.csv"]);
  assert.equal((await names(d, { startedAfter: new Date(Date.now() - 60_000).toISOString() })).length, 3);
  assert.deepEqual(await names(d, { startedBefore: String(Date.now() - 60_000) }), []);
  assert.equal((await names(d, {})).length, 3);
});

test("a pattern that doesn't parse matches nothing", async () => {
  const d = await boot();
  assert.deepEqual(await names(d, { filenameRegex: "(" }), []);
});

test("erase only takes the downloads its query names", async () => {
  const d = await boot();
  assert.equal((await d.erase({ query: ["june"] })).length, 1);
  assert.deepEqual(await names(d, {}), ["Report-May.pdf", "photo.png"]);
});
