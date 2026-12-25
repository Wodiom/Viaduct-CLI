import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { wireActionHotkey } from "../dist/runtime/shim.js";

// macOS types another character with Option held (⌥S is "ß", ⌥⇧F is "Ï") and with Shift on
// a digit, so a hotkey matched on e.key alone never fired, while its command was removed
// and the toolbar button left inert: no way to open the extension at all.

/** How many times the hotkey for this shortcut fires on a keydown. */
function fires(shortcut, event) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-hk-opt-"));
  try {
    writeFileSync(join(dir, "bg.js"), "chrome.action.onClicked.addListener(t=>chrome.tabs.sendMessage(t.id,{type:'GO'}));");
    writeFileSync(join(dir, "cs.js"), "");
    wireActionHotkey(dir, {
      manifest_version: 3, action: {}, background: { service_worker: "bg.js" },
      content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
      commands: { _execute_action: { suggested_key: { default: shortcut } } },
    });
    let n = 0, onKey;
    const ctx = { location: { href: "https://x.test/" }, chrome: { runtime: { id: "x" } }, addEventListener: (_t, f) => { onKey = f; }, __viaductMsgListeners: [() => n++] };
    ctx.window = ctx.self = ctx;
    vm.runInNewContext(readFileSync(join(dir, "__viaduct-hotkey.js"), "utf-8"), ctx);
    onKey({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault() {}, ...event });
    return n;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an Option shortcut matches the key, not the character it types", () => {
  assert.equal(fires("Alt+S", { altKey: true, key: "ß", code: "KeyS" }), 1);
  assert.equal(fires("Alt+Shift+F", { altKey: true, shiftKey: true, key: "Ï", code: "KeyF" }), 1);
  assert.equal(fires("Alt+1", { altKey: true, key: "¡", code: "Digit1" }), 1);
  assert.equal(fires("Alt+Period", { altKey: true, key: "≥", code: "Period" }), 1);
  assert.equal(fires("Alt+Up", { altKey: true, key: "ArrowUp", code: "ArrowUp" }), 1);
  assert.equal(fires("Alt+S", { altKey: true, key: "∂", code: "KeyD" }), 0);
});

test("Shift on a digit is matched the same way", () => {
  assert.equal(fires("Ctrl+Shift+1", { metaKey: true, shiftKey: true, key: "!", code: "Digit1" }), 1);
});

test("a shortcut without Option still follows the keyboard layout", () => {
  assert.equal(fires("Ctrl+Shift+Y", { metaKey: true, shiftKey: true, key: "y", code: "KeyZ" }), 1);
});
