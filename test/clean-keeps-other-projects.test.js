import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanOutputDir, RECORD_FILE } from "../dist/build/developer-files.js";

// --clean only knew the project by the app's current name. After a rename the project
// of the last run, with every Swift file the developer had added, was a leftover to it
// and was deleted with no backup and no message.

function outputOf(entries) {
  const out = mkdtempSync(join(tmpdir(), "viaduct-clean-others-"));
  for (const [path, content] of Object.entries({ "staged_extension/manifest.json": "{}", ...entries })) {
    mkdirSync(join(out, path, ".."), { recursive: true });
    writeFileSync(join(out, path), content);
  }
  return out;
}

test("--clean keeps the project made under the app's previous name", () => {
  const out = outputOf({
    [`MyExt/${RECORD_FILE}`]: '{"viaduct":2,"files":{}}',
    "MyExt/MyExt Extension/Mine.swift": "enum Mine {}\n",
    "MyExt.app/Contents/Info.plist": "x",
  });
  try {
    assert.equal(cleanOutputDir(out, "NewName"), null);
    assert.deepEqual(readdirSync(out), ["MyExt"], "the stale build and staging go, the project stays");
    assert.ok(existsSync(join(out, "MyExt", "MyExt Extension", "Mine.swift")));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("--clean keeps a project whose name differs only in case, or that an interrupted run set aside", () => {
  const out = outputOf({
    "Myext/Myext.xcodeproj/project.pbxproj": "x",
    ".Older.previous/Older Extension/Mine.swift": "enum Mine {}\n",
  });
  try {
    assert.equal(cleanOutputDir(out, "MyExt"), null);
    assert.deepEqual(readdirSync(out).sort(), [".Older.previous", "Myext"]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
