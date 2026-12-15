import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// --archive carries the extension's own version (a dev build stamps a throwaway one so
// Safari reloads its files) and the build number App Store Connect orders uploads by,
// then prints where the archive and the export went on stable lines. A failed export
// keeps the archive and fails the run. Real Xcode is stubbed: the packager writes a
// small project.xcproj and xcodebuild writes the archive and export it was asked for.

const XCRUN_STUB = `#!/bin/sh
if [ "$1" = "safari-web-extension-packager" ]; then
  loc=""; app=""; prev=""
  for a in "$@"; do
    [ "$prev" = "--project-location" ] && loc="$a"
    [ "$prev" = "--app-name" ] && app="$a"
    prev="$a"
  done
  mkdir -p "$loc/$app/$app.xcodeproj"
  cp "$PROJECT_TEMPLATE" "$loc/$app/$app.xcodeproj/project.xcproj"
  exit 0
fi
exit 1
`;

const XCODEBUILD_STUB = `#!/bin/sh
case "$*" in
  *-version*) echo "Xcode 27.2"; exit 0;;
  *-list*) echo '{ "project": { "schemes": ["App"] } }'; exit 0;;
esac
archive=""; exportPath=""; options=""; prev=""
for a in "$@"; do
  [ "$prev" = "-archivePath" ] && archive="$a"
  [ "$prev" = "-exportPath" ] && exportPath="$a"
  [ "$prev" = "-exportOptionsPlist" ] && options="$a"
  prev="$a"
done
plist() {
  mkdir -p "$1"
  printf '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>%s</string><key>LSApplicationCategoryType</key><string>public.app-category.productivity</string></dict></plist>' "$2" > "$1/Info.plist"
}
if [ -n "$options" ]; then
  cp "$options" "$OPTIONS_COPY"
  if [ -n "$FAIL_EXPORT" ]; then
    echo 'error: exportArchive No signing certificate "Mac Installer Distribution" found' >&2
    exit 70
  fi
  plist "$exportPath/App.app/Contents" "$BUNDLE_ID"
  exit 0
fi
echo "$*" > "$ARCHIVE_ARGS"
app="$archive/Products/Applications/App.app/Contents"
plist "$app" "$BUNDLE_ID"
plist "$app/PlugIns/App Extension.appex/Contents" "$BUNDLE_ID.Extension"
exit 0
`;

