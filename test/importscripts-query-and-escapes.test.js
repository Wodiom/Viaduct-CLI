import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// importScripts takes a URL. A cache-busting query (`lib.js?v=2`) or a percent escape
// (`my%20lib.js`) was looked up on disk as written, found nothing, and the library was
// dropped without a word while its call was still neutralized.
function convert(sw, files) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-isurl-"));
  const said = [];
  const { log, warn, error } = console;
  console.log = console.warn = console.error = (...a) => said.push(a.join(" "));
  try {
    writeFileSync(join(dir, "sw.js"), sw);
    for (const f of files) writeFileSync(join(dir, f), "1;");
    convertServiceWorkerToBackgroundPage(dir, { manifest_version: 3, name: "T", background: { service_worker: "sw.js" } });
    const html = readFileSync(join(dir, "background.html"), "utf-8");
    return { srcs: [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]).filter((s) => !s.startsWith("viaduct-")), said: said.join("\n") };
  } finally {
    Object.assign(console, { log, warn, error });
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a query or fragment doesn't hide the file", () => {
  const { srcs, said } = convert("importScripts('a.js?v=2', './b.js#x');", ["a.js", "b.js"]);
  assert.deepEqual(srcs, ["a.js", "b.js", "sw.js"]);
  assert.equal(said, "");
});

test("percent escapes are decoded for the lookup and kept valid in the tag", () => {
  assert.deepEqual(convert("importScripts('my%20lib.js');", ["my lib.js"]).srcs, ["my lib.js", "sw.js"]);
  assert.deepEqual(convert("importScripts('50%25.js');", ["50%.js"]).srcs, ["50%25.js", "sw.js"]);
});

test("a target that isn't in the extension is named in a warning", () => {
  const { srcs, said } = convert("importScripts('gone.js', 'https://cdn.example/x.js');", []);
  assert.deepEqual(srcs, ["sw.js"]);
  assert.match(said, /gone\.js/);
  assert.match(said, /cdn\.example/);
});
