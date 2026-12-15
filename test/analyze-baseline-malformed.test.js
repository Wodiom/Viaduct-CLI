import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// A baseline the gate can't read must fail the run as a usage error (exit 2),
// never pass silently: an unreadable baseline treated as empty would turn every
// known issue into a "new" one, and one treated as "everything known" would wave
// any regression through.

function withExtension(fn) {
  const root = mkdtempSync(join(tmpdir(), "viaduct-baseline-bad-"));
  try {
    const ext = join(root, "ext");
    mkdirSync(ext);
    writeFileSync(join(ext, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Fixture", version: "1.0.0" }));
    fn(root, ext);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function analyzeWith(ext, baselinePath, ...extra) {
  return spawnSync(process.execPath, [CLI, ext, "--analyze", "--json", "--baseline", baselinePath, ...extra], { encoding: "utf8" });
}

test("a missing baseline file exits 2", () => {
  withExtension((root, ext) => {
    const r = analyzeWith(ext, join(root, "nope.json"));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Baseline .*nope\.json/);
    assert.equal(r.stdout, "");
  });
});

for (const [label, content, reason] of [
  ["not JSON", "{ nope", /not valid JSON/],
  ["a JSON array", "[]", /not a viaduct --analyze --json report/],
  ["a report without issues", JSON.stringify({ name: "x", convertible: true }), /no "issues" list/],
  ["an analyze error report", JSON.stringify({ error: "No manifest.json found", convertible: false }), /records a failed analysis: No manifest\.json found/],
  ["an issue without a message", JSON.stringify({ issues: [{ severity: "error", category: "api" }] }), /issues\[0\]/],
  ["an issue with a bad severity", JSON.stringify({ issues: [{ severity: "fatal", category: "api", message: "m" }] }), /issues\[0\]/],
]) {
  test(`a baseline that is ${label} exits 2`, () => {
    withExtension((root, ext) => {
      const p = join(root, "baseline.json");
      writeFileSync(p, content);
      const r = analyzeWith(ext, p);
      assert.equal(r.status, 2);
      assert.match(r.stderr, reason);
    });
  });
}

test("--baseline without --analyze exits 2", () => {
  withExtension((root, ext) => {
    const p = join(root, "baseline.json");
    writeFileSync(p, JSON.stringify({ issues: [] }));
    const r = spawnSync(process.execPath, [CLI, ext, "--baseline", p, "--no-build"], { encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--baseline is only valid with --analyze/);
  });
});
