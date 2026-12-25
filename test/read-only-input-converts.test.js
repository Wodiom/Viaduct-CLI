import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { convert } from "../dist/convert.js";

// An extension checked out read-only, or zipped from such a tree, kept its modes in the
// staged copy and in the scratch dir. The first pass that rewrites a script failed with
// EACCES, and an archive's read-only folders made the final cleanup throw ENOTEMPTY,
// which hid the real error.

test("a read-only extension converts, as a folder and as a zip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-readonly-"));
  const ext = join(dir, "ext");
  try {
    mkdirSync(join(ext, "js"), { recursive: true });
    writeFileSync(join(ext, "manifest.json"), '{"manifest_version":3,"name":"RO","version":"1.0","content_scripts":[{"matches":["<all_urls>"],"js":["js/a.js"]}]}');
    writeFileSync(join(ext, "js", "a.js"), "console.log(1);\n");
    execFileSync("chmod", ["-R", "a-w", ext]);
    const zip = join(dir, "ext.zip");
    execFileSync("zip", ["-q", "-r", zip, "."], { cwd: ext });

    for (const [i, input] of [ext, zip].entries()) {
      const output = join(dir, `out${i}`);
      const result = await convert({ input, output, stageOnly: true, build: false, generateShim: true });
      assert.equal(result.success, true);
      assert.match(readFileSync(join(output, "staged_extension", "js", "a.js"), "utf-8"), /console\.log\(1\)/);
      rmSync(output, { recursive: true });
    }
    assert.equal(statSync(join(ext, "js", "a.js")).mode & 0o222, 0, "the source keeps its modes");
  } finally {
    execFileSync("chmod", ["-R", "u+w", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});
