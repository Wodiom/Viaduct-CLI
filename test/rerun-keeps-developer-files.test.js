import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeNativeHandler } from "../dist/build/packager.js";
import { setAsidePreviousProject, hadNativeHooks, finishProject, settlePreviousProject, DEFAULT_HOOKS_SWIFT, HOOKS_FILE, RECORD_FILE, BACKUP_DIR } from "../dist/build/developer-files.js";

// `safari-web-extension-packager --force` deletes <output>/<App>/ before writing a
// fresh project, so a re-run into the same output dir used to drop every file the
// developer had added and every edit to the hooks. The previous project is now set
// aside, and its developer files come back into the new project with their targets.

const XCPROJ = (extraExtensionChildren = "") => `{
  "default-configuration": "Release",
  "files": [
    {
      "kind": "group",
      "path": "App",
      "children": [
        { "path": "AppDelegate.swift", "target-membership": [ "App/compile-sources" ] },
        { "path": "Info.plist" },
      ],
    }, {
      "kind": "group",
      "path": "App Extension",
      "children": [
${extraExtensionChildren}        { "path": "SafariWebExtensionHandler.swift", "target-membership": [ "App Extension/compile-sources" ] },
        { "path": "Info.plist" },
      ],
    },
  ],
  "targets": [
    {
      "name": "App",
      "build-phases": [
        "compile-sources",
        "resources",
      ],
    }, {
      "name": "App Extension",
      "build-phases": [
        "compile-sources",
        "resources",
      ],
    },
  ],
}
`;

// What the packager leaves in <output>/<App>/ before viaduct patches it.
function packagerOutput(outputDir) {
  const root = join(outputDir, "App");
  mkdirSync(join(root, "App"), { recursive: true });
  mkdirSync(join(root, "App Extension"), { recursive: true });
  mkdirSync(join(root, "App.xcodeproj"), { recursive: true });
  writeFileSync(join(root, "App.xcodeproj", "project.xcproj"), XCPROJ());
  writeFileSync(join(root, "App", "AppDelegate.swift"), "// app delegate\n");
  writeFileSync(join(root, "App", "Info.plist"), "<plist/>\n");
  writeFileSync(join(root, "App Extension", "Info.plist"), "<plist/>\n");
  writeFileSync(join(root, "App Extension", "SafariWebExtensionHandler.swift"), "// template\n");
  return join(root, "App.xcodeproj");
}

const nm = { chromeOrigin: "", allowHosts: [], nativeMessaging: true, brokerPort: 51234, brokerToken: "ab" };

function convertOnce(outputDir) {
  const prev = setAsidePreviousProject(outputDir, "App");
  const xcodeproj = packagerOutput(outputDir);
  writeNativeHandler(xcodeproj, { ...nm, nativeHooks: hadNativeHooks(prev) });
  return finishProject(prev, xcodeproj);
}

test("a re-run keeps the developer's files, their targets and the hooks", () => {
  const out = mkdtempSync(join(tmpdir(), "viaduct-rerun-"));
  const root = join(out, "App");
  try {
    convertOnce(out);
    assert.ok(existsSync(join(root, RECORD_FILE)), "the run records what it generated");

    // The developer's work: hook code, a Swift file in the extension target (added the
    // way Xcode lists it), notes outside any target, and an edit to a generated file.
    const hooks = DEFAULT_HOOKS_SWIFT.replace("return false", 'reply(["type": "pong"]); return true');
    writeFileSync(join(root, "App Extension", HOOKS_FILE), hooks);
    writeFileSync(join(root, "App Extension", "Mine.swift"), "enum Mine {}\n");
    const proj = join(root, "App.xcodeproj", "project.xcproj");
    writeFileSync(proj, readFileSync(proj, "utf-8").replace(
      '        { "path": "SafariWebExtensionHandler.swift"',
      '        { "path": "Mine.swift", "target-membership": [ "App Extension/compile-sources" ] },\n        { "path": "SafariWebExtensionHandler.swift"'));
    mkdirSync(join(root, "Notes"));
    writeFileSync(join(root, "Notes", "todo.txt"), "ship it\n");
    writeFileSync(join(root, "App", "AppDelegate.swift"), "// app delegate\n// my edit\n");

    const result = convertOnce(out);

    assert.equal(readFileSync(join(root, "App Extension", HOOKS_FILE), "utf-8"), hooks, "hook code survives");
    assert.equal(readFileSync(join(root, "App Extension", "Mine.swift"), "utf-8"), "enum Mine {}\n");
    assert.equal(readFileSync(join(root, "Notes", "todo.txt"), "utf-8"), "ship it\n");
    const next = readFileSync(proj, "utf-8");
    assert.match(next, /\{ "path": "Mine\.swift", "target-membership": \[ "App Extension\/compile-sources" \] \},/, "Mine.swift is back in its target");
    assert.equal(next.split(`"path": "${HOOKS_FILE}"`).length - 1, 1, "hooks registered once");

    // The generated file is regenerated, and the edit is saved rather than dropped.
    assert.equal(readFileSync(join(root, "App", "AppDelegate.swift"), "utf-8"), "// app delegate\n");
    const [stamp] = readdirSync(join(out, BACKUP_DIR));
    assert.equal(readFileSync(join(out, BACKUP_DIR, stamp, "App", "AppDelegate.swift"), "utf-8"), "// app delegate\n// my edit\n");
    assert.ok(result.backedUp.some((b) => b.rel === "App/AppDelegate.swift"));

    assert.deepEqual(result.kept.map((k) => k.rel).sort(), ["App Extension/Mine.swift", `App Extension/${HOOKS_FILE}`, "Notes/"].sort());
    assert.equal(existsSync(join(out, ".App.previous")), false, "the set-aside project is gone once carried over");
    const record = JSON.parse(readFileSync(join(root, RECORD_FILE), "utf-8")).files;
    assert.equal("App Extension/Mine.swift" in record, false, "developer files are never recorded as generated");
    assert.equal(`App Extension/${HOOKS_FILE}` in record, false, "nor is the hooks file");

    // A third run with nothing changed saves nothing.
    assert.deepEqual(convertOnce(out).backedUp, []);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a run that fails before the packager writes a project puts the previous one back", () => {
  const out = mkdtempSync(join(tmpdir(), "viaduct-rerun-"));
  const root = join(out, "App");
  try {
    convertOnce(out);
    writeFileSync(join(root, "App Extension", "Mine.swift"), "enum Mine {}\n");
    const prev = setAsidePreviousProject(out, "App");
    assert.equal(existsSync(root), false);
    settlePreviousProject(prev);
    assert.equal(readFileSync(join(root, "App Extension", "Mine.swift"), "utf-8"), "enum Mine {}\n");
    assert.equal(existsSync(join(out, ".App.previous")), false);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
