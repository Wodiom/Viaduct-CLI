import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { guardLocaleTailMessage } from "../dist/input/stage.js";

// Chrome reads a messages.json with // or /* */ comments. Safari drops the file: every
// getMessage returns "" and a "__MSG_n__" name is reported as a missing manifest name.
// The analyzer accepts such a catalog, so nothing said why. The staged copy has to be
// plain JSON, with the guard message last.

function guard(body) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-loc-comment-"));
  try {
    mkdirSync(join(dir, "_locales", "en"), { recursive: true });
    const file = join(dir, "_locales", "en", "messages.json");
    writeFileSync(file, body);
    const modified = guardLocaleTailMessage(dir);
    return { modified, out: readFileSync(file, "utf-8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("comments and trailing commas are removed from a staged catalog", () => {
  const { modified, out } = guard(
    '\ufeff{\n  // shown in the toolbar\n  "n": {"message": "See https://x.test/*y*/"}, /* } */\n  "d": {"message": "a, }",},\n}\n// }',
  );
  assert.equal(modified, 1);
  const parsed = JSON.parse(out);
  assert.equal(parsed.n.message, "See https://x.test/*y*/");
  assert.equal(parsed.d.message, "a, }");
  assert.notEqual(Object.keys(parsed).at(-1), "d", "the extension's last message is not last in the file");
});

test("a catalog that isn't JSON at all is left alone", () => {
  const body = '{"n": {"message": ';
  assert.deepEqual(guard(body), { modified: 0, out: body });
});