const PROJECT = `{
  "targets": [
    {
      "name": "App",
      "build-settings": {
        "CURRENT_PROJECT_VERSION": "1",
        "INFOPLIST_KEY_CFBundleDisplayName": "App",
        "INFOPLIST_KEY_NSPrincipalClass": "NSApplication",
        "MARKETING_VERSION": "1.0",
        "PRODUCT_BUNDLE_IDENTIFIER": "com.example.app",
      },
    }, {
      "name": "App Extension",
      "build-settings": {
        "CURRENT_PROJECT_VERSION": "1",
        "MARKETING_VERSION": "1.0",
        "PRODUCT_BUNDLE_IDENTIFIER": "com.example.app.Extension",
      },
    },
  ],
}
`;

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function convert(manifestVersion, args, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aq-archive-"));
  const bin = join(dir, "bin");
  const ext = join(dir, "ext");
  for (const d of [bin, ext]) mkdirSync(d);
  writeFileSync(join(bin, "xcrun"), XCRUN_STUB);
  writeFileSync(join(bin, "xcodebuild"), XCODEBUILD_STUB);
  chmodSync(join(bin, "xcrun"), 0o755);
  chmodSync(join(bin, "xcodebuild"), 0o755);
  writeFileSync(join(dir, "project.xcproj"), PROJECT);
  writeFileSync(join(ext, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "App", version: manifestVersion, description: "d" }));
  const out = join(dir, "out");
  const r = spawnSync(process.execPath, [cli, ext, "-o", out, "--bundle-id", "com.example.app", "--team", "AB12CD34EF", ...args], {
    encoding: "utf-8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      NO_COLOR: "1",
      PROJECT_TEMPLATE: join(dir, "project.xcproj"),
      BUNDLE_ID: "com.example.app",
      OPTIONS_COPY: join(dir, "ExportOptions.plist"),
      ARCHIVE_ARGS: join(dir, "archive-args.txt"),
      ...env,
    },
  });
  const read = (p) => (existsSync(p) ? readFileSync(p, "utf-8") : "");
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    out,
    project: read(join(out, "App", "App.xcodeproj", "project.xcproj")),
    options: read(join(dir, "ExportOptions.plist")),
    archiveArgs: read(join(dir, "archive-args.txt")),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("the archive carries the manifest version and --build-number on every target", () => {
  const r = convert("2.5.1.7", ["--archive", "--build-number", "42"]);
  try {
    assert.equal(r.status, 0, r.stderr);
    // Apple versions have three parts; the manifest transform drops the fourth.
    assert.equal(r.project.match(/"MARKETING_VERSION": "2\.5\.1"/g)?.length, 2);
    assert.equal(r.project.match(/"CURRENT_PROJECT_VERSION": "42"/g)?.length, 2);
    assert.match(r.project, /"INFOPLIST_KEY_LSApplicationCategoryType": "public\.app-category\.productivity"/);
    assert.match(r.archiveArgs, /-destination generic\/platform=macOS/);
    assert.match(r.archiveArgs, /DEVELOPMENT_TEAM=AB12CD34EF/);
    assert.match(r.archiveArgs, / archive$/m);
    assert.match(r.stdout, new RegExp(`^  Archive: ${join(r.out, "App-macOS.xcarchive").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.ok(existsSync(join(r.out, "App-macOS.xcarchive", "Products", "Applications", "App.app")));
    assert.equal(r.options, "", "no export was asked for");
  } finally {
    r.cleanup();
  }
});

test("without --build-number the build number is the current Unix time", () => {
  const before = Math.floor(Date.now() / 1000);
  const r = convert("3.0", ["--archive"]);
  try {
    assert.equal(r.status, 0, r.stderr);
    const build = Number(/"CURRENT_PROJECT_VERSION": "(\d+)"/.exec(r.project)?.[1]);
    assert.ok(build >= before && build <= Math.floor(Date.now() / 1000), `build ${build}`);
    assert.match(r.project, /"MARKETING_VERSION": "3\.0"/);
  } finally {
    r.cleanup();
  }
});

test("--export development writes the exported app to <App>-macOS-development and prints it", () => {
  const r = convert("1.2.3", ["--export", "development", "--app-category", "utilities"]);
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.options, /<key>method<\/key>\n\t<string>debugging<\/string>/);
    assert.match(r.options, /<key>teamID<\/key>\n\t<string>AB12CD34EF<\/string>/);
    assert.match(r.project, /"INFOPLIST_KEY_LSApplicationCategoryType": "public\.app-category\.utilities"/);
    const exported = join(r.out, "App-macOS-development", "App.app");
    assert.ok(existsSync(exported));
    assert.ok(r.stdout.includes(`  Export:  ${exported}\n`), r.stdout);
    assert.ok(r.stdout.includes(`  Archive: ${join(r.out, "App-macOS.xcarchive")}\n`), r.stdout);
  } finally {
    r.cleanup();
  }
});

test("a failed export keeps the archive, says which certificate is missing and exits 1", () => {
  const r = convert("1.2.3", ["--export", "app-store"], { FAIL_EXPORT: "1" });
  try {
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /No signing certificate "Mac Installer Distribution" found/);
    assert.match(
      r.stderr,
      /✗ Could not export the macOS archive \(app-store\)\. This export signs with an Apple Distribution and a Mac Installer Distribution certificate, which only the team's Account Holder or an Admin can create/,
    );
    assert.ok(existsSync(join(r.out, "App-macOS.xcarchive")));
    assert.ok(r.stdout.includes(`  Archive: ${join(r.out, "App-macOS.xcarchive")}\n`), r.stdout);
    assert.doesNotMatch(r.stdout, /Export: /);
  } finally {
    r.cleanup();
  }
});
