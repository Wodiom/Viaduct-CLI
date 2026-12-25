import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAsidePreviousProject, finishProject } from "../dist/build/developer-files.js";

// Every .xcodeproj at the top of the project directory was taken for the generated
// one, so a second project the developer kept there (a helper tool, a framework) was
// deleted by the next run without being saved or named.

function convertOnce(out) {
  const prev = setAsidePreviousProject(out, "App");
  const xcodeproj = join(out, "App", "App.xcodeproj");
  mkdirSync(xcodeproj, { recursive: true });
  writeFileSync(join(xcodeproj, "project.xcproj"), '{\n  "files": [\n  ],\n  "targets": [\n  ],\n}\n');
  return finishProject(prev, xcodeproj);
}

test("a re-run keeps an Xcode project the developer added next to the generated one", () => {
  const out = mkdtempSync(join(tmpdir(), "viaduct-second-proj-"));
  try {
    convertOnce(out);
    const helper = join(out, "App", "Helper.xcodeproj", "project.pbxproj");
    mkdirSync(join(helper, ".."));
    writeFileSync(helper, "// helper\n");
    for (let run = 1; run <= 2; run++) {
      const { kept } = convertOnce(out);
      assert.equal(readFileSync(helper, "utf-8"), "// helper\n", `run ${run}`);
      assert.deepEqual(kept.map((k) => k.rel), ["Helper.xcodeproj/"], `run ${run}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
