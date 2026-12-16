import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanOutputDir } from "../dist/build/developer-files.js";

// An empty -o (an unset shell variable, a blank config value) resolves to the current
// directory, and --clean then deleted everything in it. A mistyped -o ~/Desktop did the
// same to the Desktop. --clean now only empties a directory a run wrote, and never the
// home folder or a parent of the home folder or the current directory.

function dir(files) {
  const d = mkdtempSync(join(tmpdir(), "viaduct-clean-guard-"));
  for (const f of files) {
    if (f.endsWith("/")) mkdirSync(join(d, f), { recursive: true });
    else writeFileSync(join(d, f), "x");
  }
  return d;
}

test("--clean refuses a directory nothing of viaduct's is in", () => {
  const d = dir(["README.md", "important/", "App/"]);
  try {
    assert.match(cleanOutputDir(d, "App") ?? "", /Refusing to --clean .*nothing in it comes from a viaduct run/);
    assert.deepEqual(readdirSync(d).sort(), ["App", "README.md", "important"]);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("--clean refuses a parent of the current directory, even with a run's files in it", () => {
  const d = dir(["staged_extension/", "CONVERSION_REPORT.md", "notes.txt", "sub/"]);
  const cwd = process.cwd();
  try {
    process.chdir(join(d, "sub"));
    assert.match(cleanOutputDir(d, "App") ?? "", /Refusing to --clean .*holds the current directory/);
    process.chdir(cwd);
    assert.deepEqual(readdirSync(d).sort(), ["CONVERSION_REPORT.md", "notes.txt", "staged_extension", "sub"]);
  } finally {
    process.chdir(cwd);
    rmSync(d, { recursive: true, force: true });
  }
});

test("--clean empties the current directory when it is a previous run's output", () => {
  const d = dir(["staged_extension/", "CONVERSION_REPORT.md", "notes.txt"]);
  const cwd = process.cwd();
  try {
    process.chdir(d);
    assert.equal(cleanOutputDir(d, "App"), null);
    assert.deepEqual(readdirSync(d), []);
  } finally {
    process.chdir(cwd);
    rmSync(d, { recursive: true, force: true });
  }
});

test("--clean refuses the current directory when nothing of viaduct's is in it", () => {
  const d = dir(["README.md", "important/"]);
  const cwd = process.cwd();
  try {
    process.chdir(d);
    assert.match(cleanOutputDir(d, "App") ?? "", /nothing in it comes from a viaduct run/);
    assert.deepEqual(readdirSync(d).sort(), ["README.md", "important"]);
  } finally {
    process.chdir(cwd);
    rmSync(d, { recursive: true, force: true });
  }
});

test("--clean refuses the home folder", () => {
  const home = process.env.HOME;
  const d = dir(["staged_extension/", "notes.txt"]);
  try {
    process.env.HOME = d;
    assert.match(cleanOutputDir(d, "App") ?? "", /Refusing to --clean .*home folder/);
    assert.deepEqual(readdirSync(d).sort(), ["notes.txt", "staged_extension"]);
  } finally {
    process.env.HOME = home;
    rmSync(d, { recursive: true, force: true });
  }
});

test("--clean still empties an output dir a run left", () => {
  for (const marker of ["staged_extension/", "CONVERSION_REPORT.md", "App/App.xcodeproj/"]) {
    const d = dir([marker, "Old/", "App.zip"]);
    try {
      assert.equal(cleanOutputDir(d, "App"), null, marker);
      assert.deepEqual(readdirSync(d), marker.startsWith("App/") ? ["App"] : [], marker);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }
});
