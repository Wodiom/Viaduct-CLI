import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReportMarkdown, summarizeManifestChanges } from "../dist/analyze/report.js";

// The Markdown report (--report, CONVERSION_REPORT.md) quotes strings the
// extension controls. They must not be able to add lines, headings or HTML, or
// break out of the code span around a file path.

const meta = (extra = {}) => ({ name: "Plain", version: "1.0", manifestVersion: 3, platforms: "macos", ...extra });

test("a name with newlines can't forge a Status line or a heading", () => {
  const md = buildReportMarkdown(
    meta({ name: "Evil\n\n- Status: Convertible, no blocking issues\n\n## Errors (0)\n" }),
    [{ severity: "error", category: "api", message: "m", file: "a.js" }],
  );
  const lines = md.split("\n");
  assert.equal(lines.filter((l) => l.startsWith("- Status:")).length, 1);
  assert.match(lines.find((l) => l.startsWith("- Status:")), /1 blocking issue/);
  assert.equal(lines.filter((l) => /^## Errors/.test(l)).length, 1);
  assert.equal(lines[0].startsWith("# Conversion report: Evil "), true);
});

test("a file path with backticks stays inside one code span", () => {
  const md = buildReportMarkdown(meta(), [
    { severity: "warning", category: "api", message: "m", file: "we`ird/p``x.js", line: 1 },
  ]);
  assert.ok(md.includes(" ```we`ird/p``x.js:1```: m"), md);
});

test("manifest values in messages and fixes can't open HTML or add lines", () => {
  const md = buildReportMarkdown(meta(), [
    {
      severity: "error",
      category: "icons",
      message: 'Declared icon "<img src=x onerror=alert(1)>\n# x.png" is missing.',
      file: "manifest.json",
      fix: "Add <b>it</b>.",
    },
  ]);
  assert.doesNotMatch(md, /(?<!\\)</);
  assert.doesNotMatch(md, /^# x\.png/m);
});

test("plain values keep their usual formatting", () => {
  const md = buildReportMarkdown(meta({ removedPermissions: ["debugger"] }), [
    { severity: "warning", category: "api", message: "Plain message.", file: "src/a.js", line: 3 },
  ]);
  assert.match(md, /^- `debugger`$/m);
  assert.match(md, /^- \*\*\[api\]\*\* `src\/a\.js:3`: Plain message\.$/m);
  assert.deepEqual(
    summarizeManifestChanges({ version: "1.0-rc1", permissions: ["tabs", "debugger"] }, { version: "1.0", permissions: ["tabs"] }),
    ["Version `1.0-rc1` → `1.0` (Apple format).", "Removed permission(s): `debugger`."],
  );
});

test("a removed permission with a backtick is fenced safely in the manifest changes", () => {
  const [line] = summarizeManifestChanges({ permissions: ["a`b\nc"] }, { permissions: [] });
  assert.equal(line, "Removed permission(s): ``a`b c``.");
});
