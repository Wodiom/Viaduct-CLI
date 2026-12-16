import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { wireActionHotkey, wireActionClickBridge } from "../dist/runtime/shim.js";
import { transformManifest } from "../dist/manifest/manifest.js";

// The in-page action hotkey stands in for a toolbar click the extension handles in
// action.onClicked. It was detected by any `onClicked` plus the word `action` anywhere in
// the background, so contextMenus.onClicked next to a `msg.action` check passed. It was
// also wired on actions that open a popup, and it deleted their `_execute_action`, the
// command Safari uses to open that popup from the keyboard. And its message came from the
// file's FIRST onClicked, often the context menu's.
function stage(files) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-hk-onclicked-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

const CONTEXT_MENU_ONLY =
  'chrome.contextMenus.onClicked.addListener((info,tab)=>{chrome.tabs.sendMessage(tab.id,{type:"lookup",text:"x"})});' +
  'chrome.runtime.onMessage.addListener(msg=>{ if (msg.action==="save"){} });';

test("contextMenus.onClicked is not a toolbar click: no hotkey, no click bridge", () => {
  const dir = stage({ "bg.js": CONTEXT_MENU_ONLY, "cs.js": "" });
  const manifest = {
    manifest_version: 3,
    action: {},
    background: { service_worker: "bg.js" },
    content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
    commands: { _execute_action: { suggested_key: { default: "Ctrl+Shift+U" } } },
  };
  try {
    assert.equal(wireActionHotkey(dir, manifest), null);
    assert.equal(wireActionClickBridge(dir, manifest), false);
    assert.deepEqual(Object.keys(manifest.commands), ["_execute_action"]);
    assert.equal(existsSync(join(dir, "__viaduct-hotkey.js")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an action with a default_popup keeps its popup and its _execute_action", () => {
  const dir = stage({
    "bg.js": "chrome.action.onClicked.addListener(t=>chrome.tabs.sendMessage(t.id,{type:'TOGGLE'}));",
    "cs.js": "",
  });
  const manifest = {
    manifest_version: 3,
    action: { default_popup: "popup.html" },
    background: { service_worker: "bg.js" },
    content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
    commands: { _execute_action: { suggested_key: { default: "Ctrl+Shift+U" } } },
  };
  try {
    assert.equal(wireActionHotkey(dir, manifest), null);
    assert.deepEqual(Object.keys(manifest.commands), ["_execute_action"]);
    assert.deepEqual(manifest.content_scripts[0].js, ["cs.js"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the hotkey replays the action's message, not an earlier context menu's", () => {
  const dir = stage({
    "bg.js":
      'chrome.contextMenus.onClicked.addListener((i,t)=>{chrome.tabs.sendMessage(t.id,{type:"translate-selection"})});' +
      'chrome.action.onClicked.addListener(t=>{chrome.tabs.sendMessage(t.id,{type:"toggle-sidebar"})});',
    "cs.js": "",
  });
  const manifest = {
    manifest_version: 3,
    action: {},
    background: { service_worker: "bg.js" },
    content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
  };
  try {
    assert.ok(wireActionHotkey(dir, manifest));
    const js = readFileSync(join(dir, "__viaduct-hotkey.js"), "utf-8");
    assert.match(js, /toggle-sidebar/);
    assert.doesNotMatch(js, /translate-selection/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an action reached through an alias still counts (Momentum's shape)", () => {
  const dir = stage({
    "bg.js":
      'chrome.notifications.onClicked.addListener(()=>{});' +
      '(t=self.isServiceWorker?chrome.action:chrome.browserAction)||t.onClicked.addListener((function(){chrome.tabs.create({url:"index.html"})}));',
    "cs.js": "",
  });
  const manifest = {
    manifest_version: 3,
    action: {},
    background: { service_worker: "bg.js" },
    content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
  };
  try {
    // No message to replay (it opens a tab), so the click bridge takes the button.
    assert.equal(wireActionHotkey(dir, manifest), null);
    assert.equal(wireActionClickBridge(dir, manifest), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the manifest transform still guesses a popup for a context-menu-only background", () => {
  const dir = stage({ "bg.js": CONTEXT_MENU_ONLY, "popup.html": "<!doctype html>" });
  try {
    const out = transformManifest(
      { manifest_version: 3, name: "T", version: "1", action: {}, background: { service_worker: "bg.js" } },
      [],
      dir,
      { keepModuleBackground: false },
    );
    assert.equal(out.action.default_popup, "popup.html");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
