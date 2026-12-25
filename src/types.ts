import type { ArchiveOutcome, ExportMethod } from "./build/archive.js";

export type Severity = "error" | "warning" | "info";

export interface Issue {
  severity: Severity;
  category: string;
  message: string;
  file?: string;
  line?: number;
  fix?: string;
  autoFixed?: boolean;
  /** The runtime shim emulates this call, so it won't throw — flagged so the
   * report can reassure rather than alarm the author. */
  shimmed?: boolean;
  /** Reported once for the whole extension; `file`/`line` point at the first
   * occurrence the scan met, which moves when that one is fixed. */
  extensionWide?: boolean;
}

export interface Manifest {
  manifest_version?: number;
  name?: string;
  version?: string;
  version_name?: string;
  description?: string;
  background?: {
    service_worker?: string;
    scripts?: string[];
    page?: string;
    persistent?: boolean;
    type?: string;
  };
  action?: Record<string, unknown> & { default_popup?: string };
  browser_action?: Record<string, unknown> & { default_popup?: string };
  page_action?: Record<string, unknown> & { default_popup?: string };
  side_panel?: Record<string, unknown> & { default_path?: string };
  permissions?: string[];
  optional_permissions?: string[];
  host_permissions?: string[];
  content_scripts?: Array<{
    js?: string[];
    css?: string[];
    matches?: string[];
    run_at?: string;
    all_frames?: boolean;
    match_about_blank?: boolean;
    world?: "MAIN" | "ISOLATED";
  }>;
  web_accessible_resources?: unknown;
  commands?: Record<string, unknown>;
  externally_connectable?: { ids?: string[]; matches?: string[] };
  content_security_policy?: Record<string, string> | string;
  declarative_net_request?: {
    rule_resources?: Array<{ id: string; enabled: boolean; path: string }>;
  };
  update_url?: string;
  key?: string;
  minimum_chrome_version?: string;
  browser_specific_settings?: Record<string, unknown>;
  default_locale?: string;
  icons?: Record<string, string>;
  incognito?: string;
  chrome_url_overrides?: Record<string, string>;
  devtools_page?: string;
  options_page?: string;
  options_ui?: { page?: string };
  sandbox?: { pages?: string[] };
  [key: string]: unknown;
}

export type Platforms = "all" | "macos" | "ios";

