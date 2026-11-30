import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../util.js";

/** What an iOS install reports about the profile it was signed with. */
export interface Provision {
  /** ISO 8601. The app stops opening on the device after this. */
  expires: string;
  /** A personal team gets a 7-day profile, a paid membership a year. */
  account: "free" | "paid";
  teamId?: string;
}

/** Keys read out of the profile, as `plutil -extract <key> raw` prints them. */
export interface ProvisionKeys {
  CreationDate?: string;
  ExpirationDate?: string;
  TeamIdentifier?: string;
}

/** Same line Viaduct for macOS draws (SigningAccount.account(profileSpan:)): past a month is paid. */
const PAID_SPAN_MS = 30 * 24 * 3600 * 1000;

export function parseProvision(keys: ProvisionKeys): Provision | null {
  const created = Date.parse(keys.CreationDate ?? "");
  const expires = Date.parse(keys.ExpirationDate ?? "");
  if (Number.isNaN(created) || Number.isNaN(expires)) return null;
  return {
    expires: new Date(expires).toISOString(),
    account: expires - created >= PAID_SPAN_MS ? "paid" : "free",
    ...(keys.TeamIdentifier ? { teamId: keys.TeamIdentifier } : {}),
  };
}

/**
 * Read embedded.mobileprovision out of a built iOS app. The profile is CMS-signed;
 * `security cms -D` gives the plist, and its certificate data won't convert to
 * JSON, so each key is extracted on its own. Null when the app carries no profile.
 */
export function readProvision(appPath: string): Provision | null {
  const decoded = run("security", ["cms", "-D", "-i", join(appPath, "embedded.mobileprovision")]);
  if (decoded.code !== 0 || !decoded.stdout) return null;
  const dir = mkdtempSync(join(tmpdir(), "viaduct-provision-"));
  try {
    const plist = join(dir, "profile.plist");
    writeFileSync(plist, decoded.stdout);
    const extract = (key: string) => {
      const r = run("plutil", ["-extract", key, "raw", "-o", "-", plist]);
      return r.code === 0 ? r.stdout.trim() : undefined;
    };
    return parseProvision({
      CreationDate: extract("CreationDate"),
      ExpirationDate: extract("ExpirationDate"),
      TeamIdentifier: extract("TeamIdentifier.0"),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
