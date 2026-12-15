import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { renderSummary, marker } from "../action/summary.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SUMMARY = fileURLToPath(new URL("../action/summary.mjs", import.meta.url));

// The GitHub Action turns the --analyze --json report into the job summary and
// the pull request comment. These pin what a reviewer reads there.

const missingIcon = { severity: "error", category: "icons", message: 'Declared icon "a.png" is missing from the package.', file: "manifest.json", fix: "Add the icon file." };
const uaSniff = { severity: "warning", category: "api", message: "navigator.userAgent Chrome-version sniff detected.", file: "content.js", line: 12, fix: "Feature-detect." };
const timers = { severity: "info", category: "background", message: "setTimeout/setInterval are unreliable.", file: "bg.js", line: 3, shimmed: true };

function report(extra) {
  return {
    name: "Fixture",
    version: "1.2.3",
    manifestVersion: 3,
    counts: { error: 1, warning: 1, info: 1 },
    autoFixed: 0,
    shimmed: 1,
    blocking: 1,
    convertible: false,
    issues: [missingIcon, uaSniff, timers],
    ...extra,
  };
}

test("without a baseline: verdict, counts, blocking table and folded info", () => {
  const md = renderSummary({ report: report(), exitCode: 1, path: "extension" });
  const lines = md.split("\n");
  assert.equal(lines[0], marker("extension"));
  assert.equal(lines[1], "### Safari compatibility: Fixture 1.2.3");
  assert.ok(md.includes("**Failed**: 1 blocking issue."));
  assert.ok(md.includes("1 error, 1 warning, 1 info (1 shimmed) · MV3 · <code>extension</code>"));
  assert.ok(md.includes("#### Issues (2)\n\n| Severity | Category | Issue | Where |\n| --- | --- | --- | --- |\n" +
    '| Error | icons | Declared icon "a.png" is missing from the package.<br>Fix: Add the icon file. | <code>manifest.json</code> |\n' +
    "| Warning | api | navigator.userAgent Chrome-version sniff detected.<br>Fix: Feature-detect. | <code>content.js:12</code> |"));
  assert.ok(md.includes("<details><summary>Info (1)</summary>\n\n| Severity"));
  assert.ok(md.includes("| Info (shimmed) | background | setTimeout/setInterval are unreliable. | <code>bg.js:3</code> |"));
});

test("a passing run without a baseline says so, with the strict note", () => {
  const md = renderSummary({ report: report({ blocking: 0, issues: [timers] }), exitCode: 0, path: ".", strict: true });
  assert.ok(md.includes("**Passed**: no blocking issues. Warnings count as blocking (strict)."));
  assert.ok(!md.includes("#### Issues"));
});

test("with a baseline: only new issues are open, known and fixed ones fold away", () => {
  const md = renderSummary({
    report: report({
      issues: [{ ...missingIcon, new: false }, { ...uaSniff, new: true }, { ...timers, new: false }],
      baseline: { file: "b.json", new: 1, known: 2, fixed: 1, blocking: 1, fixedIssues: [{ severity: "error", category: "icons", message: "Old one.", file: "manifest.json" }] },
    }),
    exitCode: 1,
    path: "ext",
    strict: true,
  });
  assert.ok(md.includes("**Failed**: 1 new blocking issue not in the baseline. 2 known from the baseline, 1 fixed since. Warnings count as blocking (strict)."));
  assert.ok(md.includes("#### New issues (1)\n\n| Severity | Category | Issue | Where |\n| --- | --- | --- | --- |\n| Warning | api |"));
  assert.ok(md.includes("<details><summary>Known from the baseline (2)</summary>"));
  assert.ok(md.includes("<details><summary>Fixed since the baseline (1)</summary>"));
  assert.ok(md.includes("| Error | icons | Old one. | <code>manifest.json</code> |"));
});

test("a passing baseline run counts the known and fixed issues", () => {
  const md = renderSummary({
    report: report({ issues: [{ ...missingIcon, new: false }], baseline: { file: "b.json", new: 0, known: 1, fixed: 0, blocking: 0, fixedIssues: [] } }),
    exitCode: 0,
    path: "ext",
  });
  assert.ok(md.includes("**Passed**: no new blocking issues. 1 known from the baseline, 0 fixed since."));
  assert.ok(!md.includes("New issues"));
  assert.ok(!md.includes("Fixed since the baseline ("));
});

test("text from the extension can't inject HTML, break the table or mention anyone", () => {
  const evil = { severity: "error", category: "api", message: "<img src=x onerror=alert(1)> a|b @octocat `x`\nnext", file: "a|b.js" };
  const md = renderSummary({ report: report({ issues: [evil] }), exitCode: 1, path: "ext" });
  const row = md.split("\n").find((l) => l.startsWith("| Error"));
  assert.equal(row, "| Error | api | &lt;img src=x onerror=alert(1)&gt; a&#124;b &#64;octocat &#96;x&#96; next | <code>a&#124;b.js</code> |");
});

test("long issue lists are cut to keep the comment under GitHub's size limit", () => {
  const many = Array.from({ length: 60 }, (_, n) => ({ ...uaSniff, message: `m${n}` }));
  const md = renderSummary({ report: report({ issues: many }), exitCode: 1, path: "ext" });
  assert.equal(md.split("\n").filter((l) => l.startsWith("| Warning")).length, 50);
  assert.ok(md.includes("And 10 more in the report."));
});

test("a failed analysis and a run without any report are both explained", () => {
  const failed = renderSummary({ report: { error: "No manifest.json found", convertible: false }, exitCode: 1, path: "ext" });
  assert.ok(failed.includes("**Failed**: the analysis could not run: No manifest.json found"));

  const usage = renderSummary({ report: undefined, exitCode: 2, stderr: "\x1b[31m✗\x1b[0m Baseline b.json is not valid JSON\n", path: "ext" });
  assert.ok(usage.includes("**Failed**: viaduct exited with code 2 without a report."));
  assert.ok(usage.includes("```text\n✗ Baseline b.json is not valid JSON\n```"));
});

test("the marker is stable per path and differs between paths", () => {
  assert.equal(marker("ext"), marker("ext"));
  assert.notEqual(marker("ext"), marker("other"));
  // A path can't close the HTML comment early.
  assert.equal(marker("a -->b"), '<!-- viaduct-action path="a%20--%3Eb" -->');
});

test("the script renders a real --analyze --json report, falling back to stdout", () => {
  const root = mkdtempSync(join(tmpdir(), "viaduct-action-summary-"));
  try {
    const ext = join(root, "ext");
    mkdirSync(ext);
    writeFileSync(join(ext, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Real", version: "2.0", icons: { 16: "gone.png" } }));
    const reportPath = join(root, "report.json");
    const r = spawnSync(process.execPath, [CLI, ext, "--analyze", "--json", "--report", reportPath], { encoding: "utf8" });
    assert.equal(r.status, 1);
    writeFileSync(join(root, "stdout.json"), r.stdout);

    const render = (...args) => spawnSync(process.execPath, [SUMMARY, ...args, "--exit-code", "1", "--path", "ext"], { encoding: "utf8" });
    const fromReport = render("--report", reportPath);
    assert.equal(fromReport.status, 0, fromReport.stderr);
    assert.match(fromReport.stdout, /### Safari compatibility: Real 2\.0/);
    assert.match(fromReport.stdout, /\| Error \| icons \| Declared icon "gone\.png"/);

    const fromStdout = render("--report", join(root, "missing.json"), "--stdout", join(root, "stdout.json"));
    assert.equal(fromStdout.stdout, fromReport.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
