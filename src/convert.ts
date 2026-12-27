import { mkdtempSync, mkdirSync, rmSync, existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve, basename, dirname, sep } from "node:path";
import type { ConvertOptions, ConvertResult, Issue } from "./types.js";
import { extractExtension } from "./input/extract.js";
import { loadManifest, analyzeManifest, transformManifest, writeManifest, resolveI18nString, collectReferencedPaths, raiseMinVersionForMainWorld, MAIN_WORLD_MIN_SAFARI_VERSION, dropEmptyReservedCommands } from "./manifest/manifest.js";
import { scanExtension } from "./analyze/analyze.js";
import { usesNativeMessaging as needsNativeMessaging, usesDownloads as needsDownloads } from "./analyze/host-app.js";
import { stageExtension, stripDanglingSourcemaps, inlineImmutableEnums, rewriteRuntimeIdUrlMatchers, rewriteExtensionOriginFromRuntimeId, rewriteChromeSchemeLiterals, rewriteNativeMessagingCalls, rewriteExtensionIdPlaceholderUrls, guardAncestorOriginsAccess, guardGeckoSettingsAccess, rewriteSelfPageExtensionUrls, rewriteBackgroundContextChecks, idempotentContentScriptGlobals, guardContentScriptReruns, guardLocaleTailMessage } from "./input/stage.js";
import { embeddedSites } from "./runtime/embedded-sites.js";
import { writeShim, writePolyfill, injectShimIntoHtmlPages, injectPageScript, findPageScript, pageScriptsDir, injectPopupSizing, convertServiceWorkerToBackgroundPage, wireActionClickBridge, wireActionHotkey, wirePageWorldMainInjection, wireUserScriptsContentScript, wireCdpKeepalive, deriveProxyHosts, derivePanelWindowQuery, backgroundHandlesFetch, scuttlesGlobals, openPanelKey, DEBUG_RPC_TOKEN_FILENAME } from "./runtime/shim.js";
import { backgroundFilesWithoutShim } from "./runtime/background-files.js";
import { applyOAuthBridge, deriveChromeId } from "./runtime/oauth-bridge.js";
import { applyDnr, collectStaticHeaderRules } from "./manifest/dnr.js";
import { synthesizePlaceholderIcons } from "./input/icons.js";
import { writeTempLoadInstructions } from "./build/tempload.js";
import { wireSmokeTest, testBundleId } from "./build/smoke.js";
import { installToSafari, expandHome } from "./build/installer.js";
import { installOnDevice } from "./build/ios-device.js";
import {
  runPackager,
  patchProjectBundleIds,
  setBuildVersion,
  writeNativeHandler,
  writeAppBroker,
  unsandboxAppTarget,
  grantDownloadsFolder,
  buildXcodeProject,
  buildIosApp,
  packageIpa,
  verifyBuiltBundleId,
  pluginkitStatus,
  unsignedExtensionsAllowed,
  defaultBundleId,
  deriveAppName,
} from "./build/packager.js";
import { xcodeMajorVersion, sourceIconFor, glyphStats, invertsInDark, writeAppearanceAwareIcon } from "./build/appicon.js";
import { writeICloudSyncEntitlements, kvstoreIdentifier, KVSTORE_ENTITLEMENT, grantNativeMessaging, rewriteStorageSyncAccess, usesStorageSync } from "./build/icloud-sync.js";
import { projectSources, setAsidePreviousProject, hadNativeHooks, finishProject, settlePreviousProject, cleanOutputDir, type PreviousProject } from "./build/developer-files.js";
import { archiveAndExport } from "./build/archive.js";
import { printIssues, countBlocking, writeReportFile } from "./analyze/report.js";
import { info, ok, warn, fail, moveBundle, run, stopChildren, checkpoint, FORWARDED_SIGNALS } from "./util.js";

