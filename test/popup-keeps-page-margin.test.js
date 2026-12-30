import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { injectPopupSizing, shimSource } from "../dist/runtime/shim.js";

// Regression: ShortcutKey2URL's popup sets no margin and counts on the browser's default
// 8px around the body. The sizing style forced margin:0 on every popup, against
// Tampermonkey's `body{margin:auto}`, so its top row sat on the popover's rounded edge.
// A page keeps the margin Chrome would give it; only `auto` is neutralized.
//
// Rendered in the system WebKit: which rule wins and where the boxes land is the point.

// Loads each page into a WKWebView of its size and prints what `measure` returns there.
const RENDER = `
ObjC.import("AppKit"); ObjC.import("WebKit");
function run(argv) {
  $.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
  var cases = JSON.parse($.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null).js);
  return JSON.stringify(cases.map(function (c) {
    var view = $.WKWebView.alloc.initWithFrame($.NSMakeRect(0, 0, c.width, 600));
    view.loadHTMLStringBaseURL(c.html, $.NSURL.URLWithString("https://extension.test/popup.html"));
    var end = Date.now() + 15000, title = "";
    while (title[0] !== "{" && Date.now() < end) {
      $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.02));
      title = view.title.js || "";
    }
    return title;
  }));
}`;

const MEASURE = `addEventListener("load", function () { setTimeout(function () {
  var root = document.documentElement, body = document.body.getBoundingClientRect();
  var fill = document.getElementById("fill"), box = fill && fill.getBoundingClientRect();
  document.title = JSON.stringify({
    margin: getComputedStyle(document.body).margin, left: body.left, top: body.top,
    right: body.right, bottom: body.bottom, fill: box && box.bottom,
    overflowX: root.scrollWidth - root.clientWidth, overflowY: root.scrollHeight - root.clientHeight,
    stretch: CSS.supports("height", "stretch"),
  });
}, 50); });`;

// The API surface the shim needs to know it is in the popover's page.
const CHROME = `var none = { addListener() {}, removeListener() {}, hasListener() { return false; } };
var chrome = { runtime: { id: "x", onMessage: none, onConnect: none, sendMessage() {},
  getURL: function (p) { return "https://extension.test/" + String(p || "").replace(/^\\//, ""); },
  getManifest: function () { return { manifest_version: 3, action: { default_popup: "popup.html" } }; } } };`;

function render(cases) {
  const dir = mkdtempSync(join(tmpdir(), "popup-margin-"));
  try {
    const script = (code) => `<script>${code.replace(/<\/script/gi, "<\\/script")}</script>`;
    const pages = cases.map(({ css = "", body = "<p style='margin:0;width:200px'>row</p>", width = 500, sidePanel = false }) => {
      writeFileSync(join(dir, "popup.html"), `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`);
      injectPopupSizing(dir, "popup.html", sidePanel);
      const html = readFileSync(join(dir, "popup.html"), "utf8")
        .replace("<style>", () => script(CHROME) + script(shimSource()) + script(MEASURE) + "<style>");
      return { html, width };
    });
    writeFileSync(join(dir, "cases.json"), JSON.stringify(pages));
    const out = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", RENDER, join(dir, "cases.json")], { encoding: "utf8" });
    return JSON.parse(out).map((title) => JSON.parse(title));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a popup keeps its margin and only an auto one is dropped", () => {
  const [none, zero, fixed, auto, autoSized, autoRoot] = render([
    {},
    { css: "body{margin:0}" },
    { css: "body{margin:20px}" },
    { css: "body{margin:auto}" },
    { css: "body{margin:12px auto;width:300px}" },
    { css: "html{margin:auto;width:300px}body{margin:0}" },
  ]);
  assert.equal(none.margin, "8px", "no margin set: the browser's default, as in Chrome");
  assert.deepEqual([none.left, none.top], [8, 8]);
  assert.equal(zero.margin, "0px");
  assert.equal(fixed.margin, "20px");
  assert.equal(auto.left, 0, "the popover is wider than the page, and auto must not center it");
  assert.deepEqual([autoSized.left, autoSized.top], [0, 12], "the fixed half of the margin stays");
  assert.equal(autoRoot.left, 0);
});

test("a side panel's margin comes out of its fixed size", () => {
  const fill = "<div id='fill' style='height:100%'></div>";
  const [none, zero, padded] = render([
    { sidePanel: true, width: 400, body: fill },
    { sidePanel: true, width: 400, body: fill, css: "html,body{margin:0;width:100%;height:100%}" },
    { sidePanel: true, width: 400, body: fill, css: "body{margin:0 auto;max-width:300px}" },
  ]);
  const margin = none.stretch ? 8 : 0;
  assert.deepEqual([none.left, none.top, none.right, none.bottom], [margin, margin, 400 - margin, 600 - margin]);
  assert.equal(none.fill, none.bottom, "a height:100% layout still fills the panel");
  for (const page of [zero, padded]) {
    assert.deepEqual([page.left, page.top, page.right, page.bottom, page.fill], [0, 0, 400, 600, 600]);
  }
  for (const page of [none, zero, padded]) assert.deepEqual([page.overflowX, page.overflowY], [0, 0]);
});
