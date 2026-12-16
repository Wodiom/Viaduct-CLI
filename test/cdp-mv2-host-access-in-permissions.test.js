import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { transformManifest } from "../dist/manifest/manifest.js";

// Safari reads host_permissions only when manifest_version >= 3; an MV2 manifest
// takes its match patterns from permissions. The CDP shim's broad host access has to
// land in permissions for MV2 or the executor can't inject into any tab.

test("MV2 with the CDP shim gets <all_urls> in permissions, not host_permissions", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-cdp-mv2-"));
  try {
    const out = transformManifest(
      { manifest_version: 2, permissions: ["debugger", "tabs"] },
      ["debugger"],
      dir,
      { keepModuleBackground: false, cdpShim: true },
    );
    assert.ok(out.permissions.includes("<all_urls>"));
    assert.equal(out.permissions.filter((p) => p === "<all_urls>").length, 1);
    assert.equal(out.host_permissions, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MV2 that already declared <all_urls> in permissions doesn't get a duplicate", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-cdp-mv2-"));
  try {
    const out = transformManifest(
      { manifest_version: 2, permissions: ["debugger", "<all_urls>"] },
      ["debugger"],
      dir,
      { keepModuleBackground: false, cdpShim: true },
    );
    assert.equal(out.permissions.filter((p) => p === "<all_urls>").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
