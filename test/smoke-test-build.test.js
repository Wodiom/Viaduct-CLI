import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import {
  wireSmokeTest,
  smokeEntries,
  testBundleId,
  SMOKE_PROBE_FILENAME,
  SMOKE_AGENT_FILENAME,
  SMOKE_ADDED_BACKGROUND_FILENAME,
} from "../dist/build/smoke.js";

// A --test build marks each of the extension's content_scripts entries so a page
// can tell which ran, puts a probe carrying the shim on every page, and makes sure
// there is a background the harness can reach.

const SHIM = "safari-compat-shim.js";
const POLY = "browser-polyfill.min.js";

function withStage(fn) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-smoke-build-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function mv3() {
  return {
    manifest_version: 3,
    background: { service_worker: "bg.js" },
    content_scripts: [
      { matches: ["<all_urls>"], js: [POLY, SHIM, "a.js"] },
      { matches: ["https://example.com/*"], css: ["only.css"] },
      { matches: ["<all_urls>"], js: ["page.js"], world: "MAIN" },
    ],
  };
}

test("each js entry gets a marker and the probe entry rides on every page with the shim", () => {
  withStage((dir) => {
    const m = mv3();
    const w = wireSmokeTest(dir, m, { shimFile: SHIM, polyfillFile: POLY, token: "t" });
    assert.deepEqual(w, { marked: 2, background: "shim" });
    assert.deepEqual(m.content_scripts[0].js, [POLY, SHIM, "__viaduct-smoke-0-2.js", "a.js", "__viaduct-smoke-0.js"]);
    assert.deepEqual(m.content_scripts[1].js, undefined);
    assert.deepEqual(m.content_scripts[2].js, ["page.js", "__viaduct-smoke-2.js"]);
    assert.deepEqual(m.content_scripts[3], { matches: ["<all_urls>"], js: [POLY, SHIM, SMOKE_PROBE_FILENAME], run_at: "document_start", all_frames: false });
    // Read back the way the harness does: the extension's own files, by entry index.
    assert.deepEqual(smokeEntries(m).map((e) => [e.index, e.js, e.world]), [[0, ["a.js"], "ISOLATED"], [2, ["page.js"], "MAIN"]]);
  });
});

test("markers record their entry once in the isolated world, and on <html> from the page world", () => {
  withStage((dir) => {
    wireSmokeTest(dir, mv3(), { shimFile: SHIM, token: "t" });
    const iso = vm.createContext({});
    for (let i = 0; i < 2; i++) vm.runInContext(readFileSync(join(dir, "__viaduct-smoke-0.js"), "utf-8"), iso);
    vm.runInContext(readFileSync(join(dir, SMOKE_PROBE_FILENAME), "utf-8"), iso);
    assert.deepEqual([...vm.runInContext("globalThis.__viaductSmokeRan", iso)], ["0", "probe"]);

    // At document_start <html> may not exist yet; the marker waits for it.
    const attrs = {};
    const html = { getAttribute: (k) => attrs[k] ?? null, setAttribute: (k, v) => { attrs[k] = v; } };
    let later;
    const document = { documentElement: null, addEventListener: (type, fn) => { if (type === "readystatechange") later = fn; } };
    const page = vm.createContext({ document });
    vm.runInContext(readFileSync(join(dir, "__viaduct-smoke-2.js"), "utf-8"), page);
    assert.equal(attrs["data-viaduct-smoke"], undefined);
    document.documentElement = html;
    later();
    attrs["data-viaduct-smoke"] = "7 " + attrs["data-viaduct-smoke"];
    vm.runInContext(readFileSync(join(dir, "__viaduct-smoke-2.js"), "utf-8"), page);
    assert.equal(attrs["data-viaduct-smoke"], "7 2");
  });
});

// Safari hands a content script's uncaught error to the isolated world as a bare
// "Script error.", so the file that threw is named by the marker in front of it.
test("an uncaught error is blamed on the file that was running, but not the rerun guard's throw", () => {
  withStage((dir) => {
    const m = { manifest_version: 3, content_scripts: [{ matches: ["<all_urls>"], js: [SHIM, "a.js", "./b.js"] }] };
    wireSmokeTest(dir, m, { shimFile: SHIM, token: "t" });
    assert.deepEqual(m.content_scripts[0].js, [SHIM, "__viaduct-smoke-0-1.js", "a.js", "__viaduct-smoke-0-2.js", "./b.js", "__viaduct-smoke-0.js"]);
    let onError;
    const document = {};
    const ctx = vm.createContext({ document, addEventListener: (type, fn) => { if (type === "error") onError = fn; } });
    const runFile = (f) => vm.runInContext(readFileSync(join(dir, f), "utf-8"), ctx);
    runFile("__viaduct-smoke-0-1.js");
    onError(); // a.js threw
    runFile("__viaduct-smoke-0-2.js");
    runFile("__viaduct-smoke-0.js");
    onError(); // something after the entry finished: nobody to blame
    // A repeat evaluation in the same task: the guard has marked b.js as run and is
    // about to throw on purpose.
    document.__c2sRanContentScripts = { "b.js": 1 };
    runFile("__viaduct-smoke-0-2.js");
    onError();
    assert.deepEqual([...vm.runInContext("globalThis.__viaductSmokeThrew", ctx)], ["0:a.js"]);
    assert.deepEqual(smokeEntries(m)[0].js, ["a.js", "./b.js"]);
  });
});

