import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stageExtension } from "../dist/input/stage.js";

// Regression: converting an extension directory that is itself a symlink (or a repo
// whose manifest subdir is one) crashed staging with a raw EEXIST, because cpSync
// copied the link instead of its contents onto the stage dir it had just created.

test("a symlinked extension directory stages its contents", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-stage-link-"));
  try {
    const real = join(dir, "realext");
    mkdirSync(join(real, "js"), { recursive: true });
    writeFileSync(join(real, "manifest.json"), '{"manifest_version":3,"name":"L","version":"1"}');
    writeFileSync(join(real, "js", "bg.js"), "console.log(1);\n");
    writeFileSync(join(real, "README.md"), "dev notes\n");
    const link = join(dir, "lk");
    symlinkSync(real, link);
    const stageDir = join(dir, "out", "staged_extension");

    assert.deepEqual(stageExtension(link, stageDir), []);
    assert.equal(lstatSync(stageDir).isDirectory(), true, "the stage dir is a real directory, not a link");
    assert.equal(readFileSync(join(stageDir, "js", "bg.js"), "utf-8"), "console.log(1);\n");
    assert.equal(existsSync(join(stageDir, "manifest.json")), true);
    assert.equal(existsSync(join(stageDir, "README.md")), false, "exclusions still apply");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
