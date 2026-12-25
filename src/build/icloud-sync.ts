import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { run } from "../util.js";
import { readProjectFile, writeProjectFile, editSettingsBlocks, getSetting, setSetting } from "./xcproj.js";
import type { Manifest } from "../types.js";
import { walkScripts } from "../input/stage.js";

/**
 * viaduct --icloud-sync: chrome.storage.sync replicated through iCloud key-value
 * storage (NSUbiquitousKeyValueStore). The shim half is src/runtime/icloud-sync.js;
 * this is the build half: the entitlement both targets sign with, the native
 * handler's `__c2sSync` op, and the team check that runs before anything builds.
 */

export const KVSTORE_ENTITLEMENT = "com.apple.developer.ubiquity-kvstore-identifier";
/** Written next to the .xcodeproj and named by every target's CODE_SIGN_ENTITLEMENTS. */
export const ICLOUD_ENTITLEMENTS_FILE = "viaduct-icloud-sync.entitlements";

/**
 * The store both the app and the appex open. Each target defaults to its own bundle
 * id, so naming the app's id in both entitlements is what makes them share one
 * store. Xcode expands $(TeamIdentifierPrefix) at signing time, and the team's
 * provisioning profile allows any `<TEAMID>.*` identifier.
 */
export function kvstoreIdentifier(bundleId: string): string {
  return `$(TeamIdentifierPrefix)${bundleId}`;
}

/**
 * Safari leaves runtime.sendNativeMessage undefined in an extension that doesn't
 * declare "nativeMessaging" (measured in Safari Technology Preview: the background
 * page read it as undefined), and the shim's background reaches iCloud through it.
 * Adds the permission to the staged manifest; true when it wasn't there. Only the
 * staged copy changes, so the native-messaging broker, which convert() wires from
 * the source manifest, is not turned on by this.
 */
export function grantNativeMessaging(manifest: Manifest): boolean {
  const perms = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  if (perms.includes("nativeMessaging")) return false;
  manifest.permissions = [...perms, "nativeMessaging"];
  return true;
}

/**
 * Safari's storage.sync can't be replaced from JS: it is a host slot that reads back
 * the native, local-only area whatever is assigned over it, and storage on the root
 * is the same. So the shim installs the iCloud-backed area as storage.__viaductSync
 * and the bundle's `.storage.sync` / `?.storage?.sync` references are pointed at it,
 * the same approach as the native-messaging bridge (rewriteNativeMessagingCalls).
 * A destructured or bracket-accessed sync area is not rewritten and stays on
 * Safari's own local-only one. Run before the shim and polyfill are staged, so
 * only the extension's own scripts change. Returns the number of files changed.
 */
const STORAGE_SYNC_RE = /(\??\.)storage(\??\.)sync(?![\w$])/g;

/** Does any of `files` (manifest-relative) reach for storage.sync? */
export function usesStorageSync(extPath: string, files: Iterable<string>): boolean {
  for (const rel of files) {
    try {
      if (readFileSync(join(extPath, rel), "utf-8").search(STORAGE_SYNC_RE) >= 0) return true;
    } catch {
      // A missing file is reported with the other missing manifest references.
    }
  }
  return false;
}

