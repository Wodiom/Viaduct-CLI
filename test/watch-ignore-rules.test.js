import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isIgnored, snapshotTree } from "../dist/watch.js";

// --watch ignores what never needs a re-run: dotfiles and dot-directories (.git,
// editor swap files, .DS_Store), node_modules, and the output directory when it
// sits inside the watched tree (otherwise every conversion would trigger the next).

test("dotfiles and dot-directories are ignored at any depth", () => {
  assert.equal(isIgnored(".DS_Store"), true);
  assert.equal(isIgnored(".git/index"), true);
  assert.equal(isIgnored("src/.content.js.swp"), true);
  assert.equal(isIgnored("lib/.cache/x.js"), true);
});

test("node_modules is ignored at any depth", () => {
  assert.equal(isIgnored("node_modules/pkg/index.js"), true);
  assert.equal(isIgnored("vendor/node_modules/pkg/index.js"), true);
});

test("the output directory inside the tree is ignored, a sibling with the same prefix is not", () => {
  assert.equal(isIgnored("build/Ext_Safari/staged_extension/cs.js", "build/Ext_Safari"), true);
  assert.equal(isIgnored("build/Ext_Safari", "build/Ext_Safari"), true);
  assert.equal(isIgnored("build/Ext_Safari2/cs.js", "build/Ext_Safari"), false);
});

test("extension files are watched", () => {
  assert.equal(isIgnored("manifest.json"), false);
  assert.equal(isIgnored("_locales/en/messages.json"), false);
  assert.equal(isIgnored("content/main.js"), false);
  assert.equal(isIgnored("dotted.name.js"), false);
});

test("the snapshot leaves ignored entries out", () => {
  const root = mkdtempSync(join(tmpdir(), "viaduct-watch-ignore-"));
  try {
    const put = (rel, body = "x") => {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), body);
    };
    put("manifest.json", "{}");
    put("js/cs.js");
    put(".git/HEAD");
    put(".DS_Store");
    put("node_modules/pkg/index.js");
    put("out/staged_extension/cs.js");
    const snap = snapshotTree(root, "out");
    assert.deepEqual([...snap.keys()].sort(), ["js/cs.js", "manifest.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
