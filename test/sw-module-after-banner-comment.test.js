import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// A bundler's license banner and the first import share a line:
// `/*! @license MIT */import{init}from"./lib.js"`. The module check only accepted
// import/export at the start of the file or after `;`, `}` or a newline, so this SW loaded
// as a classic script and died on its first import, with no background at all.
function tagFor(src) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-banner-"));
  writeFileSync(join(dir, "sw.js"), src);
  try {
    convertServiceWorkerToBackgroundPage(dir, { manifest_version: 3, name: "T", background: { service_worker: "sw.js" } });
    return /<script[^>]*src="sw.js"><\/script>/.exec(readFileSync(join(dir, "background.html"), "utf-8"))[0];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an import right after a banner comment is module syntax", () => {
  assert.match(tagFor('/*! @license MIT */import{init}from"./lib.js";init();'), /type="module"/);
  assert.match(tagFor("/*! x */export{};self.a=1;"), /type="module"/);
});

test("a banner followed by classic code stays classic", () => {
  assert.doesNotMatch(tagFor("/*! @license MIT */(function(){self.importantThing=1})();"), /type="module"/);
});
