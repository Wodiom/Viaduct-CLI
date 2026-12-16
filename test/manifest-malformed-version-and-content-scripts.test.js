import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { analyzeManifest, transformManifest } from "../dist/manifest/manifest.js";

// A hand-edited manifest can carry "version": 1.5 or a null content_scripts entry.
// Chrome rejects both, but the analyzer should say so and the transform (run under
// --force, and by --analyze) must not crash with a raw TypeError.

const OPTS = { keepModuleBackground: false, shimFile: "shim.js", polyfillFile: "polyfill.js" };

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-malformed-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const version of [1.5, ["1"], { major: 1 }, true]) {
  test(`version ${JSON.stringify(version)} is a blocking analyzer error and doesn't crash the transform`, () => {
    const m = { manifest_version: 3, name: "X", version };
    const errors = analyzeManifest(m).issues.filter((i) => i.severity === "error" && /version/.test(i.message));
    assert.equal(errors.length, 1);
    withDir((dir) => {
      const out = transformManifest(m, [], dir, OPTS);
      assert.deepEqual(out.version, version);
    });
  });
}

test("a string version still gets clamped", () => {
  withDir((dir) => {
    const out = transformManifest({ manifest_version: 3, name: "X", version: "1.2.3.4" }, [], dir, OPTS);
    assert.equal(out.version, "1.2.3");
  });
});

test("a null content_scripts entry is skipped while the real ones still get the shim", () => {
  withDir((dir) => {
    const out = transformManifest(
      { manifest_version: 3, name: "X", version: "1", content_scripts: [null, { matches: ["https://*/*"], js: ["cs.js"] }] },
      [],
      dir,
      OPTS,
    );
    assert.equal(out.content_scripts[0], null);
    assert.deepEqual(out.content_scripts[1].js, ["polyfill.js", "shim.js", "cs.js"]);
  });
});
