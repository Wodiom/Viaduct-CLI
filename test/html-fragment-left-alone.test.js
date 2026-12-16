import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { injectShimIntoHtmlPages, injectPageScript } from "../dist/runtime/shim.js";

// Not every .html file is a page. LastPass ships dialog partials
// (static/media/alertDialog.*.html is `<div id='alertText'></div>`) that jQuery `.load()`s
// into its vault page. Tags injected into a partial are inserted with it, and jQuery runs
// each inserted `<script src>` through a synchronous XHR plus eval, the 550 KB shim
// included, on every dialog open, with a color-scheme <style> on top. Pages keep getting
// the injection, including ones that omit html/head/body (React DevTools' popups and
// offscreen documents are a bare <script> plus markup).
const PARTIAL = "<div id='alertText'></div>\n<button class='ok'>OK</button>\n";
const BARE_PAGE = '<script src="shared.js"></script>\n<p>This page is using React.</p>\n';

function stage() {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-frag-"));
  mkdirSync(join(dir, "static/media"), { recursive: true });
  mkdirSync(join(dir, "popups"), { recursive: true });
  writeFileSync(join(dir, "static/media/alertDialog.html"), PARTIAL);
  writeFileSync(join(dir, "popups/production.html"), BARE_PAGE);
  writeFileSync(join(dir, "popup.html"), "<!doctype html><title>x</title><div id=root></div>");
  return dir;
}

test("the shim, polyfill and color-scheme floor skip a markup partial", () => {
  const dir = stage();
  try {
    assert.equal(injectShimIntoHtmlPages(dir, "browser-polyfill.min.js"), 2);
    assert.equal(readFileSync(join(dir, "static/media/alertDialog.html"), "utf-8"), PARTIAL);
    for (const page of ["popups/production.html", "popup.html"]) {
      assert.match(readFileSync(join(dir, page), "utf-8"), /safari-compat-shim\.js/, page);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--page-script skips a markup partial too", () => {
  const dir = stage();
  const script = join(dir, "..", `viaduct-frag-ps-${process.pid}.js`);
  writeFileSync(script, "window.x = 1;");
  try {
    assert.equal(injectPageScript(dir, script), 2);
    assert.equal(readFileSync(join(dir, "static/media/alertDialog.html"), "utf-8"), PARTIAL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(script, { force: true });
  }
});
