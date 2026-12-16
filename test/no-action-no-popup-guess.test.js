import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { transformManifest } from "../dist/manifest/manifest.js";

// The root-page popup guess (popup.html, index.html, ...) only fills in a toolbar
// button the extension declared. A new-tab override with no action must not gain a
// Safari toolbar button whose popover is its whole new-tab page.

function stage(files) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-noaction-"));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

const OPTS = { keepModuleBackground: false };

for (const mv of [2, 3]) {
  test(`MV${mv} with no toolbar button doesn't gain one from index.html`, () => {
    const dir = stage({ "index.html": "<!doctype html>" });
    try {
      const out = transformManifest(
        { manifest_version: mv, name: "NT", version: "1", chrome_url_overrides: { newtab: "index.html" } },
        [],
        dir,
        OPTS,
      );
      assert.equal(out.action, undefined);
      assert.equal(out.browser_action, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a declared page_action still gets the popup guess after folding into action", () => {
  const dir = stage({ "popup.html": "<!doctype html>" });
  try {
    const out = transformManifest(
      { manifest_version: 3, name: "P", version: "1", page_action: { default_title: "P" } },
      [],
      dir,
      OPTS,
    );
    assert.equal(out.action?.default_popup, "popup.html");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a declared side panel is still wired as the popover without a declared action", () => {
  const dir = stage({ "panel.html": "<!doctype html>" });
  try {
    const out = transformManifest(
      { manifest_version: 3, name: "S", version: "1", side_panel: { default_path: "panel.html" } },
      [],
      dir,
      OPTS,
    );
    assert.equal(out.action?.default_popup, "panel.html");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
