import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireUserScriptsContentScript, USERSCRIPTS_CS_FILENAME } from "../dist/runtime/shim.js";

// For chrome.userScripts, includeGlobs adds pages to the ones `matches` covers (Chromium
// ORs the two, unlike a manifest content script, where a URL has to pass both). The
// injector required both, so a script matching a.com that also includes b.com by glob
// ran on neither.

function runsOn(url, rec) {
  const dir = mkdtempSync(join(tmpdir(), "us-globs-"));
  try {
    wireUserScriptsContentScript(dir, { permissions: ["userScripts"] });
    const src = readFileSync(join(dir, USERSCRIPTS_CS_FILENAME), "utf-8");
    const list = [{ id: "a", code: "globalThis.__ran = true;", runAt: "document_start", ...rec }];
    const sandbox = {
      console: { log() {}, error() {} }, setTimeout,
      location: { href: url },
      document: { readyState: "complete", addEventListener() {} },
      chrome: { storage: { local: { get(key, cb) { cb({ [key]: list }); } } } },
    };
    sandbox.window = sandbox; sandbox.top = sandbox; sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    return !!sandbox.__ran;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const rec = { matches: ["https://a.com/*"], includeGlobs: ["https://b.com/*"], excludeGlobs: ["*private*"], excludeMatches: ["https://b.com/off/*"] };

test("a script runs where matches or includeGlobs covers the page", () => {
  assert.equal(runsOn("https://a.com/x", rec), true);
  assert.equal(runsOn("https://b.com/x", rec), true);
  assert.equal(runsOn("https://c.com/x", rec), false);
  assert.equal(runsOn("https://b.com/x", { includeGlobs: rec.includeGlobs }), true, "matches may be left out");
});

test("either exclusion still wins", () => {
  assert.equal(runsOn("https://a.com/private", rec), false);
  assert.equal(runsOn("https://b.com/off/x", rec), false);
});
