import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";
import { scanExtension } from "../dist/analyze/analyze.js";

// importScripts calls were found with a plain text search and their arguments split at
// every comma and quote, comments included. So a comment in the list dropped libraries,
// a commented-out call loaded its file, and one in a block comment (Firebase's
// firebase-messaging-sw.js opens with such a comment) got a `/* … */` marker inserted
// that closed the author's comment early: a syntax error, and no background at all.

/** Convert a worker and run background.html's extension scripts in order; returns what ran. */
function run(sw, libs = ["a.js", "b.js", "c.js"]) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-iscmt-"));
  try {
    writeFileSync(join(dir, "sw.js"), sw);
    for (const l of libs) writeFileSync(join(dir, l), `ran.push(${JSON.stringify(l)});`);
    convertServiceWorkerToBackgroundPage(dir, { manifest_version: 3, name: "T", background: { service_worker: "sw.js" } });
    const html = readFileSync(join(dir, "background.html"), "utf-8");
    const ctx = vm.createContext({ ran: [] });
    ctx.self = ctx;
    for (const [, src] of html.matchAll(/<script[^>]* src="([^"]+)"/g)) {
      if (src !== "viaduct-sw-lifecycle.js") vm.runInContext(readFileSync(join(dir, src), "utf-8"), ctx, { filename: src });
    }
    return [...ctx.ran];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const END = "\nran.push('sw');";

test("comments inside the argument list don't drop or invent libraries", () => {
  const all = ["a.js", "b.js", "c.js", "sw"];
  assert.deepEqual(run(`importScripts('a.js', // core, utils\n 'b.js', 'c.js');${END}`), all);
  assert.deepEqual(run(`importScripts('a.js', // it's the core\n 'b.js', 'c.js');${END}`), all);
  assert.deepEqual(run(`importScripts(// polyfills, helpers\n 'a.js', 'b.js', // UI\n /* 'old.js', */ 'c.js');${END}`, ["a.js", "b.js", "c.js", "old.js"]), all);
});

test("a call written in a block comment is prose", () => {
  assert.deepEqual(run(`/**\n * Loaded with importScripts('a.js').\n */\nimportScripts('a.js');${END}`), ["a.js", "sw"]);
  assert.deepEqual(run(`/*\n * Libraries come from importScripts("a.js") below.\n */\nimportScripts("a.js");${END}`), ["a.js", "sw"]);
});

test("a commented-out call and one inside a string load nothing", () => {
  assert.deepEqual(run(`// importScripts('b.js');\nimportScripts('a.js');${END}`), ["a.js", "sw"]);
  assert.deepEqual(run(`var hint = "try importScripts('b.js')";importScripts('a.js');${END}`), ["a.js", "sw"]);
});

test("a method named importScripts keeps its definition", () => {
  assert.deepEqual(run(`class Loader { importScripts(u) { return u; } }\nimportScripts('a.js');${END}`), ["a.js", "sw"]);
});

test("a call on a parenthesised receiver is neutralized without a syntax error", () => {
  assert.deepEqual(run(`(self || globalThis).importScripts('a.js');${END}`), ["a.js", "sw"]);
});

test("the analyzer reads the same calls", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-iscmt-an-"));
  try {
    const messages = (sw) => {
      writeFileSync(join(dir, "sw.js"), sw);
      return scanExtension(dir, { manifest_version: 3, name: "T", version: "1", background: { service_worker: "sw.js" } }, "macos")
        .filter((i) => /importScripts/.test(i.message)).map((i) => i.severity);
    };
    assert.deepEqual(messages("// importScripts(base + 'a.js');\n"), []);
    assert.deepEqual(messages("importScripts('a.js', // core, utils\n 'b.js');\n"), ["info"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
