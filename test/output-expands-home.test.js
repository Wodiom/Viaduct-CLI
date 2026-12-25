import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The shell leaves a quoted "~/x" alone, and a config file never sees a shell. The
// output then went into a folder literally called "~", while --install-dir expanded it.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

for (const [what, args, config] of [
  ["-o '~/out'", ["-o", "~/out"], undefined],
  ['a config "output": "~/out"', [], { output: "~/out" }],
]) {
  test(`${what} is a folder in the home directory`, () => {
    const dir = mkdtempSync(join(tmpdir(), "viaduct-home-out-"));
    try {
      for (const d of ["home", "cwd", "cwd/ext"]) mkdirSync(join(dir, d));
      writeFileSync(join(dir, "cwd", "ext", "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Home", version: "1.0" }));
      if (config) writeFileSync(join(dir, "cwd", "viaduct.config.json"), JSON.stringify(config));
      const r = spawnSync(process.execPath, [cli, "ext", "--temp-load", ...args], {
        cwd: join(dir, "cwd"), encoding: "utf-8", env: { ...process.env, HOME: join(dir, "home"), NO_COLOR: "1" },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(existsSync(join(dir, "home", "out", "staged_extension", "manifest.json")));
      assert.equal(existsSync(join(dir, "cwd", "~")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
