import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Without -o the output folder is named after the extension. Changing the name while
// --watch ran sent every later restage to a second folder, and the one loaded in
// Safari never got another edit.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("--watch without -o keeps restaging the folder it started with after a rename", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-watch-pin-"));
  const ext = join(dir, "ext");
  mkdirSync(ext);
  const manifest = (name) => JSON.stringify({ manifest_version: 3, name, version: "1.0", content_scripts: [{ matches: ["https://example.com/*"], js: ["cs.js"] }] });
  writeFileSync(join(ext, "manifest.json"), manifest("QA Dev"));
  writeFileSync(join(ext, "cs.js"), 'console.log("cs v1");\n');
  const child = spawn(process.execPath, [cli, ext, "--temp-load", "--watch"], { cwd: dir, env: { ...process.env, NO_COLOR: "1" } });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const until = async (count, re) => {
    for (let i = 0; i < 200 && (log.match(re) ?? []).length < count; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok((log.match(re) ?? []).length >= count, `timed out waiting for ${re}; output:\n${log}`);
  };
  try {
    await until(1, /Watching /g);
    writeFileSync(join(ext, "manifest.json"), manifest("QA Two"));
    await until(1, /Restaged in /g);
    writeFileSync(join(ext, "cs.js"), 'console.log("cs v2");\n');
    await until(2, /Restaged in /g);
    assert.deepEqual(readdirSync(dir).sort(), ["QADev_Safari", "ext"]);
    const staged = join(dir, "QADev_Safari", "staged_extension");
    assert.match(readFileSync(join(staged, "cs.js"), "utf-8"), /cs v2/);
    assert.equal(JSON.parse(readFileSync(join(staged, "manifest.json"), "utf-8")).name, "QA Two");
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
