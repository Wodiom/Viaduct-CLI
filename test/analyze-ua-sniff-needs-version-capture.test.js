import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanExtension } from "../dist/analyze/analyze.js";

// The UA-sniff warning is for code that reads a Chrome version number out of the
// user agent; in Safari that match is null and the feature built on it dies. Code
// that only asks "is this Chrome?" gets the right answer in Safari, and URLs that
// contain "Chrome/" aren't sniffs at all. As a warning it fails --strict, so a
// false hit blocks a build.

function uaWarnings(source) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-ua-"));
  const manifest = { manifest_version: 3, name: "A", version: "1.0", action: { default_popup: "popup.html" } };
  try {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(dir, "popup.js"), source);
    return scanExtension(dir, manifest, "macos").filter((i) => /userAgent Chrome-version sniff/.test(i.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [label, source] of [
  ["Honey's Chrom(e|ium) capture", "const v = navigator.userAgent.match(/Chrom(e|ium)\\/([0-9]+)\\./);\n"],
  ["a plain \\d capture", "const m = /Chrome\\/(\\d+)/.exec(navigator.userAgent);\n"],
  ["a \\b-anchored non-capturing alternation", "const m = /\\bChrom(?:e|ium)\\/(\\d+)/.exec(ua);\n"],
  ["a [\\d.] capture after .*", "const m = navigator.appVersion.match(/.*Chrome\\/([\\d.]+)/);\n"],
  ["a RegExp built from a string", 'const m = new RegExp("Chrome\\\\/(\\\\d+)").exec(ua);\n'],
]) {
  test(`flags ${label}`, () => {
    assert.equal(uaWarnings(source).length, 1);
  });
}

for (const [label, source] of [
  ["a URL naming GoogleChrome", 'a.href = "https://github.com/GoogleChrome/Lighthouse/issues";\n'],
  ["a /Chrome/.test(ua) presence check", "const isChrome = /Chrome/.test(navigator.userAgent);\n"],
  ["idb's Safari check", "const safari = /Safari/.test(ua) && !/(Chrome\\/|Edge\\/)/.test(ua);\n"],
  ["an indexOf presence check", 'const c = navigator.userAgent.indexOf(" Chrome/") !== -1;\n'],
  [
    "core-js engine-v8-version",
    "if(!r&&a){(n=a.match(/Edge\\/(\\d+)/))&&!(n[1]>=74)||(n=a.match(/Chrome\\/(\\d+)/))&&(r=+n[1])}\n",
  ],
  ["a sniff that is commented out", "// const m = /Chrome\\/(\\d+)/.exec(navigator.userAgent);\nrun();\n"],
]) {
  test(`doesn't flag ${label}`, () => {
    assert.deepEqual(uaWarnings(source), []);
  });
}

test("a real sniff after an excluded one in the same file is still flagged, at its line", () => {
  const issues = uaWarnings(
    "if(!r&&a){(n=a.match(/Edge\\/(\\d+)/))&&!(n[1]>=74)||(n=a.match(/Chrome\\/(\\d+)/))&&(r=+n[1])}\n" +
      "export function versionLabel(prefix, fallback) { return prefix + fallback; }\n" +
      "const v = navigator.userAgent.match(/Chrome\\/(\\d+)/)[1];\n",
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0].line, 3);
});
