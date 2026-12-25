import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// The module check matched text, so a usage example in a comment made a classic worker
// load as a module: strict mode, no implicit globals, `counter = 0` throws.
function isModule(src) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-modcmt-"));
  writeFileSync(join(dir, "sw.js"), src);
  try {
    convertServiceWorkerToBackgroundPage(dir, { manifest_version: 3, name: "T", background: { service_worker: "sw.js" } });
    return /<script type="module" src="sw.js">/.test(readFileSync(join(dir, "background.html"), "utf-8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an import shown in a comment or a string isn't module syntax", () => {
  assert.equal(isModule("/*\nusage:\n  import mitt from 'mitt'\n*/\ncounter = 0;"), false);
  assert.equal(isModule("// export default x\ncounter = 0;"), false);
  assert.equal(isModule("tpl = `\nimport x from 'x';\nexport { x };\n`;"), false);
});

test("real module syntax still counts, minified or not", () => {
  for (const src of ['import"./a.js";', 'import{a}from"./a.js"', "import a, { b } from './a.js';", "var a=1;export{a as b};", "\nexport default 1;", "const u=import.meta.url;", 'if(a)/["\']/.test(b);import*as c from"./c.js";']) {
    assert.equal(isModule(src), true, src);
  }
  assert.equal(isModule("const m = await_(import('./a.js')); o.import = {}; o.export = {};"), false);
});
