import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// `--page-script "$FIX"` or `--config "$CONF"` with the variable unset was taken for
// the flag not being there: the run converted without the script or the config it was
// told to use and exited 0. A blank file name is a usage error, as a blank --output is.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args, config) {
  const cwd = mkdtempSync(join(tmpdir(), "viaduct-blank-file-"));
  try {
    mkdirSync(join(cwd, "ext"));
    writeFileSync(join(cwd, "ext", "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Blank", version: "1.0" }));
    if (config) writeFileSync(join(cwd, "viaduct.config.json"), JSON.stringify(config));
    const r = spawnSync(process.execPath, [cli, "ext", "--temp-load", ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } });
    return { status: r.status, stderr: r.stderr, converted: existsSync(join(cwd, "Blank_Safari")) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const flag of ["--config", "--page-script"]) {
  for (const args of [[`${flag}=`], [flag, "  "]]) {
    test(`${JSON.stringify(args)} exits 2 before converting`, () => {
      const r = run(args);
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, new RegExp(`✗ ${flag} needs a file \\(got an empty value\\)\\.`));
      assert.equal(r.converted, false);
    });
  }
}

test('a config "page-script": "" exits 2 and names the config', () => {
  const r = run([], { "page-script": "" });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /✗ Config "page-script" in viaduct\.config\.json is empty/);
});
