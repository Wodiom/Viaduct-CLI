import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { synthesizePlaceholderIcons } from "../dist/input/icons.js";

// Regression: with no icons declared, the placeholder set was written as
// icon-<size>.png at the staged root, replacing an extension's own undeclared
// icon-128.png (used by its popup or options page) with a solid-color square.

test("placeholder icons never overwrite the extension's own files", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-icons-"));
  try {
    for (const size of [48, 128, 256, 512]) writeFileSync(join(dir, `icon-${size}.png`), `ORIGINAL-${size}`);
    const manifest = { manifest_version: 3, name: "I", version: "1", action: {} };

    assert.deepEqual(synthesizePlaceholderIcons(dir, manifest, "I"), [48, 128, 256, 512]);
    for (const size of [48, 128, 256, 512]) {
      assert.equal(readFileSync(join(dir, `icon-${size}.png`), "utf-8"), `ORIGINAL-${size}`, `icon-${size}.png is untouched`);
      const name = manifest.icons[String(size)];
      assert.notEqual(name, `icon-${size}.png`);
      assert.equal(existsSync(join(dir, name)), true, "the manifest points at the written placeholder");
      assert.deepEqual([...readFileSync(join(dir, name)).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    }
    assert.deepEqual(manifest.action.default_icon, manifest.icons);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