// Without "storage" Safari refuses the ring buffer's writes, and a broken extension
// would come back with no errors recorded.
test("the test build asks for storage so the ring buffer can persist", () => {
  withStage((dir) => {
    const m = mv3();
    m.permissions = ["tabs"];
    wireSmokeTest(dir, m, { shimFile: SHIM, token: "t" });
    assert.deepEqual(m.permissions, ["tabs", "storage"]);
    const none = mv3();
    wireSmokeTest(dir, none, { shimFile: SHIM, token: "t" });
    assert.deepEqual(none.permissions, ["storage"]);
  });
});

test("an MV3 extension without a background gets one through the usual worker conversion", () => {
  withStage((dir) => {
    const m = { manifest_version: 3, content_scripts: [{ matches: ["<all_urls>"], js: ["a.js"] }] };
    assert.equal(wireSmokeTest(dir, m, { shimFile: SHIM, token: "t" }).background, "added");
    assert.deepEqual(m.background, { service_worker: SMOKE_ADDED_BACKGROUND_FILENAME });
  });
});

// A background.scripts list never loads the shim, so the test build puts the ring
// buffer and the RPC bridge in front of it as a standalone agent. It has to answer
// the harness's ping exactly like the shim's copy does.
test("a background.scripts list gets a standalone agent that answers the RPC bridge", () => {
  withStage((dir) => {
    const m = { manifest_version: 2, background: { scripts: ["bg.js"], persistent: false } };
    assert.equal(wireSmokeTest(dir, m, { shimFile: SHIM, token: "secret" }).background, "agent");
    assert.deepEqual(m.background.scripts, [SMOKE_AGENT_FILENAME, "bg.js"]);

    const listeners = { connect: [], message: [] };
    const win = {};
    const api = {
      runtime: { onConnect: { addListener: (f) => listeners.connect.push(f) }, onMessage: { addListener: (f) => listeners.message.push(f) } },
      storage: { local: { get: () => Promise.resolve({}), set: () => Promise.resolve() } },
      extension: { getBackgroundPage: () => win },
    };
    Object.assign(win, {
      browser: api,
      location: { protocol: "safari-web-extension:", pathname: "/_generated_background_page.html", href: "safari-web-extension://x/_generated_background_page.html" },
      addEventListener() {},
      console: { log() {}, error() {}, warn() {} },
      setTimeout,
      Promise,
      JSON,
    });
    win.window = win;
    win.self = win;
    win.globalThis = win;
    const ctx = vm.createContext(win);
    vm.runInContext(readFileSync(join(dir, SMOKE_AGENT_FILENAME), "utf-8"), ctx);
    assert.equal(listeners.connect.length, 1);

    return new Promise((resolve, reject) => {
      let onMsg;
      const port = {
        name: "__viaduct-rpc",
        onMessage: { addListener: (f) => { onMsg = f; } },
        postMessage: (m) => {
          try {
            assert.equal(m.__viaduct_rpc_reply.id, "r1");
            assert.equal(m.__viaduct_rpc_reply.res.ok, true);
            assert.equal(m.__viaduct_rpc_reply.res.ctx, "background");
            resolve();
          } catch (e) { reject(e); }
        },
      };
      listeners.connect[0](port);
      onMsg({ __viaduct_rpc: { token: "wrong", id: "r0", target: "background", op: "ping" } });
      onMsg({ __viaduct_rpc: { token: "secret", id: "r1", target: "background", op: "ping" } });
    });
  });
});

test("an extension's own background.page is left alone (the shim is injected into it)", () => {
  withStage((dir) => {
    writeFileSync(join(dir, "bg.html"), "<script src=bg.js></script>");
    const m = { manifest_version: 2, background: { page: "bg.html" } };
    assert.equal(wireSmokeTest(dir, m, { shimFile: SHIM, token: "t" }).background, "shim");
    assert.deepEqual(m.background, { page: "bg.html" });
  });
});

test("test builds default to a bundle id under com.viaduct.test.", () => {
  assert.equal(testBundleId("DarkReader"), "com.viaduct.test.DarkReader");
  assert.match(testBundleId("Dark Reader"), /^com\.viaduct\.test\.DarkReader[0-9a-f]{8}$/);
});
