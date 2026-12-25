#!/usr/bin/env node
import { parseArgs } from "node:util";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { convert } from "./convert.js";
import { extractExtension } from "./input/extract.js";
import { loadManifest, analyzeManifest, resolveI18nString, transformManifest, DEFAULT_MIN_SAFARI_VERSION } from "./manifest/manifest.js";
import { scanExtension } from "./analyze/analyze.js";
import { printIssues, countBlocking, summarizeManifestChanges, buildReportMarkdown } from "./analyze/report.js";
import { loadBaseline, compareToBaseline, type BaselineIssue } from "./analyze/baseline.js";
import { hostAppFeatures } from "./analyze/host-app.js";
import { run, info, ok, warn, fail, color, commandExists, setVerbose, setQuiet, stopChildren, checkpoint, removeOnExit, FORWARDED_SIGNALS } from "./util.js";
import { LSREGISTER, uninstallFromSafari, listSafariExtensions } from "./build/installer.js";
import { detectXcodeTeam, defaultBundleId, deriveAppName } from "./build/packager.js";
import { isFreeTeam } from "./build/icloud-sync.js";
import { verifyInSafari, verifySigning } from "./build/verify.js";
import { devicectlAvailable, listDevices, selectDevice, describeDevice, deviceSummary, devicesJson, verifyOnDevice, type IosDevice } from "./build/ios-device.js";
import { classifyIosError, buildResult, writeResult, type ResultInput } from "./build/ios-result.js";
import { readProvision, type Provision } from "./build/provision.js";
import { EXPORT_METHODS, BUILD_NUMBER_RE, DEFAULT_APP_CATEGORY, normalizeAppCategory, type ExportMethod } from "./build/archive.js";
import { isUrl, downloadExtension } from "./input/download.js";
import { readDebugLog, formatDebugLog } from "./runtime/debug-logs.js";
import { DEBUG_RPC_TOKEN_FILENAME } from "./runtime/shim.js";
import { runSmokeTest, printSmokeReport, smokeJson, findTechnologyPreview, technologyPreviewRunning, STP_RUNNING_MESSAGE, DEFAULT_TEST_URL } from "./build/smoke.js";
import { watchExtension, snapshotSource } from "./watch.js";
import type { ConvertOptions, ConvertResult, Platforms } from "./types.js";

// Option keys a config file may set. Mirrors the long-flag names in parseArgs so
// a viaduct.config.json reads exactly like the CLI: { "bundle-id": "...", "team": "auto" }.
// Excludes one-shot/meta flags (analyze, doctor, list, version, etc.) that make no
// sense to persist. Hand-listed; add a key here when it's worth persisting.
const CONFIG_KEYS = [
  "output", "bundle-id", "app-name", "min-safari", "platforms", "ci",
  "zip", "no-build", "open-xcode", "install", "install-dir",
  "no-safari-restart", "background-launch", "team", "no-shim", "no-oauth-bridge", "keep-module",
  "panel-query", "page-script", "force", "strict", "verify", "clean", "debug", "test", "icloud-sync",
  // No "build-number": a fixed one would be refused by App Store Connect on the second upload.
  "archive", "export", "upload", "app-category",
] as const;

// Boolean-typed config keys (mirror the `type: "boolean"` entries in parseArgs). A
// config value for these must be a real boolean: a string like "false" is truthy in
// JS and would silently flip the flag ON. The rest are string-typed.
const BOOLEAN_CONFIG_KEYS = new Set<string>([
  "ci", "zip", "no-build", "open-xcode", "install", "no-safari-restart",
  "background-launch", "no-shim", "no-oauth-bridge", "keep-module", "force", "strict", "verify", "clean", "debug", "test",
  "archive", "upload", "icloud-sync",
]);

// Config keys that also have a short CLI alias. Used to detect "the user typed it on
// the CLI" — argv carries the short form (`-o`), never `--output`, in that case.
const CONFIG_SHORT_ALIAS: Record<string, string> = { output: "o" };

// Load a JSON config and overlay it onto parsed CLI values: a value the user
// passed on the CLI always wins (we detect that via argv), config fills the rest.
// Returns the config path used (for messaging) or null if none was loaded.
function applyConfig(
  values: Record<string, unknown>,
  explicitPath: string | undefined,
  argv: string[]
): { path: string | null; applied: Set<string> } {
  const applied = new Set<string>();
  const path = explicitPath ?? (existsSync("viaduct.config.json") ? "viaduct.config.json" : undefined);
  if (!path) return { path: null, applied };
  if (!existsSync(path)) {
    fail(`Config file not found: ${path}`);
    process.exit(2);
  }
  let cfg: unknown;
  try {
    cfg = JSON.parse(readFileSync(resolve(path), "utf-8"));
  } catch (e) {
    fail(`Could not parse ${path}: ${(e as Error).message}`);
    process.exit(2);
  }
  // Valid JSON that isn't an object of options (null, a list, a bare string) would
  // otherwise crash below with a TypeError instead of a usage error.
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
    fail(`Could not use ${path}: it must be a JSON object of options, like {"team": "auto"} (got ${cfg === null ? "null" : Array.isArray(cfg) ? "an array" : `a ${typeof cfg}`}).`);
    process.exit(2);
  }
  const allowed = new Set<string>(CONFIG_KEYS);
  for (const [key, val] of Object.entries(cfg)) {
    if (!allowed.has(key)) {
      warn(`Ignoring unknown config key "${key}" in ${path}.`);
      continue;
    }
    // Validate the value against the flag's declared type, exactly as a typed CLI flag
    // would be. A boolean key set to a string ({"install":"false"}) is truthy in JS and
    // would silently enable the feature — reject it instead of copying it verbatim.
    if (BOOLEAN_CONFIG_KEYS.has(key)) {
      if (typeof val !== "boolean") {
        warn(`Ignoring config "${key}": expected true/false, got ${JSON.stringify(val)}.`);
        continue;
      }
    } else if (typeof val !== "string") {
      warn(`Ignoring config "${key}": expected a string, got ${JSON.stringify(val)}.`);
      continue;
    }
    // A flag the user typed (e.g. --bundle-id) overrides config. parseArgs doesn't
    // record provenance, so scan argv for the long flag — and the short alias (-o),
    // which is the form argv actually carries for aliased flags.
    const short = CONFIG_SHORT_ALIAS[key];
    if (
      argv.includes(`--${key}`) ||
      argv.some((a) => a.startsWith(`--${key}=`)) ||
      // The short alias appears bare (`-o dir`), attached (`-odir`), or grouped
      // behind boolean shorts (`-qo dir`, `-qvodir`) — parseArgs accepts all of
      // these, so all must count as "the user typed it".
      (short !== undefined && argv.some((a) => new RegExp(`^-(?!-)[A-Za-z]*${short}`).test(a)))
    ) continue;
    values[key] = val;
    applied.add(key);
  }
  return { path, applied };
}

function pkgVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf-8"));
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

// Apple bundle ids are reverse-DNS: dot-separated segments of letters, digits and
// hyphens. No spaces, underscores, leading/trailing/empty dots. A segment that
// starts with a digit is rejected by parts of Apple's toolchain (defaultBundleId
// strips leading digits for exactly this reason) — so require each segment to
// start with a letter, keeping the manual --bundle-id path as strict as the auto
// one. Xcode silently fails the build on an invalid id, so reject it up front.
const BUNDLE_ID_RE = /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z][A-Za-z0-9-]*)+$/;

// Apple version strings are 1–3 dot-separated non-negative integers.
const SAFARI_VERSION_RE = /^\d+(\.\d+){0,2}$/;

// Apple Developer Team IDs are exactly 10 uppercase alphanumeric characters.
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;

