import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveI18nString, resolveI18nStringStrict } from "../dist/manifest/manifest.js";

// Chrome substitutes __MSG_name__ anywhere in a manifest string, not only when the
// token is the whole value. "__MSG_appName__ Beta" has to become "Foo Beta", or the
// app name and bundle id carry the literal placeholder.

function withLocales(locales, fn) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-i18n-"));
  try {
    for (const [loc, msgs] of Object.entries(locales)) {
      mkdirSync(join(dir, "_locales", loc), { recursive: true });
      writeFileSync(join(dir, "_locales", loc, "messages.json"), JSON.stringify(msgs));
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const EN = { appName: { message: "Foo" }, channel: { message: "Beta" } };

for (const [label, resolve] of [
  ["resolveI18nString", resolveI18nString],
  ["resolveI18nStringStrict", resolveI18nStringStrict],
]) {
  test(`${label} resolves tokens embedded in a longer string`, () => {
    withLocales({ en: EN }, (dir) => {
      assert.equal(resolve("__MSG_appName__ Beta", dir, "en"), "Foo Beta");
      assert.equal(resolve("__MSG_APPNAME__ (__MSG_channel__)", dir, "en"), "Foo (Beta)");
      assert.equal(resolve("__MSG_appName__", dir, "en"), "Foo");
    });
  });

  test(`${label} is undefined when any embedded token stays unresolved`, () => {
    withLocales({ en: EN }, (dir) => {
      assert.equal(resolve("__MSG_appName__ __MSG_missing__", dir, "en"), undefined);
    });
  });

  test(`${label} leaves a string with no token alone`, () => {
    withLocales({ en: EN }, (dir) => {
      assert.equal(resolve("Plain Name", dir, "en"), "Plain Name");
    });
  });
}

test("the strict resolver still only reads the default locale", () => {
  withLocales({ de: { channel: { message: "Beta" } }, en: EN }, (dir) => {
    assert.equal(resolveI18nStringStrict("__MSG_appName__ Beta", dir, "de"), undefined);
    assert.equal(resolveI18nString("__MSG_appName__ Beta", dir, "de"), "Foo Beta");
  });
});
