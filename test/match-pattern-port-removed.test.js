import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { analyzeManifest, transformManifest, matchPatternError } from "../dist/manifest/manifest.js";

// Chrome match patterns may name a port or `:*`. Safari rejects both: a content script
// whose only pattern has a port "has no specified matches entry" and never runs, and a
// web_accessible_resources entry stops serving. `http://localhost:*/*` was a blocking
// error here instead, and `http://localhost:3000/*` went through with no word. A pattern
// without a port covers every port, so that is what the staged manifest gets, except in
// exclude_matches, where it would turn the script off on ports it runs on.

const analyze = (m) => analyzeManifest({ name: "T", version: "1.0", description: "d", ...m }).issues;
const transform = (m) =>
  transformManifest({ name: "T", version: "1.0", ...m }, analyzeManifest(m).permissionsToRemove, tmpdir(), { keepModuleBackground: false });

test("ports are removed everywhere the manifest takes match patterns", () => {
  const out = transform({
    manifest_version: 3,
    content_scripts: [
      { matches: ["http://localhost:3000/*", "http://localhost:8080/*", "*://*.x.test:*/a:1/*", "<all_urls>"], js: ["a.js"] },
      { matches: ["http://[::1]/*", "http://[::1]:80/*", "file:///a:1/*", "https://x.test/p:80/"], js: ["a.js"] },
    ],
    host_permissions: ["http://localhost:*/*", "https://api.x.test:8443/*"],
    optional_host_permissions: ["*://*:*/*"],
    web_accessible_resources: [{ resources: ["i.js"], matches: ["http://localhost:3000/*"] }],
    externally_connectable: { matches: ["http://localhost:3000/*"] },
  });
  assert.deepEqual(out.content_scripts[0].matches, ["http://localhost/*", "*://*.x.test/a:1/*", "<all_urls>"]);
  assert.deepEqual(out.content_scripts[1].matches, ["http://[::1]/*", "file:///a:1/*", "https://x.test/p:80/"]);
  assert.deepEqual(out.host_permissions, ["http://localhost/*", "https://api.x.test/*"]);
  assert.deepEqual(out.optional_host_permissions, ["*://*/*"]);
  assert.deepEqual(out.web_accessible_resources[0].matches, ["http://localhost/*"]);
  assert.deepEqual(out.externally_connectable.matches, ["http://localhost/*"]);
  assert.deepEqual(transform({ manifest_version: 2, permissions: ["tabs", "http://localhost:3000/*"] }).permissions, ["tabs", "http://localhost/*"]);
});

test("an exclusion keeps its port and is reported, `:*` is dropped", () => {
  const m = {
    manifest_version: 3,
    content_scripts: [{ matches: ["http://localhost/*"], exclude_matches: ["http://localhost:3000/*", "http://x.test:*/*"], js: ["a.js"] }],
  };
  assert.deepEqual(transform(m).content_scripts[0].exclude_matches, ["http://localhost:3000/*", "http://x.test/*"]);
  const warned = analyze(m).filter((i) => i.message.includes("exclude_matches"));
  assert.equal(warned.length, 1);
  assert.equal(warned[0].severity, "warning");
  assert.match(warned[0].message, /\(http:\/\/localhost:3000\/\*\)/);
});

test("a port no longer blocks conversion, and widening one is noted", () => {
  assert.equal(matchPatternError("http://localhost:*/*"), null);
  assert.equal(matchPatternError("*://*:*/*"), null);
  assert.notEqual(matchPatternError("http://a.*.com:80/*"), null);
  const cs = (matches) => analyze({ manifest_version: 3, content_scripts: [{ matches, js: ["a.js"] }] });
  assert.deepEqual(cs(["http://localhost:*/*"]).filter((i) => i.severity === "error"), []);
  const notes = cs(["http://localhost:3000/*", "http://b.test/*"]).filter((i) => i.message.includes("port"));
  assert.equal(notes.length, 1);
  assert.equal(notes[0].severity, "info");
  assert.match(notes[0].message, /localhost:3000/);
  assert.doesNotMatch(notes[0].message, /b\.test/);
});

test("malformed pattern lists don't crash the analyzer or the transform", () => {
  const m = {
    manifest_version: 3,
    content_scripts: [null, { matches: "http://localhost:1/*" }, { matches: [1, null], exclude_matches: {} }],
    web_accessible_resources: ["a.js", null, { matches: 3 }],
    externally_connectable: null,
    permissions: "tabs",
  };
  analyze(m);
  transform({ ...m, permissions: [] });
});