export interface ConvertOptions {
  input: string;
  output?: string;
  /** The output dirs a batch has written so far, by device and inode, with the input
   *  each one holds. Two extensions of one name would otherwise share a folder. */
  batchOutputs?: Map<string, string>;
  bundleId?: string;
  appName?: string;
  platforms: Platforms;
  /** symlink source into the Xcode project (dev) vs copy (CI/clean) */
  copyResources: boolean;
  tempLoadOnly: boolean;
  /** Stop once the extension is staged and the report written: --watch refreshing
   *  the staged files an existing Xcode project references. Not a CLI flag. */
  stageOnly?: boolean;
  generateShim: boolean;
  build: boolean;
  force: boolean;
  /** Treat warnings as blocking (CI gate); --force still overrides. */
  strict?: boolean;
  /** Wipe the output dir before staging (drop stale leftovers). */
  clean?: boolean;
  /** Also emit a distributable .zip of the staged extension. */
  zip?: boolean;
  /** Open the generated .xcodeproj in Xcode when done. */
  openXcode?: boolean;
  /** Safari strict_min_version for browser_specific_settings (default: DEFAULT_MIN_SAFARI_VERSION in manifest.ts). */
  minSafariVersion?: string;
  keepModuleBackground: boolean;
  /** Wire the Safari OAuth/externally_connectable bridge (default on). */
  oauthBridge?: boolean;
  /** Emit the shim with debug tracing enabled and the persistent ring-buffer
   *  logger installed (viaduct --debug). Dev builds only. */
  debug?: boolean;
  /** viaduct --test: build for the Safari Technology Preview test run. Marks the
   *  extension's content scripts, adds a probe content script on every page and
   *  defaults the bundle id under com.viaduct.test. Needs `debug`. */
  smokeTest?: boolean;
  /** Query string written into the side-panel page's URL when Safari opens it
   *  (`mode=window`). Chrome opens a side panel with no query; an extension that
   *  branches on one its own code adds (a detached "window" mode of the panel) can
   *  be pointed at that branch when the default one cannot work in Safari. */
  panelQuery?: string;
  /** A script of the user's own, loaded in every HTML page the extension ships, right
   *  after the shim and before the page's own scripts. Not the generated background
   *  page and not content scripts. */
  pageScript?: string;
  /** --icloud-sync: replicate chrome.storage.sync through iCloud key-value storage.
   *  Adds the key-value store entitlement to the app and appex and the native
   *  `__c2sSync` op; needs a team-signed build. */
  icloudSync?: boolean;
  /** Copy the built app into ~/Applications and register it with Safari. */
  install: boolean;
  /** Override the install target dir (default ~/Applications). */
  installDir?: string;
  /** During --install, quit/relaunch Safari and write the unsigned toggle. */
  safariRestart: boolean;
  /** During --install, launch the host app hidden (it still registers the appex).
   *  For wrapping UIs — the Viaduct app finishes its own flow, then opens the app. */
  backgroundLaunch?: boolean;
  /** Apple Developer Team ID to sign with (real signing → persists across Safari quits). */
  team?: string;
  /** `team` came from detection (--team auto / plain --install), not from the user
   *  naming it. A detected team that turns out to be unable to sign falls back to
   *  an ad-hoc build rather than failing the run. */
  teamAutoDetected?: boolean;
  /** --platforms ios with --install or --ipa: build the iOS app for a physical device,
   *  team-signed unless `unsigned`, and install it or write it to an .ipa. Without it
   *  an iOS build stays the generic one. */
  ios?: {
    /** The device to install on (--install), or to register with the team (--ipa). */
    device?: { name: string; udid: string };
    /** Write the app to this .ipa instead of installing it. */
    ipaPath?: string;
    /** --ipa --unsigned: build with no code signing. */
    unsigned?: boolean;
  };
  /** --archive / --export: build a release .xcarchive per platform, signed by `team`,
   *  instead of the dev build, and optionally export or upload it. */
  archive?: {
    exportMethod?: ExportMethod;
    /** --upload: send the export to App Store Connect instead of writing it. */
    upload?: boolean;
    /** --build-number: CFBundleVersion. Default: the Unix time. */
    buildNumber?: string;
    /** LSApplicationCategoryType for the Mac app. */
    category: string;
  };
}

export interface ConvertResult {
  success: boolean;
  extensionName: string;
  /** The extension's own manifest "version". */
  extensionVersion?: string;
  manifestVersion: number;
  issues: Issue[];
  stagedPath?: string;
  /** The values derived from the extension's files that the Xcode project carries
   *  itself, instead of referencing the staged file: its name and the native proxy's
   *  hosts. --watch regenerates the project when an edit changes it. */
  projectInputs?: string;
  zipPath?: string;
  xcodeProject?: string;
  appPath?: string;
  resolvedBundleId?: string;
  installedAppPath?: string;
  /** --install was requested but installToSafari could not place the app in the
   *  install dir. The build itself succeeded, so success stays true, but the caller
   *  must treat the run as failed (non-zero exit) since the user's install didn't
   *  happen — and any --verify keyed on installedAppPath can't run. */
  installFailed?: boolean;
  /** The manifest declares website match patterns (host_permissions / MV2
   *  permissions / content_scripts matches). Safari gates these behind a per-user
   *  grant that defaults to "Ask" — until the user allows website access, content
   *  scripts never inject and cross-origin API fetches stay CORS-blocked, which
   *  reads as "the extension doesn't work" (live: TWP translate). The CLI prints
   *  the grant step when this is set. */
  needsWebsiteAccessGrant?: boolean;
  /** The build was asked to team-sign, the team could not sign, and the app was
   *  rebuilt ad-hoc. The artifact carries no team signature, so the caller must not
   *  report it as team-signed and must mention Safari's unsigned toggle. */
  signedAdHoc?: boolean;
  /** --ipa: where the .ipa was written. */
  ipaPath?: string;
  /** --platforms ios --install: the device the app went onto. Absent when the install
   *  failed, which also sets installFailed. */
  installedOnDevice?: { name: string; udid: string };
  /** An iOS device build or install that failed: where it stopped and what xcodebuild
   *  or devicectl said, so --result can classify it. */
  iosFailure?: { stage: "build" | "install"; text: string };
  /** --archive: one entry per archived platform. */
  archives?: ArchiveOutcome[];
}
