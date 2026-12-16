import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceIconFor } from "../dist/build/appicon.js";

// The app icon is copied from the manifest's icons into the Xcode project and compiled
// into the built app. A path with ../ pointed outside the extension, so an extension
// could ship any image readable on the converting Mac inside its app.

test("an icon path that leaves the extension is not used for the app icon", () => {
  const root = mkdtempSync(join(tmpdir(), "viaduct-icon-path-"));
  try {
    const stage = join(root, "out", "staged_extension");
    mkdirSync(join(stage, "img"), { recursive: true });
    writeFileSync(join(root, "secret.png"), "png");
    writeFileSync(join(stage, "img", "48.png"), "png");

    const manifest = { icons: { 128: "../../secret.png", 48: "img/48.png" } };
    assert.equal(sourceIconFor(manifest, stage), join(stage, "img", "48.png"));
    assert.equal(sourceIconFor({ icons: { 128: "/../../secret.png" } }, stage), null);
    assert.equal(sourceIconFor({ action: { default_icon: "img/../../../secret.png" } }, stage), null);
    // Inside the extension, ../ that stays in is still fine.
    assert.equal(sourceIconFor({ icons: { 128: "img/../img/48.png" } }, stage), join(stage, "img", "48.png"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
