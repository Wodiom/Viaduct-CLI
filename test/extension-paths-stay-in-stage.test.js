import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { convertServiceWorkerToBackgroundPage, injectPopupSizing } from "../dist/runtime/shim.js";
import { applyOAuthBridge } from "../dist/runtime/oauth-bridge.js";

// Paths inside an extension are untrusted input, and the steps that follow them rewrite
// the file they land on: the importScripts hoist neutralizes the calls inside each
// target, popup sizing inserts a <style>, the OAuth bridge prepends an import. A crafted
// `../../…` in an importScripts literal, action.default_popup or
// background.service_worker made a conversion edit the user's own files outside the
// stage. Each of these must leave a file outside the stage byte-for-byte untouched.
function layout() {
  const root = mkdtempSync(join(tmpdir(), "viaduct-escape-"));
  const stage = join(root, "stage");
  const victim = join(root, "victim");
  mkdirSync(stage);
  mkdirSync(victim);
  const files = {
    "sw.js": 'importScripts("workbox.js"); self.addEventListener("install", () => {});\n',
    "page.html": "<html><head><title>v</title></head><body></body></html>\n",
    "other-sw.js": "export {};\n",
  };
  for (const [name, body] of Object.entries(files)) writeFileSync(join(victim, name), body);
  const untouched = () => {
    for (const [name, body] of Object.entries(files)) {
      assert.equal(readFileSync(join(victim, name), "utf-8"), body, `victim/${name} was rewritten`);
    }
  };
  return { root, stage, untouched };
}

test("an importScripts target outside the stage is neither rewritten nor hoisted", () => {
  const { root, stage, untouched } = layout();
  try {
    writeFileSync(join(stage, "bg.js"), 'importScripts("../victim/sw.js");\nself.ready = 1;\n');
    const manifest = { manifest_version: 3, name: "T", background: { service_worker: "bg.js" } };
    assert.equal(convertServiceWorkerToBackgroundPage(stage, manifest), true);
    untouched();
    assert.doesNotMatch(readFileSync(join(stage, "background.html"), "utf-8"), /victim/);
    // The call itself is still defused in the extension's own SW.
    assert.doesNotMatch(readFileSync(join(stage, "bg.js"), "utf-8"), /importScripts\(/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a root-absolute importScripts target can't climb out either", () => {
  const { root, stage, untouched } = layout();
  try {
    writeFileSync(join(stage, "bg.js"), 'importScripts("/../victim/sw.js");\n');
    const manifest = { manifest_version: 3, name: "T", background: { service_worker: "bg.js" } };
    convertServiceWorkerToBackgroundPage(stage, manifest);
    untouched();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a default_popup outside the stage gets no sizing style", () => {
  const { root, stage, untouched } = layout();
  try {
    injectPopupSizing(stage, "../victim/page.html");
    injectPopupSizing(stage, "/../victim/page.html", true);
    untouched();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a service_worker outside the stage is left alone by the SW conversion and the OAuth bridge", () => {
  const { root, stage, untouched } = layout();
  try {
    const manifest = {
      manifest_version: 3,
      name: "T",
      permissions: ["identity"],
      background: { service_worker: "../victim/other-sw.js" },
    };
    applyOAuthBridge(stage, manifest);
    assert.equal(convertServiceWorkerToBackgroundPage(stage, manifest), false);
    untouched();
    assert.equal(existsSync(join(stage, "background.html")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
