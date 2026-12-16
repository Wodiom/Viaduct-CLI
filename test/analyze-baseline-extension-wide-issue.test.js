import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { compareToBaseline } from "../dist/analyze/baseline.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// The favicon, hardcoded extension URL and chrome://settings checks report once
// for the whole extension, at the first file the scan meets. Fixing that file
// moves the warning to the next one. Against a baseline that is the same known
// issue, not a fixed one plus a new one that fails a --strict gate.

function withExtension(fn) {
  const root = mkdtempSync(join(tmpdir(), "viaduct-baseline-wide-"));
  try {
    const ext = join(root, "ext");
    mkdirSync(ext);
    writeFileSync(
      join(ext, "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        name: "Fixture",
        version: "1.0.0",
        description: "d",
        action: { default_popup: "popup.html" },
      }),
    );
    writeFileSync(join(ext, "popup.html"), '<script src="a.js"></script><script src="b.js"></script>');
    fn(root, ext);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function analyze(ext, ...args) {
  const r = spawnSync(process.execPath, [CLI, ext, "--analyze", "--json", ...args], { encoding: "utf8" });
  assert.ok(r.stdout, r.stderr);
  return { status: r.status, report: JSON.parse(r.stdout) };
}

for (const [label, a, b] of [
  ["favicon", 'img.src = "chrome://favicon/" + url;\n', 'icon.src = "chrome://favicon/size/16/" + u;\n'],
  [
    "chrome://settings",
    'open("chrome://extensions/shortcuts");\n',
    'open("chrome://settings/content");\n',
  ],
  [
    "hardcoded extension URL",
    'fetch("chrome-extension://abcdefghijklmnopabcdefghijklmnop/a.json");\n',
    'fetch("chrome-extension://abcdefghijklmnopabcdefghijklmnop/b.json");\n',
  ],
]) {
  test(`fixing the first ${label} occurrence doesn't turn the next one into a new issue`, () => {
    withExtension((root, ext) => {
      writeFileSync(join(ext, "a.js"), a);
      writeFileSync(join(ext, "b.js"), b);
      const baselinePath = join(root, "base.json");
      writeFileSync(baselinePath, JSON.stringify(analyze(ext).report));

      writeFileSync(join(ext, "a.js"), "run();\n");
      const { status, report } = analyze(ext, "--strict", "--baseline", baselinePath);
      assert.equal(report.baseline.new, 0, JSON.stringify(report.issues.filter((i) => i.new)));
      assert.equal(report.baseline.fixed, 0);
      assert.equal(status, 0);
    });
  });
}

test("a per-file issue that moves to another file is still new", () => {
  const issue = { severity: "warning", category: "api", message: "m", file: "b.js" };
  const { newIssues, fixed } = compareToBaseline([issue], [{ severity: "warning", category: "api", message: "m", file: "a.js" }]);
  assert.deepEqual(newIssues, [issue]);
  assert.equal(fixed.length, 1);
});

test("an extension-wide issue prefers its same-file baseline entry", () => {
  const wide = { severity: "warning", category: "api", message: "w", file: "b.js", extensionWide: true };
  const base = [
    { severity: "warning", category: "api", message: "w", file: "a.js" },
    { severity: "warning", category: "api", message: "w", file: "b.js" },
  ];
  const { knownIssues, fixed } = compareToBaseline([wide], base);
  assert.deepEqual(knownIssues, [wide]);
  assert.deepEqual(fixed.map((f) => f.file), ["a.js"]);
});
