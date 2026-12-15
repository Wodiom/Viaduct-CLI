import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeICloudSyncEntitlements, addKvstoreEntitlement, ICLOUD_ENTITLEMENTS_FILE } from "../dist/build/icloud-sync.js";
import { writeNativeHandler } from "../dist/build/packager.js";

// --icloud-sync gives every app and appex target (macOS and iOS) the iCloud
// key-value store entitlement, all naming the app's store so the app and the
// extension share it, and generates the native handler's __c2sSync op even when
// nothing else needs a handler.

const KEY = "com.apple.developer.ubiquity-kvstore-identifier";

function block(id, extra = "") {
  return `      "build-settings": {
        "CODE_SIGN_STYLE": "Automatic",${extra}
        "PRODUCT_BUNDLE_IDENTIFIER": "${id}",
        "PRODUCT_NAME": "Probe",
      },`;
}

function project(format, content) {
  const root = mkdtempSync(join(tmpdir(), "icloud-ent-"));
  const xcodeproj = join(root, "Probe.xcodeproj");
  mkdirSync(xcodeproj);
  writeFileSync(join(xcodeproj, format === "xcproj" ? "project.xcproj" : "project.pbxproj"), content);
  return { root, xcodeproj, read: () => readFileSync(join(xcodeproj, format === "xcproj" ? "project.xcproj" : "project.pbxproj"), "utf-8") };
}

