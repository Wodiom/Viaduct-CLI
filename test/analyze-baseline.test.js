import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { compareToBaseline } from "../dist/analyze/baseline.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// A pull request's Safari check should fail on what the PR introduced, not on
// the extension's existing debt. --baseline takes the previous --analyze --json
// report and gates only on issues it does not already list, matched by
// category + message + file so an issue whose line moved is still the same issue.

const UA_SNIFF = 'const v = navigator.userAgent.match(/Chrome\\/(\\d+)/);\n';

function writeExtension(dir, { icons = ["missing-a.png"], contentPrefix = "" } = {}) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const iconMap = Object.fromEntries(icons.map((p, i) => [String(16 * (i + 1)), p]));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: "Baseline Fixture",
      version: "1.0.0",
      icons: iconMap,
      content_scripts: [{ matches: ["https://example.com/*"], js: ["content.js"] }],
    }),
  );
  writeFileSync(join(dir, "content.js"), contentPrefix + UA_SNIFF);
}

function analyze(ext, ...args) {
  const r = spawnSync(process.execPath, [CLI, ext, "--analyze", "--json", ...args], { encoding: "utf8" });
  return { status: r.status, stderr: r.stderr, report: r.stdout ? JSON.parse(r.stdout) : undefined };
}

function withWorkspace(fn) {
  const root = mkdtempSync(join(tmpdir(), "viaduct-baseline-"));
  try {
    fn(root, join(root, "ext"), join(root, "baseline.json"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function saveBaseline(ext, path) {
  const r = spawnSync(process.execPath, [CLI, ext, "--analyze", "--json", "--report", path], { encoding: "utf8" });
  // The baseline itself has a blocking error: that's the debt the gate must ignore.
  assert.equal(r.status, 1, r.stderr);
}

test("issues already in the baseline don't gate, even when their line moved", () => {
  withWorkspace((root, ext, baseline) => {
    writeExtension(ext);
    saveBaseline(ext, baseline);
    const before = JSON.parse(readFileSync(baseline, "utf8")).issues.find((i) => i.file === "content.js");

    writeExtension(ext, { contentPrefix: "\n\n\n// moved down\n" });
    const { status, report } = analyze(ext, "--baseline", baseline);
    const after = report.issues.find((i) => i.file === "content.js");
    assert.notEqual(after.line, before.line);

    assert.equal(status, 0);
    assert.ok(report.issues.every((i) => i.new === false));
    assert.deepEqual(
      { new: report.baseline.new, known: report.baseline.known, fixed: report.baseline.fixed, blocking: report.baseline.blocking },
      { new: 0, known: report.issues.length, fixed: 0, blocking: 0 },
    );
    // The whole-extension verdict is unchanged: the known error still blocks a convert.
    assert.equal(report.convertible, false);
    assert.equal(report.blocking, 1);
  });
});

test("a new blocking issue gates and is marked new", () => {
  withWorkspace((root, ext, baseline) => {
    writeExtension(ext);
    saveBaseline(ext, baseline);

    writeExtension(ext, { icons: ["missing-a.png", "missing-b.png"] });
    const { status, report } = analyze(ext, "--baseline", baseline);
    assert.equal(status, 1);
    const fresh = report.issues.filter((i) => i.new);
    assert.equal(fresh.length, 1);
    assert.match(fresh[0].message, /missing-b\.png/);
    assert.equal(report.baseline.new, 1);
    assert.equal(report.baseline.blocking, 1);
    assert.equal(report.blocking, 2);
  });
});

test("an issue fixed since the baseline is reported as fixed and doesn't gate", () => {
  withWorkspace((root, ext, baseline) => {
    writeExtension(ext, { icons: ["missing-a.png", "missing-b.png"] });
    saveBaseline(ext, baseline);

    writeExtension(ext, { icons: ["missing-a.png"] });
    const { status, report } = analyze(ext, "--baseline", baseline);
    assert.equal(status, 0);
    assert.equal(report.baseline.fixed, 1);
    assert.equal(report.baseline.fixedIssues.length, 1);
    assert.match(report.baseline.fixedIssues[0].message, /missing-b\.png/);
    assert.equal(report.baseline.fixedIssues[0].category, "icons");
  });
});

test("--strict gates on new warnings only; without it a new warning passes", () => {
  withWorkspace((root, ext, baseline) => {
    // Baseline without the UA-sniff warning.
    writeExtension(ext);
    writeFileSync(join(ext, "content.js"), "// nothing yet\n");
    saveBaseline(ext, baseline);

    writeExtension(ext);
    const loose = analyze(ext, "--baseline", baseline);
    assert.equal(loose.status, 0);
    assert.equal(loose.report.baseline.new, 1);
    assert.equal(loose.report.baseline.blocking, 0);

    const strict = analyze(ext, "--baseline", baseline, "--strict");
    assert.equal(strict.status, 1);
    assert.equal(strict.report.baseline.blocking, 1);
  });

  withWorkspace((root, ext, baseline) => {
    // A warning the baseline already has doesn't gate under --strict either.
    writeExtension(ext, { icons: [] });
    const r = spawnSync(process.execPath, [CLI, ext, "--analyze", "--json", "--report", baseline], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const { status, report } = analyze(ext, "--baseline", baseline, "--strict");
    assert.equal(status, 0);
    assert.equal(report.baseline.known, report.issues.length);
    assert.ok(report.issues.some((i) => i.severity === "warning"));
  });
});

test("an issue listed once in the baseline covers only one current occurrence", () => {
  const issue = (file, line) => ({ severity: "error", category: "api", message: "Same thing.", file, line });
  const current = [issue("a.js", 3), issue("a.js", 90), issue("b.js", 3)];
  const { newIssues, knownIssues, fixed } = compareToBaseline(current, [
    { severity: "error", category: "api", message: "Same thing.", file: "a.js" },
    { severity: "error", category: "api", message: "Same thing.", file: "c.js" },
  ]);
  assert.deepEqual(knownIssues, [current[0]]);
  assert.deepEqual(newIssues, [current[1], current[2]]);
  assert.deepEqual(fixed.map((i) => i.file), ["c.js"]);
});

test("terminal output marks new and baseline issues and states the baseline verdict", () => {
  withWorkspace((root, ext, baseline) => {
    writeExtension(ext);
    saveBaseline(ext, baseline);
    writeExtension(ext, { icons: ["missing-a.png", "missing-b.png"] });
    const r = spawnSync(process.execPath, [CLI, ext, "--analyze", "--baseline", baseline], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /\[icons\] manifest\.json \[new\]\n\s+Declared icon "missing-b\.png"/);
    assert.match(r.stdout, /\[icons\] manifest\.json \[baseline\]\n\s+Declared icon "missing-a\.png"/);
    assert.match(r.stdout, /1 new blocking issue\(s\) not in the baseline\./);
  });
});

test("the Markdown report marks new issues and lists fixed ones", () => {
  withWorkspace((root, ext, baseline) => {
    writeExtension(ext, { icons: ["missing-a.png", "missing-b.png"] });
    saveBaseline(ext, baseline);
    writeExtension(ext, { icons: ["missing-a.png", "missing-c.png"] });
    const md = join(root, "report.md");
    const r = spawnSync(process.execPath, [CLI, ext, "--analyze", "--baseline", baseline, "--report", md], { encoding: "utf8" });
    assert.equal(r.status, 1);
    const text = readFileSync(md, "utf8");
    assert.match(text, /- Status: 1 new blocking issue\(s\) not in the baseline/);
    assert.match(text, /\*\*\[icons\]\*\* `manifest\.json` _\(new\)_: Declared icon "missing-c\.png"/);
    assert.match(text, /## Fixed since the baseline \(1\)\n\n- \*\*\[icons\]\*\* `manifest\.json`: Declared icon "missing-b\.png"/);
  });
});
