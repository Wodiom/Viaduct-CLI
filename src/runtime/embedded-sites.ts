import { readFileSync } from "node:fs";
import type { Manifest } from "../types.js";
import { stagePath } from "./shim.js";

/** The vendor's own site, put in an iframe on another site by the extension's content script. */
export interface EmbeddedSite {
  /** Host pattern of the framed site: "app.example.com", or "*.example.com" with its subdomains. */
  host: string;
  /** Host patterns of the pages the embedding content script runs on. */
  by: string[];
  /** The embedding content script, as the manifest names it. */
  script: string;
}

/** The host of a match pattern that names one, or null for <all_urls>, `*` and file URLs. */
function namedHost(pattern: unknown): string | null {
  const m = typeof pattern === "string" ? /^(?:\*|https?):\/\/((?:\*\.)?[^/*:]+)(?::[^/]*)?\//.exec(pattern) : null;
  return m ? m[1].toLowerCase() : null;
}

/** Close enough to a registrable domain to tell two hosts of one site apart from two sites. */
function siteOf(host: string): string {
  const labels = host.replace(/^\*\./, "").split(".");
  const [sld, tld] = labels.slice(-2);
  return labels.slice(tld?.length === 2 && /^(?:ac|co|com|edu|gov|net|org)$/.test(sld) ? -3 : -2).join(".");
}

/**
 * Sites the extension frames inside pages of another site: a content script of named pages
 * builds an iframe and spells out the URL of a host that a content script covers in every
 * frame. Safari withholds such a site's cookies from the frame, so it looks signed out
 * there, and the shim asks for them (requestStorageAccess).
 *
 * The framed site has to be the extension's own, one its homepage_url or
 * externally_connectable names, and both ends have to be named hosts. Grammarly runs on
 * facebook.com, mentions its URL and builds iframes: without the first rule Safari would
 * ask about Facebook on a click in somebody else's Like button. Without the second it would
 * ask about every page that embeds the vendor's own player.
 */
export function embeddedSites(dir: string, manifest: Manifest): EmbeddedSite[] {
  const groups = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];
  const hostsOf = (cs: (typeof groups)[number]): string[] =>
    Array.isArray(cs?.matches) ? cs.matches.map(namedHost).filter((h): h is string => h !== null) : [];

  const connectable = manifest.externally_connectable?.matches;
  const ownSites = new Set([...(Array.isArray(connectable) ? connectable : []), `${manifest.homepage_url}/`]
    .map(namedHost).filter((h): h is string => h !== null).map(siteOf));
  const framed = new Set(groups.filter((cs) => cs?.all_frames === true && cs.world !== "MAIN")
    .flatMap(hostsOf).filter((h) => ownSites.has(siteOf(h))));
  if (framed.size === 0) return [];

  const found = new Map<string, EmbeddedSite>();
  for (const cs of groups) {
    const by = hostsOf(cs);
    const hosts = [...framed].filter((h) => by.some((b) => siteOf(b) !== siteOf(h)));
    if (hosts.length === 0 || !Array.isArray(cs.js)) continue;
    for (const script of cs.js) {
      const path = typeof script === "string" ? stagePath(dir, script) : null;
      let src: string;
      try { src = readFileSync(path ?? "", "utf-8"); } catch { continue; }
      if (!/<iframe\b|["'`]iframe["'`]/i.test(src)) continue;
      for (const host of hosts) {
        const name = host.replace(/^\*\./, "").replace(/[.\\+?^${}()|[\]]/g, "\\$&");
        const sub = host.startsWith("*.") ? "(?:[\\w-]+\\.)*" : "";
        if (!new RegExp(`https?:\\\\?/\\\\?/${sub}${name}(?![\\w.-])`, "i").test(src)) continue;
        const site = found.get(host) ?? { host, by: [], script };
        for (const b of by) if (siteOf(b) !== siteOf(host) && !site.by.includes(b)) site.by.push(b);
        found.set(host, site);
      }
    }
  }
  return [...found.values()];
}
