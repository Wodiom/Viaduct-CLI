import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Under --no-build --watch an edit to an existing file only restages, because the
// project references the staged files. But the project also carries values derived from
// some of those files: the app's name, which can live in _locales, and the hosts the
// native proxy may fetch, which can come from a static ruleset. An edit that changed
// one left the old project in place.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const XCRUN_STUB = `#!/bin/sh
[ "$1" = "safari-web-extension-packager" ] || exit 1
loc=""; app=""; prev=""
for a in "$@"; do
  [ "$prev" = "--project-location" ] && loc="$a"
  [ "$prev" = "--app-name" ] && app="$a"
  prev="$a"
done
mkdir -p "$loc/$app/$app.xcodeproj" "$loc/$app/$app Extension"
echo "// template" > "$loc/$app/$app Extension/SafariWebExtensionHandler.swift"
`;

const messages = (name) => JSON.stringify({ appName: { message: name } });
const rules = (host) => JSON.stringify([{
  id: 1, action: { type: "modifyHeaders", requestHeaders: [{ header: "origin", operation: "set", value: "x" }] }, condition: { urlFilter: `||${host}^` },
}]);

test("--no-build --watch regenerates the project when its name or proxy hosts change", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-watch-baked-"));
  const ext = join(dir, "ext");
  mkdirSync(join(ext, "_locales", "en"), { recursive: true });
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "xcrun"), XCRUN_STUB);
  chmodSync(join(dir, "bin", "xcrun"), 0o755);
  writeFileSync(join(ext, "manifest.json"), JSON.stringify({
    manifest_version: 3, name: "__MSG_appName__", version: "1.0", default_locale: "en", background: { service_worker: "bg.js" },
    permissions: ["declarativeNetRequest"], host_permissions: ["<all_urls>"],
    declarative_net_request: { rule_resources: [{ id: "r", enabled: true, path: "rules.json" }] },
  }));
  writeFileSync(join(ext, "bg.js"), "console.log(1);\n");
  writeFileSync(join(ext, "rules.json"), rules("api.one.com"));
  writeFileSync(join(ext, "_locales", "en", "messages.json"), messages("Loc One"));
  const child = spawn(process.execPath, [cli, ext, "--no-build", "--watch"], {
    cwd: dir, env: { ...process.env, NO_COLOR: "1", PATH: `${join(dir, "bin")}:${process.env.PATH}` },
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const until = async (count, re) => {
    for (let i = 0; i < 200 && (log.match(re) ?? []).length < count; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok((log.match(re) ?? []).length >= count, `timed out waiting for ${re}; output:\n${log}`);
  };
  const done = /(?:Restaged|Re-converted) in /g;
  const handler = (app) => join(dir, "LocOne_Safari", app, `${app} Extension`, "SafariWebExtensionHandler.swift");
  try {
    await until(1, /Watching /g);
    assert.match(readFileSync(handler("LocOne"), "utf-8"), /"api\.one\.com"/);

    writeFileSync(join(ext, "rules.json"), rules("api.two.com"));
    await until(1, done);
    assert.match(readFileSync(handler("LocOne"), "utf-8"), /"api\.two\.com"/, log);

    writeFileSync(join(ext, "bg.js"), "console.log(2);\n");
    await until(2, done);
    assert.match(log, /changed bg\.js: restaging …[\s\S]*Restaged in /, "a plain script edit still only restages");

    writeFileSync(join(ext, "_locales", "en", "messages.json"), messages("Loc Two"));
    await until(3, done);
    assert.ok(existsSync(handler("LocTwo")), log);
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
