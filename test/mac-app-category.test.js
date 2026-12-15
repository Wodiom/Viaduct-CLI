import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAppCategory, normalizeAppCategory } from "../dist/build/archive.js";

// App Store Connect rejects a Mac app whose Info.plist has no LSApplicationCategoryType,
// and the packager's project sets none. An archive adds it to the Mac app target only:
// the target that sets NSPrincipalClass to NSApplication, never the appex or iOS app.

function project(name, content) {
  const dir = mkdtempSync(join(tmpdir(), "aq-category-"));
  const proj = join(dir, "App.xcodeproj");
  mkdirSync(proj);
  writeFileSync(join(proj, name), content);
  return { dir, file: join(proj, name), proj };
}

const XCPROJ = `{
  "targets": [
    {
      "name": "App (macOS)",
      "build-settings": {
        "GENERATE_INFOPLIST_FILE": "YES",
        "INFOPLIST_KEY_CFBundleDisplayName": "App",
        "INFOPLIST_KEY_NSPrincipalClass": "NSApplication",
        "PRODUCT_BUNDLE_IDENTIFIER": "com.example.app",
      },
    }, {
      "name": "App Extension (macOS)",
      "build-settings": {
        "GENERATE_INFOPLIST_FILE": "YES",
        "INFOPLIST_KEY_CFBundleDisplayName": "App Extension",
        "PRODUCT_BUNDLE_IDENTIFIER": "com.example.app.Extension",
      },
    }, {
      "name": "App (iOS)",
      "build-settings": {
        "GENERATE_INFOPLIST_FILE": "YES",
        "INFOPLIST_KEY_CFBundleDisplayName": "App",
        "INFOPLIST_KEY_UILaunchStoryboardName": "LaunchScreen",
        "PRODUCT_BUNDLE_IDENTIFIER": "com.example.app",
      },
    },
  ],
}
`;

test("Xcode 27 project: only the Mac app target gets the category", () => {
  const { dir, file, proj } = project("project.xcproj", XCPROJ);
  try {
    assert.equal(setAppCategory(proj, "public.app-category.utilities"), true);
    const out = readFileSync(file, "utf-8");
    assert.equal(out.match(/INFOPLIST_KEY_LSApplicationCategoryType/g)?.length, 1);
    assert.match(
      out,
      /"INFOPLIST_KEY_CFBundleDisplayName": "App",\n\s+"INFOPLIST_KEY_LSApplicationCategoryType": "public\.app-category\.utilities",\n\s+"INFOPLIST_KEY_NSPrincipalClass": "NSApplication",/,
    );
    // A second run replaces the value instead of adding another key.
    setAppCategory(proj, "public.app-category.developer-tools");
    const again = readFileSync(file, "utf-8");
    assert.equal(again.match(/INFOPLIST_KEY_LSApplicationCategoryType/g)?.length, 1);
    assert.match(again, /"INFOPLIST_KEY_LSApplicationCategoryType": "public\.app-category\.developer-tools"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PBXPROJ = `/* Begin XCBuildConfiguration section */
		AAAAAAAAAAAAAAAAAAAAAAAA /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				GENERATE_INFOPLIST_FILE = YES;
				INFOPLIST_KEY_NSMainStoryboardFile = Main;
				INFOPLIST_KEY_NSPrincipalClass = NSApplication;
				PRODUCT_BUNDLE_IDENTIFIER = com.example.app;
			};
			name = Release;
		};
		BBBBBBBBBBBBBBBBBBBBBBBB /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				GENERATE_INFOPLIST_FILE = YES;
				PRODUCT_BUNDLE_IDENTIFIER = com.example.app.Extension;
			};
			name = Release;
		};
/* End XCBuildConfiguration section */
`;

test("pbxproj project: the Mac app's build settings get the category, once", () => {
  const { dir, file, proj } = project("project.pbxproj", PBXPROJ);
  try {
    assert.equal(setAppCategory(proj, "public.app-category.productivity"), true);
    setAppCategory(proj, "public.app-category.productivity");
    const out = readFileSync(file, "utf-8");
    assert.equal(out.match(/INFOPLIST_KEY_LSApplicationCategoryType/g)?.length, 1);
    assert.match(
      out,
      /\t\t\t\tINFOPLIST_KEY_NSPrincipalClass = NSApplication;\n\t\t\t\tINFOPLIST_KEY_LSApplicationCategoryType = "public\.app-category\.productivity";\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com\.example\.app;/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a project with no Mac app target reports that nothing was set", () => {
  const { dir, proj } = project("project.xcproj", XCPROJ.replace('"INFOPLIST_KEY_NSPrincipalClass": "NSApplication",', ""));
  try {
    assert.equal(setAppCategory(proj, "public.app-category.productivity"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--app-category takes the short name or the full UTI", () => {
  assert.equal(normalizeAppCategory("utilities"), "public.app-category.utilities");
  assert.equal(normalizeAppCategory("Developer-Tools"), "public.app-category.developer-tools");
  assert.equal(normalizeAppCategory("public.app-category.healthcare-fitness"), "public.app-category.healthcare-fitness");
  assert.equal(normalizeAppCategory("my stuff"), null);
  assert.equal(normalizeAppCategory("com.example.category"), null);
});
