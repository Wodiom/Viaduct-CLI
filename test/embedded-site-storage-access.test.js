import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { shimSource } from "../dist/runtime/shim.js";
import { embeddedSites } from "../dist/runtime/embedded-sites.js";
import { scanExtension } from "../dist/analyze/analyze.js";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;

// A content script on Google Slides frames the vendor's web app, which signs in through a
// window of its own and then polls its server for the session. Chrome sends the frame its
// cookies. Safari withholds them until the frame calls requestStorageAccess() from a
// click, so the frame waited forever (Poll Everywhere for Google Slides).

const EMBEDDER = "const url = 'https://app.vendor.com/#login';\nbody.innerHTML = `<iframe src='${url}'></iframe>`;\n";

function manifestOf(embedderMatches, frameGroup = {}) {
  return {
    manifest_version: 3, name: "A", version: "1.0",
    externally_connectable: { matches: ["*://*.vendor.com/*"] },
    content_scripts: [
      { matches: embedderMatches, js: ["embed.js"] },
      { matches: ["*://app.vendor.com/*"], js: ["frame.js"], all_frames: true, ...frameGroup },
    ],
  };
}

function withExtension(manifest, embedder, fn) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-embed-"));
  try {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(dir, "embed.js"), embedder);
    writeFileSync(join(dir, "frame.js"), "run();\n");
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sitesOf = (manifest, embedder = EMBEDDER) =>
  withExtension(manifest, embedder, (dir) => embeddedSites(dir, manifest).map(({ host, by }) => ({ host, by })));

test("a site a content script frames on another site is found", () => {
  assert.deepEqual(sitesOf(manifestOf(["https://docs.host.com/deck/*"])), [{ host: "app.vendor.com", by: ["docs.host.com"] }]);
});

test("the extension's homepage names its own site too", () => {
  const manifest = { ...manifestOf(["https://docs.host.com/deck/*"]), externally_connectable: undefined, homepage_url: "https://www.vendor.com" };
  assert.deepEqual(sitesOf(manifest), [{ host: "app.vendor.com", by: ["docs.host.com"] }]);
});

test("nothing is found where Safari would ask about somebody else's embed", () => {
  const deck = ["https://docs.host.com/deck/*"];
  assert.deepEqual(sitesOf({ ...manifestOf(deck), externally_connectable: undefined }), [], "a site that isn't the extension's own");
  assert.deepEqual(sitesOf(manifestOf(["<all_urls>"])), [], "a script on every page");
  assert.deepEqual(sitesOf(manifestOf(["*://*/*"])), [], "a script on every host");
  assert.deepEqual(sitesOf(manifestOf(["https://www.vendor.com/*"])), [], "a page of the same site");
  assert.deepEqual(sitesOf(manifestOf(deck), "fetch('https://app.vendor.com/api');\n"), [], "no iframe");
  assert.deepEqual(sitesOf(manifestOf(deck), EMBEDDER.replace("app.vendor.com", "app.vendor.com.other.net")), [], "another host");
  assert.deepEqual(sitesOf(manifestOf(deck, { all_frames: false })), [], "no content script in the frame");
});

