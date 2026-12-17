import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { convert } from "../dist/convert.js";

// Staging copies from the input's real path. An output dir inside the input, reached
// through a symlinked parent (/tmp is /private/tmp on macOS) and not created yet, has
// no real path to compare, so the overlap guard missed it and the copy recursed into
// itself until the paths got too long. It has to be refused before anything is copied.

test("an output dir inside the input is refused when the input is reached through a symlink", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "viaduct-overlap-")));
  try {
    const real = join(base, "real");
    const ext = join(real, "ext");
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, "manifest.json"), '{"manifest_version":3,"name":"Overlap","version":"1.0"}');
    writeFileSync(join(ext, "bg.js"), "void 0;\n");
    symlinkSync(real, join(base, "link"));
    const viaLink = join(base, "link", "ext");
    const out = join(viaLink, "out");

    const result = await convert({ input: viaLink, output: out, stageOnly: true, build: false });

    assert.equal(result.success, false);
    assert.equal(existsSync(join(ext, "out", "staged_extension", "out")), false, "nothing was copied into itself");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
