import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeNativeHandler } from "../dist/build/packager.js";
import { DEFAULT_HOOKS_SWIFT, HOOKS_FILE } from "../dist/build/developer-files.js";

// SafariWebExtensionHandler.swift is regenerated on every run, so the docs used to
// send developers into a file viaduct then overwrote. Their native code now lives in
// ViaductNativeHooks.swift, written next to the handler once, compiled into the same
// targets, and never overwritten.

const XCPROJ = `{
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
        {
          "kind": "group",
          "path": "<PROJECT>/App Extension",
          "name": "Resources",
          "children": [
            { "path": "../../staged_extension/manifest.json", "target-membership": [ "App Extension/resources" ] },
          ],
        },
        { "path": "SafariWebExtensionHandler.swift", "target-membership": [ "App Extension/compile-sources" ] },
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
      "build-settings": {
        "PRODUCT_BUNDLE_IDENTIFIER": "com.viaduct.test.app",
      },
    }, {
      "name": "App Extension",
      "build-phases": [
        "compile-sources",
        "resources",
      ],
      "build-settings": {
        "PRODUCT_BUNDLE_IDENTIFIER": "com.viaduct.test.app.Extension",
      },
    },
  ],
}
`;

function project() {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-hooks-"));
  mkdirSync(join(dir, "App"));
  mkdirSync(join(dir, "App Extension"));
  mkdirSync(join(dir, "App.xcodeproj"));
  writeFileSync(join(dir, "App.xcodeproj", "project.xcproj"), XCPROJ);
  writeFileSync(join(dir, "App Extension", "SafariWebExtensionHandler.swift"), "// template echo handler\n");
  return { dir, xcodeproj: join(dir, "App.xcodeproj"), hooks: join(dir, "App Extension", HOOKS_FILE) };
}

const opts = { chromeOrigin: "", allowHosts: [], nativeMessaging: true, brokerPort: 51234, brokerToken: "deadbeef" };

test("the hooks file is written next to the handler and compiled into the handler's targets", () => {
  const { dir, xcodeproj, hooks } = project();
  try {
    writeNativeHandler(xcodeproj, opts);
    assert.equal(readFileSync(hooks, "utf-8"), DEFAULT_HOOKS_SWIFT);
    assert.match(DEFAULT_HOOKS_SWIFT, /static func handle\(_ message: Any\?, context: NSExtensionContext, reply: @escaping \(Any\) -> Void\) -> Bool \{\n\s*return false/);
    const proj = readFileSync(join(xcodeproj, "project.xcproj"), "utf-8");
    assert.match(proj, /\{ "path": "ViaductNativeHooks\.swift", "target-membership": \[ "App Extension\/compile-sources" \] \},/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("regenerating the handler keeps the developer's hooks and registers them once", () => {
  const { dir, xcodeproj, hooks } = project();
  try {
    writeNativeHandler(xcodeproj, opts);
    const mine = DEFAULT_HOOKS_SWIFT.replace("return false", 'reply(["type": "pong"]); return true');
    writeFileSync(hooks, mine);
    writeNativeHandler(xcodeproj, opts);
    assert.equal(readFileSync(hooks, "utf-8"), mine);
    const proj = readFileSync(join(xcodeproj, "project.xcproj"), "utf-8");
    assert.equal(proj.split('"path": "ViaductNativeHooks.swift"').length - 1, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hooks file from the previous project keeps the handler that calls it", () => {
  const { dir, xcodeproj, hooks } = project();
  const handler = join(dir, "App Extension", "SafariWebExtensionHandler.swift");
  try {
    // No proxy hosts, native messaging or downloads: without hooks nothing is written.
    writeNativeHandler(xcodeproj, { chromeOrigin: "", allowHosts: [], nativeMessaging: false });
    assert.equal(readFileSync(handler, "utf-8"), "// template echo handler\n");
    assert.equal(existsSync(hooks), false);
    writeNativeHandler(xcodeproj, { chromeOrigin: "", allowHosts: [], nativeMessaging: false, nativeHooks: true });
    assert.match(readFileSync(handler, "utf-8"), /ViaductNativeHooks\.handle\(/);
    assert.equal(existsSync(hooks), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