test("a conversion hands the site to the shim", () => {
  withExtension(manifestOf(["https://docs.host.com/deck/*"]), EMBEDDER, (dir) => {
    const out = mkdtempSync(join(tmpdir(), "viaduct-embed-out-"));
    try {
      const run = spawnSync(process.execPath, [CLI, dir, "--temp-load", "-o", out], { encoding: "utf-8" });
      assert.equal(run.status, 0, run.stderr);
      const shim = readFileSync(join(out, "staged_extension", "safari-compat-shim.js"), "utf-8");
      assert.ok(shim.includes('"embeds":[{"host":"app.vendor.com","by":["docs.host.com"]}]'));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

test("the analyzer says the embedded site needs the user's permission", () => {
  const manifest = manifestOf(["https://docs.host.com/deck/*"]);
  const hits = withExtension(manifest, EMBEDDER, (dir) => scanExtension(dir, manifest, "macos")).filter((i) => /iframe/.test(i.message));
  assert.equal(hits.length, 1);
  assert.match(hits[0].message, /app\.vendor\.com in an iframe on docs\.host\.com/);
  assert.equal(hits[0].file, "embed.js");
  assert.equal(hits[0].severity, "info");
});

/** Runs the shim in a content script and returns what a click there does. */
function frame({ host = "app.vendor.com", embedder = "https://docs.host.com", top = {}, answers = [], runs = 1 } = {}) {
  const listeners = new Set();
  let asked = 0;
  const timers = new Set();
  const noop = () => {};
  const event = { addListener: noop, removeListener: noop, hasListener: () => false };
  const area = { get: () => Promise.resolve({}), set: () => Promise.resolve(), remove: () => Promise.resolve() };
  const chrome = {
    runtime: { id: "x", getURL: (p) => "safari-web-extension://abc/" + p, getManifest: () => ({ manifest_version: 3 }), sendMessage: () => Promise.resolve(), onMessage: event, onConnect: event },
    storage: { local: area, sync: area, session: area, onChanged: event },
  };
  const el = () => ({ style: {}, setAttribute: noop, getAttribute: () => null, appendChild: noop, addEventListener: noop, querySelectorAll: () => [] });
  const sandbox = {
    chrome, browser: chrome, console: { log: noop, warn: noop, debug: noop, error: noop, info: noop }, URL, URLSearchParams, fetch: () => Promise.resolve({}),
    location: { href: `https://${host}/`, protocol: "https:", hostname: host, host, origin: `https://${host}`, pathname: "/", search: "", ancestorOrigins: embedder ? [embedder] : [] },
    history: { pushState: noop, replaceState: noop }, navigator: { userAgent: "Safari" },
    addEventListener: (type, fn) => { if (type === "click") listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === "click") listeners.delete(fn); },
    setTimeout: (f, ms) => { const h = setTimeout(f, ms); timers.add(h); return h; }, clearTimeout,
    setInterval: (f, ms) => { const h = setInterval(f, ms); timers.add(h); return h; }, clearInterval,
    MutationObserver: class { observe() {} disconnect() {} },
  };
  sandbox.document = {
    documentElement: el(), head: el(), body: el(), createElement: el, addEventListener: noop, removeEventListener: noop, querySelector: () => null, querySelectorAll: () => [],
    requestStorageAccess: () => { const ok = answers[asked++] ?? true; return ok ? Promise.resolve() : Promise.reject(new Error("NotAllowedError")); },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  sandbox.top = top === "self" ? sandbox : top;
  vm.createContext(sandbox);
  const src = shimSource({ embeddedSites: [{ host: "app.vendor.com", by: ["docs.host.com"], script: "embed.js" }] });
  for (let i = 0; i < runs; i++) vm.runInContext(src, sandbox, { filename: "safari-compat-shim.js" });
  const click = async (isTrusted = true) => {
    for (const fn of [...listeners]) fn({ type: "click", isTrusted, composedPath: () => [], target: null, preventDefault: noop });
    await new Promise((r) => setImmediate(r));
    return asked;
  };
  return { click, dispose: () => { for (const h of timers) { clearTimeout(h); clearInterval(h); } } };
}

test("a click in the extension's own frame asks for the site's cookies, once granted no more", async () => {
  const f = frame({ answers: [false, true] });
  try {
    assert.equal(await f.click(false), 0, "a scripted click is no user gesture");
    assert.equal(await f.click(), 1);
    assert.equal(await f.click(), 2, "refused before the login, so the next click asks again");
    assert.equal(await f.click(), 2, "granted");
  } finally { f.dispose(); }
});

test("two content-script groups in one frame ask once", async () => {
  const f = frame({ runs: 2 });
  try { assert.equal(await f.click(), 1); } finally { f.dispose(); }
});

test("no other page or frame asks", async () => {
  for (const [why, opts] of [
    ["the site in its own tab", { top: "self", embedder: null }],
    ["the site framed by a page the extension doesn't embed it on", { embedder: "https://blog.example.net" }],
    ["another site framed on the same page", { host: "player.example.net" }],
    ["a sandboxed embedder", { embedder: "null" }],
  ]) {
    const f = frame(opts);
    try { assert.equal(await f.click(), 0, why); } finally { f.dispose(); }
  }
});
