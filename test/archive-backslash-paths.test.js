import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { extractExtension } from "../dist/input/extract.js";

// Zips made by some Windows tools name their entries "js\bg.js". ditto and unzip on macOS
// extract that as one file with a backslash in its name, so the manifest was found but
// every script it names was reported missing and the conversion refused.

// A backslash is an ordinary character in a macOS file name, so zipping such files
// produces the same entry names.
function extractZip(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-backslash-"));
  try {
    const src = join(dir, "src");
    const scratch = join(dir, "scratch");
    mkdirSync(src);
    mkdirSync(scratch);
    for (const [name, body] of Object.entries(files)) {
      if (name.includes("/")) mkdirSync(join(src, name.slice(0, name.lastIndexOf("/"))), { recursive: true });
      writeFileSync(join(src, name), body);
    }
    const zip = join(dir, "ext.zip");
    execFileSync("zip", ["-q", "-r", "-D", zip, "."], { cwd: src });
    fn(zip, scratch);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("backslash entry names become folders", () => {
  extractZip(
    {
      "manifest.json": "{}",
      "js\\": "",
      "js\\bg.js": "bg",
      "js\\lib\\a.js": "a",
      "img\\icons/16.png": "16",
      "img\\icons\\32.png": "32",
      "css/x\\y.css": "y",
      "empty\\": "",
    },
    (zip, scratch) => {
      const root = extractExtension(zip, scratch);
      const read = (rel) => readFileSync(join(root, rel), "utf-8");
      assert.equal(read("js/bg.js"), "bg");
      assert.equal(read("js/lib/a.js"), "a");
      assert.equal(read("img/icons/16.png"), "16");
      assert.equal(read("img/icons/32.png"), "32");
      assert.equal(read("css/x/y.css"), "y");
      assert.equal(statSync(join(root, "empty")).isDirectory(), true);
      assert.deepEqual(readdirSync(root).filter((n) => n.includes("\\")), []);
    },
  );
});

test("a manifest inside a backslash wrapper folder is found", () => {
  extractZip({ "ext\\manifest.json": '{"name":"W"}', "ext\\bg.js": "bg" }, (zip, scratch) => {
    const root = extractExtension(zip, scratch);
    assert.equal(existsSync(join(root, "manifest.json")), true);
    assert.equal(existsSync(join(root, "bg.js")), true);
  });
});

test("a backslash name can't climb out of the extraction directory", () => {
  extractZip({ "manifest.json": "{}", "..\\..\\evil.js": "x" }, (zip, scratch) => {
    assert.throws(() => extractExtension(zip, scratch), /Refusing archive: entry escapes/);
    assert.equal(existsSync(join(scratch, "evil.js")), false);
  });
});
