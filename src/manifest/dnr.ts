import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";
import type { Manifest } from "../types.js";
import { parseJsonc } from "./manifest.js";
import { appliesToOwnRequests, forbiddenHeaderHosts, headerRulesNote, type StaticHeaderRuleset } from "./dnr-header-rules.js";

// res.path comes from the extension's manifest.json — untrusted. A path like
// "../../etc/x" would make join() resolve outside stageDir, and the modifyHeaders
// rewrite below writeFileSync()s back to it: arbitrary file overwrite from a
// malicious extension. Confirm the resolved path stays under stageDir.
// String-prefix check via path.relative; fine for a local single root.
// A leading "/" means the extension root, not the filesystem root: Chrome and
// WebKit both strip it when loading a resource, and collectReferencedPaths stages
// "/rules/r.json" as "rules/r.json". Without the strip resolve() returns the
// absolute path and a valid ruleset reads as escaping.
function resolveInside(stageDir: string, p: string): string | null {
  const full = resolve(stageDir, p.replace(/^\/+/, ""));
  const rel = relative(resolve(stageDir), full);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return full;
}

/** True if the extension talks to api.anthropic.com (CSP, host_permissions, etc.). */
export function needsAnthropicCorsBypass(manifest: Manifest): boolean {
  return /api\.anthropic\.com/i.test(JSON.stringify(manifest));
}

interface DnrRule {
  action?: { type?: string };
  condition?: { regexFilter?: unknown };
}

type RuleResource = NonNullable<NonNullable<Manifest["declarative_net_request"]>["rule_resources"]>[number];

/** One `rule_resources` entry read off disk, or the note saying why Safari can't load it. */
function loadRuleset(
  stageDir: string,
  res: RuleResource
): { id: string; file: string; rules: unknown[] } | { note: string } {
  if (!res || typeof res.path !== "string") {
    return { note: "DNR rule_resources entry is missing a valid 'path'; Safari will fail to load it." };
  }
  const id = res.id ?? res.path;
  const file = resolveInside(stageDir, res.path);
  if (file === null) return { note: `DNR ruleset "${id}" path ${res.path} escapes the extension directory; skipped.` };
  if (!existsSync(file)) return { note: `DNR ruleset "${id}" points to missing file ${res.path}; Safari will fail to load it.` };
  let rules: unknown;
  try {
    // Same lenient parse as the manifest: Chrome tolerates BOM/comments/trailing
    // commas in rule files, and a parse failure here would SKIP the modifyHeaders
    // strip in applyDnr while Safari still loads the raw file.
    rules = parseJsonc(readFileSync(file, "utf-8"));
  } catch {
    return { note: `DNR ruleset "${id}" (${res.path}) is not valid JSON; Safari will fail to load it.` };
  }
  if (!Array.isArray(rules)) {
    return { note: `DNR ruleset "${id}" (${res.path}) is not a JSON array of rules; Safari will fail to load it.` };
  }
  return { id, file, rules };
}

/**
 * The static `modifyHeaders` rules the runtime shim can still apply to the
 * extension's own requests, read before `applyDnr` drops them from disk, plus the
 * hosts the native proxy must be allowed to fetch for the forbidden headers among
 * them. A ruleset keeps its manifest `enabled` flag so the shim honors it, and
 * `updateEnabledRulesets` at runtime.
 */
export function collectStaticHeaderRules(
  stageDir: string,
  manifest: Manifest
): { rulesets: StaticHeaderRuleset[]; proxyHosts: string[] } {
  const rulesets: StaticHeaderRuleset[] = [];
  const hosts = new Set<string>();
  for (const res of manifest.declarative_net_request?.rule_resources ?? []) {
    const loaded = loadRuleset(stageDir, res);
    if ("note" in loaded) continue;
    const own = loaded.rules.filter(appliesToOwnRequests);
    if (own.length === 0) continue;
    rulesets.push({ id: loaded.id, enabled: res.enabled !== false, rules: own });
    for (const r of own) for (const h of forbiddenHeaderHosts(r)) hosts.add(h);
  }
  return { rulesets, proxyHosts: [...hosts] };
}

// WebKit caps enabled static DNR rules per extension at 30,000 (same as Chrome's
// guaranteed minimum); rules past the cap are silently dropped at load. Warn (not
// strip) past this threshold so the author can split/trim rather than ship a
// half-applied ruleset.
const SAFARI_STATIC_RULE_GUIDELINE = 30000;

// Safari rejects updateEnabledRulesets ("Failed to apply rules") when the rulesets it
// would leave enabled hold no rules between them, measured on Safari Technology
// Preview: enabling an emptied ruleset alone fails, next to one with a rule it works.
// A ruleset made only of header rules would come out of the strip empty, and the
// extension could then never switch it on by itself, nor the shim the header rules
// carried from it. Leave one rule in it that can never match: a block on a host
// under the reserved .invalid TLD.
const EMPTY_RULESET_PLACEHOLDER = {
  id: 1,
  priority: 1,
  action: { type: "block" },
  condition: { urlFilter: "||viaduct-empty-ruleset.invalid^", resourceTypes: ["main_frame"] },
};

