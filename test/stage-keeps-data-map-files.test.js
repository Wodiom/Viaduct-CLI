import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { stageExtension } from "../dist/input/stage.js";

// Every *.map was dropped as a source map. Adblock Plus and AdBlock keep a
// "<ruleset id>.map" beside each static ruleset (filter text to rule id) and fetch it
// with getURL(ruleset.path + ".map"), which no reference scan can see, so allowing a
// site or switching off a single filter could not find its rule.

test("a .map that isn't a source map is staged", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-stage-map-"));
  const src = join(dir, "src");
  const out = join(dir, "staged");
  const shipped = ["data/rules/dnr/0798B6A2-94A4-4ADF-89ED-BEC112FC4C7F.map", "levels/one.map"];
  const dropped = ["popup.js.map", "lib/a.min.js.map", "lib/b.mjs.map", "src/c.tsx.map", "css/d.css.map", "ink/ink.wasm.map"];
  try {
    for (const rel of ["manifest.json", ...shipped, ...dropped]) {
      mkdirSync(dirname(join(src, rel)), { recursive: true });
      writeFileSync(join(src, rel), "[]");
    }
    stageExtension(src, out);
    for (const rel of shipped) assert.equal(existsSync(join(out, rel)), true, `${rel} must ship`);
    for (const rel of dropped) assert.equal(existsSync(join(out, rel)), false, `${rel} is a source map`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
