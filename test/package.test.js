import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, statSync, mkdtempSync, writeFileSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as shim from "../dist/runtime/shim.js";
import * as oauthBridge from "../dist/runtime/oauth-bridge.js";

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

// Pack a copy without its scripts: npm 10 runs `prepare` on `pack --dry-run` even
// with --ignore-scripts, and that rebuild deletes dist/ under every test file
// running alongside this one.
function packedPaths() {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-pack-"));
  try {
    const { scripts, ...manifest } = pkg;
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
    for (const f of pkg.files) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
    // npm 10 and 11 print an array of packages, npm 12 an object keyed by name.
    const [packed] = Object.values(JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: dir, encoding: "utf8" })));
    return packed.files.map((f) => f.path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the tarball carries everything a conversion loads", () => {
  const paths = packedPaths();
  // Every file read through RUNTIME_DIR or TEMPLATE_DIR at conversion time.
  const assets = [
    "dist/cli.js",
    ...[shim.SHIM_FILENAME, shim.DEBUG_RING_FILENAME, shim.DEBUG_RPC_FILENAME, shim.ICLOUD_SYNC_FILENAME].map((f) => `dist/runtime/${f}`),
    ...[shim.POLYFILL_FILENAME, shim.CDP_KEEPALIVE_FILENAME, shim.SW_LIFECYCLE_FILENAME, oauthBridge.BRIDGE_POLYFILL, oauthBridge.BRIDGE_PAGE, oauthBridge.BRIDGE_PAGE_CS].map((f) => `dist/templates/${f}`),
  ];
  for (const f of assets) assert.ok(paths.includes(f), f);
  // The TypeScript sources of the runtime modules are compiled; nothing loads them.
  assert.deepEqual(paths.filter((p) => p.endsWith(".ts")), []);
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
