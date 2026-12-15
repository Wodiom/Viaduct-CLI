import type { Manifest } from "../types.js";
import { deriveProxyHosts } from "../runtime/shim.js";
import { collectStaticHeaderRules } from "../manifest/dnr.js";

/** Features that only work through the native handler in the Xcode-built host
 *  app. An extension loaded without one (Safari's temporary extensions) loses them. */
export type HostAppFeature = "nativeMessaging" | "downloads" | "proxy";

export function usesNativeMessaging(m: Manifest): boolean {
  return (m.permissions ?? []).includes("nativeMessaging");
}

export function usesDownloads(m: Manifest): boolean {
  return (m.permissions ?? []).includes("downloads") || (m.optional_permissions ?? []).includes("downloads");
}

/** The host-app features `m` needs, in a fixed order. `extDir` holds the
 *  extension's files, for the static DNR rulesets that set forbidden headers. */
export function hostAppFeatures(m: Manifest, extDir: string): HostAppFeature[] {
  const features: HostAppFeature[] = [];
  if (usesNativeMessaging(m)) features.push("nativeMessaging");
  if (usesDownloads(m)) features.push("downloads");
  if (deriveProxyHosts(m).length > 0 || collectStaticHeaderRules(extDir, m).proxyHosts.length > 0) features.push("proxy");
  return features;
}
