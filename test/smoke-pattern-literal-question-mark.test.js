import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesPattern } from "../dist/build/smoke.js";

// In a Chrome match pattern only `*` is special. `?` is a literal character, so a
// pattern can name a query string, and it must never make the character before it
// optional.

test("a ? in a pattern path matches a literal ? in the URL", () => {
  assert.equal(matchesPattern("https://example.com/search?q=*", "https://example.com/search?q=foo"), true);
});

test("a ? in a pattern path does not make the previous character optional", () => {
  assert.equal(matchesPattern("https://example.com/colou?r", "https://example.com/colour"), false);
  assert.equal(matchesPattern("https://example.com/colou?r", "https://example.com/colou?r"), true);
});
