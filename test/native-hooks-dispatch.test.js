import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeNativeHandler } from "../dist/build/packager.js";

// The generated handler hands every message that isn't one of viaduct's own
// envelopes to ViaductNativeHooks.handle, and only those: a proxy, native-messaging
// or downloads envelope must keep reaching its own case, whatever else it carries.

function generatedHandler() {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-dispatch-"));
  try {
    mkdirSync(join(dir, "Ext"));
    const handler = join(dir, "Ext", "SafariWebExtensionHandler.swift");
    writeFileSync(handler, "// template\n");
    writeNativeHandler(join(dir, "App.xcodeproj"), { chromeOrigin: "", allowHosts: ["api.example.com"], nativeMessaging: true, downloads: true, brokerPort: 51234, brokerToken: "ab" });
    return readFileSync(handler, "utf-8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function body(swift, signature) {
  const start = swift.indexOf(signature);
  assert.ok(start >= 0, `${signature} present`);
  let depth = 0;
  for (let i = swift.indexOf("{", start); i < swift.length; i++) {
    if (swift[i] === "{") depth++;
    else if (swift[i] === "}" && --depth === 0) return swift.slice(start, i + 1);
  }
  assert.fail(`${signature} never closes`);
}

const swift = generatedHandler();

test("messages that aren't viaduct's go to the hook before any envelope case", () => {
  const begin = body(swift, "func beginRequest(with context: NSExtensionContext)");
  const gate = begin.indexOf("guard let dict = message as? [String: Any], Self.isViaductEnvelope(dict) else {\n            self.handleDeveloper(context, message)\n            return\n        }");
  assert.ok(gate >= 0, "non-envelope messages (and non-dictionaries) are routed to handleDeveloper");
  for (const key of ["__c2sDownload", "__c2sNM", "__c2sProxy"]) {
    const at = begin.indexOf(`dict["${key}"]`);
    assert.ok(at > gate, `${key} is dispatched after the developer gate, so it never reaches the hook`);
  }
  assert.equal(begin.split("handleDeveloper").length - 1, 1, "no other path reaches the hook");
});

test("any __c2s key marks a viaduct envelope", () => {
  const check = body(swift, "static func isViaductEnvelope(_ dict: [String: Any]) -> Bool");
  assert.match(check, /return dict\.keys\.contains \{ \$0\.hasPrefix\("__c2s"\) \}/);
});

test("the hook answers through reply, and a declined message still gets the echo", () => {
  const dev = body(swift, "func handleDeveloper(_ context: NSExtensionContext, _ message: Any?)");
  assert.match(dev, /let handled = ViaductNativeHooks\.handle\(message, context: context\) \{ value in\n\s*self\.reply\(context, value\)\n\s*\}/);
  assert.match(dev, /if !handled \{ self\.reply\(context, \["echo": message as Any\]\) \}/);
  assert.match(swift, /private func reply\(_ context: NSExtensionContext, _ payload: Any\)/, "reply takes any JSON value the hook returns");
});
