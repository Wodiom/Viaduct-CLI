import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_HOOKS_SWIFT, HOOKS_FILE } from "../dist/build/developer-files.js";

// Re-running into the same directory after the extension was renamed made a second
// project with a default hooks file and never mentioned the first, where the
// developer's native code still sat. Another extension converted into the same
// directory keeps its own project: only a shared source makes it a rename.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// Writes the project the packager would, with the app and extension groups, and a
// failure on demand.
const XCRUN_STUB = `#!/bin/sh
[ "$1" = "safari-web-extension-packager" ] || exit 1
[ -n "$PACKAGER_FAILS" ] && exit 1
loc=""; app=""; prev=""
for a in "$@"; do
  [ "$prev" = "--project-location" ] && loc="$a"
  [ "$prev" = "--app-name" ] && app="$a"
  prev="$a"
done
mkdir -p "$loc/$app/$app.xcodeproj" "$loc/$app/$app" "$loc/$app/$app Extension"
echo "// app delegate" > "$loc/$app/$app/AppDelegate.swift"
echo "// template" > "$loc/$app/$app Extension/SafariWebExtensionHandler.swift"
cat > "$loc/$app/$app.xcodeproj/project.xcproj" <<EOF
{
  "files": [
    {
      "kind": "group",
      "path": "$app Extension",
      "children": [
        { "path": "SafariWebExtensionHandler.swift", "target-membership": [ "$app Extension/compile-sources" ] },
      ],
    },
  ],
  "targets": [
    {
      "name": "$app Extension",
      "build-phases": [
        "compile-sources",
      ],
    },
  ],
}
EOF
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-renamed-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "xcrun"), XCRUN_STUB);
  chmodSync(join(dir, "bin", "xcrun"), 0o755);
  const convert = (ext, name, args = [], env = {}) => {
    mkdirSync(join(dir, ext), { recursive: true });
    writeFileSync(join(dir, ext, "manifest.json"), JSON.stringify({ manifest_version: 3, name, version: "1.0", permissions: ["nativeMessaging"] }));
    return spawnSync(process.execPath, [cli, join(dir, ext), "-o", join(dir, "out"), "--no-build", ...args], {
      cwd: dir, encoding: "utf-8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, NO_COLOR: "1", ...env },
    });
  };
  return { dir, out: join(dir, "out"), convert };
}

const hooks = DEFAULT_HOOKS_SWIFT.replace("return false", 'reply(["type": "pong"]); return true');

function addNativeCode(root, app) {
  writeFileSync(join(root, `${app} Extension`, HOOKS_FILE), hooks);
  writeFileSync(join(root, `${app} Extension`, "Mine.swift"), "enum Mine {}\n");
  const proj = join(root, `${app}.xcodeproj`, "project.xcproj");
  writeFileSync(proj, readFileSync(proj, "utf-8").replace(
    '        { "path": "SafariWebExtensionHandler.swift"',
    `        { "path": "Mine.swift", "target-membership": [ "${app} Extension/compile-sources" ] },\n        { "path": "SafariWebExtensionHandler.swift"`));
}

for (const args of [[], ["--clean"]]) {
  test(`a renamed extension takes its native code along${args.length ? " with --clean" : ""}`, () => {
    const { dir, out, convert } = setup();
    try {
      assert.equal(convert("ext", "QA Dev").status, 0);
      addNativeCode(join(out, "QADev"), "QADev");

      const r = convert("ext", "QA Dev Pro", args);
      assert.equal(r.status, 0, r.stderr);
      const root = join(out, "QADevPro");
      assert.equal(readFileSync(join(root, "QADevPro Extension", HOOKS_FILE), "utf-8"), hooks);
      assert.equal(readFileSync(join(root, "QADevPro Extension", "Mine.swift"), "utf-8"), "enum Mine {}\n");
      assert.match(readFileSync(join(root, "QADevPro.xcodeproj", "project.xcproj"), "utf-8"),
        /"Mine\.swift", "target-membership": \[ "QADevPro Extension\/compile-sources" \]/);
      assert.match(r.stderr, /Kept 2 of your file\(s\)/);
      assert.match(r.stderr, /project was QADev\//);
      assert.deepEqual(readdirSync(out).filter((n) => n.includes("QADev") && !n.endsWith("Pro")), [], "the old project is gone once carried over");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a renamed run that fails puts the project back under its old name", () => {
  const { dir, out, convert } = setup();
  try {
    convert("ext", "QA Dev");
    addNativeCode(join(out, "QADev"), "QADev");
    assert.equal(convert("ext", "QA Dev Pro", [], { PACKAGER_FAILS: "1" }).status, 1);
    assert.equal(readFileSync(join(out, "QADev", "QADev Extension", "Mine.swift"), "utf-8"), "enum Mine {}\n");
    assert.deepEqual(readdirSync(out).filter((n) => /Pro|previous/.test(n)), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("another extension in the same directory leaves the first one's project alone and says so", () => {
  const { dir, out, convert } = setup();
  try {
    convert("one", "First");
    addNativeCode(join(out, "First"), "First");
    const r = convert("two", "Second", ["--clean"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(out, "First", "First Extension", "Mine.swift"), "utf-8"), "enum Mine {}\n");
    assert.equal(existsSync(join(out, "Second", "Second Extension", "Mine.swift")), false);
    assert.match(r.stderr, /also holds First\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rename interrupted before the files moved is finished by the next run", () => {
  const { dir, out, convert } = setup();
  try {
    convert("ext", "QA Dev");
    addNativeCode(join(out, "QADev"), "QADev");
    // What a crash between the packager and the carry-over leaves behind.
    renameSync(join(out, "QADev"), join(out, ".QADev.previous"));
    mkdirSync(join(out, "QADevPro", "QADevPro.xcodeproj"), { recursive: true });
    const r = convert("ext", "QA Dev Pro");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(out, "QADevPro", "QADevPro Extension", "Mine.swift"), "utf-8"), "enum Mine {}\n");
    assert.equal(existsSync(join(out, ".QADev.previous")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
