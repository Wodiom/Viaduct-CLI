import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Viaduct.app versions still installed out there open these forms with fields
// prefilled from the URL, so their ids are a contract. (Current builds file
// reports in the app's own repo instead.)
const read = (form) => readFileSync(new URL(`../.github/ISSUE_TEMPLATE/${form}`, import.meta.url), "utf8");
const ids = (form) => [...read(form).matchAll(/^\s+id:\s*(\S+)/gm)].map((m) => m[1]);

test("forms keep the field ids Viaduct.app prefills", () => {
  assert.deepEqual(ids("conversion-failure.yml").filter((i) => ["extension", "error", "os"].includes(i)).sort(), ["error", "extension", "os"]);
  for (const i of ["extension", "expected", "actual", "steps", "safari-version"]) assert.ok(ids("converted-but-broken.yml").includes(i), i);
});

test("the forms take Safari reports and send Firefox ones to Lavaduct", () => {
  for (const f of ["bug_report.yml", "conversion-failure.yml", "converted-but-broken.yml"]) assert.doesNotMatch(read(f), /firefox/i, f);
  assert.match(read("config.yml"), /url: https:\/\/github\.com\/Wodiom\/Lavaduct\b/);
});
