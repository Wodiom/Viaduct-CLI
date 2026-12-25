import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// A worker declared `type: "module"` that imports nothing loads as a classic script, so
// its listeners register while the page parses. Its top level then became the window's:
// `const top` is a syntax error, `var status = false` turns into the string "false".
function convert(src, declaredModule) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-modscope-"));
  try {
    writeFileSync(join(dir, "sw.js"), src);
    convertServiceWorkerToBackgroundPage(dir, { manifest_version: 3, name: "T", background: { service_worker: "sw.js" } }, undefined, declaredModule);
    assert.match(readFileSync(join(dir, "background.html"), "utf-8"), /<script src="sw\.js"><\/script>/);
    return readFileSync(join(dir, "sw.js"), "utf-8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A window: `top` can't be redeclared and `status` holds only strings. */
function onWindow(js) {
  const ctx = vm.createContext({});
  vm.runInContext(
    "Object.defineProperty(globalThis,'top',{value:globalThis});" +
    "var __s='';Object.defineProperty(globalThis,'status',{get(){return __s},set(v){__s=String(v)}});globalThis.self=globalThis;", ctx);
  vm.runInContext(js, ctx);
  return ctx.out;
}

test("a declared module keeps module scope and strictness as a classic script", () => {
  const src = "\uFEFFconst top = 1; var status = false; self.out = [top, status, this === undefined, (function () { return !this })()];// end";
  assert.deepEqual([...onWindow(convert(src, true))], [1, false, true, true]);
});

test("a classic worker is left as written", () => {
  const src = "counter = 0; var shared = 1;";
  assert.equal(convert(src, false), src);
});
