import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// A chunk file may carry license banners around its push and nothing else. The check was
// one regex whose block-comment part could run on to any later `*/`, so code between two
// banners passed as part of a comment and an entry script loaded into the background.
// The same freedom made it take exponential time on a file with many banners.
const PUSH = "(self.webpackChunk=self.webpackChunk||[]).push([[7],{1(){}}]);";
const SW = "var e={};r.f.i=(t,n)=>{e[t]||importScripts(r.p+r.u(t))};self.webpackChunk=self.webpackChunk||[];";

function chunks(files) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-banner-chunk-"));
  try {
    writeFileSync(join(dir, "sw.js"), SW);
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    convertServiceWorkerToBackgroundPage(dir, { manifest_version: 3, name: "T", background: { service_worker: "sw.js" } });
    return [...readFileSync(join(dir, "background.html"), "utf-8").matchAll(/<script defer src="([^"]+)"/g)].map((m) => m[1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("code between two comments makes the file an entry script", () => {
  assert.deepEqual(chunks({
    "before.js": `/*! a */ BOOTED=1; /*! b */ ${PUSH}`,
    "after.js": `${PUSH}/*# a */ BOOTED=1; /*# b */`,
    "pure.js": `"use strict";/*! a */\n// b\n/*! c */${PUSH}\n//# sourceMappingURL=pure.js.map`,
  }), ["pure.js"]);
});

test("a push that is itself commented out is not a chunk", () => {
  assert.deepEqual(chunks({ "old.js": `/* ${PUSH} */` }), []);
});

test("many banners don't slow the check down", () => {
  const banners = "/*! banner */\n".repeat(4000);
  const t0 = Date.now();
  assert.deepEqual(chunks({ "no.js": `${banners}BOOTED=1;${PUSH}`, "yes.js": banners + PUSH }), ["yes.js"]);
  assert.ok(Date.now() - t0 < 5000);
});
