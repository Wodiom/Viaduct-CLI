import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeAppCategory } from "../dist/build/archive.js";

// LSApplicationCategoryType takes one of Apple's fixed identifiers. A word that only
// looks like one (a typo, a made-up category) used to pass and build a whole release
// archive that App Store Connect then refused at upload.

test("a typo or a made-up category is not a category", () => {
  assert.equal(normalizeAppCategory("utilites"), null);
  assert.equal(normalizeAppCategory("nope"), null);
  assert.equal(normalizeAppCategory("public.app-category.browsers"), null);
});

test("every Apple category, the games subcategories included, is accepted", () => {
  assert.equal(normalizeAppCategory("weather"), "public.app-category.weather");
  assert.equal(normalizeAppCategory("Role-Playing-Games"), "public.app-category.role-playing-games");
  assert.equal(normalizeAppCategory("public.app-category.word-games"), "public.app-category.word-games");
  assert.equal(normalizeAppCategory(" games "), "public.app-category.games");
});

test("--archive --app-category with an unknown word exits 2 before anything builds", () => {
  const cwd = mkdtempSync(join(tmpdir(), "viaduct-category-"));
  try {
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const r = spawnSync(process.execPath, [cli, "x.zip", "--archive", "--app-category", "nope"], {
      cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" },
    });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /Invalid --app-category "nope"/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
