import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAsidePreviousProject, finishProject, RECORD_FILE, BACKUP_DIR } from "../dist/build/developer-files.js";

// On a case-insensitive volume "Myext" finds the project an earlier run wrote as
// "MyExt". Its files went back to "MyExt Extension/", which lands in the new "Myext
// Extension/", and the record of generated files, taken from a listing afterwards,
// then held the developer's Swift under the new spelling. The run after that deleted
// it as viaduct's own, without a word.

const project = (app) => `{
  "files": [
    {
      "kind": "group",
      "path": "${app} Extension",
      "children": [
        { "path": "SafariWebExtensionHandler.swift", "target-membership": [ "${app} Extension/compile-sources" ] },
      ],
    },
  ],
  "targets": [
    {
      "name": "${app} Extension",
      "build-phases": [
        "compile-sources",
      ],
    },
  ],
}
`;

function convertOnce(out, app) {
  const prev = setAsidePreviousProject(out, app);
  const root = join(out, app);
  mkdirSync(join(root, `${app} Extension`), { recursive: true });
  mkdirSync(join(root, `${app}.xcodeproj`));
  writeFileSync(join(root, `${app}.xcodeproj`, "project.xcproj"), project(app));
  writeFileSync(join(root, `${app} Extension`, "SafariWebExtensionHandler.swift"), "// template\n");
  return finishProject(prev, join(root, `${app}.xcodeproj`));
}

function addMine(root, app) {
  writeFileSync(join(root, `${app} Extension`, "Mine.swift"), "enum Mine {}\n");
  const proj = join(root, `${app}.xcodeproj`, "project.xcproj");
  writeFileSync(proj, readFileSync(proj, "utf-8").replace(
    '        { "path": "SafariWebExtensionHandler.swift"',
    `        { "path": "Mine.swift", "target-membership": [ "${app} Extension/compile-sources" ] },\n        { "path": "SafariWebExtensionHandler.swift"`));
}

const caseInsensitive = (() => {
  const d = mkdtempSync(join(tmpdir(), "viaduct-case-"));
  writeFileSync(join(d, "A"), "");
  const yes = existsSync(join(d, "a"));
  rmSync(d, { recursive: true, force: true });
  return yes;
})();
const skip = caseInsensitive ? false : "needs a case-insensitive volume";

test("a name that only changes case keeps developer files and targets on every later run", { skip }, () => {
  const out = mkdtempSync(join(tmpdir(), "viaduct-case-rename-"));
  try {
    convertOnce(out, "MyExt");
    addMine(join(out, "MyExt"), "MyExt");
    for (let run = 1; run <= 3; run++) {
      const { kept } = convertOnce(out, "Myext");
      assert.deepEqual(readdirSync(out).filter((n) => n !== BACKUP_DIR), ["Myext"], `run ${run}`);
      const root = join(out, "Myext");
      assert.equal(readFileSync(join(root, "Myext Extension", "Mine.swift"), "utf-8"), "enum Mine {}\n", `run ${run}`);
      assert.match(readFileSync(join(root, "Myext.xcodeproj", "project.xcproj"), "utf-8"),
        /"Mine\.swift", "target-membership": \[ "Myext Extension\/compile-sources" \]/, `run ${run}`);
      assert.deepEqual(kept.map((k) => [k.rel, k.lostTargets]), [["Myext Extension/Mine.swift", false]], `run ${run}`);
      const record = JSON.parse(readFileSync(join(root, RECORD_FILE), "utf-8")).files;
      assert.deepEqual(Object.keys(record).filter((rel) => /mine/i.test(rel)), [], `run ${run}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("developer Swift an older record lists as generated is saved, not deleted", () => {
  const out = mkdtempSync(join(tmpdir(), "viaduct-case-rename-"));
  try {
    convertOnce(out, "App");
    const root = join(out, "App");
    addMine(root, "App");
    const record = JSON.parse(readFileSync(join(root, RECORD_FILE), "utf-8"));
    record.viaduct = 1;
    record.files["App Extension/Mine.swift"] = createHash("sha256").update("enum Mine {}\n").digest("hex");
    writeFileSync(join(root, RECORD_FILE), JSON.stringify(record));
    const { backedUp } = convertOnce(out, "App");
    const saved = backedUp.find((b) => b.rel === "App Extension/Mine.swift");
    assert.ok(saved, "Mine.swift was dropped without being named");
    assert.equal(readFileSync(saved.to, "utf-8"), "enum Mine {}\n");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
