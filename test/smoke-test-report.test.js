import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateSmoke, classifyLog, matchesPattern, matchesGlob, entryApplies } from "../dist/build/smoke.js";

// viaduct --test judges what a hidden Safari Technology Preview showed it: whether
// the background answered, which content_scripts entries left their marker on each
// page, and what the --debug ring buffer caught. This pins the verdict.

const entry = (over = {}) => ({
  index: 0,
  js: ["content.js"],
  world: "ISOLATED",
  matches: ["<all_urls>"],
  excludeMatches: [],
  includeGlobs: [],
  excludeGlobs: [],
  ...over,
});
const page = (over = {}) => ({ url: "https://example.com/", loaded: true, injectable: true, ran: ["probe", "0"], threw: [], ...over });
const obs = (over = {}) => ({ backgroundDeclared: true, backgroundStarted: true, pages: [page()], log: [], ...over });

test("a clean run passes and lists what injected", () => {
  const r = evaluateSmoke([entry(), entry({ index: 1, js: ["main.js"], world: "MAIN" })], obs({ pages: [page({ ran: ["probe", "0", "1"] })] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.failures, []);
  assert.deepEqual(r.pages[0].contentScripts.map((c) => [c.index, c.expected, c.injected]), [[0, true, true], [1, true, true]]);
});

test("an expected content script that did not inject fails; one that doesn't match the page doesn't", () => {
  const entries = [entry(), entry({ index: 1, js: ["github.js"], matches: ["https://github.com/*"] })];
  const r = evaluateSmoke([...entries, entry({ index: 2, js: ["late.js"] })], obs());
  assert.equal(r.ok, false);
  assert.deepEqual(r.failures, ["https://example.com/: content script #2 (late.js) did not inject."]);
  assert.equal(r.pages[0].contentScripts[1].expected, false);
});

test("expectations follow the page's final URL after a redirect", () => {
  const e = entry({ matches: ["https://www.example.org/*"] });
  const r = evaluateSmoke([e], obs({ pages: [page({ url: "https://example.org/", finalUrl: "https://www.example.org/", ran: ["probe"] })] }));
  assert.equal(r.ok, false);
  assert.match(r.failures[0], /content script #0 \(content\.js\) did not inject/);
});

test("a content-script file that threw fails the run, named with its entry", () => {
  const r = evaluateSmoke([entry({ js: ["a.js", "b.js"] })], obs({ pages: [page({ threw: ["0:b.js"] })] }));
  assert.deepEqual(r.failures, ["https://example.com/: b.js (content script #0) threw an uncaught error."]);
  assert.deepEqual(r.pages[0].contentScripts[0].threw, ["b.js"]);
});

test("a background that never answered fails the run", () => {
  const r = evaluateSmoke([entry()], obs({ backgroundStarted: false, pages: [] }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.failures, ["The background did not start."]);
  assert.deepEqual(r.background, { declared: true, started: false });
});

test("a page that didn't load, or takes no content scripts, fails instead of passing silently", () => {
  const r = evaluateSmoke([entry()], obs({
    pages: [page({ loaded: false, error: "timed out after 30s", ran: [] }), page({ url: "https://b.example/", injectable: false, ran: [] })],
  }));
  assert.deepEqual(r.failures, [
    "https://example.com/ did not load: timed out after 30s",
    "https://b.example/: content scripts can't run on this page (the test probe didn't inject either).",
  ]);
});

test("a setup failure is the only failure reported", () => {
  const r = evaluateSmoke([entry()], obs({ backgroundStarted: false, pages: [], setupError: "Safari Technology Preview did not open the test page." }));
  assert.deepEqual(r.failures, ["Safari Technology Preview did not open the test page."]);
});

test("uncaught errors and unhandled rejections from extension contexts fail; console.error is only reported", () => {
  const log = [
    { t: 1, ctx: "background", msg: "[uncaught] Error: boom @safari-web-extension://abc/background.js:1:7" },
    { t: 2, ctx: "background", msg: "[uncaught] Error: boom @safari-web-extension://abc/background.js:1:7" },
    { t: 3, ctx: "content", msg: "[unhandled rejection] no tab" },
    { t: 4, ctx: "page", msg: "[console.error] offline" },
    { t: 5, ctx: "background", msg: "[rpc] background <- ping background " },
    { t: 6, ctx: "content", msg: "[console.warn] deprecated" },
  ];
  const r = evaluateSmoke([entry()], obs({ log }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, [
    { ctx: "background", kind: "uncaught", message: "Error: boom @safari-web-extension://abc/background.js:1:7", count: 2 },
    { ctx: "content", kind: "unhandledrejection", message: "no tab", count: 1 },
  ]);
  assert.deepEqual(r.failures, [
    "Uncaught error in background: Error: boom @safari-web-extension://abc/background.js:1:7 (×2)",
    "Unhandled rejection in content: no tab",
  ]);
  assert.deepEqual(r.consoleErrors, [{ ctx: "page", message: "offline", count: 1 }]);
});

test("the page's own errors, heard by the content world, and the rerun guard don't count", () => {
  const { errors, unattributedErrors } = classifyLog([
    { t: 1, ctx: "content", msg: "[uncaught] TypeError: x is null @https://example.com/app.js:3:9" },
    { t: 2, ctx: "content", msg: "[uncaught] Script error." },
    { t: 3, ctx: "content", msg: "[uncaught] Error: Safari evaluated this content script again in the same document; the repeat is skipped @safari-web-extension://abc/c.js:1:1" },
    { t: 4, ctx: "content", msg: "[uncaught] ReferenceError: y @safari-web-extension://abc/c.js:2:2" },
  ]);
  assert.deepEqual(errors.map((e) => e.message), ["ReferenceError: y @safari-web-extension://abc/c.js:2:2"]);
  assert.deepEqual(unattributedErrors.map((e) => e.message), ["TypeError: x is null @https://example.com/app.js:3:9", "Script error."]);
});

test("match patterns follow Chrome's rules", () => {
  assert.equal(matchesPattern("<all_urls>", "https://example.com/"), true);
  assert.equal(matchesPattern("*://*/*", "http://127.0.0.1:8080/x"), true);
  assert.equal(matchesPattern("*://*/*", "file:///tmp/a.html"), false);
  assert.equal(matchesPattern("https://*.google.com/*", "https://google.com/"), true);
  assert.equal(matchesPattern("https://*.google.com/*", "https://mail.google.com/u/0"), true);
  assert.equal(matchesPattern("https://*.google.com/*", "https://notgoogle.com/"), false);
  assert.equal(matchesPattern("https://example.com/docs/*", "https://example.com/blog/"), false);
  assert.equal(matchesPattern("https://example.com/*?tab=*", "https://example.com/a?tab=2"), true);
  assert.equal(matchesPattern("http://localhost:3000/*", "http://localhost:4000/"), false);
  assert.equal(matchesPattern("http://example.com/*", "https://example.com/"), false);
  assert.equal(matchesGlob("*://*.example.com/*", "https://a.example.com/x"), true);
  assert.equal(matchesGlob("https://???.com/*", "https://abc.com/"), true);
  assert.equal(matchesGlob("https://???.com/*", "https://abcd.com/"), false);
});

test("exclude_matches and include/exclude globs narrow an entry", () => {
  const e = entry({ excludeMatches: ["https://example.com/private/*"], includeGlobs: ["*example.com*"], excludeGlobs: ["*nope*"] });
  assert.equal(entryApplies(e, "https://example.com/"), true);
  assert.equal(entryApplies(e, "https://example.com/private/a"), false);
  assert.equal(entryApplies(e, "https://example.org/"), false);
  assert.equal(entryApplies(e, "https://example.com/nope"), false);
});