export async function convert(opts: ConvertOptions): Promise<ConvertResult> {
  const result: ConvertResult = {
    success: false,
    extensionName: "Unknown",
    manifestVersion: 3,
    issues: [],
  };

  const scratch = mkdtempSync(join(tmpdir(), "viaduct-"));
  // Throwaway DerivedData from buildXcodeProject; removed once the built app is moved out.
  let derivedDir: string | undefined;
  // The project an earlier run left in the output dir, moved out of the packager's way.
  let previous: PreviousProject | null = null;
  const cleanup = () => {
    settlePreviousProject(previous, result.xcodeProject);
    if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true });
    if (derivedDir && existsSync(derivedDir)) rmSync(derivedDir, { recursive: true, force: true });
  };
  // Stop xcodebuild or devicectl before deleting DerivedData: a build still running
  // writes into the tree after it is removed and leaves a stray directory behind.
  const onSignal = (signal: NodeJS.Signals) => {
    void stopChildren(signal).then(() => {
      cleanup();
      process.exit(130);
    });
  };
  for (const s of FORWARDED_SIGNALS) process.on(s, onSignal);

  try {
    info(`Extracting ${basename(opts.input)} …`);
    const extPath = extractExtension(resolve(opts.input), scratch);
    await checkpoint();

    const manifest = loadManifest(extPath);
    result.extensionName = resolveI18nString(manifest.name, extPath, manifest.default_locale) ?? manifest.name ?? "Unknown";
    result.manifestVersion = manifest.manifest_version ?? 3;
    if (typeof manifest.version === "string") result.extensionVersion = manifest.version;
    ok(`Loaded "${result.extensionName}" (MV${result.manifestVersion})`);

    // Compute the real Chrome id NOW, before transformManifest strips the `key`.
    // Used to bake the original id into the OAuth bridge templates so pages that
    // check chrome.runtime.id keep working after conversion.
    const chromeId = deriveChromeId(manifest);

    const { issues: analyzedManifestIssues, permissionsToRemove, needsCdpShim } = analyzeManifest(manifest);
    // A background.scripts list runs without the shim, so it can't use the iCloud-backed
    // area. If it reads storage.sync, leave the whole extension on Safari's own: moving only
    // the pages would have the popup save settings the background never sees.
    const noShim = backgroundFilesWithoutShim(extPath, manifest);
    const syncStaysLocal = opts.icloudSync === true && usesStorageSync(extPath, noShim);
    const icloudSync = opts.icloudSync === true && !syncStaysLocal;
    // With --icloud-sync, storage.sync does sync, so the "maps to local" note is wrong.
    const manifestIssues = icloudSync
      ? analyzedManifestIssues.filter((i) => !(i.category === "storage" && i.message.startsWith("storage.sync does NOT sync")))
      : analyzedManifestIssues;
    const issues: Issue[] = [...manifestIssues, ...scanExtension(extPath, manifest, opts.platforms)];
    result.issues = issues;
    await checkpoint();

    // Safari gates every website match pattern behind a per-user grant defaulting
    // to "Ask": until the user allows website access, content scripts never inject
    // and cross-origin API fetches stay CORS-blocked — which reads as "the
    // extension doesn't work" (live report: TWP translate). Flag it so the CLI's
    // Done block spells out the grant step, not just "enable the extension".
    const isMatchPattern = (p: unknown): boolean =>
      typeof p === "string" && (p === "<all_urls>" || /^(\*|https?|wss?|ftp):\/\//.test(p));
    // The CDP executor injects into arbitrary tabs via chrome.scripting, so it needs
    // the same website-access grant even if the source manifest declared no host
    // patterns of its own (a debugger-only extension would otherwise miss this).
    result.needsWebsiteAccessGrant =
      needsCdpShim ||
      (manifest.permissions ?? []).some(isMatchPattern) ||
      (manifest.host_permissions ?? []).some(isMatchPattern) ||
      (manifest.content_scripts ?? []).some((cs) => (cs?.matches ?? []).length > 0);

    const blocking = countBlocking(issues, opts.strict);
    if (blocking > 0 && !opts.force) {
      printIssues(issues);
      const what = opts.strict ? "blocking issue(s) (--strict: warnings count)" : "blocking error(s)";
      fail(`${blocking} ${what}. Re-run with --force to convert anyway.`);
      return result;
    }

    const appName = deriveAppName(opts.appName ?? result.extensionName);
    const bundleId = opts.bundleId ?? (opts.smokeTest ? testBundleId(appName) : defaultBundleId(appName));
    result.resolvedBundleId = bundleId;

    const outputDir = resolve(opts.output !== undefined ? expandHome(opts.output) : `${appName}_Safari`);

    // Refuse overlapping input/output BEFORE anything destructive. Re-converting a
    // previous run's staged_extension with the same output dir would rmSync the
    // input (stageExtension recreates stageDir fresh; --clean wipes outputDir);
    // and `cd my-ext && viaduct .` puts stageDir inside the source, which cpSync
    // rejects with a raw ERR_FS_CP_EINVAL. Fail with an actionable message instead.
    // An output dir that doesn't exist yet has no real path of its own; resolve its
    // nearest existing ancestor instead, or an input reached through a symlinked
    // parent (/tmp is /private/tmp) never matches it and staging, which copies from
    // the input's real path, copies the extension into itself without end.
    const realOrSelf = (p: string) => {
      let head = resolve(p);
      let tail = "";
      for (;;) {
        try { return join(realpathSync(head), tail); } catch {}
        const up = dirname(head);
        if (up === head) return resolve(p);
        tail = join(basename(head), tail);
        head = up;
      }
    };
    const realExt = realOrSelf(extPath);
    const realOut = realOrSelf(outputDir);
    const isInside = (child: string, parent: string) => child === parent || child.startsWith(parent + sep);
    if (isInside(realExt, realOut)) {
      fail(`Input extension (${extPath}) lives inside the output directory (${outputDir}); converting would delete it. Pass -o <dir> outside the input.`);
      return result;
    }
    if (isInside(realOut, realExt)) {
      fail(`Output directory (${outputDir}) is inside the input extension; staging cannot copy a directory into itself. Pass -o <dir> outside the input.`);
      return result;
    }

    // Compared by inode: a case-insensitive volume has one folder for "App" and "app".
    const dirId = () => { const st = statSync(outputDir); return `${st.dev}:${st.ino}`; };
    const holder = existsSync(outputDir) ? opts.batchOutputs?.get(dirId()) : undefined;
    if (holder !== undefined) {
      fail(`${opts.input} would overwrite ${outputDir}, where this run already converted ${holder}. Convert it by itself with -o <dir>.`);
      return result;
    }

    if (opts.clean && existsSync(outputDir)) {
      const refusal = cleanOutputDir(outputDir, appName);
      if (refusal) {
        fail(refusal);
        return result;
      }
      ok(`Cleaned output dir → ${outputDir}`);
    }
    mkdirSync(outputDir, { recursive: true });
    opts.batchOutputs?.set(dirId(), opts.input);

    // Persistent staged dir (NOT in scratch) so dev-mode symlinks survive cleanup.
    const stageDir = join(outputDir, "staged_extension");
    info("Staging clean extension assets …");
    const droppedAssets = stageExtension(extPath, stageDir, collectReferencedPaths(manifest));
    for (const a of droppedAssets) {
      warn(`Referenced asset not staged (broken/external symlink or copy error): ${a}. It will 404 in Safari.`);
    }

    // Safari's chrome.scripting is an immutable host slot — the shim can't add the
    // ExecutionWorld/RegistrationWorld enums, so bundles reading
    // chrome.scripting.ExecutionWorld.ISOLATED hit `undefined.ISOLATED`. Inline those
    // reads to their literal string values in the staged source (the shim handles the
    // mutable-namespace cases; this covers the immutable ones).
    const inlined = inlineImmutableEnums(stageDir);
    if (inlined > 0) ok(`Inlined immutable scripting enums in ${inlined} script(s)`);

    // Safari's chrome.runtime.id is the bundle id, not the URL-host UUID, so bundles that
    // route extension-page ports via `new RegExp(runtime.id + "/src/popup.html").test(
    // sender.url)` never match → popup/side-panel ports go unrouted and their init RPCs
    // hang. runtime.id is a frozen exotic slot the shim can't rewrite, so strip the
    // `runtime.id +` prefix here, making the matcher host-agnostic + query-tolerant.
    const rerouted = rewriteRuntimeIdUrlMatchers(stageDir);
    if (rerouted > 0) ok(`Rewrote runtime.id-based port matchers in ${rerouted} script(s)`);

    // The origin-equality form of the same idiom: a bundle rebuilds its own origin as
    // `chrome-extension://${runtime.id}` and compares it to new URL(sender.url).origin
    // to decide whether a port is its own UI. Derive the origin from getURL instead —
    // MetaMask's background otherwise never sends BACKGROUND_INITIALIZED to its popup
    // and the UI dies on "Background initialization timeout".
    const reorigined = rewriteExtensionOriginFromRuntimeId(stageDir);
    if (reorigined > 0) ok(`Rewrote runtime.id-based extension-origin checks in ${reorigined} script(s)`);

    // Compiled bundles hardcode "chrome-extension:" when classifying their own pages
    // (sender.url prefix checks, internal-protocol tables). Safari pages are
    // safari-web-extension://, so those checks all fail and background dispatchers
    // refuse popup/options RPCs (Tampermonkey: blank action popup). Rewrite the
    // scheme literal in the staged sources — before writeShim/writePolyfill below,
    // whose templates carry chrome-extension:// on purpose.
    const reschemed = rewriteChromeSchemeLiterals(stageDir);
    if (reschemed > 0) ok(`Rewrote chrome-extension: scheme literals in ${reschemed} script(s)`);

    // Safari's runtime.connectNative/sendNativeMessage slots cannot be overridden
    // in JS and the global root must stay native for message dispatch, so the
    // shim's native-messaging bridge lives under runtime.__viaductConnectNative /
    // __viaductSendNativeMessage and the bundle's call sites are pointed at it.
    const renatived = opts.generateShim ? rewriteNativeMessagingCalls(stageDir, noShim) : 0;
    if (renatived > 0) ok(`Routed native-messaging calls through the shim bridge in ${renatived} script(s)`);

    // The scheme rewrite above skips `chrome-extension://${id}/…` (could be an OAuth
    // redirect_uri). But when that literal is the WHOLE URL of a self-page navigation
    // (tabs.create/window.open), it must become runtime.getURL — otherwise it opens a
    // dead chrome-extension://<bundle-id>/page.html tab in Safari (SF Inspector's
    // keyboard-command page opens).
    const selfPaged = rewriteSelfPageExtensionUrls(stageDir);
    if (selfPaged > 0) ok(`Rewrote self-page chrome-extension: URLs to runtime.getURL in ${selfPaged} script(s)`);

    // The scheme rewrite skips concrete-host URLs, which sweeps up
    // chrome-extension://__MSG_@@extension_id__/… — the placeholder form a bundle uses
    // to reach its own files from CSS. Safari fills in the UUID and keeps the scheme,
    // so the request is blocked as insecure content (Cloaked: every webfont in
    // content.css, on every page it injects into).
    const placeholderUrls = rewriteExtensionIdPlaceholderUrls(stageDir);
    if (placeholderUrls > 0) ok(`Rewrote @@extension_id placeholder URLs in ${placeholderUrls} file(s)`);

    // The worker→background-page conversion gives the background a `window`, so bundles
    // that identify the background by its ABSENCE decide they are a content script and
    // then quietly refuse every message addressed to the background (Cloaked: "Log in"
    // spun forever with nothing logged anywhere). Correct that identity in the
    // background's own sources.
    const bgIdentity = rewriteBackgroundContextChecks(stageDir, manifest);
    if (bgIdentity > 0) ok(`Corrected the background-context check in ${bgIdentity} script(s)`);

    // Safari extension pages are top-level, so location.ancestorOrigins is an empty (but
    // present) DOMStringList: ancestorOrigins?.[0] is undefined and the trailing string
    // method throws at module load, leaving a blank popup. Guard the [0] read so the call
    // sees "" (Salesforce Inspector Reloaded: blank action popup).
    const guardedAncestors = guardAncestorOriginsAccess(stageDir);
    if (guardedAncestors > 0) ok(`Guarded location.ancestorOrigins[0] reads in ${guardedAncestors} script(s)`);

    // We add browser_specific_settings.safari for strict_min_version, so a bundle that
    // reads its Firefox block through the container-only guard
    // (`bss && bss.gecko.update_url`) now finds the container and throws on the missing
    // `gecko`. At the top level of a background script that kills everything after it
    // (Bypass Paywalls Clean registered zero DNR rules). Optional-chain the block.
    const guardedGecko = guardGeckoSettingsAccess(stageDir);
    if (guardedGecko > 0) ok(`Guarded browser_specific_settings.gecko reads in ${guardedGecko} script(s)`);

    // Safari drops the last entry of each _locales/<locale>/messages.json, so whatever
    // string happens to be last in the file resolves to "" and the extension renders
    // its raw message key (Tampermonkey's dashboard showed a literal "v0version0" for
    // its version). Append a sacrificial message to take the hit.
    const guardedLocales = guardLocaleTailMessage(stageDir);
    if (guardedLocales > 0) ok(`Guarded the last message in ${guardedLocales} locale catalog(s) (Safari drops it)`);

    // Derived once and shared by the shim allowlist (below) and the Swift native
    // allowlist (later). transformManifest deep-clones its input, so the value is
    // identical at both points — no reason to recompute. Static header rules the
    // shim applies to the extension's own requests are read here, before applyDnr
    // drops them; a forbidden header among them only reaches the server through
    // the native proxy, so their hosts join both allowlists.
    const staticHeaders = opts.generateShim ? collectStaticHeaderRules(stageDir, manifest) : { rulesets: [], proxyHosts: [] };
    const proxyHosts = [...new Set([...deriveProxyHosts(manifest), ...staticHeaders.proxyHosts])];
    result.projectInputs = JSON.stringify([appName, proxyHosts]);

    let shimFile: string | undefined;
    let polyfillFile: string | undefined;
    // A --debug build also carries the RPC bridge (debug-rpc.js). Its token is
    // minted per conversion and written next to the report, so only a page
    // that reads it off this machine can drive the extension.
    const debugRpcToken = opts.generateShim && opts.debug ? randomBytes(16).toString("hex") : undefined;
    if (syncStaysLocal) {
      warn("--icloud-sync has no effect: storage.sync stays local, because this extension's background scripts (background.scripts) run without viaduct's shim.");
    }
    if (opts.generateShim) {
      if (icloudSync) {
        const resynced = rewriteStorageSyncAccess(stageDir);
        if (resynced > 0) ok(`Routed storage.sync through the iCloud-backed area in ${resynced} script(s)`);
      }
      polyfillFile = writePolyfill(stageDir);
      if (polyfillFile) ok("Bundled webextension-polyfill (browser.* promises on all browsers)");
      // The query the panel page gets when Safari opens it as a popover: the one the
      // extension itself uses for the page's standalone-window form, read off the
      // bundle, unless --panel-query says otherwise.
      const derivedPanelQuery = opts.panelQuery === undefined ? derivePanelWindowQuery(stageDir, manifest) : "";
      const panelQuery = opts.panelQuery ?? derivedPanelQuery;
      shimFile = writeShim(stageDir, {
        chromeOrigin: chromeId ? `chrome-extension://${chromeId}` : "",
        proxyHosts,
        cdp: needsCdpShim,
        scuttlesGlobals: scuttlesGlobals(stageDir),
        debug: opts.debug === true,
        debugRpcToken,
        panelQuery,
        openPanelKey: openPanelKey(stageDir),
        backgroundHandlesFetch: backgroundHandlesFetch(stageDir, manifest),
        staticHeaderRules: staticHeaders.rulesets,
        embeddedSites: embeddedSites(stageDir, manifest),
        icloudSync,
      });
      if (opts.panelQuery) ok(`Side-panel page opens with ?${opts.panelQuery.replace(/^\?/, "")} (--panel-query)`);
      else if (derivedPanelQuery) ok(`Side-panel page opens with ?${derivedPanelQuery}, the query the extension uses for the page's own window mode (Safari shows a side panel as a standalone popover)`);
      if (debugRpcToken) {
        writeFileSync(join(outputDir, DEBUG_RPC_TOKEN_FILENAME), debugRpcToken + "\n", "utf-8");
        ok(`Debug build: shim tracing on, persisted to storage.local __viaduct_debug_log__ (read with viaduct --logs); RPC bridge token in ${DEBUG_RPC_TOKEN_FILENAME} — don't ship this build`);
      }
      const n = injectShimIntoHtmlPages(stageDir, polyfillFile);
      if (n > 0) ok(`Shim${polyfillFile ? " + polyfill" : ""} injected into ${n} HTML page(s)`);
      if (needsCdpShim) ok("chrome.debugger detected \u2192 enabled CDP emulation shim (kept scripting + <all_urls>)");
    }
    // --page-script wins; otherwise a script filed under the extension's Chrome id in
    // the page-scripts directory applies, so the fix survives re-conversion and updates.
    const pageScript = opts.pageScript ?? findPageScript(chromeId);
    if (pageScript) {
      const n = injectPageScript(stageDir, pageScript);
      ok(`Page script ${basename(pageScript)} loaded in ${n} HTML page(s) (${opts.pageScript ? "--page-script" : `from ${pageScriptsDir()}`})`);
    }

    const transformed = transformManifest(manifest, permissionsToRemove, stageDir, {
      keepModuleBackground: opts.keepModuleBackground,
      shimFile,
      polyfillFile,
      minSafariVersion: opts.minSafariVersion,
      cdpShim: needsCdpShim,
    });

    // --test: mark the extension's own content scripts and make every page and the
    // background reachable, before viaduct adds content scripts of its own.
    if (opts.smokeTest && shimFile && debugRpcToken) {
      const w = wireSmokeTest(stageDir, transformed, { shimFile, polyfillFile, token: debugRpcToken });
      ok(`Test build: ${w.marked} content script(s) marked, a probe on every page${w.background === "added" ? ", a background added (the extension has none)" : ""}`);
    }

    // Safari evaluates a content-script group again into a blank frame the page writes into,
    // same window and all, which throws on any top-level const/let and loses the file there.
    // Demote those to var (TWP: twpI18n / startMark duplicate-variable crash).
    const idempotent = idempotentContentScriptGlobals(stageDir, transformed);
    if (idempotent > 0) ok(`Made top-level content-script globals re-injection-safe in ${idempotent} script(s)`);

    const dnrNotes = applyDnr(stageDir, transformed, opts.generateShim);
    for (const n of dnrNotes) warn(n);

    if (opts.oauthBridge !== false) {
      const bridgeNotes = applyOAuthBridge(stageDir, transformed, chromeId);
      for (const n of bridgeNotes) ok(n);
    }

    // Prefer the popover-free in-page hotkey. Only fall back to the synthetic popup (which
    // makes the toolbar button work but flashes Safari's popover on every click) when the
    // hotkey can't be wired.
    const hotkey = wireActionHotkey(stageDir, transformed);
    if (hotkey) {
      ok(`Action hotkey: ${hotkey} toggles the extension in-page. The toolbar button stays inert on purpose, to avoid Safari's popover.`);
    } else if (wireActionClickBridge(stageDir, transformed)) {
      ok("Action-click bridge: synthetic popup replays action.onClicked (Safari won't fire it on the toolbar button; shows a brief popover)");
    }
    // After the wiring above, which reads the declared commands to choose a shortcut.
    const emptyCommands = dropEmptyReservedCommands(transformed);
    if (emptyCommands.length) ok(`Dropped empty ${emptyCommands.join(", ")} command (Safari flags it; it synthesizes the same command)`);

    if (convertServiceWorkerToBackgroundPage(stageDir, transformed, polyfillFile, manifest.background?.type === "module")) {
      ok("Service worker → persistent background page (Safari reachability)");
    }

    if (needsCdpShim && wireCdpKeepalive(stageDir, transformed)) {
      ok("CDP keep-alive content script wired (holds Safari background loaded during debugger sessions)");
    }

    // Content scripts that inject a page-world <script src=getURL(X)> can be CSP-blocked
    // in Safari (Chrome exempts web-accessible-resource scripts from the page CSP). Give
    // each X a world:"MAIN" stand-in, which Safari runs CSP-exempt, for the pages that
    // refuse it (Jump Cutter's MediaSource-clone bridge on YouTube).
    const pageWorld = wirePageWorldMainInjection(stageDir, transformed);
    const mainWorld = pageWorld.map((w) => w.target);
    if (mainWorld.length > 0) {
      ok(`Page-world injection → world:"MAIN" content script (Safari 18.4+, CSP-exempt): ${mainWorld.join(", ")}`);
    }

    // chrome.userScripts has no way to reach the page on its own: Safari delivers no
    // navigation event to a converted background page, so the registry can't inject from
    // one. A declared content script does run, so give the registry one to serve.
    if (wireUserScriptsContentScript(stageDir, transformed, manifest)) {
      ok("chrome.userScripts → content-script injector wired (registry published to storage)");
    }

    const synthIcons = synthesizePlaceholderIcons(stageDir, transformed, appName);
    if (synthIcons.length > 0) ok(`Synthesized placeholder icons (${synthIcons.join("/")}px); the manifest had none`);

    const strippedMaps = stripDanglingSourcemaps(stageDir);
    if (strippedMaps > 0) ok(`Stripped dangling sourcemap refs from ${strippedMaps} script(s)`);

    // Safari evaluates a content-script group once per granted origin pattern on the
    // page's host. Every content script, ours included, so runs once per document.
    const guarded = guardContentScriptReruns(stageDir, transformed);
    if (guarded > 0) ok(`Guarded ${guarded} content script(s) against Safari's repeated injection`);

    // The world:"MAIN" entries wirePageWorldMainInjection added above need a Safari floor
    // that can run them: below 18.4 Safari ignores the entry silently. Only OUR
    // injections are considered — an entry the extension itself declared is the author's
    // compatibility claim (the analyzer warns and tells them to degrade), and the OAuth
    // page bridge recovers on its own by re-injecting from the isolated world. Last step
    // before the manifest is written.
    const raisedFrom = raiseMinVersionForMainWorld(transformed, pageWorld.map((w) => w.twin));
    if (raisedFrom) {
      const line = `Safari strict_min_version ${raisedFrom} → ${MAIN_WORLD_MIN_SAFARI_VERSION} (required by the world:"MAIN" content script(s) this conversion injected: ${mainWorld.join(", ")})`;
      if (opts.minSafariVersion) warn(line + `. This overrides --min-safari ${opts.minSafariVersion}`);
      else ok(line);
    }

    if (icloudSync && grantNativeMessaging(transformed)) {
      ok('Added the "nativeMessaging" permission: Safari only lets the background reach the native handler with it (--icloud-sync)');
    }

    writeManifest(stageDir, transformed);
    const popupFile = (transformed.action ?? transformed.browser_action)?.default_popup;
    if (popupFile && popupFile !== "__viaduct-action.html") {
      // A SIDE-PANEL page wired as the popup needs an explicit height or its
      // height:100% layout collapses in a popover (Claude's sidepanel.html). Gate
      // strictly on the side_panel manifest field OR a "side panel" filename —
      // NOT generic names like index.html (that would blow up normal popups like
      // Urban VPN's). Everything else gets the floor-only treatment.
      const panelPath = transformed.side_panel?.default_path;
      const stripFrag = (p?: string) => (typeof p === "string" ? p.split(/[#?]/)[0].replace(/^\//, "") : p);
      const base = stripFrag(popupFile) ?? "";
      const isSidePanel =
        (!!panelPath && stripFrag(panelPath) === base) ||
        /(^|\/)side[_-]?panel\.html$/i.test(base);
      // `base` is the fragment/query-stripped on-disk filename; popupFile may carry a
      // #/? that would make injectPopupSizing's readFileSync miss the real file.
      injectPopupSizing(stageDir, base, isSidePanel);
    }
    result.stagedPath = stageDir;
    ok(`Staged → ${stageDir}`);
    await checkpoint();

    const reportPath = writeReportFile(
      outputDir,
      {
        name: result.extensionName,
        version: transformed.version,
        manifestVersion: result.manifestVersion,
        platforms: opts.platforms,
        removedPermissions: permissionsToRemove,
        strict: opts.strict,
      },
      issues
    );
    ok(`Report → ${reportPath}`);

    if (opts.zip) {
      const zipPath = join(outputDir, `${appName}_SafariExtension.zip`);
      if (existsSync(zipPath)) rmSync(zipPath, { force: true });
      // ditto -c -k zips the staged dir's CONTENTS (--keepParent off) so the archive
      // unpacks straight to manifest.json — the shape Safari's temp-load expects.
      const z = run("ditto", ["-c", "-k", "--sequesterRsrc", stageDir, zipPath]);
      if (z.code === 0 && existsSync(zipPath)) {
        result.zipPath = zipPath;
        ok(`Zipped staged extension → ${zipPath}`);
      } else {
        warn(`Could not create the extension zip (${z.stderr.trim() || "ditto failed"}).`);
      }
    }

    if (opts.stageOnly) {
      result.success = true;
      printIssues(issues);
      return result;
    }

    if (opts.tempLoadOnly) {
      const notes = writeTempLoadInstructions(stageDir);
      ok(`Safari 18+ temp-load ready. See ${notes}`);
      result.success = true;
      printIssues(issues);
      return result;
    }

    const sources = projectSources(realOrSelf(opts.input), chromeId);
    previous = setAsidePreviousProject(outputDir, appName, sources);
    info("Running safari-web-extension-packager …");
    const xcodeproj = await runPackager({
      stagedDir: stageDir,
      outputDir,
      bundleId,
      appName,
      platforms: opts.platforms,
      copyResources: opts.copyResources,
    });
    if (!xcodeproj) {
      fail("Packager did not produce an Xcode project.");
      printIssues(issues);
      return result;
    }
    result.xcodeProject = xcodeproj;
    ok(`Xcode project → ${xcodeproj}`);

    info("Patching bundle identifiers …");
    patchProjectBundleIds(xcodeproj, bundleId);
    // Unique version per build so Safari reloads the extension's resources. Safari
    // caches the shim/background JS keyed on CFBundleShortVersionString (MARKETING_
    // VERSION), which the packager hardcodes to 1.0 → stale JS survives reinstalls.
    const buildStamp = Math.floor(Date.now() / 1000);
    if (opts.archive) {
      // A release carries the extension's own version (transformManifest already cut it
      // to Apple's three parts), which is what App Store Connect shows and orders
      // releases by. The build number defaults to the stamp: it only grows, and App
      // Store Connect refuses a build number it has already seen for the version.
      const short = transformed.version ?? "1.0";
      const build = opts.archive.buildNumber ?? String(buildStamp);
      setBuildVersion(xcodeproj, { short, build });
      ok(`Version ${short} (${build})`);
    } else {
      setBuildVersion(xcodeproj, { short: `1.0.${buildStamp % 10000000}`, build: String(buildStamp) });
    }

    // The packager bakes the icon onto a white plate, so the Dock icon stays white in
    // Dark Mode. Xcode 26+ compiles an Icon Composer bundle with per-appearance fills
    // (and renders the legacy fallback from it), so hand it the extension's own glyph.
    const iconSource = sourceIconFor(transformed, stageDir);
    if (iconSource && (xcodeMajorVersion() ?? 0) >= 26) {
      const invert = iconSource.toLowerCase().endsWith(".png") && invertsInDark(glyphStats(iconSource));
      const bundles = writeAppearanceAwareIcon(xcodeproj, iconSource, invert);
      if (bundles.length > 0) ok(`App icon follows the system appearance (AppIcon.icon${invert ? ", dark glyph repainted white in Dark Mode" : ""})`);
    }

    // Native handler in the (sandboxed) appex: an out-of-process HTTP proxy (send the
    // extension's backends the Chrome origin the shim can't set), for native
    // messaging a client that forwards to the broker in the container app, and for
    // chrome.downloads the writer that saves a real file into ~/Downloads.
    const usesNativeMessaging = needsNativeMessaging(manifest);
    const usesDownloads = needsDownloads(manifest);
    const nativeHooks = hadNativeHooks(previous);
    if (proxyHosts.length > 0 || usesNativeMessaging || usesDownloads || nativeHooks || icloudSync) {
      // Loopback broker coordinates, baked into BOTH the appex client and the app
      // broker. Derived deterministically from the bundle id (not random) so they
      // always agree even if a stale broker instance from a prior install lingers —
      // and stable across re-installs. Loopback-only + token gates casual local access.
      const coordHash = createHash("sha256").update(bundleId).digest();
      const brokerPort = usesNativeMessaging ? 49152 + (coordHash.readUInt16BE(0) % 16000) : 0;
      const brokerToken = usesNativeMessaging ? coordHash.subarray(0, 16).toString("hex") : "";
      writeNativeHandler(xcodeproj, {
        chromeOrigin: chromeId ? `chrome-extension://${chromeId}` : "",
        allowHosts: proxyHosts,
        nativeMessaging: usesNativeMessaging,
        downloads: usesDownloads,
        brokerPort,
        brokerToken,
        nativeHooks,
        icloudSync,
      });
      if (usesDownloads) grantDownloadsFolder(xcodeproj, bundleId);
      if (icloudSync) writeICloudSyncEntitlements(xcodeproj, bundleId);
      const roles = [
        proxyHosts.length > 0 ? `${proxyHosts.length} backend host(s)` : "",
        usesNativeMessaging ? "native-messaging broker client" : "",
        usesDownloads ? "downloads writer (appex granted ~/Downloads)" : "",
        "your hooks (ViaductNativeHooks.swift)",
        icloudSync ? `iCloud key-value store for storage.sync (${KVSTORE_ENTITLEMENT} = ${kvstoreIdentifier(bundleId)})` : "",
      ].filter(Boolean).join(" + ");
      ok(`Native handler wired: ${roles}`);
      if (usesNativeMessaging) {
        // The broker must exec the host + read Chrome's manifest dir — impossible in
        // the sandbox — so it lives in the container app, which we unsandbox (the
        // appex stays sandboxed so Safari still registers it).
        writeAppBroker(xcodeproj, { brokerPort, brokerToken });
        unsandboxAppTarget(xcodeproj, bundleId);
        ok(`Native-messaging broker installed in the app (loopback :${brokerPort}); app target unsandboxed (appex stays sandboxed).`);
        warn("Native messaging needs the companion app's native host installed. The extension starts its container app (which hosts the broker) when it needs it, and the app quits with Safari.");
      }
    }
    finishProject(previous, xcodeproj, sources);

    if (opts.openXcode) {
      const o = run("/usr/bin/open", ["-a", "Xcode", xcodeproj]);
      if (o.code === 0) ok("Opened the project in Xcode");
      else warn(`Could not open Xcode (${o.stderr.trim() || `exit ${o.code}`}).`);
    }

    if (!opts.build) {
      ok("Skipping build (--no-build). Open the project in Xcode to build.");
      result.success = true;
      printIssues(issues);
      return result;
    }

    // The check v2 lacked: confirm the COMPILED bundle ids match intent (before it moves).
    const bundleIdsMatch = (app: string): boolean => {
      const v = verifyBuiltBundleId(app, bundleId);
      if (!v.ok) {
        fail("Bundle identifier mismatch in the built app: Safari would register the wrong extension.");
        console.error(`    app  expected ${v.expectedAppId}  got ${v.appId ?? "(none)"}`);
        console.error(`    appex expected ${v.expectedExtId} got ${v.extId ?? "(none)"}`);
        console.error("    Aborting instead of shipping an app Safari would register wrongly.");
        printIssues(issues);
        return false;
      }
      ok(`Bundle ids verified: ${v.appId} / ${v.extId}`);
      return true;
    };

    if (opts.archive) {
      // A bundle id mismatch prints the issues itself.
      let idsMatch = true;
      const archives = await archiveAndExport({
        xcodeproj,
        appName,
        outputDir,
        platforms: opts.platforms,
        team: opts.team!,
        exportMethod: opts.archive.exportMethod,
        upload: opts.archive.upload,
        category: opts.archive.category,
        verify: (app) => (idsMatch = bundleIdsMatch(app)),
      });
      if (idsMatch) printIssues(issues);
      if (!archives) return result;
      result.archives = archives;
      result.success = true;
      return result;
    }

    if (opts.ios) {
      const { device, ipaPath, unsigned } = opts.ios;
      info(unsigned ? "Building (iOS device, unsigned) …" : `Building (iOS device, signed: team ${opts.team}) …`);
      const build = await buildIosApp(xcodeproj, appName, { team: opts.team, deviceUdid: device?.udid, unsigned });
      if (!build || "failure" in build) {
        if (build) result.iosFailure = { stage: "build", text: build.failure };
        fail("Build failed. See output above.");
        printIssues(issues);
        return result;
      }
      derivedDir = build.derivedDir;
      ok(`Built${unsigned ? " (unsigned)" : " & signed"} → ${build.builtApp}`);
      if (!bundleIdsMatch(build.builtApp)) return result;
      if (ipaPath) {
        if (!packageIpa(build.builtApp, ipaPath)) {
          fail(`Could not write ${ipaPath}.`);
          printIssues(issues);
          return result;
        }
        result.ipaPath = ipaPath;
        ok(`IPA → ${ipaPath}`);
      } else {
        // Keep the app next to the project, so the device install below and any later
        // reinstall read it from a path that outlives this run.
        const stableApp = join(outputDir, basename(build.builtApp));
        if (moveBundle(build.builtApp, stableApp)) {
          result.appPath = stableApp;
          ok(`Built app → ${stableApp}`);
        } else {
          derivedDir = undefined;
          result.appPath = build.builtApp;
          warn(`Could not relocate the built app; it remains at ${build.builtApp}.`);
        }
        if (opts.install && device) {
          info(`Installing on "${device.name}" …`);
          const inst = await installOnDevice(result.appPath, device.udid);
          if (inst.ok) {
            result.installedOnDevice = device;
            ok(`Installed on "${device.name}" (${device.udid})`);
          } else {
            result.installFailed = true;
            result.iosFailure = { stage: "install", text: inst.error };
            fail(`Could not install on "${device.name}": ${inst.error}`);
          }
        }
      }
      result.success = true;
      printIssues(issues);
      return result;
    }

    info(opts.team ? `Building (signed: team ${opts.team}) …` : "Building (ad-hoc signed) …");
    const build = await buildXcodeProject(xcodeproj, appName, opts.platforms, opts.team, {
      // An ad-hoc rebuild can't carry the iCloud entitlement, so --icloud-sync fails
      // like a named team instead of quietly shipping an app that can't sync.
      teamAutoDetected: opts.teamAutoDetected && !icloudSync,
    });
    if (!build) {
      fail("Build failed. See output above.");
      printIssues(issues);
      return result;
    }
    const builtApp = build.builtApp;
    derivedDir = build.derivedDir;
    ok(`Built & signed → ${builtApp}`);
    // Everything downstream keys off how the app is ACTUALLY signed, not what was
    // asked for: a team-signed build that fell back to ad-hoc still needs Safari's
    // unsigned toggle and must not be installed as if it were team-signed.
    const team = build.adHocFallback ? undefined : opts.team;
    if (build.adHocFallback) result.signedAdHoc = true;

    if (!bundleIdsMatch(builtApp)) return result;

    const pk = pluginkitStatus();
    if (pk) info(`pluginkit:\n${pk}`);

    // The unsigned toggle only matters for ad-hoc builds; a team-signed app ignores it.
    if (!team) {
      const allowed = unsignedExtensionsAllowed();
      if (allowed === false) {
        warn('Safari "Allow Unsigned Extensions" is OFF. Enable it in the Develop menu, or the extension will not load.');
      } else if (allowed === null) {
        warn('Could not read Safari "Allow Unsigned Extensions"; enable it manually for ad-hoc builds.');
      }
    }

    if (opts.install) {
      // Move the Release product straight into ~/Applications — no intermediate copy.
      const inst = installToSafari({
        builtAppPath: builtApp,
        appName,
        bundleId,
        installDir: opts.installDir,
        safariRestart: opts.safariRestart,
        backgroundLaunch: !!opts.backgroundLaunch,
        signed: !!team,
      });
      if (inst.installedAppPath) {
        result.appPath = inst.installedAppPath;
        result.installedAppPath = inst.installedAppPath;
        ok(`Installed → ${inst.installedAppPath}`);
      } else {
        // The user asked for --install and it didn't happen. The build is fine, so we
        // still surface the app path, but flag the run as install-failed so the CLI
        // exits non-zero rather than printing "Done" and exiting 0.
        result.installFailed = true;
        const stableApp = join(outputDir, basename(builtApp));
        if (moveBundle(builtApp, stableApp)) {
          result.appPath = stableApp;
        } else {
          // Relocation failed: the only copy is still inside derivedDir, which the
          // finally-cleanup would delete. Keep it by sparing derivedDir, and point
          // the user at the path that will actually survive.
          derivedDir = undefined;
          result.appPath = builtApp;
        }
        warn(`Install did not complete; the built app is at ${result.appPath}.`);
      }
    } else {
      // No install: relocate the signed product out of the throwaway build dir to a
      // stable path in the output dir. A move, not a copy.
      const stableApp = join(outputDir, basename(builtApp));
      if (moveBundle(builtApp, stableApp)) {
        result.appPath = stableApp;
        ok(`Built app → ${stableApp}`);
      } else {
        // Spare derivedDir from cleanup so the only built copy isn't deleted.
        derivedDir = undefined;
        result.appPath = builtApp;
        warn(`Could not relocate the built app; it remains at ${builtApp}.`);
      }
    }

    result.success = true;
    printIssues(issues);
    return result;
  } finally {
    for (const s of FORWARDED_SIGNALS) process.off(s, onSignal);
    cleanup();
  }
}
