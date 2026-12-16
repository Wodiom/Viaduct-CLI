import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyDnr, collectStaticHeaderRules } from "../dist/manifest/dnr.js";

// Chrome and WebKit both strip a leading "/" from a resource path ("legacy data
// where resources have leading slashes"), so rule_resources[].path "/rules/r.json"
// loads the bundled rules/r.json. It must not read as escaping the extension
// directory, or the modifyHeaders strip and the static-header carry-over are skipped.

const RULES = [
  { id: 1, priority: 1, action: { type: "block" }, condition: { urlFilter: "ads.example" } },
  {
    id: 2,
    priority: 1,
    action: { type: "modifyHeaders", requestHeaders: [{ header: "x-api-key", operation: "set", value: "k" }] },
    condition: { urlFilter: "api.example.com", resourceTypes: ["xmlhttprequest"] },
  },
];

function stage(files) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-dnr-slash-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

const manifestFor = (path) => ({
  manifest_version: 3,
  declarative_net_request: { rule_resources: [{ id: "r", enabled: true, path }] },
});

test("a leading-slash ruleset path resolves inside the extension and gets its header rules stripped", () => {
  const dir = stage({ "rules/r.json": JSON.stringify(RULES) });
  try {
    const manifest = manifestFor("/rules/r.json");
    assert.equal(collectStaticHeaderRules(dir, manifest).rulesets.length, 1);
    const notes = applyDnr(dir, manifest);
    assert.ok(!notes.some((n) => /escapes/.test(n)), notes.join("\n"));
    const onDisk = JSON.parse(readFileSync(join(dir, "rules/r.json"), "utf-8"));
    assert.deepEqual(onDisk.map((r) => r.action.type), ["block"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a root file whose name starts with '..' is not mistaken for a parent path", () => {
  const dir = stage({ "..rules.json": JSON.stringify(RULES) });
  try {
    const notes = applyDnr(dir, manifestFor("..rules.json"));
    assert.ok(!notes.some((n) => /escapes/.test(n)), notes.join("\n"));
    const onDisk = JSON.parse(readFileSync(join(dir, "..rules.json"), "utf-8"));
    assert.deepEqual(onDisk.map((r) => r.action.type), ["block"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a path that climbs out of the extension directory is still refused", () => {
  const outer = mkdtempSync(join(tmpdir(), "viaduct-dnr-slash-outer-"));
  const dir = join(outer, "ext");
  mkdirSync(dir);
  const victim = join(outer, "victim.json");
  writeFileSync(victim, JSON.stringify(RULES));
  try {
    const notes = applyDnr(dir, manifestFor("../victim.json"));
    assert.ok(notes.some((n) => /escapes/.test(n)), notes.join("\n"));
    assert.equal(JSON.parse(readFileSync(victim, "utf-8")).length, 2);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});
