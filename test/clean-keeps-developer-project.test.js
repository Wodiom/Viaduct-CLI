import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanOutputDir, BACKUP_DIR } from "../dist/build/developer-files.js";

// --clean used to rm -rf the whole output directory, the Xcode project and every
// Swift file the developer had added to it included. It still drops the stale
// staging, reports and builds, but leaves the project for the run to carry the
// developer's files over from, and never touches saved backups.

test("--clean empties the output dir except the project and the backups", () => {
  const out = mkdtempSync(join(tmpdir(), "viaduct-clean-"));
  try {
    mkdirSync(join(out, "App", "App Extension"), { recursive: true });
    writeFileSync(join(out, "App", "App Extension", "Mine.swift"), "enum Mine {}\n");
    mkdirSync(join(out, BACKUP_DIR, "2026-01-01T00-00-00-000Z"), { recursive: true });
    mkdirSync(join(out, "staged_extension"));
    writeFileSync(join(out, "staged_extension", "manifest.json"), "{}");
    writeFileSync(join(out, "CONVERSION_REPORT.md"), "# report\n");
    mkdirSync(join(out, "App.app"));
    mkdirSync(join(out, "Old"));

    cleanOutputDir(out, "App");

    assert.deepEqual(readdirSync(out).sort(), ["App", BACKUP_DIR].sort());
    assert.deepEqual(readdirSync(join(out, "App", "App Extension")), ["Mine.swift"]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
