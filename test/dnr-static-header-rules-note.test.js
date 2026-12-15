import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyDnr } from "../dist/manifest/dnr.js";

// applyDnr drops every modifyHeaders rule from a static ruleset, but the ones that can
// touch the extension's own fetch/XHR still work through the shim. The note says how
// many of each, so "dropped" no longer reads as "lost": only a rule that can only
// affect web pages (a navigation, a page's subresources, a page's tab or domain) or
// response headers is truly inert in Safari.

const hdr = (id, condition, action = { requestHeaders: [{ header: "x-client", operation: "set", value: "1" }] }) => ({
  id,
  action: { type: "modifyHeaders", ...action },
  condition,
});

function notesFor(rules, enabled = true, shim = true) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-static-hdr-note-"));
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rules), "utf-8");
  return applyDnr(dir, { declarative_net_request: { rule_resources: [{ id: "hdr", enabled, path: "rules.json" }] } }, shim);
}

test("the note splits dropped header rules into own-request and inert ones", () => {
  const notes = notesFor([
    hdr(1, { urlFilter: "||api.example.com^", resourceTypes: ["xmlhttprequest"] }),
    hdr(2, { requestDomains: ["api.example.com"] }),
    hdr(3, { urlFilter: "||news.example.com^", resourceTypes: ["main_frame"] }),
    hdr(4, { urlFilter: "||cdn.example.com^", initiatorDomains: ["news.example.com"] }),
    hdr(5, { urlFilter: "||news.example.com^" }, { responseHeaders: [{ header: "x-frame-options", operation: "remove" }] }),
  ]);
  assert.ok(notes.includes(
    'Dropped 5 modifyHeaders rule(s) from DNR ruleset "hdr" (Safari never applies header rules): ' +
      "2 still apply to the extension's own fetch/XHR requests, set by the runtime shim; " +
      "3 can only affect web pages or response headers and are inert in Safari. Other rules kept."
  ), JSON.stringify(notes));
});

test("a ruleset of page-only header rules is reported inert, with no own-request claim", () => {
  const [note] = notesFor([hdr(1, { urlFilter: "||example.com^", resourceTypes: ["main_frame", "sub_frame"] })]);
  assert.equal(note,
    'Dropped 1 modifyHeaders rule(s) from DNR ruleset "hdr" (Safari never applies header rules): ' +
      "1 can only affect web pages or response headers and is inert in Safari. Other rules kept.");
});

test("without the shim (--no-shim) no dropped rule is claimed to still apply", () => {
  const [note] = notesFor([hdr(1, { urlFilter: "||api.example.com^" })], true, false);
  assert.equal(note,
    'Dropped 1 modifyHeaders rule(s) from DNR ruleset "hdr" (Safari never applies header rules); ' +
      "without the runtime shim (--no-shim) none of them apply. Other rules kept.");
});

test("rules in a disabled ruleset apply only once the extension enables it", () => {
  const [note] = notesFor([hdr(1, { urlFilter: "||api.example.com^" })], false);
  assert.match(note, /1 still applies to the extension's own fetch\/XHR requests, set by the runtime shim once the extension enables the ruleset\. Other rules kept\.$/);
});
