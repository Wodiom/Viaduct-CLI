import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, info, ok, warn, fail, moveBundle, removeOnExit } from "../util.js";
import { readProjectFile, writeProjectFile, editSettingsBlocks, getSetting, setSetting } from "./xcproj.js";
import { pickScheme, runXcodebuild, xcodebuildDiagnostics, plistValue, SIGNING_FAILURE } from "./packager.js";
import type { Platforms } from "../types.js";

/**
 * --archive / --export / --upload: build a release .xcarchive per platform and,
 * optionally, export it for distribution with `xcodebuild -exportArchive`, the same
 * thing Xcode's Organizer does behind "Distribute App". Signing is always automatic
 * with a real team: the archive is development-signed and the export re-signs it
 * for the chosen method, creating the distribution profiles it needs through the
 * Apple account signed in to Xcode.
 */

export type ExportMethod = "app-store" | "testflight" | "developer-id" | "development";
export const EXPORT_METHODS: readonly ExportMethod[] = ["app-store", "testflight", "developer-id", "development"];

export type ArchivePlatform = "macos" | "ios";

/** The Mac app's LSApplicationCategoryType when --app-category isn't given. */
export const DEFAULT_APP_CATEGORY = "public.app-category.productivity";

/**
 * Apple's fixed LSApplicationCategoryType list (the suffix after
 * `public.app-category.`). App Store Connect refuses an upload with any other
 * value, minutes after the archive was built, so a typo is caught up front.
 */
const APP_CATEGORIES = new Set([
  "business", "developer-tools", "education", "entertainment", "finance", "games",
  "graphics-design", "healthcare-fitness", "lifestyle", "medical", "music", "news",
  "photography", "productivity", "reference", "social-networking", "sports", "travel",
  "utilities", "video", "weather",
  "action-games", "adventure-games", "arcade-games", "board-games", "card-games",
  "casino-games", "dice-games", "educational-games", "family-games", "kids-games",
  "music-games", "puzzle-games", "racing-games", "role-playing-games", "simulation-games",
  "sports-games", "strategy-games", "trivia-games", "word-games",
]);

/** `utilities` or `public.app-category.utilities` → the full UTI; null when it isn't one. */
export function normalizeAppCategory(value: string): string | null {
  const v = value.trim().toLowerCase();
  const short = v.startsWith("public.app-category.") ? v.slice("public.app-category.".length) : v;
  return APP_CATEGORIES.has(short) ? `public.app-category.${short}` : null;
}

/** CFBundleVersion: 1 to 3 dot-separated non-negative integers. */
export const BUILD_NUMBER_RE = /^\d+(\.\d+){0,2}$/;

const PLATFORM_LABEL: Record<ArchivePlatform, string> = { macos: "macOS", ios: "iOS" };

/** "Xcode 27.2" → [27, 2]; null when xcodebuild doesn't answer. */
export function xcodeVersion(): [number, number] | null {
  const res = run("xcodebuild", ["-version"]);
  const m = res.code === 0 ? /^Xcode (\d+)(?:\.(\d+))?/m.exec(res.stdout) : null;
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
}

/**
 * The `method` ExportOptions.plist names. Xcode 15.3 renamed app-store to
 * app-store-connect and development to debugging, and warns on the old names; older
 * Xcode only knows the old ones. TestFlight is an App Store Connect export too.
 */
export function exportMethodName(method: ExportMethod, xcode: [number, number] | null): string {
  const renamed = !xcode || xcode[0] > 15 || (xcode[0] === 15 && xcode[1] >= 3);
  switch (method) {
    case "app-store":
    case "testflight":
      return renamed ? "app-store-connect" : "app-store";
    case "development":
      return renamed ? "debugging" : "development";
    case "developer-id":
      return "developer-id";
  }
}

