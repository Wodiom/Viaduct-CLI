import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanExtension } from "../dist/analyze/analyze.js";
import { resolveI18nString } from "../dist/manifest/manifest.js";

// `"desc": {"message": ""}` used by the manifest's description loads in Chrome with an
// empty description. The analyzer said no matching message exists, a blocking error, so
// the extension only converted with --force.

function withLocales(locales, fn) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-blank-msg-"));
  try {
    for (const [loc, msgs] of Object.entries(locales)) {
      mkdirSync(join(dir, "_locales", loc), { recursive: true });
      writeFileSync(join(dir, "_locales", loc, "messages.json"), JSON.stringify(msgs));
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const placeholderErrors = (dir, m) =>
  scanExtension(dir, { manifest_version: 3, version: "1.0", default_locale: "en", ...m }, "macos")
    .filter((i) => i.severity === "error" && i.message.includes("no matching message"))
    .map((i) => i.message.split(" ")[0]);

test("a blank description message doesn't block, a missing one or a blank name does", () => {
  withLocales({ en: { d: { message: "" }, n: { message: " " }, p: { message: "Pro" } } }, (dir) => {
    assert.deepEqual(placeholderErrors(dir, { name: "T", description: "__MSG_d__" }), []);
    assert.deepEqual(placeholderErrors(dir, { name: "__MSG_n__ __MSG_p__", description: "x" }), []);
    assert.deepEqual(placeholderErrors(dir, { name: "T", description: "__MSG_nope__" }), ["manifest.description"]);
    assert.deepEqual(placeholderErrors(dir, { name: "__MSG_n__", description: "x" }), ["manifest.name"]);
  });
});

test("the app name still comes from the first locale with a real message", () => {
  withLocales({ en: { n: { message: "" } }, de: { n: { message: "Farbe" } } }, (dir) => {
    assert.equal(resolveI18nString("__MSG_n__", dir, "en"), "Farbe");
  });
});
