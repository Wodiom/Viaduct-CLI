import { readFileSync } from "node:fs";
import type { Issue, Severity } from "../types.js";

/** The fields of a previous report's issue that identify it. */
export interface BaselineIssue {
  severity: Severity;
  category: string;
  message: string;
  file?: string;
}

export interface BaselineComparison {
  /** Current issues the baseline doesn't list. Only these count toward the gate. */
  newIssues: Issue[];
  /** Current issues the baseline already lists. */
  knownIssues: Issue[];
  /** Baseline issues the current run no longer reports. */
  fixed: BaselineIssue[];
}

const SEVERITIES: Record<Severity, true> = { error: true, warning: true, info: true };

/**
 * Read a previous `--analyze --json` report. Throws with a message naming the
 * file and what's wrong with it; the caller turns that into a usage error, since
 * guessing at a broken baseline would either hide regressions or flag all debt.
 */
export function loadBaseline(path: string): BaselineIssue[] {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (e) {
    throw new Error(`Baseline ${path} could not be read: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}.`);
  }
  let report: unknown;
  try {
    report = JSON.parse(text);
  } catch (e) {
    throw new Error(`Baseline ${path} is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof report !== "object" || report === null || Array.isArray(report)) {
    throw new Error(`Baseline ${path} is not a viaduct --analyze --json report.`);
  }
  const r = report as { error?: unknown; issues?: unknown };
  if (!Array.isArray(r.issues)) {
    // An analysis that failed (no manifest, corrupt archive) still writes JSON,
    // just without issues. Comparing against it would mark everything new.
    if (typeof r.error === "string") throw new Error(`Baseline ${path} records a failed analysis: ${r.error}`);
    throw new Error(`Baseline ${path} has no "issues" list; pass a report written by --analyze --json.`);
  }
  return r.issues.map((raw, i) => {
    const issue = raw as Partial<Record<keyof BaselineIssue, unknown>> | null;
    if (
      typeof issue !== "object" || issue === null ||
      typeof issue.severity !== "string" || !Object.hasOwn(SEVERITIES, issue.severity) ||
      typeof issue.category !== "string" ||
      typeof issue.message !== "string" ||
      (issue.file !== undefined && typeof issue.file !== "string")
    ) {
      throw new Error(`Baseline ${path}: issues[${i}] needs a severity (error, warning or info), a category and a message.`);
    }
    return {
      severity: issue.severity as Severity,
      category: issue.category,
      message: issue.message,
      ...(issue.file !== undefined ? { file: issue.file as string } : {}),
    };
  });
}

// Line numbers are left out on purpose: an edit above an issue moves it without
// making it a different issue.
function key(i: { category: string; message: string; file?: string }): string {
  return `${i.category}\u0000${i.message}\u0000${i.file ?? ""}`;
}

/**
 * Split the current issues into new and known. Matching counts occurrences, so a
 * baseline that lists an issue once covers one current occurrence of it; a second
 * one is new. An extension-wide issue names only the first file it was seen in, so
 * fixing that file moves it to the next one; it still matches its baseline entry
 * in any file.
 */
export function compareToBaseline(issues: Issue[], baseline: BaselineIssue[]): BaselineComparison {
  const remaining = new Map<string, BaselineIssue[]>();
  for (const b of baseline) {
    const k = key(b);
    const list = remaining.get(k);
    if (list) list.push(b);
    else remaining.set(k, [b]);
  }
  const known = new Set<Issue>();
  const consume = (i: Issue, k: string): void => {
    const list = remaining.get(k);
    if (!list || list.length === 0) return;
    list.shift();
    known.add(i);
  };
  for (const i of issues) consume(i, key(i));
  // Exact matches first, so a moved extension-wide issue can't take the entry a
  // same-file match needs.
  for (const i of issues) {
    if (!i.extensionWide || known.has(i)) continue;
    // key() without a file ends in the separator, so this prefix matches the
    // same category and message in any file.
    const prefix = key({ category: i.category, message: i.message });
    for (const k of remaining.keys()) {
      if (!k.startsWith(prefix)) continue;
      consume(i, k);
      if (known.has(i)) break;
    }
  }
  const newIssues = issues.filter((i) => !known.has(i));
  const knownIssues = issues.filter((i) => known.has(i));
  const fixed = [...remaining.values()].flat();
  return { newIssues, knownIssues, fixed };
}
