import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { scanExtension } from "../dist/analyze/analyze.js";

// Timers are unreliable in a suspended Safari background, so the warning belongs
// on the background's own code, which the manifest names. A worker called
// main_compiled.js is background code; a content script called
// background-color.js is not.

const TIMER = "setTimeout(tick, 1000);\n";

function timerFiles(manifest, files) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-bg-timer-"));
  try {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(dir, dirname(name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    return scanExtension(dir, manifest, "macos")
      .filter((i) => i.category === "background" && /setTimeout/.test(i.message))
      .map((i) => i.file)
      .sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const mv3 = (extra) => ({ manifest_version: 3, name: "A", version: "1.0", ...extra });

test("a service worker with any name is checked, a content script named background-* isn't", () => {
  const files = timerFiles(
    mv3({
      background: { service_worker: "main_compiled.js" },
      content_scripts: [{ matches: ["https://*/*"], js: ["content/background-color.js"] }],
    }),
    { "main_compiled.js": TIMER, "content/background-color.js": TIMER },
  );
  assert.deepEqual(files, ["main_compiled.js"]);
});

test("files the worker pulls in with importScripts are background code", () => {
  const files = timerFiles(mv3({ background: { service_worker: "sw/sw.js" } }), {
    "sw/sw.js": "importScripts('lib/app-bg.js', '/shared/util.js');\n",
    "sw/lib/app-bg.js": "importScripts('deep.js');\n" + TIMER,
    "sw/deep.js": TIMER,
    "shared/util.js": TIMER,
    "popup.js": TIMER,
  });
  assert.deepEqual(files, ["shared/util.js", "sw/deep.js", "sw/lib/app-bg.js"]);
});

test("a module worker's static imports are background code, resolved from the importing file", () => {
  const files = timerFiles(mv3({ background: { service_worker: "service-worker-loader.js", type: "module" } }), {
    "service-worker-loader.js": "import './assets/service-worker.ts-B5az7Lf2.js';\n",
    "assets/service-worker.ts-B5az7Lf2.js": 'import{a as b}from"./chunk.js";export*from"../shared.js";\n' + TIMER,
    "assets/chunk.js": TIMER,
    "shared.js": TIMER,
    "assets/popup.js": TIMER,
  });
  assert.deepEqual(files, ["assets/chunk.js", "assets/service-worker.ts-B5az7Lf2.js", "shared.js"]);
});

test("MV2 background.scripts and the scripts of background.page are checked", () => {
  assert.deepEqual(
    timerFiles(
      { manifest_version: 2, name: "A", version: "1.0", background: { scripts: ["./js/main.js"] } },
      { "js/main.js": TIMER, "js/other.js": TIMER },
    ),
    ["js/main.js"],
  );
  assert.deepEqual(
    timerFiles(
      { manifest_version: 2, name: "A", version: "1.0", background: { page: "bg/index.html" } },
      {
        "bg/index.html": '<script src="vendor.js"></script><script src="/app.js?v=2"></script>',
        "bg/vendor.js": TIMER,
        "app.js": TIMER,
        "options.js": TIMER,
      },
    ),
    ["app.js", "bg/vendor.js"],
  );
});
