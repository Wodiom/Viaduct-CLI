import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// In Chrome a worker's location is its own file, so in src/background/script.js
// `fetch("data.json")` reads src/background/data.json and
// `location.href.startsWith(runtime.getURL("/src/background/"))` is true. The converted
// background page always sat at the extension root, where both came out wrong: Buster
// decides that way whether it is the background, sent itself a message nobody receives,
// and its options page stayed blank.

function convert(t, sw, files) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-bgdir-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  const manifest = { manifest_version: 3, name: "N", version: "1", background: { service_worker: sw } };
  assert.equal(convertServiceWorkerToBackgroundPage(dir, manifest), true);
  const page = manifest.background.page;
  const html = readFileSync(join(dir, page), "utf-8");
  const base = new URL(page, "x://ext/");
  const srcs = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => decodeURIComponent(new URL(m[1], base).pathname.slice(1)));
  for (const s of srcs) assert.ok(existsSync(join(dir, s)), `${page} loads ${s}`);
  return { dir, page, srcs };
}

test("the page sits in the worker's directory and still finds every script", (t) => {
  for (const sw of ["src/bg/script.js", "/src/bg/script.js", "./src/bg/script.js"]) {
    const { page, srcs } = convert(t, sw, { "src/bg/script.js": 'importScripts("lib.js", "/vendor/v.js"); go();', "src/bg/lib.js": "1", "vendor/v.js": "2" });
    assert.equal(page, "src/bg/background.html");
    assert.deepEqual(srcs.slice(-3), ["src/bg/lib.js", "vendor/v.js", "src/bg/script.js"]);
  }
});

test("a worker at the root keeps its page at the root", (t) => {
  assert.equal(convert(t, "sw.js", { "sw.js": "1" }).page, "background.html");
});

test("an extension's own background.html beside the worker is left alone", (t) => {
  const { dir, page } = convert(t, "bg/sw.js", { "bg/sw.js": "1", "bg/background.html": "<p>theirs</p>" });
  assert.equal(page, "background.html");
  assert.equal(readFileSync(join(dir, "bg/background.html"), "utf-8"), "<p>theirs</p>");
});