test("Xcode 27 project: every target names the entitlements file", () => {
  const xcproj = `{
  "targets": [
    {
${block("com.viaduct.test.probe")}
    }, {
${block("com.viaduct.test.probe")}
    }, {
${block("com.viaduct.test.probe.Extension")}
    }, {
${block("com.viaduct.test.probe.Extension")}
    },
  ],
  "build-settings": {
    "ALWAYS_SEARCH_USER_PATHS": "NO",
  },
}
`;
  const p = project("xcproj", xcproj);
  try {
    assert.equal(writeICloudSyncEntitlements(p.xcodeproj, "com.viaduct.test.probe"), 4);
    const out = p.read();
    assert.equal(out.match(new RegExp(`"CODE_SIGN_ENTITLEMENTS": "${ICLOUD_ENTITLEMENTS_FILE}"`, "g")).length, 4);
    // The project-level settings block has no bundle id and stays as it was.
    assert.match(out, /"build-settings": \{\n    "ALWAYS_SEARCH_USER_PATHS": "NO",\n  \}/);
    const ent = readFileSync(join(p.root, ICLOUD_ENTITLEMENTS_FILE), "utf-8");
    assert.match(ent, new RegExp(`<key>${KEY.replace(/\./g, "\\.")}</key>\\s*<string>\\$\\(TeamIdentifierPrefix\\)com\\.viaduct\\.test\\.probe</string>`));
    // Idempotent: a second pass doesn't add the setting twice.
    writeICloudSyncEntitlements(p.xcodeproj, "com.viaduct.test.probe");
    assert.equal(p.read().match(/CODE_SIGN_ENTITLEMENTS/g).length, 4);
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("pbxproj project: target configurations get CODE_SIGN_ENTITLEMENTS, the project ones don't", () => {
  const pbx = `		AAA /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				ALWAYS_SEARCH_USER_PATHS = NO;
			};
			name = Release;
		};
		BBB /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				ENABLE_APP_SANDBOX = YES;
				PRODUCT_BUNDLE_IDENTIFIER = "com.viaduct.test.probe.Extension";
			};
			name = Release;
		};
		CCC /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				ENABLE_APP_SANDBOX = YES;
				PRODUCT_BUNDLE_IDENTIFIER = "com.viaduct.test.probe";
			};
			name = Release;
		};
`;
  const p = project("pbxproj", pbx);
  try {
    assert.equal(writeICloudSyncEntitlements(p.xcodeproj, "com.viaduct.test.probe"), 2);
    const out = p.read();
    assert.equal(out.match(/CODE_SIGN_ENTITLEMENTS = "viaduct-icloud-sync\.entitlements";/g).length, 2);
    assert.match(out, /buildSettings = \{\n\t\t\t\tALWAYS_SEARCH_USER_PATHS = NO;\n\t\t\t\};/);
    assert.ok(existsSync(join(p.root, ICLOUD_ENTITLEMENTS_FILE)));
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("a target that already has an entitlements file gets the key added to it", () => {
  const p = project("xcproj", `{
  "targets": [
    {
${block("com.viaduct.test.probe", `\n        "CODE_SIGN_ENTITLEMENTS": "macOS (App)/Probe.entitlements",`)}
    },
  ],
}
`);
  try {
    mkdirSync(join(p.root, "macOS (App)"));
    const existing = join(p.root, "macOS (App)", "Probe.entitlements");
    writeFileSync(existing, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>com.apple.security.app-sandbox</key>
	<true/>
</dict>
</plist>
`);
    writeICloudSyncEntitlements(p.xcodeproj, "com.viaduct.test.probe");
    const ent = readFileSync(existing, "utf-8");
    assert.match(ent, /<key>com\.apple\.security\.app-sandbox<\/key>\s*<true\/>/);
    assert.ok(ent.includes(`<key>${KEY}</key>\n\t<string>$(TeamIdentifierPrefix)com.viaduct.test.probe</string>\n</dict>`), ent);
    assert.ok(!existsSync(join(p.root, ICLOUD_ENTITLEMENTS_FILE)), "no unused shared file");
    assert.match(p.read(), /"CODE_SIGN_ENTITLEMENTS": "macOS \(App\)\/Probe\.entitlements"/);
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("an existing key-value store identifier is repointed at the app's store", () => {
  const out = addKvstoreEntitlement(`<dict>\n\t<key>${KEY}</key>\n\t<string>$(TeamIdentifierPrefix)$(CFBundleIdentifier)</string>\n</dict>`, "$(TeamIdentifierPrefix)com.a");
  assert.equal(out.match(new RegExp(KEY.replace(/\./g, "\\."), "g")).length, 1);
  assert.ok(out.includes("<string>$(TeamIdentifierPrefix)com.a</string>"));
});

function handlerProject() {
  const root = mkdtempSync(join(tmpdir(), "icloud-swift-"));
  const xcodeproj = join(root, "Probe.xcodeproj");
  mkdirSync(xcodeproj);
  mkdirSync(join(root, "Shared (Extension)"));
  const swift = join(root, "Shared (Extension)", "SafariWebExtensionHandler.swift");
  writeFileSync(swift, "// packager's echo handler\n");
  return { root, xcodeproj, swift };
}

test("the native handler is generated for --icloud-sync alone, with the __c2sSync op", () => {
  const p = handlerProject();
  try {
    writeNativeHandler(p.xcodeproj, { chromeOrigin: "", allowHosts: [], nativeMessaging: false, icloudSync: true });
    const src = readFileSync(p.swift, "utf-8");
    assert.match(src, /if dict\["__c2sSync"\] != nil \{\n\s+self\.handleSync\(context, dict\)\n\s+return\n\s+\}/);
    assert.match(src, /extension SafariWebExtensionHandler \{\n\s+func handleSync\(_ context: NSExtensionContext, _ dict: \[String: Any\]\)/);
    assert.match(src, /NSUbiquitousKeyValueStore\.default/);
    for (const op of ["getAll", "get", "set", "remove", "clear"]) assert.ok(src.includes(`case "${op}":`), op);
    // synchronize() before reading and again after writing.
    assert.equal(src.match(/store\.synchronize\(\)/g).length, 2);
    assert.ok(!/\\\(/.test(src), "no Swift string interpolation survives the JS template");
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("without --icloud-sync the handler has no sync op, and nothing needing one writes none", () => {
  const p = handlerProject();
  try {
    writeNativeHandler(p.xcodeproj, { chromeOrigin: "", allowHosts: [], nativeMessaging: false });
    assert.equal(readFileSync(p.swift, "utf-8"), "// packager's echo handler\n");
    writeNativeHandler(p.xcodeproj, { chromeOrigin: "", allowHosts: [], nativeMessaging: false, downloads: true });
    const src = readFileSync(p.swift, "utf-8");
    assert.ok(!src.includes("__c2sSync"));
    assert.ok(!src.includes("NSUbiquitousKeyValueStore"));
    assert.match(src, /return\n        \}\n\n        guard dict\["__c2sProxy"\]/, "dispatch unchanged");
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});
