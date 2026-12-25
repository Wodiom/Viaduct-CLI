import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { transformManifest } from "../dist/manifest/manifest.js";

// An extension can name its side panel only in code, with sidePanel.setOptions({path}).
// The conversion looked at side_panel.default_path alone: such an extension, usually with
// an empty `action`, was staged without a toolbar button, and its panel had nowhere to open.

function transform(t, files, manifest = {}) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-codedpanel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries({ "panels/main.html": "<!doctype html>", ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return transformManifest(
    { manifest_version: 3, name: "P", version: "1", permissions: ["sidePanel"], action: {}, background: { service_worker: "bg.js" }, ...manifest },
    ["sidePanel"], dir, { keepModuleBackground: false },
  );
}

test("a literal setOptions path becomes the panel and the toolbar popover", (t) => {
  const out = transform(t, { "bg.js": 'chrome.sidePanel.setOptions({ path: "panels/main.html", enabled: true });' });
  assert.equal(out.side_panel.default_path, "panels/main.html");
  assert.equal(out.action.default_popup, "panels/main.html");
});

test("minified and per-tab template forms are read too", (t) => {
  const out = transform(t, { "bg.js": "chrome.sidePanel.setOptions({tabId:e,path:`/panels/main.html?tabId=${encodeURIComponent(e)}`,enabled:!0})" });
  assert.equal(out.action.default_popup, "panels/main.html");
});

test("a click handler keeps the toolbar button unless the click opens the panel", (t) => {
  const bg = 'chrome.action.onClicked.addListener(run);chrome.sidePanel.setOptions({path:"panels/main.html"});';
  const own = transform(t, { "bg.js": bg });
  assert.equal(own.action?.default_popup, undefined);
  assert.equal(own.side_panel.default_path, "panels/main.html", "open() still has to know the page");
  const opens = transform(t, { "bg.js": bg + "chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:!0});" });
  assert.equal(opens.action.default_popup, "panels/main.html");
});

test("the extension's own popup and declared panel win", (t) => {
  const bg = { "bg.js": 'chrome.sidePanel.setOptions({path:"panels/main.html"});', "popup.html": "", "declared.html": "" };
  assert.equal(transform(t, bg, { action: { default_popup: "popup.html" } }).action.default_popup, "popup.html");
  assert.equal(transform(t, bg, { side_panel: { default_path: "declared.html" } }).action.default_popup, "declared.html");
});

test("nothing is invented: a missing page, a dynamic path, or no sidePanel permission", (t) => {
  for (const [files, manifest] of [
    [{ "bg.js": 'chrome.sidePanel.setOptions({path:"gone.html"})' }],
    [{ "bg.js": "chrome.sidePanel.setOptions({path:p})" }],
    [{ "bg.js": 'chrome.sidePanel.setOptions({path:"panels/main.html"})' }, { permissions: [] }],
  ]) {
    const out = transform(t, files, manifest);
    assert.equal(out.action, undefined);
    assert.equal(out.side_panel, undefined);
  }
});
