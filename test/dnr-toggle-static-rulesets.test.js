import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// What updateEnabledRulesets refuses in Safari and Chrome takes, measured in WebKit 27.3:
//  - switching the last rulesets off before Safari has compiled the rules for the first
//    time ("Failed to apply rules."), so for about 100 ms after an install or a launch;
//  - a disableRulesetIds entry that isn't enabled ("The number of enabled static rulesets
//    exceeds the limit"), a no-op in Chrome.
// "Failed to apply rules." is also the answer to lists that don't compile, such as more
// rules than Safari takes. That one doesn't pass, and the caller was told it had worked.
// AdBlock and Adblock Plus set their rulesets at startup and ran into both, which left the
// lists on that the user had switched off.

function boot({ compiledAfter = 0, tooBig = null } = {}) {
  const enabled = new Set(["a", "b"]);
  const calls = [];
  const started = Date.now();
  const native = (opts, cb) => {
    calls.push(JSON.parse(JSON.stringify(opts)));
    const run = () => {
      const off = opts.disableRulesetIds ?? [], on = opts.enableRulesetIds ?? [];
      for (const id of [...off, ...on]) if (!["a", "b", "c"].includes(id)) throw new Error(`Invalid ruleset id: ${id}.`);
      if (off.some((id) => !enabled.has(id))) throw new Error("The number of enabled static rulesets exceeds the limit. Only 50 rulesets can be enabled at once.");
      const left = new Set([...enabled].filter((id) => !off.includes(id)).concat(on));
      if ((!left.size && Date.now() - started < compiledAfter) || left.has(tooBig)) throw new Error("Failed to apply rules.");
      enabled.clear();
      for (const id of left) enabled.add(id);
    };
    const p = new Promise((r) => r(run()));
    if (cb) { p.then(() => cb()); return undefined; }
    return p;
  };
  let lastError;
  const chrome = {
    runtime: { get lastError() { return lastError; }, set lastError(v) { lastError = v ?? undefined; }, id: "x", getURL: (p) => "safari-web-extension://TEST/" + p, getManifest: () => ({ manifest_version: 3, declarative_net_request: { rule_resources: ["a", "b", "c"].map((id) => ({ id, enabled: id !== "c", path: id + ".json" })) } }) },
    declarativeNetRequest: { updateEnabledRulesets: native, getEnabledRulesets: () => Promise.resolve([...enabled]), updateDynamicRules: () => Promise.resolve(), updateSessionRules: () => Promise.resolve(), getDynamicRules: () => Promise.resolve([]), getSessionRules: () => Promise.resolve([]) },
  };
  const g = { console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, URL, navigator: { userAgent: "test" }, location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" }, chrome };
  g.window = g.self = g;
  vm.runInContext(shimSource(), vm.createContext(g));
  return { dnr: g.chrome.declarativeNetRequest, runtime: g.chrome.runtime, enabled, calls };
}

test("switching every ruleset off at startup waits for Safari's first compile", async () => {
  const { dnr, enabled } = boot({ compiledAfter: 150 });
  await dnr.updateEnabledRulesets({ disableRulesetIds: ["a", "b"] });
  assert.deepEqual([...enabled], []);
});

test("a ruleset that is already off is left out, and nothing left to do is no call", async () => {
  const { dnr, enabled, calls } = boot();
  await dnr.updateEnabledRulesets({ disableRulesetIds: ["a", "c"] });
  assert.deepEqual([...enabled], ["b"]);
  const before = calls.length;
  await dnr.updateEnabledRulesets({ disableRulesetIds: ["c"] });
  assert.equal(calls.length, before);
});

test("overlapping calls apply in order, in the callback form too", async () => {
  const { dnr, enabled } = boot({ compiledAfter: 150 });
  const first = dnr.updateEnabledRulesets({ disableRulesetIds: ["a", "b"] });
  await new Promise((r) => { dnr.updateEnabledRulesets({ enableRulesetIds: ["c"] }, r); });
  await first;
  assert.deepEqual([...enabled], ["c"]);
});

test("a real refusal still reaches the caller", async () => {
  await assert.rejects(boot().dnr.updateEnabledRulesets({ disableRulesetIds: ["nope"] }), /Invalid ruleset id/);
});

test("lists Safari can't compile are reported to the caller, at once", async () => {
  const { dnr, enabled, calls } = boot({ tooBig: "c" });
  await assert.rejects(dnr.updateEnabledRulesets({ enableRulesetIds: ["c"] }), /Failed to apply rules/);
  await assert.rejects(dnr.updateEnabledRulesets({ enableRulesetIds: ["c"], disableRulesetIds: ["a"] }), /Failed to apply rules/);
  assert.equal(calls.length, 2, "no use trying again");
  assert.deepEqual([...enabled], ["a", "b"]);
});

test("and through lastError in the callback form", async () => {
  const { dnr, runtime } = boot({ tooBig: "c" });
  const message = await new Promise((r) => { dnr.updateEnabledRulesets({ enableRulesetIds: ["c"] }, () => r(runtime.lastError?.message)); });
  assert.match(String(message), /Failed to apply rules/);
  assert.equal(runtime.lastError, undefined);
});

test("a compile that takes long doesn't hold the extension up, and still applies", async () => {
  const { dnr, enabled } = boot({ compiledAfter: 4000 });
  const asked = Date.now();
  await dnr.updateEnabledRulesets({ disableRulesetIds: ["a", "b"] });
  assert.ok(Date.now() - asked < 3500, "the caller goes on after a few seconds");
  for (let i = 0; i < 60 && enabled.size; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([...enabled], []);
});
