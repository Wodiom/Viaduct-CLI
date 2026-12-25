import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { injectShimIntoHtmlPages, injectPageScript, injectPopupSizing, SHIM_FILENAME } from "../dist/runtime/shim.js";

// The shim's tags were inserted by reading the page as UTF-8 and writing it back, which
// turned every non-ASCII character of a windows-1251 page into U+FFFD. And only .html
// files were looked at, so a popup.htm loaded without the shim.
function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-htmlbytes-"));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a page in a legacy encoding keeps its text through every injection", () => {
  withDir((dir) => {
    const page = Buffer.concat([
      Buffer.from('<!doctype html><html><head><meta charset="windows-1251"></head><body>'),
      Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), // Привет
      Buffer.from("</body></html>"),
    ]);
    writeFileSync(join(dir, "popup.html"), page);
    writeFileSync(join(dir, "mine.js"), "1;");
    injectShimIntoHtmlPages(dir);
    injectPageScript(dir, join(dir, "mine.js"));
    injectPopupSizing(dir, "popup.html");
    const out = readFileSync(join(dir, "popup.html"));
    assert.ok(out.includes(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])));
    assert.ok(out.includes(SHIM_FILENAME));
    assert.ok(out.length > page.length);
  });
});

test("a UTF-8 page keeps its text, and its byte order mark first", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "a.html"), "\uFEFF<script src=a.js></script><p>héllo ✓</p>");
    injectShimIntoHtmlPages(dir);
    const out = readFileSync(join(dir, "a.html"), "utf-8");
    assert.ok(out.startsWith("\uFEFF"));
    assert.equal(out.lastIndexOf("\uFEFF"), 0);
    assert.match(out, /héllo ✓/);
    assert.ok(out.includes(SHIM_FILENAME));
  });
});

test("a .htm page gets the shim too", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "popup.htm"), "<!doctype html><html><head></head></html>");
    assert.equal(injectShimIntoHtmlPages(dir), 1);
    assert.ok(readFileSync(join(dir, "popup.htm"), "utf-8").includes(SHIM_FILENAME));
  });
});
