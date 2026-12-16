import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("package.json keeps the contract", () => {
  // No runtime dependencies: Viaduct.app copies dist/ and package.json out of
  // the tarball and runs them as they are.
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.optionalDependencies, undefined);
  assert.deepEqual(pkg.bin, { viaduct: "dist/cli.js" });
  assert.deepEqual(pkg.os, ["darwin"]);
  // parseArgs takes a `default` per option from Node 18.11; before that every
  // run without --platforms fails, and before 18.3 the import itself does.
  assert.equal(pkg.engines.node, ">=18.11");
});

test("the tarball carries everything a conversion loads", () => {
  // npm 11 prints an array of packages, npm 12 an object keyed by name.
  const [packed] = Object.values(JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ROOT, encoding: "utf8" })));
  const paths = packed.files.map((f) => f.path);
  for (const f of ["dist/cli.js", "dist/runtime/safari-compat-shim.js", "dist/templates/browser-polyfill.min.js"]) assert.ok(paths.includes(f), f);
  // The GitHub Action runs from the repo checkout (uses: Wodiom/Viaduct-CLI@v3),
  // never from the npm package.
  assert.deepEqual(paths.filter((p) => p === "action.yml" || p.startsWith("action/")), []);
});

test("dist/cli.js is executable", () => {
  assert.ok(statSync(CLI).mode & 0o111);
});

test("--browser safari is accepted, firefox points to lavaduct", () => {
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  assert.equal(run("--browser", "safari", "--version").status, 0);
  const firefox = run("--browser", "firefox", "--version");
  assert.equal(firefox.status, 2);
  assert.match(firefox.stderr + firefox.stdout, /npm install -g @wodiom\/lavaduct/);
  assert.equal(run("--browser=edge", "--version").status, 2);
});
