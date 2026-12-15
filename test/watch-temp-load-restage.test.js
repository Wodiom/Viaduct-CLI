import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// `--watch --temp-load` keeps the staged folder Safari loads in step with the source:
// a script edit and a manifest edit each restage it, and SIGTERM
// ends the watch with 130 like any other cancel. No Xcode, no Safari.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function startWatch(dir) {
  const ext = join(dir, "ext");
  mkdirSync(ext);
  writeFileSync(join(ext, "manifest.json"), JSON.stringify({
    manifest_version: 3, name: "Watch Fixture", version: "1.0", description: "watch fixture",
    background: { service_worker: "bg.js" },
    content_scripts: [{ matches: ["https://example.com/*"], js: ["cs.js"] }],
  }));
  writeFileSync(join(ext, "bg.js"), 'console.log("bg");\n');
  writeFileSync(join(ext, "cs.js"), 'console.log("cs v1");\n');
  const child = spawn(process.execPath, [cli, ext, "-o", join(dir, "out"), "--temp-load", "--watch"], {
    cwd: dir, env: { ...process.env, NO_COLOR: "1" },
  });
  let log = "";
  const waiters = [];
  const onData = (d) => {
    log += d;
    for (const w of [...waiters]) if (w.re.test(log.slice(w.from))) { waiters.splice(waiters.indexOf(w), 1); w.resolve(); }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  // Wait for `re` to appear in output written after the call.
  const waitFor = (re, ms = 20_000) => new Promise((resolve, reject) => {
    const w = { re, from: log.length, resolve };
    waiters.push(w);
    setTimeout(() => reject(new Error(`timed out waiting for ${re}; output:\n${log}`)), ms).unref();
  });
  return { ext, child, exited, waitFor, staged: join(dir, "out", "staged_extension"), log: () => log };
}

test("script and manifest edits restage the temp-load folder; SIGTERM exits 130", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-watch-tl-"));
  const w = startWatch(dir);
  try {
    await w.waitFor(/Watching .* \(Ctrl-C to stop\)/);
    assert.match(readFileSync(join(w.staged, "cs.js"), "utf-8"), /cs v1/);

    let next = w.waitFor(/Restaged in .*Reload it in Safari/);
    writeFileSync(join(w.ext, "cs.js"), 'console.log("cs v2");\n');
    await next;
    assert.match(w.log(), /↻ changed cs\.js: restaging/);
    assert.match(readFileSync(join(w.staged, "cs.js"), "utf-8"), /cs v2/);

    next = w.waitFor(/Restaged in /);
    writeFileSync(join(w.ext, "manifest.json"), readFileSync(join(w.ext, "manifest.json"), "utf-8").replace('"1.0"', '"1.1"'));
    await next;
    assert.match(w.log(), /↻ changed manifest\.json: restaging/);
    assert.equal(JSON.parse(readFileSync(join(w.staged, "manifest.json"), "utf-8")).version, "1.1");

    w.child.kill("SIGTERM");
    assert.equal(await w.exited, 130);
    assert.match(w.log(), /Stopped watching\./);
  } finally {
    w.child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
