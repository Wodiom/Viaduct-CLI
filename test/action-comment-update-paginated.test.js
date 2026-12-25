import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { marker } from "../action/summary.mjs";

// The action looks for its earlier comment in every page `gh api --paginate` prints.
// The filter quit at the first match, gh died of SIGPIPE writing the next page, and
// pipefail turned that into "comment not posted": on a pull request with more than one
// page of comments the old verdict stayed up.

const action = readFileSync(new URL("../action.yml", import.meta.url), "utf-8");

/** The `run:` script of the step called `name`. */
function stepScript(name) {
  const lines = action.slice(action.indexOf(`- name: ${name}\n`)).split("\n");
  const start = lines.findIndex((l) => l.trim() === "run: |") + 1;
  const end = lines.findIndex((l, n) => n >= start && l.trim() && !l.startsWith("        "));
  return lines.slice(start, end < 0 ? undefined : end).map((l) => l.slice(8)).join("\n");
}

// `gh api --paginate` writes the pages one by one. The pause makes the reader's early
// exit certain to come before the next write.
const GH_STUB = `#!/bin/bash
echo "$*" >> "$GH_LOG"
case "$*" in
  *--paginate*) for p in "$PAGES"/*; do cat "$p" || exit 141; sleep 0.3; done;;
esac
`;

function run(pages) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-action-comment-"));
  try {
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "pages"));
    pages.forEach((rows, n) => writeFileSync(join(dir, "pages", String(n)), rows.map((r) => r.join("\t") + "\n").join("")));
    writeFileSync(join(dir, "bin", "gh"), GH_STUB);
    chmodSync(join(dir, "bin", "gh"), 0o755);
    writeFileSync(join(dir, "summary.md"), `${marker("ext")}\n### Safari compatibility\n`);
    const log = join(dir, "gh.log");
    // What GitHub runs a `shell: bash` step with.
    const r = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", stepScript("Comment on the pull request")], {
      encoding: "utf-8",
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, GH_LOG: log, PAGES: join(dir, "pages"), VIADUCT_DIR: dir, GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", PR_NUMBER: "7" },
    });
    const writes = existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter((l) => l.includes("-X")).map((l) => l.replace(/ --input.*/, "")) : [];
    return { status: r.status, stdout: r.stdout, writes };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const other = (id) => [String(id), "nice work"];

test("an earlier comment on the first of three pages is updated, once", () => {
  const { status, stdout, writes } = run([[other(1), ["42", marker("ext")], ["43", marker("ext")]], [other(2)], [other(3)]]);
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /comment not posted/);
  assert.deepEqual(writes, ["api -X PATCH repos/o/r/issues/comments/42"]);
});

test("three pages without an earlier comment get a new one", () => {
  const { stdout, writes } = run([[other(1)], [["9", marker("elsewhere")]], [other(3)]]);
  assert.doesNotMatch(stdout, /comment not posted/);
  assert.deepEqual(writes, ["api -X POST repos/o/r/issues/7/comments"]);
});
