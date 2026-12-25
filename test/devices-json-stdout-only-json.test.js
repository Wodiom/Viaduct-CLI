import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Viaduct for macOS parses the stdout of `viaduct --devices --json`. With -v it began
// with devicectl's own table, and an unknown flag printed the help text there. Stdout
// holds the JSON or nothing; an error that comes before the lookup is on stderr.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/devicectl/${name}`, import.meta.url));

const XCRUN_STUB = `#!/bin/sh
out=""; prev=""
for a in "$@"; do [ "$prev" = "--json-output" ] && out="$a"; prev="$a"; done
echo "Name   Hostname   Identifier"
case "$1 $2 $3" in
  "devicectl list devices") cp "$LIST_FIXTURE" "$out"; exit 0;;
  "devicectl device info") cp "$LOCK_FIXTURE" "$out"; exit 0;;
esac
exit 1
`;

function devices(args, config) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-devices-stdout-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "xcrun"), XCRUN_STUB);
    chmodSync(join(dir, "bin", "xcrun"), 0o755);
    if (config !== undefined) writeFileSync(join(dir, "viaduct.config.json"), config);
    return spawnSync(process.execPath, [cli, "--devices", "--json", ...args], {
      cwd: dir, encoding: "utf-8",
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, NO_COLOR: "1", LIST_FIXTURE: fixture("list-devices.json"), LOCK_FIXTURE: fixture("lock-state-locked.json") },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const args of [[], ["-v"], ["-q"]]) {
  test(`--devices --json ${args.join(" ")} prints the list and nothing else`, () => {
    const r = devices(args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).length, 2);
    if (args[0] === "-v") assert.match(r.stderr, /Name {3}Hostname/, "the child's output is still shown");
  });
}

for (const [what, args, config] of [["an unknown flag", ["--nope"]], ["an extra input", ["ext"]], ["a broken config", [], "{"]]) {
  test(`--devices --json with ${what} leaves stdout empty and explains on stderr`, () => {
    const r = devices(args, config);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /✗ /);
  });
}
