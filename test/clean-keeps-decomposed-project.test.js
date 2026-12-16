import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanOutputDir } from "../dist/build/developer-files.js";

// The packager writes the project dir in NFD ("Cafe" + combining acute), and readdir
// returns it that way, while the app name from the manifest is NFC. --clean compared
// the two as plain strings, took the project for a leftover and deleted it, with every
// Swift file the developer had added.

test("--clean keeps a project dir the packager named in NFD", () => {
  const app = "Caf\u00e9";
  const projectDir = app.normalize("NFD");
  const out = mkdtempSync(join(tmpdir(), "viaduct-clean-nfd-"));
  try {
    mkdirSync(join(out, projectDir, `${projectDir}.xcodeproj`), { recursive: true });
    writeFileSync(join(out, projectDir, "MyNative.swift"), "enum MyNative {}\n");
    mkdirSync(join(out, "staged_extension"));
    writeFileSync(join(out, "CONVERSION_REPORT.md"), "# report\n");

    cleanOutputDir(out, app);

    assert.deepEqual(readdirSync(out), [projectDir]);
    assert.ok(existsSync(join(out, projectDir, "MyNative.swift")));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
