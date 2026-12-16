import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { stageExtension } from "../dist/input/stage.js";

// Regression: staging drops node_modules/, *.md, package.json and friends by name, and
// only manifest-declared paths were protected. An unbundled extension that loads the
// webextension polyfill from node_modules (popup <script src>, worker importScripts)
// or fetches its own CHANGELOG.md lost those files silently: importScripts throws and
// kills the worker, the popup script and the fetch 404.

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-stage-refs-"));
  const src = join(dir, "src");
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(src, rel)), { recursive: true });
    writeFileSync(join(src, rel), body);
  }
  return { dir, src, out: join(dir, "staged") };
}

test("excluded files the extension's pages and scripts reference are staged", () => {
  const { dir, src, out } = tree({
    "manifest.json": '{"manifest_version":3,"name":"D","version":"1"}',
    "background.js": 'importScripts("node_modules/webextension-polyfill/dist/browser-polyfill.js", "lib.js");\n',
    "lib.js": "self.x = 1;\n",
    "popup/popup.html": '<script src="../node_modules/webextension-polyfill/dist/browser-polyfill.js"></script><script type="module" src="popup.js"></script><link href=/node_modules/fonts/font.css rel=stylesheet>',
    "popup/popup.js": 'import { h } from "../node_modules/tiny/index.mjs";\nfetch(chrome.runtime.getURL("CHANGELOG.md")).then((r) => r.text());\n',
    "node_modules/webextension-polyfill/dist/browser-polyfill.js": "/* polyfill */\n",
    "node_modules/webextension-polyfill/package.json": "{}",
    "node_modules/tiny/index.mjs": 'export { h } from "./h.mjs";\n',
    "node_modules/tiny/h.mjs": "export const h = 1;\n",
    "node_modules/tiny/README.md": "docs\n",
    "node_modules/fonts/font.css": "@font-face{src:url('./font.woff2')}\n",
    "node_modules/fonts/font.woff2": "woff",
    "node_modules/unused/index.js": "unused\n",
    "CHANGELOG.md": "## 1.0\n",
    "README.md": "dev notes\n",
    "package.json": "{}",
  });
  try {
    assert.deepEqual(stageExtension(src, out, new Set()), []);
    for (const rel of [
      "node_modules/webextension-polyfill/dist/browser-polyfill.js",
      "node_modules/tiny/index.mjs",
      "node_modules/tiny/h.mjs",
      "node_modules/fonts/font.css",
      "node_modules/fonts/font.woff2",
      "CHANGELOG.md",
      "lib.js",
      "popup/popup.js",
    ]) {
      assert.equal(existsSync(join(out, rel)), true, `${rel} is referenced and must be staged`);
    }
    for (const rel of ["README.md", "package.json", "node_modules/unused/index.js", "node_modules/tiny/README.md", "node_modules/webextension-polyfill/package.json"]) {
      assert.equal(existsSync(join(out, rel)), false, `${rel} is not referenced and stays excluded`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remote, data and computed references never pull in excluded files", () => {
  const { dir, src, out } = tree({
    "manifest.json": '{"manifest_version":3,"name":"D","version":"1"}',
    "popup.html": '<a href="https://example.com/README.md">docs</a><img src="data:image/png;base64,AA==">',
    "popup.js": 'const f = "README"; fetch(chrome.runtime.getURL(`${f}.md`)); fetch("//cdn.example/README.md");\n',
    "README.md": "dev notes\n",
  });
  try {
    stageExtension(src, out, new Set());
    assert.equal(existsSync(join(out, "README.md")), false);
    assert.equal(existsSync(join(out, "popup.js")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