/** The ExportOptions.plist handed to `xcodebuild -exportArchive`. */
export function exportOptionsPlist(opts: {
  method: ExportMethod;
  teamId: string;
  upload: boolean;
  xcode: [number, number] | null;
}): string {
  const entries: Array<[string, string | boolean]> = [
    ["method", exportMethodName(opts.method, opts.xcode)],
    ["teamID", opts.teamId],
    ["signingStyle", "automatic"],
    ["destination", opts.upload ? "upload" : "export"],
  ];
  if (opts.method === "app-store" || opts.method === "testflight") {
    // Keep the build number the archive was given (--build-number or the timestamp);
    // left on, Xcode rewrites it during the upload and the archive no longer matches.
    entries.push(["manageAppVersionAndBuildNumber", false]);
  }
  // A build only internal testers can install: it can never go to external testing or
  // App Store review, which is the point of choosing testflight over app-store.
  if (opts.method === "testflight") entries.push(["testFlightInternalTestingOnly", true]);
  // Values are method names and a validated team id, never markup.
  const body = entries
    .map(([k, v]) => `\t<key>${k}</key>\n\t${typeof v === "boolean" ? (v ? "<true/>" : "<false/>") : `<string>${v}</string>`}`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}
</dict>
</plist>
`;
}

/**
 * Give the macOS app target an LSApplicationCategoryType. The packager's project
 * has none, and App Store Connect rejects a Mac app without it ("The product archive
 * is invalid. The Info.plist must contain a LSApplicationCategoryType key"). The
 * targets generate their Info.plist (GENERATE_INFOPLIST_FILE), so the key goes in as
 * an INFOPLIST_KEY_ build setting, on the one block that sets NSPrincipalClass to
 * NSApplication: the Mac app, not the appex or the iOS app. Returns whether a block
 * was found.
 */
export function setAppCategory(xcodeproj: string, category: string): boolean {
  const file = readProjectFile(xcodeproj);
  if (!file) return false;
  let found = false;
  const next = file.format === "xcproj"
    ? editSettingsBlocks(file.content, (body) => {
        if (getSetting(body, "INFOPLIST_KEY_NSPrincipalClass") !== "NSApplication") return body;
        found = true;
        return setSetting(body, "INFOPLIST_KEY_LSApplicationCategoryType", category, "INFOPLIST_KEY_CFBundleDisplayName");
      })
    : file.content.replace(
        /^([ \t]*)INFOPLIST_KEY_NSPrincipalClass = "?NSApplication"?;\n(?:[ \t]*INFOPLIST_KEY_LSApplicationCategoryType = [^;]*;\n)?/gm,
        (_m, indent: string) => {
          found = true;
          return `${indent}INFOPLIST_KEY_NSPrincipalClass = NSApplication;\n${indent}INFOPLIST_KEY_LSApplicationCategoryType = "${category}";\n`;
        },
      );
  writeProjectFile(file, next);
  return found;
}

/**
 * What App Store Connect will refuse in an archived app that is ours to fix or
 * explain. A Mac app must be sandboxed and carry a category; an unsandboxed app
 * comes from native messaging, which needs the container app to launch the host.
 * The iOS app keeps its sandbox and has no category key.
 */
export function storeProblems(app: string, platform: ArchivePlatform): string[] {
  if (platform !== "macos") return [];
  const problems: string[] = [];
  const ent = run("codesign", ["-d", "--entitlements", "-", "--xml", app]);
  if (ent.code === 0 && !/<key>com\.apple\.security\.app-sandbox<\/key>\s*<true\s*\/>/.test(ent.stdout)) {
    problems.push(
      "The app is not sandboxed, and the Mac App Store accepts only sandboxed apps. viaduct turns the sandbox off for extensions that use native messaging, so their app can launch the native host; such an extension can be distributed with --export developer-id instead.",
    );
  }
  if (!plistValue(join(app, "Contents", "Info.plist"), "LSApplicationCategoryType")) {
    problems.push(
      "The app's Info.plist has no LSApplicationCategoryType, which App Store Connect requires for a Mac app, and viaduct found no Mac app target in the project to add it to. Set Target → General → App Category in Xcode and archive from there.",
    );
  }
  return problems;
}

export interface ArchiveOutcome {
  platform: ArchivePlatform;
  /** Where the .xcarchive ended up. */
  archivePath: string;
  /** The exported .app / .pkg / .ipa, or the export folder when it holds none of those. */
  exportPath?: string;
  /** --upload: App Store Connect accepted the upload. */
  uploaded?: boolean;
  /** --export or --upload was asked for and failed; the archive is still there. */
  exportFailed?: boolean;
}

export interface ArchiveRequest {
  xcodeproj: string;
  appName: string;
  outputDir: string;
  platforms: Platforms;
  team: string;
  exportMethod?: ExportMethod;
  upload?: boolean;
  category: string;
  /** Checks the archived app's bundle ids; false aborts that platform. */
  verify: (app: string) => boolean;
}

const EXPORT_PRODUCT = /\.(?:app|pkg|ipa)$/;

/** What to tell the user after a failed export, besides xcodebuild's own error. */
export function exportFailureHint(method: ExportMethod, platform: ArchivePlatform, text: string): string | null {
  if (/No Accounts?|No account for team/i.test(text)) {
    return "Sign in to Xcode → Settings → Accounts with an Apple ID on that team, then re-run.";
  }
  if (/certificate|Cloud signing|cloud-managed/i.test(text)) {
    const add = "Xcode → Settings → Accounts → Manage Certificates → +, then re-run.";
    if (method === "development") return `This export signs with an Apple Development certificate. Create one in ${add}`;
    const cert =
      method === "developer-id" ? "a Developer ID Application certificate"
      : platform === "macos" ? "an Apple Distribution and a Mac Installer Distribution certificate"
      : "an Apple Distribution certificate";
    return `This export signs with ${cert}, which only the team's Account Holder or an Admin can create: ${add}`;
  }
  if (/No suitable application records|app record/i.test(text)) {
    return "App Store Connect has no app with this bundle id. Create it first (App Store Connect → Apps → +) with the same bundle id, then re-run.";
  }
  return null;
}