const HELP = `viaduct: convert a Chrome extension to a Safari Web Extension

USAGE
  viaduct <input> [options]
  viaduct <in1> <in2> …             # batch: convert several inputs in one run
  viaduct <input> --analyze         # report only, no conversion
  viaduct --doctor                  # check local toolchain
  viaduct --list                    # list registered Safari Web Extensions
  viaduct --uninstall <AppName>     # remove a previously installed app
  viaduct --logs <name>             # dump a --debug build's persisted debug log

INPUT
  A .zip, .crx, .xpi, an unpacked extension directory, or a URL (type detected by magic bytes).
  URLs may be a Chrome Web Store link (https://chromewebstore.google.com/detail/<name>/<id>)
  an Edge Add-ons link (https://microsoftedge.microsoft.com/addons/detail/<name>/<id>),
  an Opera add-ons link (https://addons.opera.com/en/extensions/details/<name>/)
  or a direct .crx / .zip download link; the source is fetched automatically.

OPTIONS
  -o, --output <dir>        Output directory (default: ./<AppName>_Safari)
      --bundle-id <id>      Reverse-DNS bundle id (default: com.viaduct.<app>)
      --app-name <name>     Host app name (default: extension name)
      --min-safari <ver>    Safari strict_min_version (default: ${DEFAULT_MIN_SAFARI_VERSION}; use 18.4 for world:MAIN)
      --platforms <p>       all | macos | ios            (default: macos)
      --browser safari      Accepted so viaduct 2 command lines keep working. Firefox
                            conversion moved to lavaduct (npm install -g @wodiom/lavaduct).
      --ci                  Clean-copy resources into the project (CI/TestFlight-safe).
                            Default references the staged files in place; the app still
                            needs a rebuild to pick up an edit (--watch does both).
      --temp-load           Stage only, for Safari 18 "Add Temporary Extension…" (no Xcode)
      --watch               With an extension directory: convert, then keep watching it and
                            re-run on every change (restage only with --temp-load or for a
                            content edit under --no-build; rebuild/reinstall for a build).
                            Ctrl-C to stop
      --zip                 Also emit a distributable .zip of the staged extension
      --clean               Wipe the output directory before staging (drop stale leftovers).
                            Your files in the Xcode project are kept, as on any re-run
      --no-build            Generate the Xcode project but do not run xcodebuild
      --open-xcode          Open the generated .xcodeproj in Xcode when done
      --install             Install the built app to ~/Applications + register it with Safari
                            With --platforms ios: build for a device, team-sign it and install
                            it on a connected iPhone or iPad instead (see --device)
      --verify              After --install, check Safari registered/enabled the extension
                            (with --platforms ios: check the app is on the device)
      --device <name|UDID>  With --platforms ios: the iPhone or iPad to install on. Default:
                            the one paired device that is connected and unlocked; none or
                            several fails and lists them (--doctor lists them too)
      --ipa <file.ipa>      With --platforms ios: write a team-signed .ipa instead of
                            installing. --device also registers that device with the team.
      --unsigned            With --ipa: build without signing, for an .ipa you sign yourself.
                            No iPhone or iPad installs it as is.
      --archive             Build a release archive for each --platforms target instead of
                            the dev build: <output>/<AppName>-macOS.xcarchive (and -iOS).
                            Needs a team (detected when --team is omitted). Carries the
                            manifest's version, and copies resources as --ci does.
                            Open it in Xcode → Window → Organizer to distribute it.
      --export <method>     Archive, then export it for distribution: app-store |
                            testflight | developer-id | development. Writes
                            <output>/<AppName>-<platform>-<method>/ (.pkg, .ipa or .app).
                            testflight: internal testers only. developer-id: macOS only,
                            and still needs notarizing before you share it.
      --upload              With --export app-store or testflight: upload the build to App
                            Store Connect with the Apple account signed in to Xcode
      --build-number <n>    With --archive: the build number, 1 to 3 dotted numbers. App
                            Store Connect needs it higher for every upload of a version.
                            Default: the current Unix time
      --app-category <c>    With --archive: the Mac app's category, e.g. utilities or
                            public.app-category.developer-tools (default: productivity)
      --install-dir <dir>   Install target directory (default: ~/Applications)
      --no-safari-restart   With --install, don't quit/relaunch Safari or set the unsigned toggle
      --background-launch   With --install, launch the host app hidden: the extension still
                            registers, but no window opens over whatever is on screen
      --team <id>           Sign with an Apple Developer Team ID. Real signing keeps the
                            extension enabled across Safari quits, with no unsigned toggle.
                            Use --team auto (or plain --install) to auto-detect the team
                            from Xcode's accounts or your signing certificates (the
                            provisioning profiles on disk pick between them); when
                            nothing usable is found the run warns and falls back to
                            ad-hoc. The signature is checked against the built app, so a
                            team that did reach xcodebuild but came out ad-hoc fails.
                            The one exception: an auto-detected team that cannot sign is
                            rebuilt ad-hoc rather than failing the run. Omit for ad-hoc
                            signing. Free personal teams expire after about 7 days.
                            With --platforms ios a team is required (an iPhone or iPad won't
                            install an ad-hoc app), so nothing falls back to ad-hoc.
      --no-shim             Do not generate/inject the compatibility shim
      --no-oauth-bridge     Do not wire the Safari OAuth/externally_connectable bridge
      --keep-module         Keep background.type:"module" (default strips it)
      --panel-query <q>     Override the query the side-panel page gets when Safari opens
                            it as a popover. By default viaduct derives it from the
                            bundle: the query the extension itself uses to open that page
                            as a standalone window (mode=window), since a popover is one.
                            Pass "" to open the page bare. A page the extension opened
                            with a query of its own is left untouched.
      --page-script <file>  Load <file> in every HTML page the extension ships (popup,
                            side panel, options), after the shim and before the page's
                            own scripts. For a fix only one extension needs, kept out of
                            viaduct itself. Without the flag, a file named after the
                            extension's Chrome id in ~/.viaduct/page-scripts/ is loaded
                            (e.g. fcoeoabgfenejglbffodgkkbkcdhcgfn.js for Claude).
      --icloud-sync         Sync chrome.storage.sync across the user's Macs, iPhones and
                            iPads through iCloud key-value storage, instead of keeping it
                            on this device. Needs a team-signed build from a paid Apple
                            Developer Program team (--team <id|auto>, or --install); free
                            personal teams can't use iCloud. Changes made on another
                            device arrive when the extension's background next checks
                            (on start, then every minute), not instantly.
      --debug               Emit the shim with debug tracing enabled. Traces persist to a
                            bounded ring buffer (last 2000 entries, batched writes) in
                            storage.local under __viaduct_debug_log__ — read it live from
                            any extension console or afterwards with --logs. Dev builds
                            only; never ship a --debug conversion.
      --test                After the build, run the extension in a hidden Safari Technology
                            Preview: open each --test-url in a background tab and report
                            whether the background started, which content scripts injected
                            on each page, and the uncaught errors and console.error calls
                            from extension contexts. Exits 1 when anything failed. Builds
                            with --debug under bundle id com.viaduct.test.<app> (unless
                            --bundle-id), team-signed, and unregisters it afterwards.
                            Never quits or focuses Safari, but Safari sees the test build
                            register: close Safari's Settings → Extensions first (Safari 27.3
                            can crash there). STP must not be running.
      --test-url <url>      With --test, a page to open (repeatable; default ${DEFAULT_TEST_URL})
      --force               Convert despite blocking errors
      --strict              Treat warnings as blocking too (CI gate). With --analyze,
                            exit 1 if any warning or error that isn't auto-fixed remains.
      --analyze             Analyze and report only (also previews the manifest rewrites)
      --json                With --analyze, print a machine-readable JSON report.
                            With --devices, print the device list as JSON.
                            With --test, print the test result as JSON (stdout holds only it)
      --report <file>       With --analyze, also write the report to <file> (.json if --json, else Markdown)
      --baseline <file>     With --analyze, compare against an earlier --analyze --json report and
                            gate only on issues it doesn't list (matched by category, message
                            and file, so moved lines still match). Issues are marked new/baseline.
      --config <file>       Load defaults from <file> (default: ./viaduct.config.json if present).
                            JSON keyed by long-flag name; CLI flags override it.
      --doctor              Verify xcrun/packager/xcodebuild availability; list paired
                            iPhones and iPads for --platforms ios --install
      --devices             List paired iPhones and iPads: connection, lock state and
                            Developer Mode. Add --json for a machine-readable list
      --result <file>       With --platforms ios --install, write how the install went
                            to <file> as JSON: version, team, profile expiry, or the
                            kind of failure
      --list                List Safari Web Extensions registered with pluginkit
      --uninstall <name>    Remove the installed <name>.app + unregister it (use with --install-dir)
      --logs <name>         Dump the persisted debug log of an installed --debug build.
                            <name> matches the app name or bundle id; reads Safari's
                            on-disk extension storage, so Safari can stay open.
  -q, --quiet               Suppress progress messages (warnings/errors still print)
  -v, --verbose             Verbose output
  -h, --help                Show this help
      --version             Print the viaduct version and exit
`;

