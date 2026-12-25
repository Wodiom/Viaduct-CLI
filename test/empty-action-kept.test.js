import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { transformManifest } from "../dist/manifest/manifest.js";

// `"action": {}` is how an extension with no popup and no static title asks for a toolbar
// button it drives from code. The transform treated the empty object as absent and never
// wrote it back. chrome.action exists only when the manifest declares the key, so a
// background calling chrome.action.setBadgeText died with "undefined is not an object".

const OPTS = { keepModuleBackground: false };

function transform(manifest, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-empty-action-"));
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    return transformManifest({ name: "T", version: "1.0", ...manifest }, [], dir, OPTS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an empty action or browser_action survives under the key its manifest version uses", () => {
  assert.deepEqual(transform({ manifest_version: 3, action: {} }).action, {});
  const mv2 = transform({ manifest_version: 2, browser_action: {} });
  assert.deepEqual(mv2.browser_action, {});
  assert.equal("action" in mv2, false);
});

test("an empty action still yields to a page_action with content", () => {
  const out = transform({ manifest_version: 3, action: {}, page_action: { default_title: "P" } });
  assert.deepEqual(out.action, { default_title: "P" });
  assert.equal("page_action" in out, false);
});

test("an extension that declared no toolbar button gets none", () => {
  const out = transform({ manifest_version: 3 }, { "popup.html": "" });
  assert.equal("action" in out, false);
  assert.equal("browser_action" in out, false);
});