/**
 * Archive each platform (and export or upload it). The work happens in a temp dir:
 * a file-provider volume like ~/Desktop stamps fresh bundles with xattrs codesign
 * rejects, and both archiving and exporting sign. Products move to the output dir
 * once done. Returns null when an archive failed, else one outcome per platform.
 */
export async function archiveAndExport(req: ArchiveRequest): Promise<ArchiveOutcome[] | null> {
  const platforms: ArchivePlatform[] = req.platforms === "all" ? ["macos", "ios"] : [req.platforms];
  if (platforms.includes("macos") && setAppCategory(req.xcodeproj, req.category)) ok(`Mac app category → ${req.category}`);
  const xcode = req.exportMethod ? xcodeVersion() : null;
  const outcomes: ArchiveOutcome[] = [];
  for (const platform of platforms) {
    const label = PLATFORM_LABEL[platform];
    const scheme = pickScheme(req.xcodeproj, req.appName, platform);
    if (!scheme) {
      fail(`No ${label} scheme in the Xcode project; nothing to archive.`);
      return null;
    }
    const work = mkdtempSync(join(tmpdir(), "c2s-archive-"));
    const dropWork = removeOnExit(work);
    try {
      const name = `${req.appName}-${label}`;
      const tmpArchive = join(work, `${name}.xcarchive`);
      info(`xcodebuild archive -scheme "${scheme}" (team ${req.team} signed)`);
      const res = await runXcodebuild(
        [
          "-project", req.xcodeproj,
          "-scheme", scheme,
          "-configuration", "Release",
          "-destination", `generic/platform=${label}`,
          "-derivedDataPath", join(work, "DerivedData"),
          "-archivePath", tmpArchive,
          "-allowProvisioningUpdates",
          "CODE_SIGN_STYLE=Automatic",
          `DEVELOPMENT_TEAM=${req.team}`,
          "CODE_SIGN_IDENTITY=Apple Development",
          "archive",
        ],
        work,
      );
      if (res.code !== 0 || !existsSync(tmpArchive)) {
        warn(`archive failed:\n${xcodebuildDiagnostics(res)}`);
        fail(
          SIGNING_FAILURE.test(`${res.stdout}\n${res.stderr}`)
            ? `Could not archive the ${label} app: team ${req.team} cannot sign on this Mac. Sign in to Xcode → Settings → Accounts with that team's Apple ID, then re-run.`
            : `Could not archive the ${label} app. See the error above.`,
        );
        return null;
      }
      const archivedApp = join(tmpArchive, "Products", "Applications", `${req.appName}.app`);
      if (!req.verify(archivedApp)) return null;
      // Everything but a Developer ID or development export may be headed for the App Store.
      if (req.exportMethod !== "developer-id" && req.exportMethod !== "development") {
        for (const p of storeProblems(archivedApp, platform)) warn(p);
      }

      const archivePath = join(req.outputDir, `${name}.xcarchive`);
      const outcome: ArchiveOutcome = { platform, archivePath };
      if (req.exportMethod) {
        const method = req.exportMethod;
        const plist = join(work, "ExportOptions.plist");
        writeFileSync(plist, exportOptionsPlist({ method, teamId: req.team, upload: !!req.upload, xcode }), "utf-8");
        const tmpExport = join(work, "export");
        info(`xcodebuild -exportArchive (${method}${req.upload ? ", upload to App Store Connect" : ""})`);
        const exp = await runXcodebuild(
          ["-exportArchive", "-archivePath", tmpArchive, "-exportPath", tmpExport, "-exportOptionsPlist", plist, "-allowProvisioningUpdates"],
          work,
        );
        if (exp.code !== 0) {
          const diag = xcodebuildDiagnostics(exp);
          warn(`export failed:\n${diag}`);
          const hint = exportFailureHint(method, platform, `${exp.stdout}\n${exp.stderr}`);
          fail(`Could not ${req.upload ? "upload" : "export"} the ${label} archive (${method}).${hint ? ` ${hint}` : ""}`);
          outcome.exportFailed = true;
        } else if (req.upload) {
          outcome.uploaded = true;
          ok(`Uploaded the ${label} build to App Store Connect`);
        } else {
          const exportDir = join(req.outputDir, `${name}-${method}`);
          if (moveBundle(tmpExport, exportDir)) {
            const product = readdirSync(exportDir).find((n) => EXPORT_PRODUCT.test(n));
            outcome.exportPath = product ? join(exportDir, product) : exportDir;
            ok(`Exported (${method}) → ${outcome.exportPath}`);
          } else {
            fail(`Could not move the export to ${exportDir}.`);
            outcome.exportFailed = true;
          }
        }
      }
      if (!moveBundle(tmpArchive, archivePath)) {
        fail(`Could not move the archive to ${archivePath}.`);
        return null;
      }
      ok(`Archive → ${archivePath}`);
      outcomes.push(outcome);
    } finally {
      dropWork();
      rmSync(work, { recursive: true, force: true });
    }
  }
  return outcomes;
}
