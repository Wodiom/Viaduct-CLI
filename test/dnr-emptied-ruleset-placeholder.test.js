import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyDnr } from "../dist/manifest/dnr.js";

// Safari rejects updateEnabledRulesets with "Failed to apply rules" when the rulesets
// it would leave enabled hold no rules between them (measured on Safari Technology
// Preview: enabling an emptied ruleset on its own failed, enabling it next to a
// ruleset with one block rule worked). applyDnr empties a ruleset made only of
// header rules, so the extension could never switch that ruleset on by itself, and
// the shim would never apply the header rules carried from it.

test("a ruleset the header strip empties keeps one rule that matches nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-dnr-empty-"));
  writeFileSync(join(dir, "hdr.json"), JSON.stringify([{
    id: 7,
    action: { type: "modifyHeaders", requestHeaders: [{ header: "x-client", operation: "set", value: "1" }] },
    condition: { urlFilter: "||api.example.com^" },
  }]), "utf-8");
  applyDnr(dir, { declarative_net_request: { rule_resources: [{ id: "hdr", enabled: false, path: "hdr.json" }] } });
  const rules = JSON.parse(readFileSync(join(dir, "hdr.json"), "utf-8"));
  assert.equal(rules.length, 1);
  assert.equal(rules[0].action.type, "block");
  assert.match(rules[0].condition.urlFilter, /^\|\|[a-z-]+\.invalid\^$/, "a host under the reserved .invalid TLD never resolves");
});
