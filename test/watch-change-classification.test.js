import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyChanges, planAction } from "../dist/watch.js";

// --watch re-runs the cheapest stage that gets an edit into Safari. An edit to an
// existing file is a content change; a file added or removed, or any manifest
// edit, is structural (it changes what is staged and what the Xcode project lists).

const snap = (entries) => new Map(Object.entries(entries));
const BASE = { "manifest.json": "1:100", "bg.js": "1:10", "cs.js": "1:20", "lib/util.js": "1:5" };

test("an edit to an existing script is a content change", () => {
  const c = classifyChanges(snap(BASE), snap({ ...BASE, "cs.js": "2:21" }));
  assert.equal(c.kind, "content");
  assert.deepEqual(c.modified, ["cs.js"]);
  assert.deepEqual(c.added, []);
  assert.deepEqual(c.removed, []);
});

test("a manifest edit is structural", () => {
  const c = classifyChanges(snap(BASE), snap({ ...BASE, "manifest.json": "2:101" }));
  assert.equal(c.kind, "structural");
  assert.deepEqual(c.modified, ["manifest.json"]);
});

test("a manifest.json below the root is just a file", () => {
  const before = snap({ ...BASE, "vendor/manifest.json": "1:3" });
  const c = classifyChanges(before, snap({ ...BASE, "vendor/manifest.json": "2:4" }));
  assert.equal(c.kind, "content");
});

test("a new file is structural", () => {
  const c = classifyChanges(snap(BASE), snap({ ...BASE, "options.html": "1:40" }));
  assert.equal(c.kind, "structural");
  assert.deepEqual(c.added, ["options.html"]);
});

test("a deleted file is structural", () => {
  const { "lib/util.js": _gone, ...rest } = BASE;
  const c = classifyChanges(snap(BASE), snap(rest));
  assert.equal(c.kind, "structural");
  assert.deepEqual(c.removed, ["lib/util.js"]);
});

test("a rename is structural: one path removed, one added", () => {
  const { "cs.js": sig, ...rest } = BASE;
  const c = classifyChanges(snap(BASE), snap({ ...rest, "content.js": sig }));
  assert.equal(c.kind, "structural");
  assert.deepEqual(c.added, ["content.js"]);
  assert.deepEqual(c.removed, ["cs.js"]);
});

test("an event that changed nothing (same mtime and size) needs no run", () => {
  assert.equal(classifyChanges(snap(BASE), snap({ ...BASE })).kind, "none");
});

test("--temp-load restages for any change", () => {
  const mode = { tempLoadOnly: true, build: true, copyResources: false };
  assert.equal(planAction("content", mode), "restage");
  assert.equal(planAction("structural", mode), "restage");
  assert.equal(planAction("none", mode), "none");
});

test("--no-build restages a content edit and regenerates the project for a structural one", () => {
  const mode = { tempLoadOnly: false, build: false, copyResources: false };
  assert.equal(planAction("content", mode), "restage");
  assert.equal(planAction("structural", mode), "reconvert");
});

test("--no-build --ci regenerates the project for every change: it holds its own copies", () => {
  const mode = { tempLoadOnly: false, build: false, copyResources: true };
  assert.equal(planAction("content", mode), "reconvert");
});

test("a build rebuilds for every change: the appex carries copies of the staged files", () => {
  const mode = { tempLoadOnly: false, build: true, copyResources: false };
  assert.equal(planAction("content", mode), "reconvert");
  assert.equal(planAction("structural", mode), "reconvert");
  assert.equal(planAction("none", mode), "none");
});
