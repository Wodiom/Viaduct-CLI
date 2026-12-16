import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanExtension } from "../dist/analyze/analyze.js";
import { hostAppFeatures } from "../dist/analyze/host-app.js";

// A manifest that parses as JSON but has a wrongly typed field is something
// --analyze has to report, not crash on: Viaduct.app and the GitHub Action read
// the JSON report and get nothing when the analysis throws.

function withExtension(manifest, fn, { locales = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-malformed-"));
  try {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    if (locales) {
      mkdirSync(join(dir, "_locales", "en"), { recursive: true });
      writeFileSync(join(dir, "_locales", "en", "messages.json"), "{}");
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const base = { manifest_version: 3, name: "A", version: "1.0" };

for (const [label, extra] of [
  ["permissions as an object", { permissions: { a: 1 } }],
  ["optional_permissions as an object", { optional_permissions: { a: 1 } }],
  ["rule_resources as an object", { declarative_net_request: { rule_resources: { a: 1 } } }],
]) {
  test(`hostAppFeatures doesn't throw on ${label}`, () => {
    withExtension({ ...base, ...extra }, (dir) => {
      assert.deepEqual(hostAppFeatures({ ...base, ...extra }, dir), []);
    });
  });
}

test("a permissions string isn't read as a list, so a substring doesn't count", () => {
  const m = { ...base, permissions: "downloadsX nativeMessaging", optional_permissions: "downloads" };
  withExtension(m, (dir) => assert.deepEqual(hostAppFeatures(m, dir), []));
});

for (const value of [5, { x: 1 }, null]) {
  test(`a non-string default_locale (${JSON.stringify(value)}) is reported, not thrown on`, () => {
    const m = { ...base, default_locale: value };
    const issues = withExtension(m, (dir) => scanExtension(dir, m, "macos"), { locales: true });
    const issue = issues.find((i) => i.category === "i18n" && /default_locale must be a string/.test(i.message));
    assert.ok(issue, JSON.stringify(issues));
    assert.equal(issue.severity, "error");
  });
}

test("an empty default_locale with _locales present still reads as missing", () => {
  const m = { ...base, default_locale: "" };
  const issues = withExtension(m, (dir) => scanExtension(dir, m, "macos"), { locales: true });
  assert.ok(issues.some((i) => /default_locale is missing/.test(i.message)), JSON.stringify(issues));
});
