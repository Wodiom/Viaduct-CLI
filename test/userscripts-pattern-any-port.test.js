import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { wireUserScriptsContentScript, USERSCRIPTS_CS_FILENAME } from "../dist/runtime/shim.js";

// A match pattern without a port matches every port in Chrome: http://localhost/* covers
// http://localhost:3000/. The generated userScripts injector left the port out of its
// RegExp, so scripts registered for a host never ran on that host's dev server.
function injector() {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-usport-"));
  try {
    wireUserScriptsContentScript(dir, { permissions: [] }, { permissions: ["userScripts"] });
    return readFileSync(join(dir, USERSCRIPTS_CS_FILENAME), "utf-8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const SRC = injector();

/** Run the injector on `url` with one script registered for `matches`; did it run? */
function runsOn(url, matches) {
  const sandbox = {
    console: { log() {}, error() {} },
    setTimeout, clearTimeout,
    location: { href: url },
    document: { readyState: "complete", addEventListener() {} },
    chrome: {
      storage: {
        local: {
          get: (key, cb) => cb({ [key]: [{ id: "a", code: "window.__ran = true;", matches, runAt: "document_start" }] }),
        },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox; sandbox.top = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox.__ran === true;
}

test("a pattern with no port matches any port", () => {
  assert.equal(runsOn("http://localhost:3000/x", ["http://localhost/*"]), true);
  assert.equal(runsOn("https://example.com:8443/x", ["https://example.com/*"]), true);
  assert.equal(runsOn("https://a.example.com:8443/x", ["https://*.example.com/*"]), true);
  assert.equal(runsOn("http://localhost/x", ["http://localhost/*"]), true);
});

test("an explicit port still pins it, and the host still has to match", () => {
  assert.equal(runsOn("http://localhost:3000/x", ["http://localhost:8080/*"]), false);
  assert.equal(runsOn("http://localhost:8080/x", ["http://localhost:8080/*"]), true);
  assert.equal(runsOn("http://localhostx:3000/x", ["http://localhost/*"]), false);
});
