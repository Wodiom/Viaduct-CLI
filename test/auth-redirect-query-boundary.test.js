import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TEMPLATE_DIR } from "../dist/paths.js";

// launchWebAuthFlow waits for the caller's own redirect_uri. When that URI already
// carries a query (`https://<id>.chromiumapp.org/cb?provider=x`), the provider appends
// its parameters with "&", not "?". The capture accepted only end, "/", "?" or "#"
// after the target, so the redirect was never recognized and an interactive sign-in
// hung until its 120s timeout.
const polyfill = readFileSync(join(TEMPLATE_DIR, "identity-polyfill.js"), "utf8");

function background() {
  const nav = { onBeforeNavigate: [], onCommitted: [], onCompleted: [], onErrorOccurred: [] };
  const ev = (bucket) => ({
    addListener: (f) => nav[bucket].push(f),
    removeListener: (f) => { const i = nav[bucket].indexOf(f); if (i >= 0) nav[bucket].splice(i, 1); },
  });
  const timers = new Set();
  const bg = {
    console: { log() {}, warn() {}, error() {} },
    URL, Promise, Number, Object, Array, JSON, String, Error, Date, Math,
    setTimeout: (f, m) => { const h = setTimeout(f, m); timers.add(h); return h; },
    clearTimeout: (h) => { timers.delete(h); clearTimeout(h); },
    setInterval: (f, m) => { const h = setInterval(f, m); timers.add(h); return h; },
    clearInterval: (h) => { timers.delete(h); clearInterval(h); },
    location: { href: "safari-web-extension://ABC/background.html", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: {
        id: "com.viaduct.Test.Extension",
        getURL: (p) => "safari-web-extension://ABC/" + String(p ?? "").replace(/^\//, ""),
        onMessage: { addListener() {} },
        onMessageExternal: { addListener() {}, removeListener() {}, hasListener: () => false },
        lastError: undefined,
      },
      tabs: {
        create(opts, cb) { cb({ id: 99 }); },
        get(id, cb) { cb({ id, url: undefined }); },
        remove(id, cb) { if (cb) cb(); },
        onRemoved: { addListener() {}, removeListener() {} },
        onUpdated: { addListener() {}, removeListener() {} },
      },
      webNavigation: {
        onBeforeNavigate: ev("onBeforeNavigate"),
        onCommitted: ev("onCommitted"),
        onCompleted: ev("onCompleted"),
        onErrorOccurred: ev("onErrorOccurred"),
      },
    },
  };
  bg.self = bg; bg.globalThis = bg;
  vm.createContext(bg);
  vm.runInContext(polyfill, bg, { filename: "identity-polyfill.js" });
  const fire = (bucket, detail) => { for (const f of nav[bucket].slice()) f(detail); };
  const stop = () => { for (const h of timers) { clearTimeout(h); clearInterval(h); } };
  return { bg, fire, stop };
}

const authUrl = (redirect) =>
  "https://provider.example/authorize?client_id=x&redirect_uri=" + encodeURIComponent(redirect);

/** Resolves with the flow's result, or "pending" if it is still waiting after a beat. */
function settle(p) {
  return Promise.race([p, new Promise((r) => setTimeout(() => r("pending"), 50))]);
}

test("a redirect_uri with its own query completes on the provider's &code=", async () => {
  const { bg, fire, stop } = background();
  try {
    const p = bg.chrome.identity.launchWebAuthFlow({ url: authUrl("https://fcoe.chromiumapp.org/cb?provider=x"), interactive: true });
    const back = "https://fcoe.chromiumapp.org/cb?provider=x&code=1";
    fire("onCommitted", { tabId: 99, frameId: 0, url: back });
    assert.equal(await settle(p), back);
  } finally {
    stop();
  }
});

test("without a query of its own, a longer path still isn't taken for the redirect", async () => {
  const { bg, fire, stop } = background();
  try {
    const p = bg.chrome.identity.launchWebAuthFlow({ url: authUrl("https://fcoe.chromiumapp.org/cb"), interactive: true });
    p.catch(() => {});
    fire("onCommitted", { tabId: 99, frameId: 0, url: "https://fcoe.chromiumapp.org/cb&x=1" });
    assert.equal(await settle(p), "pending");
  } finally {
    stop();
  }
});
