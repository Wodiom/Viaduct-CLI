import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanExtension } from "../dist/analyze/analyze.js";

// An unsupported chrome.* API named only in a comment never runs, so it must not
// be reported; a later real call in the same file still is, on its own line.

function scanJs(source) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-api-comment-"));
  const manifest = { manifest_version: 3, name: "A", version: "1.0", background: { service_worker: "sw.js" } };
  try {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(dir, "sw.js"), source);
    return scanExtension(dir, manifest, "macos").filter((i) => i.category === "api" && /chrome\.system/.test(i.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a // comment mention isn't reported", () => {
  const src = "url += '&os_arch=' + info.arch; // should be archName of chrome.system.cpu.getInfo\n";
  assert.deepEqual(scanJs(src), []);
});

test("a commented-out line isn't reported", () => {
  assert.deepEqual(scanJs("//\tif (chrome.system.cpu) {\n//\t}\nrun();\n"), []);
});

test("a mention inside a multi-line block comment isn't reported", () => {
  assert.deepEqual(scanJs("/**\n * Reads chrome.system.cpu.getInfo()\n */\nrun();\n"), []);
});

test("a mention inside a same-line block comment isn't reported", () => {
  assert.deepEqual(scanJs("run(/* chrome.system.cpu */ 1);\n"), []);
});

test("the first real call after a commented one is reported at its own line", () => {
  const issues = scanJs("// chrome.system.cpu is Chrome-only\nchrome.system.cpu.getInfo(cb);\n");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].line, 2);
});

test("// inside a string or a regex doesn't hide a real call", () => {
  assert.equal(scanJs('const u = "https://x.test/"; chrome.system.cpu.getInfo(cb);\n').length, 1);
  assert.equal(scanJs("const r = /\\/\\//; chrome.system.cpu.getInfo(cb);\n").length, 1);
});

test("a */* string on an earlier line doesn't open a block comment", () => {
  assert.equal(scanJs('const accept = "text/html,*/*";\nchrome.system.cpu.getInfo(cb);\n').length, 1);
});
