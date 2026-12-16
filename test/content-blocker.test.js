import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanExtension } from "../dist/analyze/analyze.js";

// Write a manifest (and optional extra files) to a temp dir and scan it.
function scan(manifest, extraFiles = {}) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-cb-"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(extraFiles)) writeFileSync(join(dir, name), content);
  try {
    return scanExtension(dir, manifest, "all");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const cb = (issues) => issues.find((i) => i.category === "content-blocker");

// uBO's own registration (vapi-background.js), the request-cancelling core.
const UBO_BG = `browser.webRequest.onBeforeRequest.addListener(
    details => this.onBeforeSuspendableRequest(details),
    this.denormalizeFilters({ urls: [ 'http://*/*', 'https://*/*' ] }),
    [ 'blocking' ]
);
`;

test("fires on a uBO-shaped MV2 blocking-webRequest extension", () => {
  const issues = scan(
    {
      manifest_version: 2,
      name: "uBlock Origin",
      version: "1.72.2",
      permissions: ["storage", "webRequest", "webRequestBlocking", "<all_urls>"],
      background: { page: "background.html" },
    },
    { "vapi-background.js": UBO_BG }
  );
  const issue = cb(issues);
  assert.ok(issue, "content-blocker issue expected");
  assert.equal(issue.severity, "error");
  assert.equal(issue.file, "manifest.json");
  assert.match(issue.fix, /uBlock Origin Lite|declarativeNetRequest/);
});

test("does NOT fire on uBO-Lite (declares DNR)", () => {
  const issues = scan({
    manifest_version: 3,
    name: "uBO Lite",
    version: "1.0",
    permissions: ["declarativeNetRequest", "storage"],
    host_permissions: ["<all_urls>"],
    declarative_net_request: { rule_resources: [{ id: "r", enabled: true, path: "r.json" }] },
  });
  assert.equal(cb(issues), undefined);
});

test("does NOT fire on a narrow-host password-manager style manifest", () => {
  const issues = scan({
    manifest_version: 2,
    name: "PwMgr",
    version: "1.0",
    permissions: ["storage", "webRequest", "webRequestBlocking", "https://vault.example.com/*"],
  });
  assert.equal(cb(issues), undefined);
});

test("does NOT fire on a plain extension with no webRequestBlocking", () => {
  const issues = scan({
    manifest_version: 3,
    name: "Plain",
    version: "1.0",
    permissions: ["storage"],
    host_permissions: ["<all_urls>"],
  });
  assert.equal(cb(issues), undefined);
});

test("fires when broad host comes from content_scripts matches (MV3, no host_permissions)", () => {
  const issues = scan(
    {
      manifest_version: 3,
      name: "Blocker",
      version: "1.0",
      permissions: ["webRequestBlocking"],
      content_scripts: [{ js: ["cs.js"], matches: ["https://*/*"] }],
    },
    {
      "cs.js": "// content script",
      "bg.js": 'chrome.webRequest.onHeadersReceived.addListener(f,{urls:["<all_urls>"]},["blocking","responseHeaders"]);',
    }
  );
  assert.ok(cb(issues), "content-blocker issue expected from content_scripts matches");
});

// An MV2 password manager or proxy VPN: web-wide autofill and host access, and
// webRequestBlocking only to answer HTTP auth challenges.
const PW_MANAGER_MV2 = {
  manifest_version: 2,
  name: "PwMgr MV2",
  version: "1.0",
  permissions: ["<all_urls>", "*://*/*", "tabs", "storage", "webRequest", "webRequestBlocking"],
  background: { scripts: ["bg.js"] },
  content_scripts: [{ matches: ["http://*/*", "https://*/*"], js: ["autofill.js"] }],
};

test("does NOT fire on an MV2 password manager that blocks only onAuthRequired", () => {
  const issues = scan(PW_MANAGER_MV2, {
    "bg.js": `chrome.webRequest.onAuthRequired.addListener(function (details, callback) {
  callback({ authCredentials: lookup(details) });
}, { urls: ["<all_urls>"] }, ["blocking"]);
chrome.webRequest.onCompleted.addListener(clearPending, { urls: ["<all_urls>"] });
`,
    "autofill.js": "fill();",
  });
  assert.equal(cb(issues), undefined);
});

test("does NOT fire when onBeforeRequest only observes, blocking elsewhere", () => {
  const issues = scan(PW_MANAGER_MV2, {
    "bg.js": `chrome.webRequest.onBeforeRequest.addListener(log, { urls: ["<all_urls>"] });
chrome.webRequest.onAuthRequired.addListener(answer, { urls: ["<all_urls>"] }, ["blocking"]);
`,
    "autofill.js": "fill();",
  });
  assert.equal(cb(issues), undefined);
});

test("fires on a minified blocking onBeforeRequest listener", () => {
  const issues = scan(PW_MANAGER_MV2, {
    "bg.js": 'chrome.webRequest.onBeforeRequest.addListener(function(e){return{cancel:t(e.url)}},{urls:["<all_urls>"]},["blocking"]);',
    "autofill.js": "fill();",
  });
  assert.ok(cb(issues), "content-blocker issue expected");
});

test("does NOT fire on a userscript manager that drives DNR dynamically", () => {
  const issues = scan({
    manifest_version: 3,
    name: "Tampermonkey",
    version: "5.5.0",
    permissions: [
      "webRequest",
      "webRequestBlocking",
      "declarativeNetRequestWithHostAccess",
      "scripting",
      "userScripts",
    ],
    host_permissions: ["<all_urls>"],
  });
  assert.equal(cb(issues), undefined);
});
