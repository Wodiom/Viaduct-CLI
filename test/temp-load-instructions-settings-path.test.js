import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTempLoadInstructions } from "../dist/build/tempload.js";

// Safari puts "Add Temporary Extension…" on the Developer tab of its Settings window
// (Apple: "Running your Safari web extension"), not in the Develop menu.

test("the instructions send the user to Settings → Developer for Add Temporary Extension…", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-tempload-"));
  try {
    const body = readFileSync(writeTempLoadInstructions(join(dir, "staged_extension")), "utf-8");
    assert.match(body, /Safari → Settings → Developer → click "Add Temporary Extension…"/);
    assert.doesNotMatch(body, /Develop menu/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
