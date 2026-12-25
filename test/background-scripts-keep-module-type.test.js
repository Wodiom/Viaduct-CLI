import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { analyzeManifest, transformManifest } from "../dist/manifest/manifest.js";

// Firefox-style MV3 manifests (and cross-browser ones without a worker) declare
// `background: {scripts, type: "module"}`. The type was dropped as if it belonged to a
// service worker, which is rebuilt as background.html. Nothing rebuilds a scripts list, so
// Safari loaded bg.js as a classic script and its first import was a SyntaxError.

const moduleNote = (m) => analyzeManifest(m).issues.filter((i) => i.message.includes('background.type:"module"'));

test("a background.scripts list keeps type:module, a service worker still loses it", () => {
  const base = { manifest_version: 3, name: "T", version: "1.0" };
  const scripts = { ...base, background: { scripts: ["bg.js"], type: "module" } };
  const worker = { ...base, background: { service_worker: "sw.js", type: "module" } };
  const both = { ...base, background: { service_worker: "sw.js", scripts: ["bg.js"], type: "module" } };
  const type = (m) => transformManifest(m, [], tmpdir(), { keepModuleBackground: false }).background.type;

  assert.equal(type(scripts), "module");
  assert.equal(type(worker), undefined);
  assert.equal(type(both), undefined);
  assert.equal(moduleNote(scripts).length, 0, "nothing is removed, so nothing is reported as removed");
  assert.equal(moduleNote(worker).length, 1);
});
