import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanExtension } from "../dist/analyze/analyze.js";

// Chrome substitutes __MSG_name__ anywhere in a manifest string, so
// "__MSG_appName__ Beta" is localized too. A token the default locale doesn't
// define stays literal in Safari's extension list, wherever it sits in the string.

function scan(manifest, messages) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-msg-"));
  try {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    mkdirSync(join(dir, "_locales", "en"), { recursive: true });
    writeFileSync(join(dir, "_locales", "en", "messages.json"), JSON.stringify(messages));
    return scanExtension(dir, manifest, "macos");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const placeholderErrors = (issues) => issues.filter((i) => i.category === "i18n" && /literal placeholder/.test(i.message));

test("an unresolved token inside a longer name is an error", () => {
  const issues = scan(
    { manifest_version: 3, name: "__MSG_missing__ Beta", version: "1.0", default_locale: "en" },
    { other: { message: "x" } },
  );
  const [issue] = placeholderErrors(issues);
  assert.ok(issue, JSON.stringify(issues));
  assert.equal(issue.severity, "error");
  assert.match(issue.fix, /"missing"/);
});

test("only the unresolved token is named when another one resolves", () => {
  const issues = scan(
    { manifest_version: 3, name: "__MSG_app__ - __MSG_suffix__", version: "1.0", default_locale: "en" },
    { app: { message: "App" } },
  );
  const [issue] = placeholderErrors(issues);
  assert.ok(issue, JSON.stringify(issues));
  assert.match(issue.fix, /"suffix"/);
  assert.doesNotMatch(issue.fix, /"app"/);
});

test("a name whose embedded tokens all resolve passes", () => {
  const issues = scan(
    { manifest_version: 3, name: "__MSG_app__ Beta", version: "1.0", default_locale: "en", description: "Plain" },
    { app: { message: "App" } },
  );
  assert.deepEqual(placeholderErrors(issues), []);
});

test("a whole-string placeholder with no message is still an error", () => {
  const issues = scan(
    { manifest_version: 3, name: "__MSG_appName__", version: "1.0", default_locale: "en" },
    {},
  );
  assert.equal(placeholderErrors(issues).length, 1);
});
