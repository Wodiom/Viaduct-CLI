import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { wirePageWorldMainInjection } from "../dist/runtime/shim.js";

// A page script a content script injects with <script src=getURL(X)> was also declared as
// a world:"MAIN" content script, for pages whose CSP refuses the element. So it ran at
// document_start on every page, and again wherever the element was allowed. It has to run
// once per injection either way, as the injected element.

const ORIGIN = "safari-web-extension://ABC";

/** One document with an extension world and a page world over it. */
function browse(files, { allowed, mainWorld = true }) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-once-"));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    const manifest = {
      manifest_version: 3, name: "T",
      web_accessible_resources: [{ resources: ["p/*"], matches: ["<all_urls>"] }],
      content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"], run_at: "document_start" }],
    };
    wirePageWorldMainInjection(dir, manifest);

    class Node_ extends EventTarget {
      constructor(parent) { super(); this.parent = parent; }
      // Enough of the DOM's event path for an event sent to an element to pass the document.
      dispatchEvent(e) {
        if (!(this.parent && this.isConnected && e.bubbles)) return super.dispatchEvent(e);
        Object.defineProperty(e, "target", { value: this, configurable: true });
        for (const fn of this.parent.captured) fn(e);
        return !e.defaultPrevented;
      }
    }
    const document = new Node_();
    document.captured = [];
    const add = document.addEventListener.bind(document);
    document.addEventListener = (type, fn, capture) => { document.captured.push((e) => { if (e.type === type) fn(e); }); add(type, fn, capture); };
    class CustomEvent_ extends Event { constructor(t, i) { super(t, i); this.detail = i.detail; } }

    const page = vm.createContext({ document, runs: [] });
    page.window = page;
    const world = (extra) => vm.createContext({ document, URL, Event, CustomEvent: CustomEvent_, location: { href: "https://site.test/" }, ...extra });
    const isolated = world({ log: [], chrome: { runtime: { getURL: (p) => `${ORIGIN}/${p}` } } });
    vm.runInContext("function HTMLScriptElement(){}", isolated);
    isolated.HTMLScriptElement.prototype.setAttribute = function (k, v) { if (k === "src") this.url = v; };
    Object.defineProperty(isolated.HTMLScriptElement.prototype, "src", { configurable: true, enumerable: true, get() { return this.url; }, set(v) { this.url = v; } });

    const pending = [];
    isolated.inject = (setUp, { detach = false } = {}) => {
      const el = new Node_(document);
      Object.assign(el, { nodeName: "SCRIPT", dataset: {} });
      // The extension world sees the element through its own prototype.
      const proto = isolated.HTMLScriptElement.prototype;
      Object.defineProperty(el, "src", { get: () => el.url, set: (v) => Object.getOwnPropertyDescriptor(proto, "src").set.call(el, v) });
      el.setAttribute = (...a) => proto.setAttribute.apply(el, a);
      el.isConnected = !detach;
      setUp(el);
      for (const type of ["load", "error"]) el.addEventListener(type, () => isolated.log.push(type));
      pending.push(el);
    };
    const run = (rel, ctx) => vm.runInContext(readFileSync(join(dir, rel), "utf-8"), ctx, { filename: rel });
    for (const cs of manifest.content_scripts) {
      if (cs.world === "MAIN" ? mainWorld : true) for (const f of cs.js) run(f, cs.world === "MAIN" ? page : isolated);
    }
    for (const el of pending) {
      if (allowed) {
        Object.defineProperty(document, "currentScript", { configurable: true, value: el });
        run(new URL(el.url).pathname.slice(1), page);
        delete document.currentScript;
      }
      el.dispatchEvent(new Event(allowed ? "load" : "error"));
    }
    return { runs: [...page.runs], events: [...isolated.log], page };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FILES = {
  "p/in.js": '"use strict";runs.push(document.currentScript?document.currentScript.dataset.cfg:"no element");// end',
  "cs.js": 'inject(s=>{s.dataset.cfg="yes";s.src=chrome.runtime.getURL("p/in.js")});',
};

for (const allowed of [true, false]) {
  test(`runs once, as the element, where the page ${allowed ? "allows" : "refuses"} it`, () => {
    const { runs, events } = browse(FILES, { allowed });
    assert.deepEqual(runs, ["yes"]);
    assert.deepEqual(events, ["load"], "the extension sees its script load");
  });

  test(`runs again for a second injection where the page ${allowed ? "allows" : "refuses"} it`, () => {
    const { runs } = browse({ ...FILES, "cs.js": FILES["cs.js"] + FILES["cs.js"] }, { allowed });
    assert.deepEqual(runs, ["yes", "yes"]);
  });

  test(`doesn't run until it is injected (page ${allowed ? "allows" : "refuses"} it)`, () => {
    const { runs } = browse({ ...FILES, "cs.js": `if (0) ${FILES["cs.js"]}` }, { allowed });
    assert.deepEqual(runs, []);
  });
}

test("an element removed right after insertion, set through setAttribute, still gets its code run", () => {
  const { runs } = browse({ ...FILES, "cs.js": 'inject(s=>s.setAttribute("src",chrome.runtime.getURL("p/in.js")),{detach:true});' }, { allowed: false });
  assert.deepEqual(runs, ["no element"]);
});

test("where Safari ignores world:MAIN the failure is reported as before", () => {
  const { runs, events } = browse(FILES, { allowed: false, mainWorld: false });
  assert.deepEqual(runs, []);
  assert.deepEqual(events, ["error"]);
});

test("top-level names reach the page's other scripts, as from a <script>", () => {
  const { runs } = browse({
    "p/lib.js": "const Lib = { n: 1 }; function helper() { return 2 }",
    "p/in.js": "runs.push(Lib.n + helper());",
    "cs.js": 'for(const f of ["lib","in"]) inject(s=>{s.src=chrome.runtime.getURL("p/"+f+".js")});// s.src=chrome.runtime.getURL("p/lib.js") s.src=chrome.runtime.getURL("p/in.js")',
  }, { allowed: false });
  assert.deepEqual(runs, [3]);
});
