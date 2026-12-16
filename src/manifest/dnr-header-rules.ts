/**
 * Static `modifyHeaders` rules that the runtime shim can still honor.
 *
 * Safari never applies a DNR header rule, so `applyDnr` drops them from the rule
 * files (Safari Quirks D1). The shim already applies the header rules an extension
 * registers at runtime to the extension's OWN fetch/XHR requests (D1a); the rules
 * here are the static ones, carried into the shim at build time so the same path
 * handles them. Which rules qualify mirrors `dnrRuleMatchesOwnRequest` in
 * safari-compat-shim.js: keep the two in step.
 */

export interface StaticHeaderRuleset {
  /** The ruleset id, as `updateEnabledRulesets` / `getEnabledRulesets` name it. */
  id: string;
  /** The manifest's `enabled` flag: the state before any runtime toggle. */
  enabled: boolean;
  /** Only the rules that can apply to the extension's own requests. */
  rules: unknown[];
}

interface HeaderOp { header?: unknown; operation?: unknown }
interface HeaderRule {
  action?: { type?: string; requestHeaders?: unknown };
  condition?: {
    urlFilter?: unknown;
    regexFilter?: unknown;
    requestDomains?: unknown;
    resourceTypes?: unknown;
    excludedResourceTypes?: unknown;
    domains?: unknown;
    initiatorDomains?: unknown;
    excludedInitiatorDomains?: unknown;
    tabIds?: unknown;
    excludedTabIds?: unknown;
  };
}

// The request headers a page cannot set itself (fetch's forbidden list plus the
// proxy-/sec- prefixes). The shim hands these to the native-host proxy retry.
const FORBIDDEN_HEADER = /^(accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|cookie|cookie2|date|dnt|expect|host|keep-alive|origin|referer|set-cookie|te|trailer|transfer-encoding|upgrade|via|user-agent|proxy-.*|sec-.*)$/i;

function requestHeaderOps(rule: HeaderRule): HeaderOp[] {
  const rh = rule.action?.requestHeaders;
  return Array.isArray(rh) ? (rh as HeaderOp[]).filter((op) => op && typeof op.header === "string" && op.header) : [];
}

/**
 * True when the rule can touch the extension's own fetch/XHR: it changes a request
 * header, and its condition can match a request an extension page sends (an
 * `xmlhttprequest` with the extension as initiator, in no tab). A rule scoped to a
 * page's domain or a real tab, to navigations or subresources only, or one that only
 * edits response headers can only ever have meant web pages, which nothing in Safari
 * rewrites. `tabIds: [-1]` (TAB_ID_NONE) scopes a rule to requests from no tab, the
 * extension's own among them, and an excluded-initiator list names web domains,
 * never the extension.
 */
export function appliesToOwnRequests(rule: unknown): boolean {
  const r = rule as HeaderRule;
  if (!r || r.action?.type !== "modifyHeaders" || requestHeaderOps(r).length === 0) return false;
  const c = r.condition;
  if (!c || typeof c !== "object") return false;
  if (c.domains || c.initiatorDomains) return false;
  if (c.tabIds && !(Array.isArray(c.tabIds) && c.tabIds.includes(-1))) return false;
  if (Array.isArray(c.excludedTabIds) && c.excludedTabIds.includes(-1)) return false;
  if (c.resourceTypes && !(Array.isArray(c.resourceTypes) && c.resourceTypes.includes("xmlhttprequest"))) return false;
  if (Array.isArray(c.excludedResourceTypes) && c.excludedResourceTypes.includes("xmlhttprequest")) return false;
  return true;
}

/**
 * Hosts a rule sets or appends a forbidden header for. Those headers only reach
 * the server through the native-host proxy retry, and the proxy fetches only hosts
 * on its allowlist. The host is taken from `requestDomains`, else from a urlFilter
 * that spells it out (`||api.example.com^`, `https://api.example.com/*`). A regex or
 * a wildcard host names nothing safe to allow.
 */
export function forbiddenHeaderHosts(rule: unknown): string[] {
  const r = rule as HeaderRule;
  const needsProxy = requestHeaderOps(r).some(
    (op) => op.operation !== "remove" && FORBIDDEN_HEADER.test(String(op.header))
  );
  if (!needsProxy) return [];
  const c = r.condition ?? {};
  if (Array.isArray(c.requestDomains)) {
    return c.requestDomains.filter((d): d is string => typeof d === "string" && /^[a-z0-9.-]+$/i.test(d)).map((d) => d.toLowerCase());
  }
  if (typeof c.urlFilter !== "string") return [];
  const m = /^(?:\|\||\|?[a-z][a-z0-9+.-]*:\/\/)([a-z0-9.-]+)(?:[/^:?|]|$)/i.exec(c.urlFilter);
  return m ? [m[1].toLowerCase()] : [];
}

/** The `Dropped …` note for one static ruleset. Without the shim (--no-shim) nothing applies them. */
export function headerRulesNote(rulesetId: string, dropped: number, own: number, enabled: boolean, shim = true): string {
  const head = `Dropped ${dropped} modifyHeaders rule(s) from DNR ruleset "${rulesetId}" (Safari never applies header rules)`;
  if (!shim) return `${head}; without the runtime shim (--no-shim) none of them apply. Other rules kept.`;
  const inert = dropped - own;
  const parts: string[] = [];
  if (own > 0) {
    parts.push(
      `${own} still ${own === 1 ? "applies" : "apply"} to the extension's own fetch/XHR requests, set by the runtime shim` +
        (enabled ? "" : " once the extension enables the ruleset")
    );
  }
  if (inert > 0) parts.push(`${inert} can only affect web pages or response headers and ${inert === 1 ? "is" : "are"} inert in Safari`);
  return `${head}: ${parts.join("; ")}. Other rules kept.`;
}
