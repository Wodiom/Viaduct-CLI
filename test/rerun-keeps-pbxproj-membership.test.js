import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { writeNativeHandler } from "../dist/build/packager.js";
import { setAsidePreviousProject, hadNativeHooks, finishProject, HOOKS_FILE, BACKUP_DIR } from "../dist/build/developer-files.js";

// Up to Xcode 26 the packager writes project.pbxproj. A project converted before
// viaduct kept a record of its own files has none, and the docs then told developers
// to put native code in SafariWebExtensionHandler.swift itself. A re-run must put
// their added files back in the extension's Sources phase and save, not silently
// drop, their edited handler.

const pbxproj = ({ mine }) => `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 77;
	objects = {

/* Begin PBXBuildFile section */
		B10000000000000000000001 /* SafariWebExtensionHandler.swift in Sources */ = {isa = PBXBuildFile; fileRef = F10000000000000000000001 /* SafariWebExtensionHandler.swift */; };
${mine ? "\t\tB10000000000000000000002 /* Mine.swift in Sources */ = {isa = PBXBuildFile; fileRef = F10000000000000000000002 /* Mine.swift */; };\n" : ""}/* End PBXBuildFile section */

/* Begin PBXFileReference section */
		F10000000000000000000001 /* SafariWebExtensionHandler.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = SafariWebExtensionHandler.swift; sourceTree = "<group>"; };
		F10000000000000000000003 /* bg.js */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.javascript; name = bg.js; path = ../../staged_extension/bg.js; sourceTree = "<group>"; };
${mine ? "\t\tF10000000000000000000002 /* Mine.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = Mine.swift; sourceTree = \"<group>\"; };\n" : ""}/* End PBXFileReference section */

/* Begin PBXGroup section */
		A10000000000000000000001 = {
			isa = PBXGroup;
			children = (
				A10000000000000000000002 /* App Extension */,
			);
			sourceTree = "<group>";
		};
		A10000000000000000000002 /* App Extension */ = {
			isa = PBXGroup;
			children = (
				A10000000000000000000003 /* Resources */,
				F10000000000000000000001 /* SafariWebExtensionHandler.swift */,
${mine ? "\t\t\t\tF10000000000000000000002 /* Mine.swift */,\n" : ""}			);
			path = "App Extension";
			sourceTree = "<group>";
		};
		A10000000000000000000003 /* Resources */ = {
			isa = PBXGroup;
			children = (
				F10000000000000000000003 /* bg.js */,
			);
			name = Resources;
			path = "App Extension";
			sourceTree = SOURCE_ROOT;
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		C10000000000000000000001 /* App Extension */ = {
			isa = PBXNativeTarget;
			buildPhases = (
				D10000000000000000000001 /* Sources */,
			);
			name = "App Extension";
			productType = "com.apple.product-type.app-extension";
		};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		E10000000000000000000001 /* Project object */ = {
			isa = PBXProject;
			mainGroup = A10000000000000000000001;
			targets = (
				C10000000000000000000001 /* App Extension */,
			);
		};
/* End PBXProject section */

/* Begin PBXSourcesBuildPhase section */
		D10000000000000000000001 /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
				B10000000000000000000001 /* SafariWebExtensionHandler.swift in Sources */,
${mine ? "\t\t\t\tB10000000000000000000002 /* Mine.swift in Sources */,\n" : ""}			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXSourcesBuildPhase section */
	};
	rootObject = E10000000000000000000001 /* Project object */;
}
`;

function writeProject(outputDir, { mine, handler }) {
  const root = join(outputDir, "App");
  mkdirSync(join(root, "App Extension"), { recursive: true });
  mkdirSync(join(root, "App.xcodeproj"), { recursive: true });
  writeFileSync(join(root, "App.xcodeproj", "project.pbxproj"), pbxproj({ mine }));
  writeFileSync(join(root, "App Extension", "SafariWebExtensionHandler.swift"), handler);
  if (mine) writeFileSync(join(root, "App Extension", "Mine.swift"), "enum Mine {}\n");
  return join(root, "App.xcodeproj");
}

const plist = (path) => JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf-8" }));

test("an Xcode 26 project made before the record keeps the developer's files and their Sources phase", () => {
  const out = mkdtempSync(join(tmpdir(), "viaduct-pbx-"));
  try {
    writeProject(out, { mine: true, handler: "// my native code, written where the old docs said\n" });
    const prev = setAsidePreviousProject(out, "App");
    assert.equal(hadNativeHooks(prev), false);
    const xcodeproj = writeProject(out, { mine: false, handler: "// template\n" });
    writeNativeHandler(xcodeproj, { chromeOrigin: "", allowHosts: [], nativeMessaging: true, brokerPort: 51234, brokerToken: "ab" });
    const result = finishProject(prev, xcodeproj);

    assert.equal(readFileSync(join(out, "App", "App Extension", "Mine.swift"), "utf-8"), "enum Mine {}\n");
    const doc = plist(join(xcodeproj, "project.pbxproj")); // still a valid plist
    const objs = doc.objects;
    const refFor = (path) => Object.keys(objs).find((id) => objs[id].isa === "PBXFileReference" && objs[id].path === path);
    const sources = objs.D10000000000000000000001.files.map((id) => objs[id].fileRef);
    for (const path of ["Mine.swift", HOOKS_FILE]) {
      const ref = refFor(path);
      assert.ok(ref, `${path} referenced`);
      assert.ok(objs.A10000000000000000000002.children.includes(ref), `${path} sits in the extension's group`);
      assert.ok(sources.includes(ref), `${path} compiles into the extension`);
    }

    // The handler is regenerated; the developer's version is saved, not lost.
    assert.match(readFileSync(join(out, "App", "App Extension", "SafariWebExtensionHandler.swift"), "utf-8"), /ViaductNativeHooks\.handle/);
    const [stamp] = readdirSync(join(out, BACKUP_DIR));
    assert.equal(readFileSync(join(out, BACKUP_DIR, stamp, "App Extension", "SafariWebExtensionHandler.swift"), "utf-8"), "// my native code, written where the old docs said\n");
    assert.deepEqual(result.backedUp.map((b) => b.rel), ["App Extension/SafariWebExtensionHandler.swift"]);
    assert.equal(existsSync(join(out, ".App.previous")), false);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
