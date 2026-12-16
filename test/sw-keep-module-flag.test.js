import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { transformManifest } from "../dist/manifest/manifest.js";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// --keep-module keeps background.type:"module" through the manifest transform, and is
// the documented way out when viaduct's module guess is wrong. The service-worker
// conversion then replaced `background` and picked classic or module from its own guess
// alone, so the flag did nothing and a module SW the guess missed still loaded classic
// ("Cannot use import statement outside a module").
function convert(keepModuleBackground) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-keepmod-"));
  // Nothing here the module guess recognizes: the author's own declaration is the signal.
  writeFileSync(join(dir, "sw.js"), "self.addEventListener('install', () => {});\n");
  try {
    const out = transformManifest(
      { manifest_version: 3, name: "T", version: "1", background: { service_worker: "sw.js", type: "module" } },
      [],
      dir,
      { keepModuleBackground },
    );
    assert.equal(convertServiceWorkerToBackgroundPage(dir, out), true);
    return readFileSync(join(dir, "background.html"), "utf-8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("--keep-module loads the service worker as a module", () => {
  assert.match(convert(true), /<script type="module" src="sw.js"><\/script>/);
});

test("without it, a SW with no module syntax still loads classic", () => {
  assert.match(convert(false), /<script src="sw.js"><\/script>/);
});
