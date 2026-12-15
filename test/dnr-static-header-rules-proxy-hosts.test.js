import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectStaticHeaderRules } from "../dist/manifest/dnr.js";

// A forbidden header (User-Agent, Referer, Origin, ...) from a carried static header
// rule cannot be set in the browser; it only reaches the server through the
// native-host proxy retry, and the proxy fetches nothing outside its allowlist. An
// extension with <all_urls> host access declares no backend host the allowlist could
// be derived from, so the rule's own host has to be added.

const hdr = (id, header, condition, operation = "set") => ({
  id,
  action: { type: "modifyHeaders", requestHeaders: [{ header, operation, value: "v" }] },
  condition,
});

test("hosts a static rule needs the proxy for join the allowlist", () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-static-hdr-hosts-"));
  writeFileSync(join(dir, "rules.json"), JSON.stringify([
    hdr(1, "User-Agent", { urlFilter: "||api.example.com^" }),
    hdr(2, "Referer", { requestDomains: ["Auth.Example.org"], resourceTypes: ["xmlhttprequest"] }),
    hdr(3, "origin", { urlFilter: "|https://upload.example.net/*" }),
    hdr(4, "x-client", { urlFilter: "||settable.example.com^" }),
    hdr(5, "user-agent", { urlFilter: "||removed.example.com^" }, "remove"),
    hdr(6, "user-agent", { regexFilter: "^https://regex\\.example\\.com/" }),
    hdr(7, "user-agent", { urlFilter: "||wild*.example.com^" }),
    hdr(8, "user-agent", { urlFilter: "||page.example.com^", resourceTypes: ["main_frame"] }),
  ]), "utf-8");
  writeFileSync(join(dir, "off.json"), JSON.stringify([hdr(1, "user-agent", { urlFilter: "||later.example.com^" })]), "utf-8");
  const { proxyHosts } = collectStaticHeaderRules(dir, {
    declarative_net_request: {
      rule_resources: [
        { id: "main", enabled: true, path: "rules.json" },
        // Disabled now, but updateEnabledRulesets can turn it on after the build.
        { id: "later", enabled: false, path: "off.json" },
      ],
    },
  });
  assert.deepEqual(proxyHosts.sort(), ["api.example.com", "auth.example.org", "later.example.com", "upload.example.net"]);
});
