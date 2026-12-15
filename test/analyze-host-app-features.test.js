import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// Native messaging, chrome.downloads and the backend proxy all run in the
// Xcode-built host app. Viaduct.app reads hostAppFeatures from --analyze --json
// to tell whether an extension still works when loaded without one, so the
// field is always present and lists each feature once, in a fixed order.

const root = mkdtempSync(join(tmpdir(), "viaduct-host-app-"));
let fixtureCount = 0;

function writeExtension(extra = {}) {
  const dir = join(root, `ext-${fixtureCount++}`);
  mkdirSync(dir);
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: "Host App Fixture",
      version: "1.0.0",
      content_scripts: [{ matches: ["https://example.com/*"], js: ["content.js"] }],
      ...extra,
    }),
  );
  writeFileSync(join(dir, "content.js"), "document.body.dataset.fixture = '1';\n");
  return dir;
}

function analyze(ext, ...args) {
  const r = spawnSync(process.execPath, [CLI, ext, "--analyze", "--json", ...args], { encoding: "utf8" });
  return { status: r.status, stderr: r.stderr, report: r.stdout ? JSON.parse(r.stdout) : undefined };
}

const withPerms = (permissions, extra = {}) => writeExtension({ permissions, ...extra });
const withOptional = (optional_permissions) => writeExtension({ optional_permissions });
const plain = writeExtension();

test.after(() => rmSync(root, { recursive: true, force: true }));

test("plain content-script extension needs no host app", () => {
  assert.deepEqual(analyze(plain).report.hostAppFeatures, []);
});

test("nativeMessaging permission is reported", () => {
  assert.deepEqual(analyze(withPerms(["nativeMessaging"])).report.hostAppFeatures, ["nativeMessaging"]);
});

test("downloads in optional_permissions is reported", () => {
  assert.deepEqual(analyze(withOptional(["downloads"])).report.hostAppFeatures, ["downloads"]);
});

test("host_permissions report proxy, after the others", () => {
  const r = analyze(withPerms(["downloads", "nativeMessaging"], { host_permissions: ["https://api.example.com/*"] }));
  assert.deepEqual(r.report.hostAppFeatures, ["nativeMessaging", "downloads", "proxy"]);
});
