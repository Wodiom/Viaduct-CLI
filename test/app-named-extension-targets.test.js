import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchProjectBundleIds, unsandboxAppTarget, grantDownloadsFolder } from "../dist/build/packager.js";

// The packager names the app target "<id prefix>.<app name>" and the appex
// "<bundle id>.Extension". An app named "Extension", which is also the name every
// emoji- or symbol-only extension name falls back to, gets an app id ending in
// ".Extension" too, and the patchers took it for the appex: the app stayed sandboxed
// under a native-messaging broker, got the appex's Downloads grant, or, with a custom
// --bundle-id, was given the appex's id.

// The shape Xcode 27's packager writes for --app-name Extension --macos-only.
const xcproj = (appId, appexId) => `{
  "targets": [
    {
      "name": "Extension",
      "id": "7DF2763430D331A4002AD737",
      "product": "Products/Extension.app",
      "product-type": "application",
      "build-phases": [
        "compile-sources",
        {
          "kind": "copy",
          "name": "Embed Foundation Extensions",
          "bundle-base-path": "plugins-directory",
        },
      ],
      "build-settings": {
        "ENABLE_APP_SANDBOX": "YES",
        "ENABLE_OUTGOING_NETWORK_CONNECTIONS": "YES",
        "PRODUCT_BUNDLE_IDENTIFIER": "${appId}",
      },
    }, {
      "name": "Extension Extension",
      "id": "7DF2764F30D331A5002AD737",
      "product": "Products/Extension Extension.appex",
      "product-type": "app-extension",
      "build-settings": {
        "ENABLE_APP_SANDBOX": "YES",
        "PRODUCT_BUNDLE_IDENTIFIER": "${appexId}",
      },
    },
  ],
  "build-settings": {
    "ENABLE_USER_SCRIPT_SANDBOXING": "YES",
  },
}
`;

// The same two targets as an Xcode 26 project.pbxproj writes their build configurations.
const pbxproj = (appId, appexId) => `
		7DF2765C30D331A5002AD737 /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				ENABLE_APP_SANDBOX = YES;
				PRODUCT_BUNDLE_IDENTIFIER = ${appId};
			};
			name = Release;
		};
		7DF2765D30D331A5002AD737 /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				ENABLE_APP_SANDBOX = YES;
				PRODUCT_BUNDLE_IDENTIFIER = ${appexId};
			};
			name = Release;
		};
`;

function project(name, content) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-appex-"));
  const xcodeproj = join(dir, "Extension.xcodeproj");
  mkdirSync(xcodeproj);
  writeFileSync(join(xcodeproj, name), content);
  return { dir, xcodeproj, read: () => readFileSync(join(xcodeproj, name), "utf-8") };
}

function xcprojBlock(content, target) {
  const i = content.indexOf(`"name": "${target}"`);
  const s = content.indexOf('"build-settings": {', i);
  return content.slice(s, content.indexOf("}", s));
}

const pbxBlocks = (content) => content.split("isa = XCBuildConfiguration;").slice(1);

test("xcproj: the app named Extension is unsandboxed and the appex alone gets Downloads", () => {
  const { dir, xcodeproj, read } = project("project.xcproj", xcproj("com.viaduct.Extension", "com.viaduct.Extension.Extension"));
  try {
    patchProjectBundleIds(xcodeproj, "com.viaduct.Extension");
    unsandboxAppTarget(xcodeproj, "com.viaduct.Extension");
    grantDownloadsFolder(xcodeproj, "com.viaduct.Extension");
    const app = xcprojBlock(read(), "Extension");
    const appex = xcprojBlock(read(), "Extension Extension");
    assert.match(app, /"PRODUCT_BUNDLE_IDENTIFIER": "com\.viaduct\.Extension",/);
    assert.match(app, /"ENABLE_APP_SANDBOX": "NO",/);
    assert.doesNotMatch(app, /DOWNLOADS_FOLDER/);
    assert.match(appex, /"PRODUCT_BUNDLE_IDENTIFIER": "com\.viaduct\.Extension\.Extension",/);
    assert.match(appex, /"ENABLE_APP_SANDBOX": "YES",/);
    assert.match(appex, /"ENABLE_FILE_ACCESS_DOWNLOADS_FOLDER": "readwrite",/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("xcproj: a custom bundle id with an app named Extension keeps the two ids apart", () => {
  const { dir, xcodeproj, read } = project("project.xcproj", xcproj("com.acme.Extension", "com.acme.tool.Extension"));
  try {
    patchProjectBundleIds(xcodeproj, "com.acme.tool");
    assert.match(xcprojBlock(read(), "Extension"), /"PRODUCT_BUNDLE_IDENTIFIER": "com\.acme\.tool",/);
    assert.match(xcprojBlock(read(), "Extension Extension"), /"PRODUCT_BUNDLE_IDENTIFIER": "com\.acme\.tool\.Extension",/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pbxproj: a custom bundle id with an app named Extension keeps the two ids apart", () => {
  const { dir, xcodeproj, read } = project("project.pbxproj", pbxproj("com.acme.Extension", "com.acme.tool.Extension"));
  try {
    patchProjectBundleIds(xcodeproj, "com.acme.tool");
    const [app, appex] = pbxBlocks(read());
    assert.match(app, /PRODUCT_BUNDLE_IDENTIFIER = "com\.acme\.tool";/);
    assert.match(appex, /PRODUCT_BUNDLE_IDENTIFIER = "?com\.acme\.tool\.Extension"?;/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pbxproj: the app named Extension is unsandboxed and the appex alone gets Downloads", () => {
  const { dir, xcodeproj, read } = project("project.pbxproj", pbxproj("com.viaduct.Extension", "com.viaduct.Extension.Extension"));
  try {
    patchProjectBundleIds(xcodeproj, "com.viaduct.Extension");
    unsandboxAppTarget(xcodeproj, "com.viaduct.Extension");
    grantDownloadsFolder(xcodeproj, "com.viaduct.Extension");
    const [app, appex] = pbxBlocks(read());
    assert.match(app, /ENABLE_APP_SANDBOX = NO;/);
    assert.doesNotMatch(app, /DOWNLOADS_FOLDER/);
    assert.match(appex, /ENABLE_APP_SANDBOX = YES;/);
    assert.match(appex, /ENABLE_FILE_ACCESS_DOWNLOADS_FOLDER = readwrite;/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
