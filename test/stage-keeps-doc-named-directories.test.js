import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { stageExtension } from "../dist/input/stage.js";

// Staging drops doc files (LICENSE, CHANGELOG.md) and build leftovers (*.ts, *.js.map) by
// name. The rule was applied to every segment of a path, so a directory called
// changelog/ went with them, whole. Return YouTube Dislike's background opens
// changelog/3/changelog_3.0.html after an update and LanguageTool opens
// changelog/changelog.html, both by a computed path or a plain tabs.create string that no
// reference scan sees, so the tab was a 404.

test("a directory with a doc or source-file name is staged, dev directories are not", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-stage-docdir-"));
  const src = join(dir, "src");
  const out = join(dir, "staged");
  const shipped = [
    "changelog/3/changelog_3.0.html",
    "changelog/3/changelog.js",
    "license/index.html",
    "README/logo.png",
    "vendor/parser.ts/index.js",
    "themes/dark.map/tile.png",
  ];
  const dropped = [
    "LICENSE.txt",
    "CHANGELOG.md",
    "changelog/README.md",
    "changelog/LICENSE",
    "vendor/parser.ts/index.ts",
    "changelog/node_modules/x/index.js",
    "node_modules/x/index.js",
    ".git/HEAD",
    "_metadata/verified_contents.json",
    ".eslint-rules/rule.js",
  ];
  try {
    for (const rel of ["manifest.json", ...shipped, ...dropped]) {
      mkdirSync(dirname(join(src, rel)), { recursive: true });
      writeFileSync(join(src, rel), "{}");
    }
    assert.deepEqual(stageExtension(src, out), []);
    for (const rel of shipped) assert.equal(existsSync(join(out, rel)), true, `${rel} must ship`);
    for (const rel of dropped) assert.equal(existsSync(join(out, rel)), false, `${rel} must stay out`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