async function doctor(): Promise<number> {
  const checks: Array<[string, () => boolean, string]> = [
    ["xcrun", () => run("xcrun", ["--version"]).code === 0, "Install Xcode command line tools."],
    [
      "safari-web-extension-packager",
      () => run("xcrun", ["--find", "safari-web-extension-packager"]).code === 0,
      "Requires a full Xcode install (not just CLT).",
    ],
    ["xcodebuild", () => run("xcodebuild", ["-version"]).code === 0, "Requires full Xcode."],
    ["plutil", () => commandExists("plutil"), "Part of macOS."],
    ["pluginkit", () => run("/usr/bin/which", ["pluginkit"]).code === 0, ""],
    ["ditto", () => commandExists("ditto"), "Part of macOS."],
    ["osascript", () => commandExists("osascript"), "Part of macOS."],
    ["lsregister", () => existsSync(LSREGISTER), "Part of macOS LaunchServices."],
  ];
  let allOk = true;
  for (const [name, fn, hint] of checks) {
    if (fn()) ok(name);
    else {
      fail(hint ? `${name}: ${hint}` : name);
      allOk = false;
    }
  }
  // Only installing on an iPhone or iPad uses devicectl, so a Mac without it can still
  // convert for Safari on macOS: a warning, not a failed check.
  if (await devicectlAvailable()) {
    ok("devicectl");
    const found = await listDevices();
    if ("error" in found) {
      warn(`Could not list paired iPhones and iPads: ${found.error}`);
    } else if (found.devices.length === 0) {
      info("No iPhone or iPad is paired with this Mac (only --platforms ios --install needs one).");
    } else {
      info(`Paired iPhones and iPads (${found.devices.length}):`);
      for (const d of found.devices) console.log(`  ${deviceSummary(d)}`);
    }
  } else {
    warn("devicectl: needs Xcode 15 or later. Only installing on an iPhone or iPad uses it.");
  }
  return allOk ? 0 : 1;
}

/** Flags `--devices` accepts alongside itself. */
const DEVICES_FLAGS = new Set(["--devices", "--json", "-q", "--quiet", "-v", "--verbose"]);

/**
 * `--devices [--json]`: the paired iPhones and iPads, with lock state for the
 * reachable ones. The JSON form is what Viaduct for macOS reads before it installs
 * or re-signs on a device, so it always prints parseable output, even on failure.
 */
async function devices(json: boolean): Promise<number> {
  if (process.argv.slice(2).some((a) => !DEVICES_FLAGS.has(a))) {
    fail("--devices lists devices; it takes no input and no other options.");
    return 2;
  }
  const found = await listDevices();
  if ("error" in found) {
    if (json) console.log(JSON.stringify({ error: found.error }, null, 2));
    else fail(found.error);
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(devicesJson(found.devices), null, 2));
  } else if (found.devices.length === 0) {
    info("No iPhone or iPad is paired with this Mac.");
  } else {
    for (const d of found.devices) {
      const devMode = d.developerMode === false ? ", Developer Mode off" : "";
      console.log(`${deviceSummary(d)}${devMode}`);
    }
  }
  return 0;
}

async function analyzeOnly(
  input: string,
  platforms: Platforms,
  json: boolean,
  strict: boolean,
  keepModuleBackground: boolean,
  reportPath?: string,
  baselineInput?: { path: string; issues: BaselineIssue[] }
): Promise<number> {
  const scratch = mkdtempSync(join(tmpdir(), "viaduct-"));
  const keep = removeOnExit(scratch);
  try {
    const extPath = extractExtension(resolve(input), scratch);
    await checkpoint();
    const manifest = loadManifest(extPath);
    const name = resolveI18nString(manifest.name, extPath, manifest.default_locale) ?? manifest.name ?? "Unknown";
    if (!json) info(`${name} (MV${manifest.manifest_version ?? 3})`);
    const { issues: mIssues, permissionsToRemove } = analyzeManifest(manifest);
    const issues = [...mIssues, ...scanExtension(extPath, manifest, platforms)];
    await checkpoint();

    // Preview the real manifest rewrites the converter would apply. transformManifest
    // deep-clones its input and only reads from extPath, so this is side-effect-free.
    const transformed = transformManifest(manifest, permissionsToRemove, extPath, {
      keepModuleBackground,
    });
    const changes = summarizeManifestChanges(manifest, transformed);

    // Mirror the real conversion gate: an auto-fixed issue (e.g. the MV2 persistent
    // background that transformManifest rewrites) is NOT blocking, so --analyze and
    // an actual convert agree on the exit code.
    const blockingCount = countBlocking(issues, strict);
    // With --baseline the exit code gates on new issues only; `blocking` and
    // `convertible` keep describing the whole extension, as a convert would see it.
    const baseline = baselineInput ? compareToBaseline(issues, baselineInput.issues) : undefined;
    const gateCount = baseline ? countBlocking(baseline.newIssues, strict) : blockingCount;
    if (json) {
      const counts = { error: 0, warning: 0, info: 0 };
      let autoFixed = 0;
      let shimmed = 0;
      for (const i of issues) {
        counts[i.severity]++;
        if (i.shimmed) shimmed++;
        else if (i.autoFixed) autoFixed++;
      }
      const appName = deriveAppName(name);
      const payload = {
        name,
        appName,
        bundleId: defaultBundleId(appName),
        version: manifest.version,
        manifestVersion: manifest.manifest_version ?? 3,
        platforms,
        counts,
        autoFixed,
        shimmed,
        blocking: blockingCount,
        convertible: blockingCount === 0,
        removedPermissions: permissionsToRemove,
        manifestChanges: changes,
        hostAppFeatures: hostAppFeatures(manifest, extPath),
        issues: baseline ? issues.map((i) => ({ ...i, new: baseline.newIssues.includes(i) })) : issues,
        ...(baselineInput && baseline
          ? {
              baseline: {
                file: baselineInput.path,
                new: baseline.newIssues.length,
                known: baseline.knownIssues.length,
                fixed: baseline.fixed.length,
                blocking: gateCount,
                fixedIssues: baseline.fixed,
              },
            }
          : {}),
      };
      const out = JSON.stringify(payload, null, 2);
      console.log(out);
      if (reportPath) writeAnalyzeReport(reportPath, out);
    } else {
      printIssues(issues, strict, baseline);
      if (changes.length > 0) {
        console.log(`\n${color("blue", `Manifest changes the converter would apply (${changes.length})`)}`);
        for (const c of changes) console.log(`  • ${c}`);
      }
      if (reportPath) {
        const md = buildReportMarkdown(
          {
            name,
            version: manifest.version,
            manifestVersion: manifest.manifest_version ?? 3,
            platforms,
            removedPermissions: permissionsToRemove,
            manifestChanges: changes,
            strict,
            baseline,
          },
          issues
        );
        writeAnalyzeReport(reportPath, md);
      }
    }
    return gateCount > 0 ? 1 : 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // In JSON mode always emit parseable output so a CI consumer never gets a bare
    // stack trace: a corrupt archive, a missing manifest, or a manifest field of the
    // wrong type that the analysis trips over. Returning (not throwing) also keeps
    // one bad input from ending the rest of a batch.
    if (json) console.log(JSON.stringify({ error: msg, convertible: false }, null, 2));
    else fail(msg);
    return 1;
  } finally {
    keep();
    rmSync(scratch, { recursive: true, force: true });
  }
}

function writeAnalyzeReport(path: string, content: string): void {
  try {
    writeFileSync(resolve(path), content, "utf-8");
    ok(`Report written → ${path}`);
  } catch (e) {
    warn(`Could not write report to ${path}: ${(e as Error).message}`);
  }
}

