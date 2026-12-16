import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { wireActionHotkey } from "../dist/runtime/shim.js";

// On macOS, Chrome turns a command's `Ctrl` into Command; the Control key is spelled
// `MacCtrl` (developer.chrome.com/docs/extensions/reference/api/commands). The hotkey
// reuses the extension's own shortcut so users press what they press in Chrome, so
// `"default": "Ctrl+Shift+U"` has to bind ⌘⇧U, not ⌃⇧U.
function wire(suggested) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-hk-ctrl-"));
  writeFileSync(join(dir, "bg.js"), "chrome.action.onClicked.addListener(t=>chrome.tabs.sendMessage(t.id,{type:'GO'}));");
  writeFileSync(join(dir, "cs.js"), "");
  const manifest = {
    manifest_version: 3,
    action: {},
    background: { service_worker: "bg.js" },
    content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
    commands: { _execute_action: { suggested_key: suggested } },
  };
  try {
    const label = wireActionHotkey(dir, manifest);
    const combo = JSON.parse(/var COMBO = (\{[^}]*\});/.exec(readFileSync(join(dir, "__viaduct-hotkey.js"), "utf-8"))[1]);
    return { label, combo };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Ctrl in a command binds Command, as Chrome does on macOS", () => {
  const { label, combo } = wire({ default: "Ctrl+Shift+U" });
  assert.deepEqual(combo, { meta: true, ctrl: false, shift: true, alt: false, key: "u" });
  assert.equal(label, "Command+Shift+U");
});

test("MacCtrl binds the Control key", () => {
  const { label, combo } = wire({ mac: "MacCtrl+Shift+U", default: "Ctrl+Shift+U" });
  assert.deepEqual(combo, { meta: false, ctrl: true, shift: true, alt: false, key: "u" });
  assert.equal(label, "Control+Shift+U");
});

test("Alt is Option", () => {
  const { label, combo } = wire({ default: "Alt+Shift+K" });
  assert.deepEqual(combo, { meta: false, ctrl: false, shift: true, alt: true, key: "k" });
  assert.equal(label, "Option+Shift+K");
});
