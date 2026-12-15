// Renders a `viaduct --analyze --json` report as Markdown for the GitHub Action:
// the job summary and the pull request comment share this text. Plain Node, no
// dependencies: the action runs it straight from its checkout, next to whatever
// @wodiom/viaduct version it installed.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

// A long issue list would blow past GitHub's comment size limit (65,536 chars).
const MAX_ROWS = 50;

const SEVERITY = { error: "Error", warning: "Warning", info: "Info" };
const ORDER = ["error", "warning", "info"];

// The first line of every summary, so a later run can find its own comment and
// edit it instead of adding another. Keyed by path: one workflow may check
// several extensions.
export function marker(path) {
  return `<!-- viaduct-action path="${encodeURIComponent(path)}" -->`;
}

// Report text comes from the extension under review, which a pull request
// controls: keep it from opening HTML, breaking a table or mentioning people.
function text(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "&#124;")
    .replace(/@/g, "&#64;")
    .replace(/`/g, "&#96;")
    .replace(/\s*\n\s*/g, " ");
}

function code(s) {
  return `<code>${text(s)}</code>`;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function sortBySeverity(issues) {
  return [...issues].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
}

function table(issues) {
  const rows = sortBySeverity(issues).slice(0, MAX_ROWS).map((i) => {
    const tags = [i.shimmed ? "shimmed" : i.autoFixed ? "auto-fixed" : null].filter(Boolean);
    const severity = `${SEVERITY[i.severity] ?? text(i.severity)}${tags.length ? ` (${tags.join(", ")})` : ""}`;
    const where = i.file ? code(`${i.file}${i.line ? `:${i.line}` : ""}`) : "";
    const fix = i.fix && !i.autoFixed ? `<br>Fix: ${text(i.fix)}` : "";
    return `| ${severity} | ${text(i.category)} | ${text(i.message)}${fix} | ${where} |`;
  });
  const more = issues.length > MAX_ROWS ? ["", `And ${issues.length - MAX_ROWS} more in the report.`] : [];
  return ["| Severity | Category | Issue | Where |", "| --- | --- | --- | --- |", ...rows, ...more];
}

function section(title, issues, { open }) {
  if (issues.length === 0) return [];
  if (open) return [`#### ${title} (${issues.length})`, "", ...table(issues), ""];
  return [`<details><summary>${title} (${issues.length})</summary>`, "", ...table(issues), "", "</details>", ""];
}

function tail(log, lines = 20) {
  // Strip ANSI color codes; the CLI only colors a TTY, but be safe.
  return log.replace(/\x1b\[[0-9;]*m/g, "").trimEnd().split("\n").slice(-lines).join("\n");
}

/**
 * @param {object} o
 * @param {object | undefined} o.report the parsed --analyze --json output, if any
 * @param {number} o.exitCode viaduct's exit code
 * @param {string} [o.stderr] viaduct's stderr, shown when there's no report
 * @param {string} o.path the analyzed path, as the workflow named it
 * @param {boolean} [o.strict] whether --strict was passed
 */
export function renderSummary({ report, exitCode, stderr = "", path, strict = false }) {
  const out = [marker(path)];

  if (!report || typeof report !== "object") {
    out.push(
      `### Safari compatibility: ${code(path)}`,
      "",
      `**Failed**: viaduct exited with code ${exitCode} without a report.`,
      "",
    );
    if (stderr.trim()) out.push("```text", tail(stderr).replace(/```/g, "'''"), "```", "");
    return out.join("\n");
  }

  if (typeof report.error === "string") {
    out.push(
      `### Safari compatibility: ${code(path)}`,
      "",
      `**Failed**: the analysis could not run: ${text(report.error)}`,
      "",
    );
    return out.join("\n");
  }

  const issues = Array.isArray(report.issues) ? report.issues : [];
  const baseline = report.baseline;
  const strictNote = strict ? " Warnings count as blocking (strict)." : "";
  const title = `${text(report.name ?? path)}${report.version ? ` ${text(report.version)}` : ""}`;
  out.push(`### Safari compatibility: ${title}`, "");

  if (baseline) {
    const known = `${baseline.known} known from the baseline, ${baseline.fixed} fixed since.`;
    out.push(
      exitCode === 0
        ? `**Passed**: no new blocking issues. ${known}${strictNote}`
        : `**Failed**: ${plural(baseline.blocking, "new blocking issue")} not in the baseline. ${known}${strictNote}`,
    );
  } else {
    out.push(
      exitCode === 0
        ? `**Passed**: no blocking issues.${strictNote}`
        : `**Failed**: ${plural(report.blocking, "blocking issue")}.${strictNote}`,
    );
  }

  const c = report.counts ?? {};
  const handled = [report.autoFixed ? `${report.autoFixed} auto-fixed` : null, report.shimmed ? `${report.shimmed} shimmed` : null].filter(Boolean);
  out.push(
    "",
    `${plural(c.error ?? 0, "error")}, ${plural(c.warning ?? 0, "warning")}, ${c.info ?? 0} info` +
      `${handled.length ? ` (${handled.join(", ")})` : ""} · MV${report.manifestVersion} · ${code(path)}`,
    "",
  );

  if (baseline) {
    out.push(
      ...section("New issues", issues.filter((i) => i.new), { open: true }),
      ...section("Known from the baseline", issues.filter((i) => !i.new), { open: false }),
      ...section("Fixed since the baseline", baseline.fixedIssues ?? [], { open: false }),
    );
  } else {
    out.push(
      ...section("Issues", issues.filter((i) => i.severity !== "info"), { open: true }),
      ...section("Info", issues.filter((i) => i.severity === "info"), { open: false }),
    );
  }

  return out.join("\n");
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      report: { type: "string" },
      stdout: { type: "string" },
      stderr: { type: "string" },
      "exit-code": { type: "string" },
      path: { type: "string" },
      strict: { type: "string" },
    },
  });
  // --report is only written when the analysis ran; a failed one still prints
  // {"error": …} on stdout.
  const report = (values.report && readJson(values.report)) || (values.stdout && readJson(values.stdout));
  process.stdout.write(
    renderSummary({
      report,
      exitCode: Number(values["exit-code"] ?? 1),
      stderr: values.stderr ? readText(values.stderr) : "",
      path: values.path ?? ".",
      strict: values.strict === "true",
    }) + "\n",
  );
}