/**
 * Drop `modifyHeaders` rules — Safari accepts them and then never acts on them.
 *
 * Measured on Safari 26.6.2 (macOS 26.6.2), converted extension with all-website
 * access, rules registered against a public host and read back off the server:
 *   - `updateSessionRules` and `updateDynamicRules` both RESOLVE for a header rule,
 *     and `getSession/DynamicRules` list it back verbatim.
 *   - The requests go out with Safari's own `User-Agent` and `Referer` regardless:
 *     main-frame navigation, page-context XHR, subresources, session or dynamic.
 *   - A `block` rule registered in the SAME call DID block, so the rule list is
 *     compiled and applied — it is the header action specifically that is inert.
 * WebKit has the plumbing (`ModifyHeadersAction::applyToRequest`), it just never
 * reaches the request, and `responseHeaders` are not implemented at all (bug 263818).
 *
 * So the rules are dead weight, and worse than inert: they take up room in a rule
 * store that has a cap, and a header name off WebKit's allowlist (`x-forwarded-for`,
 * any custom `x-*`) makes `update{Session,Dynamic}Rules` throw *synchronously*, which
 * takes down the extension's own registration code and every other rule in the batch.
 * Drop them here and let the caller report the count.
 *
 * Revisit if WebKit starts applying the action: the rest of the pipeline needs no
 * change, only this filter and its counterpart in the runtime shim.
 */
export function stripModifyHeaders(rules: unknown[]): { rules: unknown[]; dropped: number } {
  const out = (rules as DnrRule[]).filter((r) => r?.action?.type !== "modifyHeaders");
  return { rules: out, dropped: rules.length - out.length };
}

/**
 * Sanitize declarativeNetRequest for Safari and report anything dropped.
 *
 * Static rulesets: `modifyHeaders` rules are dropped, because Safari accepts them
 * and never applies them (see `stripModifyHeaders`); every other action type passes
 * through untouched. Static rule_resources load straight from disk and never reach
 * the runtime shim, which drops the same rules out of dynamic and session updates.
 * The ones that can touch the extension's own requests were already handed to the
 * shim by `collectStaticHeaderRules`; the note says how many.
 *
 * api.anthropic.com's org CORS gate keys on `sec-fetch-site`, a browser-controlled
 * forbidden header that JS cannot set and that Safari refuses to let DNR modify;
 * the only viable path is an out-of-process native-messaging proxy, so no
 * CORS-bypass ruleset is shipped — just a note.
 */
export function applyDnr(stageDir: string, manifest: Manifest, shim = true): string[] {
  const notes: string[] = [];
  let enabledRuleCount = 0;

  for (const res of manifest.declarative_net_request?.rule_resources ?? []) {
    const loaded = loadRuleset(stageDir, res);
    if ("note" in loaded) {
      notes.push(loaded.note);
      continue;
    }
    const { id, file, rules } = loaded;
    const clean = stripModifyHeaders(rules);
    const safe = clean.rules as DnrRule[];
    if (clean.dropped) {
      writeFileSync(file, JSON.stringify(safe.length ? safe : [EMPTY_RULESET_PLACEHOLDER], null, 2) + "\n", "utf-8");
      const own = shim ? rules.filter(appliesToOwnRequests).length : 0;
      notes.push(headerRulesNote(id, clean.dropped, own, res.enabled !== false, shim));
    }

    enabledRuleCount += res.enabled === false ? 0 : safe.length;

    const regexRules = safe.filter((r) => r?.condition?.regexFilter != null).length;
    if (regexRules > 0) {
      notes.push(
        `DNR ruleset "${id}" has ${regexRules} regexFilter rule(s); Safari supports a limited regex ` +
          "subset and silently drops rules it cannot compile. Prefer urlFilter where possible and test each rule."
      );
    }
  }

  if (enabledRuleCount > SAFARI_STATIC_RULE_GUIDELINE) {
    notes.push(
      `Enabled static DNR rules (${enabledRuleCount}) exceed the ~${SAFARI_STATIC_RULE_GUIDELINE} Safari honors; ` +
        "rules past the cap load in Chrome but are silently ignored in Safari. Trim or split the rulesets."
    );
  }

  if (needsAnthropicCorsBypass(manifest)) {
    const allPerms = [
      ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
      ...(Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : []),
    ];
    const nmNote = allPerms.includes("nativeMessaging")
      ? "Requires the nativeMessaging permission (present here)."
      : "Requires the nativeMessaging permission (NOT declared here; add it or the retry cannot reach the native host).";
    notes.push(
      "api.anthropic.com calls hit an org CORS gate that cannot be bypassed in-browser " +
        "(the gate keys on sec-fetch-site, which is off Safari's DNR header allowlist). The shim now retries blocked backend " +
        "requests through the native host (SafariWebExtensionHandler), which sets the Chrome " +
        `Origin server-side. ${nmNote}`
    );
  }
  return notes;
}
