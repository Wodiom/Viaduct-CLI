import type { Manifest } from "../types.js";
import { deriveProxyHosts } from "../runtime/shim.js";
import { collectStaticHeaderRules } from "../manifest/dnr.js";

/** Features that only work through the native handler in the Xcode-built host
 *  app. An extension loaded without one (Safari's temporary extensions) loses them. */
export type HostAppFeature = "nativeMessaging" | "downloads" | "proxy";

// A malformed manifest can set a permission list to a string or an object. Only a
// real array lists permissions: String.prototype.includes would also match a
// substring ("downloadsX").
function lists(list: unknown, permission: string): boolean {
  return Array.isArray(list) && list.includes(permission);
}

export function usesNativeMessaging(m: Manifest): boolean {
  return lists(m.permissions, "nativeMessaging");
}

export function usesDownloads(m: Manifest): boolean {
  return lists(m.permissions, "downloads") || lists(m.optional_permissions, "downloads");
}

/** The host-app features `m` needs, in a fixed order. `extDir` holds the
 *  extension's files, for the static DNR rulesets that set forbidden headers. */
export function hostAppFeatures(m: Manifest, extDir: string): HostAppFeature[] {
  const features: HostAppFeature[] = [];
  if (usesNativeMessaging(m)) features.push("nativeMessaging");
  if (usesDownloads(m)) features.push("downloads");
  const rulesets = Array.isArray(m.declarative_net_request?.rule_resources);
  if (deriveProxyHosts(m).length > 0 || (rulesets && collectStaticHeaderRules(extDir, m).proxyHosts.length > 0)) features.push("proxy");
  return features;
}
