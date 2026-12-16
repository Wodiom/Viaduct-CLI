import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { guardLocaleTailMessage } from "../dist/input/stage.js";

// Regression: a messages.json that starts with a UTF-8 BOM (ColorPick ships 47 of its
// 48 catalogs that way, and Chrome reads them fine) failed the guard's strict
// JSON.parse and was left unguarded, so Safari dropped its last message (ColorPick's
// extDescription, the manifest description).

test("a catalog with a BOM is guarded and keeps its BOM and bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-loc-bom-"));
  try {
    mkdirSync(join(dir, "_locales", "de"), { recursive: true });
    const file = join(dir, "_locales", "de", "messages.json");
    const body = '{\n  "appName": {"message": "Farbe"},\n  "extDescription": {"message": "Pipette \\u00fc"}\n}\n';
    const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, "utf-8")]);
    writeFileSync(file, original);

    assert.equal(guardLocaleTailMessage(dir), 1);
    const out = readFileSync(file);
    assert.deepEqual([...out.subarray(0, 3)], [0xef, 0xbb, 0xbf], "the BOM is preserved");
    const close = original.lastIndexOf("}");
    assert.deepEqual(out.subarray(0, close), original.subarray(0, close), "every byte before the insert is unchanged");
    const parsed = JSON.parse(out.toString("utf-8").slice(1));
    const keys = Object.keys(parsed);
    assert.notEqual(keys[keys.length - 1], "extDescription");
    assert.equal(parsed.extDescription.message, "Pipette \u00fc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a catalog with a trailing comma is still left alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-loc-bom-"));
  try {
    mkdirSync(join(dir, "_locales", "en"), { recursive: true });
    const file = join(dir, "_locales", "en", "messages.json");
    const body = '\ufeff{"a":{"message":"x"},}';
    writeFileSync(file, body);
    assert.equal(guardLocaleTailMessage(dir), 0);
    assert.equal(readFileSync(file, "utf-8"), body);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