async function main(): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        output: { type: "string", short: "o" },
        "bundle-id": { type: "string" },
        "app-name": { type: "string" },
        "min-safari": { type: "string" },
        result: { type: "string" },
        browser: { type: "string" },
        platforms: { type: "string", default: "macos" },
        ci: { type: "boolean", default: false },
        "temp-load": { type: "boolean", default: false },
        watch: { type: "boolean", default: false },
        zip: { type: "boolean", default: false },
        clean: { type: "boolean", default: false },
        "no-build": { type: "boolean", default: false },
        "open-xcode": { type: "boolean", default: false },
        install: { type: "boolean", default: false },
        device: { type: "string" },
        ipa: { type: "string" },
        unsigned: { type: "boolean", default: false },
        archive: { type: "boolean", default: false },
        export: { type: "string" },
        upload: { type: "boolean", default: false },
        "build-number": { type: "string" },
        "app-category": { type: "string" },
        "install-dir": { type: "string" },
        "no-safari-restart": { type: "boolean", default: false },
        "background-launch": { type: "boolean", default: false },
        team: { type: "string" },
        verify: { type: "boolean", default: false },
        config: { type: "string" },
        "no-shim": { type: "boolean", default: false },
        "no-oauth-bridge": { type: "boolean", default: false },
        "keep-module": { type: "boolean", default: false },
        "panel-query": { type: "string" },
        "page-script": { type: "string" },
        debug: { type: "boolean", default: false },
        test: { type: "boolean", default: false },
        "test-url": { type: "string", multiple: true },
        "icloud-sync": { type: "boolean", default: false },
        logs: { type: "string" },
        force: { type: "boolean", default: false },
        strict: { type: "boolean", default: false },
        analyze: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        report: { type: "string" },
        baseline: { type: "string" },
        doctor: { type: "boolean", default: false },
        devices: { type: "boolean", default: false },
        list: { type: "boolean", default: false },
        uninstall: { type: "string" },
        quiet: { type: "boolean", short: "q", default: false },
        verbose: { type: "boolean", short: "v", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", default: false },
      },
    });
  } catch (e) {
    fail((e as Error).message);
    // Whoever asked for JSON parses stdout, so the help goes next to the error.
    if (process.argv.includes("--json")) console.error(HELP);
    else console.log(HELP);
    process.exit(2);
  }

  const { values, positionals } = parsed;
  setVerbose(values.verbose);
  setQuiet(values.quiet && !values.verbose);
  if (values.browser !== undefined && values.browser !== "safari") {
    fail(
      values.browser === "firefox"
        ? "viaduct converts for Safari only. Firefox conversion moved to lavaduct: npm install -g @wodiom/lavaduct"
        : `Invalid --browser "${values.browser}". viaduct converts for Safari only.`,
    );
    process.exit(2);
  }

  // --version and --help come before the config: they always succeed, whatever
  // viaduct.config.json happens to sit in the directory they run from.
  if (values.version) {
    console.log(pkgVersion());
    process.exit(0);
  }
  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }

  // A script's unset variable (--config "$CONF"), not a request for no config.
  if (values.config !== undefined && !values.config.trim()) {
    fail("--config needs a file (got an empty value).");
    process.exit(2);
  }

  // Overlay config before validation so config-supplied bundle-id/team/etc. are
  // validated like CLI ones. The other meta flags (--doctor/--list/--uninstall/
  // --analyze) run below; --uninstall reads a config's install-dir.
  const { path: configPath, applied: configApplied } = applyConfig(values as Record<string, unknown>, values.config, process.argv.slice(2));
  if (configPath) info(`Using config ${configPath}`);

  // Config keys are defaults and CLI flags override them, conflicts included. When a
  // mode the config turned on can't run with one typed on the command line, the
  // config side gives way with a note (like "team" under --unsigned) rather than an
  // error telling the user to remove a flag they never typed. Two typed flags, or two
  // config keys, stay a usage error: the caller fails when this returns false.
  const configYields = (a: string, b: string): boolean => {
    const drop = configApplied.has(a) && !configApplied.has(b) ? a : configApplied.has(b) && !configApplied.has(a) ? b : null;
    if (drop === null || !BOOLEAN_CONFIG_KEYS.has(drop)) return false;
    const kept = drop === a ? b : a;
    warn(`Config "${drop}" ignored: it can't run with --${kept}${kept === "platforms" ? ` ${values.platforms}` : ""}.`);
    (values as Record<string, unknown>)[drop] = false;
    return true;
  };

  if (values.doctor) process.exit(await doctor());
  if (values.devices) process.exit(await devices(values.json));
  if (values.list) {
    const exts = listSafariExtensions();
    if (exts.length === 0) {
      info("No Safari Web Extensions are registered with this user.");
    } else {
      info(`Registered Safari Web Extensions (${exts.length}):`);
      for (const e of exts) console.log(`  ${e.bundleId}\n    ${color("dim", e.path)}`);
    }
    process.exit(0);
  }
  if (values.uninstall !== undefined) {
    const name = values.uninstall.trim();
    if (!name) {
      fail("--uninstall needs an app name (e.g. --uninstall \"My Extension\").");
      process.exit(1);
    }
    process.exit(uninstallFromSafari(name, values["install-dir"]) ? 0 : 1);
  }
  if (values.logs !== undefined) {
    const query = values.logs.trim();
    if (!query) {
      fail('--logs needs an app name or bundle id (e.g. --logs "My Extension").');
      process.exit(1);
    }
    try {
      const { entries, dir } = readDebugLog(query);
      info(`${entries.length} entries from ${dir}`);
      if (entries.length > 0) console.log(formatDebugLog(entries));
      process.exit(0);
    } catch (e) {
      fail((e as Error).message);
      process.exit(1);
    }
  }

  const inputs = positionals;
  if (inputs.length === 0) {
    fail("Missing <input> (a .zip, .crx, extension directory, or URL).");
    if (values.json) console.error(HELP);
    else console.log(HELP);
    process.exit(2);
  }
  // Existence is checked per-input inside the loop below so one bad input doesn't
  // abort the rest of a batch (matches the mid-batch download-failure handling).

  const platforms = values.platforms as Platforms;
  if (!["all", "macos", "ios"].includes(platforms)) {
    fail(`Invalid --platforms "${platforms}". Use all | macos | ios.`);
    process.exit(2);
  }

  // An empty output path resolves to the current directory, and --clean would then
  // empty it. A script's unset variable (-o "$OUT") or a blank config field does
  // exactly that, so a blank value is a usage error, never "here".
  if (values.output !== undefined && !values.output.trim()) {
    fail(
      configApplied.has("output")
        ? `Config "output" in ${configPath} is empty; set it to a directory or remove the key.`
        : "--output needs a directory (got an empty value).",
    );
    process.exit(2);
  }

  if (values["page-script"] !== undefined && !values["page-script"].trim()) {
    fail(
      configApplied.has("page-script")
        ? `Config "page-script" in ${configPath} is empty; set it to a file or remove the key.`
        : "--page-script needs a file (got an empty value).",
    );
    process.exit(2);
  }

  // --watch re-converts the directory it watches: one input, a directory the user
  // edits. An archive or a URL has nothing to watch.
  if (values.watch) {
    if (values.analyze) {
      fail("--watch re-converts on every change; --analyze only reports. Pass one or the other.");
      process.exit(2);
    }
    if (inputs.length !== 1) {
      fail("--watch takes a single extension directory; omit it for batch runs.");
      process.exit(2);
    }
    if (isUrl(inputs[0]) || (existsSync(inputs[0]) && !statSync(inputs[0]).isDirectory())) {
      fail(`--watch needs an unpacked extension directory to watch (got "${inputs[0]}"). Unpack the archive and point viaduct at the folder.`);
      process.exit(2);
    }
    if (values.result !== undefined) {
      fail("--result describes one install; omit it with --watch.");
      process.exit(2);
    }
  }

  if (values.install && (values["no-build"] || values["temp-load"])) {
    if (!configYields("install", values["temp-load"] ? "temp-load" : "no-build")) {
      fail("--install requires a build; remove --no-build / --temp-load.");
      process.exit(2);
    }
  }

  // A release archive for distribution, built instead of the dev build. --export
  // implies --archive; --upload sends the export to App Store Connect.
  const exportMethod = values.export as ExportMethod | undefined;
  if (exportMethod !== undefined && !EXPORT_METHODS.includes(exportMethod)) {
    fail(`Invalid --export "${values.export}". Use ${EXPORT_METHODS.join(" | ")}.`);
    process.exit(2);
  }
  // Each pass either drops a config side of the conflict or fails, so this ends.
  while (values.archive || exportMethod !== undefined) {
    const conflict = values.install ? "install"
      : values["temp-load"] ? "temp-load"
      : values["no-build"] ? "no-build"
      : values.unsigned ? "unsigned"
      : values.ipa !== undefined ? "ipa"
      : values.device !== undefined ? "device"
      : values.watch ? "watch"
      : null;
    if (!conflict) break;
    const mode = values.archive ? "archive" : "export";
    if (configYields(mode, conflict)) continue;
    fail(`--${mode} builds a team-signed release archive instead of a dev build; remove --${conflict}.`);
    process.exit(2);
  }
  let archiveMode = values.archive || exportMethod !== undefined;
  // A config's category is the default for the runs that archive; the others ignore it.
  if (configApplied.has("app-category") && !archiveMode) values["app-category"] = undefined;
  if (values.upload && exportMethod !== "app-store" && exportMethod !== "testflight" && !(exportMethod !== undefined && configYields("upload", "export"))) {
    fail(
      exportMethod === undefined
        ? "--upload sends an export to App Store Connect; add --export app-store or --export testflight."
        : `--upload sends a build to App Store Connect, which takes app-store and testflight exports only; a ${exportMethod} export stays on this Mac.`,
    );
    process.exit(2);
  }
  if ((values["build-number"] !== undefined || values["app-category"] !== undefined) && !archiveMode) {
    fail("--build-number and --app-category apply to a release archive; add --archive or --export.");
    process.exit(2);
  }
  let appCategory = DEFAULT_APP_CATEGORY;
  if (archiveMode) {
    if (exportMethod === "developer-id" && platforms !== "macos") {
      fail("--export developer-id signs Mac apps only; add --platforms macos.");
      process.exit(2);
    }
    if (values.debug && exportMethod !== undefined && exportMethod !== "development" && !configYields("debug", "export")) {
      fail("A --debug build must never be distributed; remove --debug, or use --export development.");
      process.exit(2);
    }
    if (values["build-number"] !== undefined && !BUILD_NUMBER_RE.test(values["build-number"])) {
      fail(`Invalid --build-number "${values["build-number"]}". Use 1 to 3 dot-separated numbers (e.g. 42 or 1.0.42).`);
      process.exit(2);
    }
    if (values["app-category"] !== undefined) {
      const c = normalizeAppCategory(values["app-category"]);
      if (!c) {
        fail(`Invalid --app-category "${values["app-category"]}". Use an App Store category such as utilities or public.app-category.developer-tools.`);
        process.exit(2);
      }
      appCategory = c;
    }
  }

  // An iOS device build: --install puts it on an iPhone or iPad, --ipa writes it out.
  // Only with --platforms ios; under "all" the build and --install stay macOS.
  if ((values.ipa !== undefined || values.device !== undefined || values.unsigned) && platforms !== "ios") {
    fail("--ipa, --device and --unsigned build the iOS app for a device; add --platforms ios.");
    process.exit(2);
  }

  if (values.result !== undefined && !(platforms === "ios" && values.install)) {
    fail("--result applies to --platforms ios --install; add both.");
    process.exit(2);
  }

  if (values.ipa !== undefined) {
    if (!/\.ipa$/i.test(values.ipa.trim())) {
      fail(`--ipa names the file to write and must end in .ipa (got "${values.ipa}").`);
      process.exit(2);
    }
    if (values.install && !configYields("install", "ipa")) {
      fail("--ipa writes the app to a file instead of installing it; pass --ipa or --install, not both.");
      process.exit(2);
    }
    if (values["temp-load"] || (values["no-build"] && !configYields("no-build", "ipa"))) {
      fail("--ipa requires a build; remove --no-build / --temp-load.");
      process.exit(2);
    }
  }

  if (values.device !== undefined) {
    if (!values.device.trim()) {
      fail('--device needs a device name or UDID (e.g. --device "My iPhone"; --doctor lists them).');
      process.exit(2);
    }
    if (!values.install && values.ipa === undefined) {
      fail("--device picks the device for --install or --ipa; add one of them.");
      process.exit(2);
    }
  }

  if (values.unsigned) {
    if (values.ipa === undefined) {
      fail("--unsigned only applies to --ipa: an iPhone or iPad won't install an unsigned app.");
      process.exit(2);
    }
    if (values.device !== undefined) {
      fail("--unsigned builds without a team, so there is no device to register; remove --device.");
      process.exit(2);
    }
    if (values.team !== undefined) {
      // A config's "team" is a default for signed builds, not a request for this one.
      if (configApplied.has("team")) {
        warn('Config "team" ignored: --unsigned builds without one.');
        values.team = undefined;
      } else {
        fail("--unsigned builds without a team; remove --team.");
        process.exit(2);
      }
    }
  }

  const iosDeviceBuild = !values.analyze && platforms === "ios" && (values.install || values.ipa !== undefined);
  const iosSigned = iosDeviceBuild && !values.unsigned;

  // iCloud entitlements are restricted: only a team-signed app with a provisioning
  // profile may carry one, so every path that can't produce that is refused here.
  if (values["icloud-sync"] && !values.analyze) {
    if (values["temp-load"] && !configYields("icloud-sync", "temp-load")) {
      fail("--icloud-sync needs an Xcode build signed with the iCloud entitlement; --temp-load has none. Remove one of them.");
      process.exit(2);
    }
    if (values["icloud-sync"] && values.unsigned && !configYields("icloud-sync", "unsigned")) {
      fail("--icloud-sync needs a team-signed app; an unsigned one can't carry the iCloud entitlement. Remove --unsigned.");
      process.exit(2);
    }
    if (values["icloud-sync"] && values["no-shim"] && !configYields("icloud-sync", "no-shim")) {
      fail("--icloud-sync routes storage.sync through the shim; remove --no-shim.");
      process.exit(2);
    }
    if (values["icloud-sync"] && values.team === undefined && !values.install && !iosSigned && !values["no-build"]) {
      fail("--icloud-sync needs a team-signed build; an ad-hoc one can't carry the iCloud entitlement. Add --team <TEAMID> or --team auto.");
      process.exit(2);
    }
  }

  if (values.verify && !values.install) {
    // A config's verify means "check the install when there is one".
    if (configApplied.has("verify")) {
      warn('Config "verify" ignored: it checks an install, and this run installs nothing.');
      values.verify = false;
    } else {
      fail("--verify requires --install (it checks the installed extension).");
      process.exit(2);
    }
  }

  if (values.debug && values["no-shim"] && !configYields("debug", "no-shim")) {
    fail("--debug enables the shim's debug tracing; remove --no-shim.");
    process.exit(2);
  }

  if (values.test) {
    const clashes: [boolean, string, string][] = [
      [values.analyze, "analyze", "--test runs the converted build; remove --analyze."],
      [values["no-build"] || values["temp-load"], values["temp-load"] ? "temp-load" : "no-build", "--test requires a build; remove --no-build / --temp-load."],
      [platforms === "ios", "platforms", "--test runs the extension in Safari Technology Preview on this Mac; use --platforms macos or all."],
      [values.install, "install", "--test registers its own build with Safari Technology Preview and removes it afterwards; remove --install (convert again without --test to install)."],
      [values["no-shim"], "no-shim", "--test drives the extension through the shim's debug bridge; remove --no-shim."],
      [archiveMode, values.archive ? "archive" : "export", `--test runs the dev build in Safari Technology Preview; remove ${values.archive ? "--archive" : "--export"}.`],
      [values.watch, "watch", "--test runs once, after one build; remove --watch."],
    ];
    for (const [clash, other, message] of clashes) {
      // Once the config's test has given way, nothing is left to clash with.
      if (!clash || !values.test) continue;
      if (configYields("test", other)) continue;
      fail(message);
      process.exit(2);
    }
    archiveMode = values.archive || exportMethod !== undefined;
  }
  if (values["test-url"] !== undefined && !values.test) {
    fail("--test-url picks the pages for --test; add --test.");
    process.exit(2);
  }
  if (values.test) {
    for (const u of values["test-url"] ?? []) {
      let scheme = "";
      try { scheme = new URL(u).protocol; } catch {}
      if (scheme !== "http:" && scheme !== "https:") {
        fail(`Invalid --test-url "${u}". Use an http:// or https:// URL.`);
        process.exit(2);
      }
    }
  }

  if (values["bundle-id"] !== undefined && !BUNDLE_ID_RE.test(values["bundle-id"])) {
    fail(`Invalid --bundle-id "${values["bundle-id"]}". Use reverse-DNS (e.g. com.example.myext): letters/digits/hyphens, dot-separated, 2+ segments.`);
    process.exit(2);
  }

  if (values["min-safari"] !== undefined && !SAFARI_VERSION_RE.test(values["min-safari"])) {
    fail(`Invalid --min-safari "${values["min-safari"]}". Use a version like 15.4 or 18.4 (1 to 3 numbers).`);
    process.exit(2);
  }

  if (values.team !== undefined && values.team !== "auto" && !TEAM_ID_RE.test(values.team)) {
    fail(`Invalid --team "${values.team}". Use a 10-character Apple Team ID (e.g. A1B2C3D4E5) or "auto".`);
    process.exit(2);
  }

  if (values.json && !values.analyze && !values.test) {
    fail("--json is only valid with --analyze, --devices or --test.");
    process.exit(2);
  }

  if (values.report !== undefined && !values.analyze) {
    fail("--report is only valid with --analyze.");
    process.exit(2);
  }

  if (values.baseline !== undefined && !values.analyze) {
    fail("--baseline is only valid with --analyze.");
    process.exit(2);
  }

  // Single-file outputs can't hold multiple extensions, so forbid them in batch.
  if (inputs.length > 1) {
    // Config-file values are shared defaults; the per-extension ones can't apply
    // to a batch. Drop them with a note — only a flag the user actually typed
    // should hard-fail the run.
    for (const key of ["output", "app-name", "bundle-id"] as const) {
      if (configApplied.has(key) && values[key] !== undefined) {
        warn(`Config "${key}" ignored for batch runs (it applies to a single extension).`);
        (values as Record<string, unknown>)[key] = undefined;
      }
    }
    if (values.output !== undefined) {
      fail("--output names a single directory; omit it for batch (each extension gets its default ./<App>_Safari).");
      process.exit(2);
    }
    if (values.report !== undefined) {
      fail("--report names a single file; omit it for batch runs.");
      process.exit(2);
    }
    if (values.baseline !== undefined) {
      fail("--baseline describes one extension; omit it for batch runs.");
      process.exit(2);
    }
    if (values.ipa !== undefined) {
      fail("--ipa names a single file; omit it for batch runs.");
      process.exit(2);
    }
    if (values.result !== undefined) {
      fail("--result describes one install; omit it for batch runs.");
      process.exit(2);
    }
    if (values.json) {
      // Each input prints a standalone JSON object, so a batch stream is multiple
      // top-level objects — unparseable by `jq`. Run inputs one at a time for JSON.
      fail("--json emits one object per extension; run a single extension at a time for parseable JSON.");
      process.exit(2);
    }
    if (values["app-name"] !== undefined || values["bundle-id"] !== undefined) {
      fail("--app-name / --bundle-id apply to one extension; omit them for batch (names are derived per-extension).");
      process.exit(2);
    }
  }

  // Read the baseline before any work, so a bad one is a usage error and never a
  // gate that silently compared against nothing.
  let baselineInput: { path: string; issues: BaselineIssue[] } | undefined;
  if (values.baseline !== undefined) {
    try {
      baselineInput = { path: values.baseline, issues: loadBaseline(values.baseline) };
    } catch (e) {
      fail((e as Error).message);
      process.exit(2);
    }
  }

  // The JSON modes owe stdout one object however the run ends, a failure before any
  // conversion included: {error, convertible:false} for --analyze, {ok:false, error}
  // for --test. Returning from main (not process.exit) lets a piped stdout drain.
  const jsonError = (error: string) => {
    if (!values.json) return;
    if (values.analyze) console.log(JSON.stringify({ error, convertible: false }, null, 2));
    else if (values.test) process.stdout.write(JSON.stringify({ ok: false, error }, null, 2) + "\n");
  };

  // --result: one JSON object describing how the iOS install went, written exactly
  // once whichever way the run ends. Viaduct for macOS reads it instead of the log.
  const resultPath = values.result !== undefined ? resolve(values.result.trim()) : undefined;
  let resultWritten = false;
  const report = (r: ResultInput) => {
    if (!resultPath || resultWritten) return;
    resultWritten = true;
    const err = writeResult(resultPath, buildResult(r));
    if (err) warn(`Could not write --result ${resultPath}: ${err}`);
  };

  let device: IosDevice | undefined;
  // Download scratch dirs in flight. Each is removed per-iteration in a finally, but a
  // process.exit() on an error path skips that finally — a single exit handler drains
  // whatever is still tracked, so nothing leaks no matter which path exits. (One
  // handler, not one-per-input: avoids Node's MaxListenersExceededWarning on big
  // URL batches and frees each archive as soon as its conversion finishes.)
  const liveScratch = new Set<string>();
  // One dir failing to remove (EPERM/EBUSY) must not abort cleanup of the rest.
  process.on("exit", () => { for (const d of liveScratch) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });
  // Signal death skips 'exit' handlers entirely (Ctrl-C mid-download leaked the
  // scratch dir). Route signals through process.exit so the cleanup above runs: once
  // any xcodebuild/devicectl has stopped, then deferred one tick so convert()'s own
  // handler (registered later, waiting on the same children, exits itself after its
  // cleanup) still runs first when a conversion is in flight. Registered before the
  // first line of output, so a cancel during the team or device lookups, which can take
  // most of a minute, exits 130 too and still writes the --result file.
  const onSignal = (signal: NodeJS.Signals) => {
    void stopChildren(signal).then(() => setImmediate(() => process.exit(130)));
    if (resultPath) report({ device, failure: { kind: "other", error: `Stopped by ${signal}.` } });
  };
  for (const s of FORWARDED_SIGNALS) process.on(s, onSignal);

  // Every report of "your fix didn't work" starts with figuring out which version
  // actually ran, and nothing in a run used to say. The GUI compounds it: it updates
  // its bundled CLI in the background, so the user cannot know which one their
  // conversion used either. One line on stderr — it lands in a pasted terminal log and
  // in the app's log pane, and stdout stays clean for --analyze --json.
  info(`viaduct ${pkgVersion()}`);

  if (values.test) {
    const stpError = !findTechnologyPreview()
      ? "--test runs the extension in Safari Technology Preview, which is not installed. Get it from https://developer.apple.com/safari/resources/"
      // Checked again when the test starts; this saves building for a test that can't run.
      : technologyPreviewRunning()
      ? STP_RUNNING_MESSAGE
      : undefined;
    if (stpError) {
      fail(stpError);
      jsonError(stpError);
      process.exitCode = 1;
      return;
    }
    // With --json the result is the only thing on stdout; the Done block moves to stderr.
    if (values.json) console.log = console.error;
  }

  // Team detection is the same for every input; do it once up front. Remember
  // whether a team was asked for even after the fallback clears it, so the
  // signature check can tell "ad-hoc because you asked" from "ad-hoc because we
  // gave up" from "ad-hoc even though a team reached xcodebuild".
  const teamRequested = !values.analyze && (values.team !== undefined || Boolean(values.install) || values.test);
  let team = values.team;
  let teamFallback = false;
  let teamAutoDetected = false;
  const archiveSigned = !values.analyze && archiveMode;
  if (!values.analyze && (team === "auto" || (team === undefined && (values.install || iosSigned || archiveSigned || values.test)))) {
    const detected = detectXcodeTeam();
    if (detected) {
      team = detected;
      teamAutoDetected = true;
      info(
        archiveSigned
          ? `Auto-detected Apple Team ID ${detected} → signing the archive with it.`
          : iosSigned
          ? `Auto-detected Apple Team ID ${detected} → signing the iOS app with it.`
          : `Auto-detected Apple Team ID ${detected} → team-signing (persists across Safari quits).`,
      );
    } else if (archiveSigned) {
      // An archive is only good for distribution, and nothing distributes an ad-hoc app.
      fail(
        "No Apple team on this Mac can sign a release archive. " +
          "Sign in to Xcode → Settings → Accounts with your Apple ID, then re-run (or pass --team <TEAMID>).",
      );
      process.exit(1);
    } else if (iosSigned) {
      // Unlike macOS there is nothing to fall back to: iOS won't install an ad-hoc app,
      // so stop before minutes of building produce one.
      const error =
        "No Apple team on this Mac can sign the iOS app, and an iPhone or iPad won't install an unsigned one. " +
        "Sign in to Xcode → Settings → Accounts with your Apple ID, then re-run (or pass --team <TEAMID>)." +
        (values.ipa !== undefined ? " For an .ipa you will sign yourself, add --unsigned." : "");
      fail(error);
      report({ failure: { kind: "signing", error } });
      process.exit(1);
    } else if (values.test) {
      // Safari Technology Preview loads an ad-hoc extension only after Develop → Allow
      // Unsigned Extensions is ticked by hand, every session.
      const error =
        "--test needs a team-signed build, and no Apple team on this Mac can sign. " +
        "Sign in to Xcode → Settings → Accounts with your Apple ID, then re-run (or pass --team <TEAMID>).";
      fail(error);
      jsonError(error);
      process.exitCode = 1;
      return;
    } else {
      teamFallback = true;
      team = undefined;
      if (values.team === "auto") {
        warn(
          "No Apple team found in Xcode or the keychain; falling back to ad-hoc signing.\n" +
            "  Already signed in to Xcode? The team id is only cached once Xcode has provisioned\n" +
            "  something. Open Xcode → Settings → Accounts, select the account, Manage Certificates\n" +
            "  → + → Apple Development, then re-run. Or pass the id directly with --team <TEAMID>\n" +
            "  (developer.apple.com → Account → Membership details).",
        );
      }
    }
  }

  if (values["icloud-sync"] && !values.analyze) {
    if (!team && !values["no-build"]) {
      fail(
        "--icloud-sync needs a team-signed build, and no Apple team on this Mac can sign. " +
          "Sign in to Xcode → Settings → Accounts with a paid Apple Developer Program account, or pass --team <TEAMID>.",
      );
      process.exit(2);
    }
    if (team && isFreeTeam(team) === true) {
      fail(
        `--icloud-sync needs a paid Apple Developer Program team: ${team} is a free personal team, and Apple doesn't give free teams iCloud. ` +
          "Pass --team <TEAMID> of a paid team, or drop --icloud-sync.",
      );
      process.exit(2);
    }
  }

  // Find the device before converting anything: a run that can only fail at the
  // install step should fail before the build, not after it.
  if (iosDeviceBuild && (values.install || values.device !== undefined)) {
    info("Looking for a paired iPhone or iPad …");
    const found = await listDevices();
    if ("error" in found) {
      fail(`Could not list paired iPhones and iPads: ${found.error}`);
      report({ failure: { kind: "other", error: found.error } });
      process.exit(1);
    }
    const choice = selectDevice(found.devices, values.device);
    if ("error" in choice) {
      fail(choice.error);
      // Several devices to choose from is for the user to settle, not a device to wait for.
      const kind = choice.several ? "other" : classifyIosError("device", "", choice.refused);
      report({ device: choice.refused, failure: { kind, error: choice.error } });
      process.exit(1);
    }
    device = choice.device;
    ok(`Device: ${describeDevice(device)}`);
    // A team-signed app installs with Developer Mode off but never opens, so stop
    // before a build that can't be used.
    if (values.install && device.developerMode === false) {
      const error = `Developer Mode is off on "${device.name}". Turn it on in Settings → Privacy & Security → Developer Mode, restart the device, and re-run.`;
      fail(error);
      report({ device, failure: { kind: "developerModeOff", error } });
      process.exit(1);
    }
  }

  // Process each input independently and remember whether it succeeded. One bad
  // input doesn't abort the rest of a batch; the exit code is non-zero if any failed.
  const batch = inputs.length > 1;
  const batchOutputs = batch ? new Map<string, string>() : undefined;
  let anyFailed = false;
  // A failure before an input's conversion still owes the --json object and the
  // --result file. Neither is allowed in a batch, so this only adds to a single run.
  const inputFailed = (error: string) => {
    fail(error);
    jsonError(error);
    report({ device, failure: { kind: "other", error } });
    anyFailed = true;
  };
  // The single conversion --watch starts from, and what it re-runs. The source is
  // snapshotted before it, so the watch sees edits made while it runs.
  let watchedOptions: ConvertOptions | undefined;
  let watchedResult: ConvertResult | undefined;
  const watchBefore = values.watch && existsSync(inputs[0]) ? snapshotSource(inputs[0]) : undefined;
  for (const input of inputs) {
    await checkpoint();
    if (batch) console.error(`\n${color("bold", `── ${basename(input)} ──`)}`);

    // Per-input existence check (batch-aware): a missing local path fails just this
    // input and the batch continues, mirroring the download-failure handling below.
    if (!isUrl(input) && !existsSync(input)) {
      inputFailed(`Input not found: ${input}`);
      continue;
    }

    let localInput = input;
    let dlScratch: string | undefined;
    try {
    if (isUrl(input)) {
      info(`Downloading extension from ${input} …`);
      dlScratch = mkdtempSync(join(tmpdir(), "c2s-dl-"));
      liveScratch.add(dlScratch);
      try {
        localInput = await downloadExtension(input, dlScratch);
      } catch (e) {
        inputFailed((e as Error).message);
        continue;
      }
      ok(`Downloaded → ${basename(localInput)}`);
    }

    if (values.analyze) {
      const code = await analyzeOnly(localInput, platforms, values.json, values.strict, values["keep-module"], values.report, baselineInput);
      if (code !== 0) anyFailed = true;
      continue;
    }

    let result;
    try {
      result = await convert(watchedOptions = {
        input: localInput,
        output: values.output,
        batchOutputs,
        bundleId: values["bundle-id"],
        appName: values["app-name"],
        minSafariVersion: values["min-safari"],
        platforms,
        // Default false → symlink dev mode. An archive must hold the files themselves.
        copyResources: values.ci || archiveMode,
        tempLoadOnly: values["temp-load"],
        generateShim: !values["no-shim"],
        oauthBridge: !values["no-oauth-bridge"],
        build: !values["no-build"],
        install: values.install,
        installDir: values["install-dir"],
        safariRestart: !values["no-safari-restart"],
        backgroundLaunch: values["background-launch"],
        team,
        teamAutoDetected,
        force: values.force,
        strict: values.strict,
        clean: values.clean,
        zip: values.zip,
        openXcode: values["open-xcode"],
        keepModuleBackground: values["keep-module"],
        debug: values.debug || values.test,
        smokeTest: values.test,
        panelQuery: values["panel-query"],
        icloudSync: values["icloud-sync"],
        pageScript: values["page-script"] !== undefined ? resolve(values["page-script"]) : undefined,
        ios: iosDeviceBuild
          ? {
              device: device && { name: device.name, udid: device.udid },
              ipaPath: values.ipa !== undefined ? resolve(values.ipa.trim()) : undefined,
              unsigned: values.unsigned,
            }
          : undefined,
        archive: archiveMode
          ? { exportMethod, upload: values.upload, buildNumber: values["build-number"], category: appCategory }
          : undefined,
      });
    } catch (e) {
      await checkpoint();
      fail((e as Error).message);
      jsonError((e as Error).message);
      report({ device, failure: { kind: "other", error: (e as Error).message } });
      anyFailed = true;
      continue;
    }
    watchedResult = result;
    await checkpoint();

    let verifyFailed = false;
    let deviceProvision: Provision | null = null;
    console.log("");
    if (result.success) {
      ok(color("bold", `Done: ${result.extensionName}`));
      if (iosDeviceBuild) {
        if (result.ipaPath) {
          console.log(`  IPA:     ${result.ipaPath}`);
          if (values.unsigned) {
            console.log("  Unsigned: sign it with your own certificate first; no iPhone or iPad installs it as is.");
          } else {
            console.log("  Development-signed: installs on the devices in the team's provisioning profile");
            console.log("  (Finder or Apple Configurator).");
            console.log("  Free personal team: re-run this command to re-sign before the ~7-day profile expires.");
          }
        } else if (result.installedOnDevice && device) {
          console.log(`  Installed on "${device.name}" (${device.udid})`);
          // Confirm before telling the user to go looking for it on the device.
          if (values.verify && result.resolvedBundleId && !(await verifyOnDevice(device, result.resolvedBundleId))) {
            anyFailed = true;
            verifyFailed = true;
          }
          console.log("  On the device: Settings → Apps → Safari → Extensions → enable the extension.");
          if (result.needsWebsiteAccessGrant) {
            console.log("  Then set its website access to Allow there. Safari defaults to Ask, and until you allow it,");
            console.log("  content scripts and external API calls silently do nothing.");
          }
          // The profile says which kind of team signed it; only a free one runs out in a week.
          deviceProvision = result.appPath ? readProvision(result.appPath) : null;
          if (deviceProvision?.account !== "paid") {
            console.log("  Free personal team: re-run this command to re-sign before the ~7-day profile expires.");
          }
        } else if (result.appPath) {
          console.log(`  App:    ${result.appPath}`);
          if (device) console.log(`  Retry:  xcrun devicectl device install app --device ${device.udid} "${result.appPath}"`);
        }
        if (values.verify && !result.installedOnDevice) {
          fail("--verify could not run: the app was not installed on the device.");
          anyFailed = true;
        }
      } else if (result.archives) {
        for (const a of result.archives) {
          console.log(`  Archive: ${a.archivePath}`);
          if (a.exportPath) console.log(`  Export:  ${a.exportPath}`);
          if (a.uploaded) console.log(`  Uploaded: App Store Connect (${a.platform === "ios" ? "iOS" : "macOS"})`);
          if (a.exportFailed) anyFailed = true;
        }
        if (exportMethod === undefined) {
          console.log("  Distribute it from Xcode → Window → Organizer, or re-run with --export <method>.");
        } else if (exportMethod === "developer-id" && result.archives.some((a) => a.exportPath)) {
          console.log("  Notarize it before sharing: zip the app, xcrun notarytool submit <zip> --keychain-profile <profile> --wait,");
          console.log("  then xcrun stapler staple <app>.");
        } else if (result.archives.some((a) => a.uploaded)) {
          console.log("  It shows up in App Store Connect → TestFlight once Apple has processed it.");
        }
      } else if (result.installedAppPath) {
        console.log(`  Installed: ${result.installedAppPath}`);
        console.log("  Safari → Settings → Extensions → enable the extension.");
        if (result.needsWebsiteAccessGrant) {
          console.log("  Then grant website access. Safari defaults to Ask, and until you allow it,");
          console.log("  content scripts and external API calls silently do nothing: click the extension's");
          console.log('  toolbar icon → "Always Allow on Every Website", or Settings → Extensions →');
          console.log("  the extension → Edit Websites.");
        }
        if (team && !result.signedAdHoc) {
          console.log("  Team-signed: stays enabled across Safari quits (no unsigned toggle).");
          console.log("  Free personal team: re-run this command to re-sign before the ~7-day profile expires.");
        } else {
          console.log('  After each Safari restart, re-tick Develop → "Allow Unsigned Extensions".');
        }
      } else if (result.appPath) {
        console.log(`  App:    ${result.appPath}`);
        console.log(`  Install: re-run with --install, or  cp -R "${result.appPath}" ~/Applications/`);
        console.log("  Then: Safari → Settings → Extensions → enable.");
        if (result.needsWebsiteAccessGrant) {
          console.log('  And grant website access (toolbar icon → "Always Allow on Every Website"). Safari defaults to Ask.');
        }
      } else if (result.xcodeProject) {
        console.log(`  Project: ${result.xcodeProject}`);
      } else if (result.stagedPath) {
        console.log(`  Staged:  ${result.stagedPath}`);
      }
      if (result.zipPath) console.log(`  Zip:     ${result.zipPath}`);

      // The build succeeded but the requested install didn't land — that's a failure
      // for the user's intent, so exit non-zero (the warning already printed above).
      if (result.installFailed) anyFailed = true;

      // Same category, and deliberately not behind --verify: a run that asked for
      // team signing and produced an ad-hoc bundle did not do what it was asked.
      // Detection only predicts how the build will be signed, so read the signature
      // back off the artifact — an ad-hoc install looks perfectly fine right up until
      // Safari next quits and drops the extension.
      const signedArtifact = result.installedAppPath ?? result.appPath;
      if (teamRequested && signedArtifact && !iosDeviceBuild) {
        if (
          !verifySigning(signedArtifact, {
            wantsTeam: team !== undefined && !result.signedAdHoc,
            teamId: result.signedAdHoc ? undefined : team,
            fellBack: teamFallback || Boolean(result.signedAdHoc),
          })
        )
          anyFailed = true;
      }

      if (values.verify && !iosDeviceBuild) {
        if (result.installedAppPath && result.resolvedBundleId) {
          const v = verifyInSafari(result.resolvedBundleId);
          // A registered-but-disabled extension won't run — fail the verify the user
          // asked for. enabled===null is best-effort-unknown (verify.ts contract), not a
          // failure.
          if (!v.registered || v.enabled === false) anyFailed = true;
        } else {
          // --verify was requested but there's nothing installed to verify (install
          // failed). Don't silently skip it — that's the check the user asked for.
          fail("--verify could not run: the extension was not installed.");
          anyFailed = true;
        }
      }

      if (values.test) {
        const signedBy = result.signedAdHoc ? undefined : team;
        if (!result.appPath || !result.stagedPath || !result.resolvedBundleId || !signedBy) {
          const error = signedBy
            ? "--test could not run: the build produced no app."
            : "--test could not run: the build came out ad-hoc signed, which Safari Technology Preview won't load without its unsigned toggle.";
          fail(error);
          jsonError(error);
          anyFailed = true;
        } else {
          const outputDir = dirname(result.stagedPath);
          const tested = await runSmokeTest({
            appPath: result.appPath,
            stagedPath: result.stagedPath,
            bundleId: result.resolvedBundleId,
            team: signedBy,
            token: readFileSync(join(outputDir, DEBUG_RPC_TOKEN_FILENAME), "utf-8").trim(),
            urls: values["test-url"]?.length ? values["test-url"] : [DEFAULT_TEST_URL],
          });
          printSmokeReport(tested.report, tested.browser);
          if (values.json) {
            process.stdout.write(smokeJson(tested, { extension: result.extensionName, bundleId: result.resolvedBundleId, appPath: result.appPath }) + "\n");
          }
          if (!tested.report.ok) anyFailed = true;
        }
      }
    } else {
      fail("Conversion did not complete. See messages above.");
      jsonError("Conversion did not complete.");
      anyFailed = true;
    }
    if (resultPath) {
      const f = result.iosFailure;
      if (result.success && result.installedOnDevice && device && !verifyFailed) {
        report({
          device,
          bundleId: result.resolvedBundleId ?? "",
          version: result.extensionVersion ?? "",
          provision: deviceProvision ?? null,
        });
      } else if (f) {
        const error = f.text.split("\n").find((l) => l.trim())?.trim() ?? "The install failed.";
        report({ device, failure: { kind: classifyIosError(f.stage, f.text, device), error } });
      } else if (verifyFailed) {
        report({ device, failure: { kind: "other", error: "The app was not on the device after the install." } });
      } else {
        report({ device, failure: { kind: "other", error: "The conversion did not complete." } });
      }
    }
    } finally {
      // Free this input's downloaded archive now (not deferred to process exit), so a
      // long batch doesn't accumulate every download's scratch dir on disk. A `continue`
      // above still runs this; only a process.exit() skips it (the exit handler covers
      // that path via liveScratch).
      if (dlScratch) { rmSync(dlScratch, { recursive: true, force: true }); liveScratch.delete(dlScratch); }
    }
  }

  await checkpoint();
  if (batch) {
    const n = inputs.length;
    if (anyFailed) fail(`Batch finished with failures (${n} input(s)). See messages above.`);
    else ok(color("bold", `Batch complete: ${n} extension(s).`));
  }
  // A failed first conversion still starts the watch: the edit that fixes it
  // triggers a full conversion. Only a signal (exit 130) or a watcher error ends it.
  if (values.watch && watchedOptions && watchBefore) {
    process.exitCode = await watchExtension({ convertOptions: watchedOptions, initial: watchedResult, before: watchBefore });
    return;
  }
  // process.exit() truncates pending async stdout writes (a piped --analyze
  // --json payload is exactly that); set the code and let the process drain.
  process.exitCode = anyFailed ? 1 : 0;
}

main().catch((e) => {
  fail((e as Error).message);
  process.exit(1);
});