export function rewriteStorageSyncAccess(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    STORAGE_SYNC_RE.lastIndex = 0;
    if (!STORAGE_SYNC_RE.test(content)) continue;
    STORAGE_SYNC_RE.lastIndex = 0;
    writeFileSync(file, content.replace(STORAGE_SYNC_RE, "$1storage$2__viaductSync"), "utf-8");
    modified++;
  }
  return modified;
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function entitlementsPlist(identifier: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>${KVSTORE_ENTITLEMENT}</key>
	<string>${xmlEscape(identifier)}</string>
</dict>
</plist>
`;
}

/** Add (or repoint) the key-value store entitlement in an existing entitlements plist. */
export function addKvstoreEntitlement(plist: string, identifier: string): string {
  const value = `<string>${xmlEscape(identifier)}</string>`;
  const existing = new RegExp(`(<key>${KVSTORE_ENTITLEMENT.replace(/\./g, "\\.")}</key>\\s*)<string>[^<]*</string>`);
  if (existing.test(plist)) return plist.replace(existing, `$1${value}`);
  const close = plist.lastIndexOf("</dict>");
  if (close < 0) return plist;
  return `${plist.slice(0, close)}\t<key>${KVSTORE_ENTITLEMENT}</key>\n\t${value}\n${plist.slice(close)}`;
}

/**
 * Give every app and appex target the key-value store entitlement. The packager's
 * targets get their sandbox and network entitlements from build settings
 * (ENABLE_APP_SANDBOX, …) and carry no entitlements file, and there is no build
 * setting for iCloud, so the entitlement goes into a file that CODE_SIGN_ENTITLEMENTS
 * names; Xcode merges the build-setting entitlements into it when it signs. A target
 * that already names a file gets the key added to that file instead. Automatic
 * signing (-allowProvisioningUpdates) then enables iCloud on the App IDs and fetches
 * a profile that allows it. Returns how many targets now carry it.
 */
export function writeICloudSyncEntitlements(xcodeproj: string, bundleId: string): number {
  const file = readProjectFile(xcodeproj);
  if (!file) return 0;
  const root = dirname(xcodeproj);
  const identifier = kvstoreIdentifier(bundleId);
  let ours = false;
  let targets = 0;
  const patchExisting = (rel: string) => {
    const path = isAbsolute(rel) ? rel : join(root, rel.replace(/^\$\((?:SRCROOT|PROJECT_DIR)\)\//, ""));
    if (existsSync(path)) writeFileSync(path, addKvstoreEntitlement(readFileSync(path, "utf-8"), identifier), "utf-8");
    else writeFileSync(path, entitlementsPlist(identifier), "utf-8");
  };

  let content = file.content;
  if (file.format === "xcproj") {
    content = editSettingsBlocks(content, (body) => {
      if (getSetting(body, "PRODUCT_BUNDLE_IDENTIFIER") === null) return body;
      targets++;
      const named = getSetting(body, "CODE_SIGN_ENTITLEMENTS");
      if (named && named !== ICLOUD_ENTITLEMENTS_FILE) { patchExisting(named); return body; }
      ours = true;
      return setSetting(body, "CODE_SIGN_ENTITLEMENTS", ICLOUD_ENTITLEMENTS_FILE);
    });
  } else {
    // Target build configurations are the settings blocks that set a bundle id; the
    // project-level ones don't.
    content = content.replace(/(buildSettings = \{)([\s\S]*?)(\n\t*\};)/g, (m, open: string, body: string, close: string) => {
      if (!/\bPRODUCT_BUNDLE_IDENTIFIER = /.test(body)) return m;
      targets++;
      const named = /\bCODE_SIGN_ENTITLEMENTS = "?([^";]+)"?;/.exec(body)?.[1];
      if (named && named !== ICLOUD_ENTITLEMENTS_FILE) { patchExisting(named); return m; }
      ours = true;
      if (named) return m;
      return `${open}\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = "${ICLOUD_ENTITLEMENTS_FILE}";${body}${close}`;
    });
  }
  if (ours) writeFileSync(join(root, ICLOUD_ENTITLEMENTS_FILE), entitlementsPlist(identifier), "utf-8");
  writeProjectFile(file, content);
  return targets;
}

/**
 * Whether Xcode lists `team` as a free (personal) provisioning team, from the text
 * of `defaults read <domain> IDEProvisioningTeamByIdentifier` (or the older
 * IDEProvisioningTeams). Each team is a `{ … }` record carrying
 * `isFreeProvisioningTeam = 0|1` and `teamID = …`. null when the team isn't listed.
 */
export function freeTeamFromPrefs(prefs: string, team: string): boolean | null {
  for (const rec of prefs.split("}")) {
    if (!new RegExp(`\\bteamID\\s*=\\s*"?${team}"?\\s*;`).test(rec)) continue;
    const m = /\bisFreeProvisioningTeam\s*=\s*"?(\d)"?\s*;/.exec(rec);
    if (m) return m[1] === "1";
  }
  return null;
}

/**
 * Free personal teams can't use iCloud: automatic provisioning refuses the
 * capability ("Personal development teams … do not support the iCloud
 * capability"). Xcode records which of its teams are free, so read that before
 * spending a build on it. null when this Mac's Xcode has no record of the team.
 */
export function isFreeTeam(team: string): boolean | null {
  for (const domain of ["com.apple.dt.Xcode", "com.apple.dt.xcodebuild"]) {
    for (const key of ["IDEProvisioningTeamByIdentifier", "IDEProvisioningTeams"]) {
      const res = run("defaults", ["read", domain, key]);
      if (res.code !== 0) continue;
      const free = freeTeamFromPrefs(res.stdout, team);
      if (free !== null) return free;
    }
  }
  return null;
}

/** Dispatch spliced into SafariWebExtensionHandler.beginRequest after the other envelopes. */
export const SYNC_DISPATCH_SWIFT = `

        if dict["__c2sSync"] != nil {
            self.handleSync(context, dict)
            return
        }`;

/**
 * The `__c2sSync` op, appended to the generated SafariWebExtensionHandler.swift as an
 * extension of the handler class. Values are opaque strings the shim encodes (the
 * Chrome key and the value's JSON), so this side never has to map JSON onto
 * property-list types. The appex lives for one request at a time, so every call
 * synchronize()s first to read what the iCloud daemon has written to disk since,
 * and again after a write so it is on disk before the process goes away.
 */
export function syncHandlerSwift(): string {
  return `
// chrome.storage.sync for viaduct --icloud-sync. The shim's background page calls
// this with getAll / get / set / remove / clear; both targets sign with the same
// com.apple.developer.ubiquity-kvstore-identifier, so the app and the extension
// share one store.
extension SafariWebExtensionHandler {
    func handleSync(_ context: NSExtensionContext, _ dict: [String: Any]) {
        let store = NSUbiquitousKeyValueStore.default
        guard store.synchronize() else {
            self.reply(context, ["error": "iCloud key-value storage is unavailable to this extension (is the app signed with the iCloud entitlement?)"])
            return
        }
        let account = FileManager.default.ubiquityIdentityToken != nil
        let op = (dict["op"] as? String) ?? ""
        switch op {
        case "getAll":
            self.reply(context, ["ok": true, "account": account, "items": Self.syncStrings(store, nil)])
            return
        case "get":
            self.reply(context, ["ok": true, "account": account, "items": Self.syncStrings(store, dict["keys"] as? [String] ?? [])])
            return
        case "set":
            for (key, value) in (dict["items"] as? [String: Any]) ?? [:] {
                if let s = value as? String { store.set(s, forKey: key) }
            }
        case "remove":
            for key in (dict["keys"] as? [String]) ?? [] { store.removeObject(forKey: key) }
        case "clear":
            for key in store.dictionaryRepresentation.keys { store.removeObject(forKey: key) }
        default:
            self.reply(context, ["error": "iCloud sync: unknown op " + op])
            return
        }
        if store.synchronize() {
            self.reply(context, ["ok": true, "account": account])
        } else {
            self.reply(context, ["error": "iCloud key-value storage did not save the change"])
        }
    }

    static func syncStrings(_ store: NSUbiquitousKeyValueStore, _ keys: [String]?) -> [String: String] {
        var out: [String: String] = [:]
        if let keys = keys {
            for key in keys { if let s = store.string(forKey: key) { out[key] = s } }
        } else {
            for (key, value) in store.dictionaryRepresentation { if let s = value as? String { out[key] = s } }
        }
        return out
    }
}
`;
}
