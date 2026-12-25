import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stageExtension } from "../dist/input/stage.js";

// Staging never copies a symlink, and followed the ones the manifest names. A linked
// library that only popup.html loads (`<script src="vendor/lib.js">`, vendor or lib.js
// being a link) was left out with no warning, and the popup 404ed on it.

test("a symlinked file a page loads is staged as a file, one that can't be is reported", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-stage-symref-"));
  try {
    const src = join(dir, "src");
    const out = join(dir, "staged");
    mkdirSync(join(src, "shared"), { recursive: true });
    writeFileSync(join(src, "manifest.json"), "{}");
    writeFileSync(join(src, "shared", "lib.js"), 'import "./dep.js";\n');
    writeFileSync(join(src, "shared", "dep.js"), "dep\n");
    writeFileSync(join(src, "shared", "unused.js"), "unused\n");
    writeFileSync(join(dir, "outside.js"), "outside\n");
    writeFileSync(
      join(src, "popup.html"),
      '<script src="lib.js"></script><script type="module" src="vendor/lib.js"></script><script src="outside.js"></script><script src="gone.js"></script><script src="plain.js"></script><script src="nope.js"></script>',
    );
    writeFileSync(join(src, "plain.js"), "plain\n");
    symlinkSync("shared/lib.js", join(src, "lib.js"));
    symlinkSync("shared", join(src, "vendor"));
    symlinkSync(join(dir, "outside.js"), join(src, "outside.js"));
    symlinkSync("missing.js", join(src, "gone.js"));
    symlinkSync("shared/unused.js", join(src, "never-named.js"));

    assert.deepEqual(stageExtension(src, out).sort(), ["gone.js", "outside.js"]);
    for (const rel of ["lib.js", "vendor/lib.js", "vendor/dep.js", "plain.js"]) {
      assert.equal(lstatSync(join(out, rel)).isFile(), true, `${rel} is a real file`);
    }
    assert.equal(readFileSync(join(out, "vendor", "dep.js"), "utf-8"), "dep\n");
    for (const rel of ["outside.js", "gone.js", "nope.js", "never-named.js", "vendor/unused.js"]) {
      assert.equal(existsSync(join(out, rel)), false, `${rel} stays out`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
