// viaduct --test: load the converted extension in a hidden Safari Technology Preview,
// open a few pages and report what actually ran there.
//
// Everything rides on the --debug build: the ring buffer (debug-ring.js) records
// uncaught errors, unhandled rejections and console.error from every extension
// context, and the RPC bridge (debug-rpc.js) lets a web page reach the background
// through a content script. The test build adds three things on top, all in the
// output's own staged copy:
//   - a marker script at the end of each content_scripts entry, so a page can say
//     which entries ran in it;
//   - a probe entry on <all_urls> carrying the shim, so every page has an RPC
//     endpoint even when none of the extension's own entries match it;
//   - a background when the extension has none, or a standalone ring + RPC agent in
//     front of a background.scripts list (those never get the shim, see
//     transformManifest), so the background is always reachable;
// plus a file marker before each of the extension's isolated-world files (Safari
// hides a content script's uncaught error behind "Script error.") and the storage
// permission the ring buffer needs.
//
// The harness is a page served on 127.0.0.1 that long-polls this process for RPC
// requests, posts them into its content script and sends the replies back. STP is
// launched with `open -g -j`, the background opens and inspects the test tabs, and
// nothing on screen changes; the only Apple event is the final quit.

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Manifest } from "../types.js";
import { RUNTIME_DIR } from "../paths.js";
import { DEBUG_RING_FILENAME, DEBUG_RPC_FILENAME } from "../runtime/shim.js";
import { RERUN_GUARD_KEY } from "../input/stage.js";
import { DEBUG_LOG_KEY, SAFARI_TP_EXTENSION_STORAGE_DIR, readDebugLog, type DebugLogEntry } from "../runtime/debug-logs.js";
import { LSREGISTER } from "./installer.js";
import { extensionBundlePath } from "./verify.js";
import { defaultBundleId } from "./packager.js";
import { run, info, ok, warn, fail, color } from "../util.js";

export const DEFAULT_TEST_URL = "https://example.com/";
export const STP_BUNDLE_ID = "com.apple.SafariTechnologyPreview";
const STP_APP = "Safari Technology Preview.app";
const STP_PROCESS = "Safari Technology Preview";
/** STP's own record of each extension's on/off state and grants. */
export const STP_EXTENSIONS_PLIST = join(
  homedir(),
  "Library", "Containers", STP_BUNDLE_ID, "Data", "Library", "SafariTechnologyPreview", "WebExtensions", "Extensions.plist",
);

/** Marker script appended to content_scripts[i]: `__viaduct-smoke-<i>.js`. In an
 *  isolated-world entry each of the extension's files is also preceded by
 *  `__viaduct-smoke-<i>-<k>.js`, which names the file about to run. */
const MARK_PREFIX = "__viaduct-smoke-";
const MARK_RE = /^__viaduct-smoke-(\d+)\.js$/;
export const SMOKE_PROBE_FILENAME = "__viaduct-smoke-probe.js";
/** Ring + RPC agent put in front of a background.scripts list. */
export const SMOKE_AGENT_FILENAME = "__viaduct-smoke-agent.js";
/** Background the test build adds when the extension declares none. */
export const SMOKE_ADDED_BACKGROUND_FILENAME = "__viaduct-smoke-background.js";
/** Isolated-world global the markers push their entry index into. */
const RAN_GLOBAL = "__viaductSmokeRan";
/** Isolated-world globals: the extension file running now, and the files that threw. */
const FILE_GLOBAL = "__viaductSmokeFile";
const THREW_GLOBAL = "__viaductSmokeThrew";
/** The ring buffer's in-memory copy of its last entries in each context (debug-ring.js). */
const RECENT_GLOBAL = "__viaductDebugRecent";
/** MAIN-world markers can't reach the isolated world's globals; the DOM is shared. */
const RAN_ATTR = "data-viaduct-smoke";
const PROBE_ID = "probe";

/** The rerun guard (guardContentScriptReruns) throws this on purpose; not a failure. */
const RERUN_GUARD_TEXT = "Safari evaluated this content script again in the same document";

/**
 * Bundle id a --test build gets when none is given: the default one moved under
 * com.viaduct.test., so the debug build never shares Safari storage, enable state or
 * an install path with a real conversion of the same extension.
 */
export function testBundleId(appName: string): string {
  return defaultBundleId(appName).replace(/^com\.viaduct\./, "com.viaduct.test.");
}

function markerSource(mark: string, world: string | undefined): string {
  const id = JSON.stringify(mark);
  const what = mark === PROBE_ID ? "the test probe" : `content_scripts[${mark}]`;
  if (world === "MAIN") {
    // The page world shares only the DOM with the isolated world that reads it back.
    // <html> can be missing at document_start; record on the first readystatechange.
    return (
      `// viaduct --test: records that ${what} ran in this document.\n` +
      `(function(){try{var k=${JSON.stringify(RAN_ATTR)},id=${id};function mark(){try{var e=document.documentElement;if(!e)return false;` +
      `var v=(e.getAttribute(k)||"").split(" ").filter(Boolean);if(v.indexOf(id)<0){v.push(id);e.setAttribute(k,v.join(" "));}}catch(x){}return true;}` +
      `if(!mark())document.addEventListener("readystatechange",mark,{once:true});}catch(e){}})();\n`
    );
  }
  return (
    `// viaduct --test: records that ${what} ran in this document.\n` +
    `(function(){try{var g=globalThis,a=g.${RAN_GLOBAL}||(g.${RAN_GLOBAL}=[]);if(a.indexOf(${id})<0)a.push(${id});g.${FILE_GLOBAL}=null;}catch(e){}})();\n`
  );
}

/**
 * Runs right before one of the extension's content-script files. Safari reports an
 * uncaught error from a content script to the isolated world only as "Script error.",
 * with no message or source, so this names the file that is about to run; an error
 * event while it is set belongs to that file. A repeat evaluation the rerun guard
 * (guardContentScriptReruns) is about to stop leaves it unset, so the guard's own
 * throw isn't blamed on the file. Mentioning the guard key also keeps the guard off
 * this script.
 */
function fileMarkerSource(label: string, file: string): string {
  const rel = JSON.stringify(file.replace(/^\.?\//, "").replace(/\\/g, "/"));
  return (
    `// viaduct --test: names the content-script file about to run (${file}).\n` +
    `(function(){try{var g=globalThis;if(!g.__viaductSmokeOnError){g.__viaductSmokeOnError=1;g.addEventListener("error",function(){try{` +
    `var f=g.${FILE_GLOBAL};if(f){var a=g.${THREW_GLOBAL}||(g.${THREW_GLOBAL}=[]);if(a.indexOf(f)<0)a.push(f);}}catch(x){}});}` +
    `var r=document.${RERUN_GUARD_KEY};g.${FILE_GLOBAL}=(r&&r[${rel}])?null:${JSON.stringify(label)};}catch(e){}})();\n`
  );
}

/**
 * The --debug ring buffer and RPC bridge as one standalone script, for a background
 * that never loads the shim (a background.scripts list). Same sources the shim
 * splices in, wrapped with the three names debug-rpc.js borrows from the shim.
 */
export function backgroundAgentSource(token: string): string {
  const ring = readFileSync(join(RUNTIME_DIR, DEBUG_RING_FILENAME), "utf-8");
  const rpc = readFileSync(join(RUNTIME_DIR, DEBUG_RPC_FILENAME), "utf-8")
    .split("__C2S_DEBUG_RPC_TOKEN_JSON__").join(JSON.stringify(token));
  return (
    "// viaduct --test: debug ring buffer + RPC bridge for a background without the shim.\n" +
    ring +
    "\n(function () {\n" +
    '  "use strict";\n' +
    '  var api = typeof browser !== "undefined" ? browser : (typeof chrome !== "undefined" ? chrome : null);\n' +
    "  if (!api) return;\n" +
    '  function dbg() { try { if (typeof __C2S_DEBUG_WRITE__ === "function") __C2S_DEBUG_WRITE__(arguments); } catch (e) {} }\n' +
    "  function internalListener(fn) { try { fn.__c2sInternal = true; } catch (e) {} return fn; }\n" +
    "  try {\n" +
    rpc +
    "\n  } catch (e) {}\n" +
    "})();\n"
  );
}

export interface SmokeWiring {
  /** content_scripts entries that got a marker. */
  marked: number;
  /** How the background was made reachable. */
  background: "shim" | "agent" | "added";
}

/**
 * Prepare a staged extension for --test. Runs right after transformManifest, before
 * viaduct wires its own content scripts, so only the extension's entries get markers.
 * Mutates `manifest`.
 */
export function wireSmokeTest(
  stageDir: string,
  manifest: Manifest,
  opts: { shimFile: string; polyfillFile?: string; token: string },
): SmokeWiring {
  const entries = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];
  let marked = 0;
  const viaducts = new Set([opts.shimFile, opts.polyfillFile]);
  entries.forEach((cs, i) => {
    if (!Array.isArray(cs.js) || cs.js.length === 0) return;
    if (cs.world !== "MAIN") {
      // The page world has no ring buffer to report to; name files in the isolated one.
      cs.js = cs.js.flatMap((f, k) => {
        if (viaducts.has(f)) return [f];
        const pre = `${MARK_PREFIX}${i}-${k}.js`;
        writeFileSync(join(stageDir, pre), fileMarkerSource(`${i}:${f}`, f), "utf-8");
        return [pre, f];
      });
    }
    const file = `${MARK_PREFIX}${i}.js`;
    writeFileSync(join(stageDir, file), markerSource(String(i), cs.world), "utf-8");
    cs.js.push(file);
    marked++;
  });
  // Its entry carries the shim, and with it an RPC endpoint, onto every page.
  writeFileSync(join(stageDir, SMOKE_PROBE_FILENAME), markerSource(PROBE_ID, undefined), "utf-8");
  entries.push({
    matches: ["<all_urls>"],
    js: [...(opts.polyfillFile ? [opts.polyfillFile] : []), opts.shimFile, SMOKE_PROBE_FILENAME],
    run_at: "document_start",
    all_frames: false,
  });
  manifest.content_scripts = entries;

  // The ring buffer persists through storage.local, which Safari refuses without the
  // permission: an extension that never asked for it would report no errors at all.
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  if (!permissions.includes("storage")) permissions.push("storage");
  manifest.permissions = permissions;

  const bg = manifest.background;
  let background: SmokeWiring["background"] = "shim";
  if (!bg || (!bg.service_worker && !bg.page && !(Array.isArray(bg.scripts) && bg.scripts.length))) {
    // The test drives the pages from a background; give one to an extension that has
    // none. An MV3 worker goes through the usual worker → page conversion (shim and
    // all); MV2 gets the standalone agent.
    background = "added";
    if ((manifest.manifest_version ?? 3) >= 3) {
      writeFileSync(join(stageDir, SMOKE_ADDED_BACKGROUND_FILENAME), "// viaduct --test: background added to reach the extension.\n", "utf-8");
      manifest.background = { service_worker: SMOKE_ADDED_BACKGROUND_FILENAME };
    } else {
      writeFileSync(join(stageDir, SMOKE_ADDED_BACKGROUND_FILENAME), backgroundAgentSource(opts.token), "utf-8");
      manifest.background = { scripts: [SMOKE_ADDED_BACKGROUND_FILENAME], persistent: false };
    }
  } else if (!bg.service_worker && !bg.page && Array.isArray(bg.scripts)) {
    background = "agent";
    writeFileSync(join(stageDir, SMOKE_AGENT_FILENAME), backgroundAgentSource(opts.token), "utf-8");
    bg.scripts.unshift(SMOKE_AGENT_FILENAME);
  }
  return { marked, background };
}

// ── What the extension declared ──────────────────────────────────────────────

export interface SmokeEntry {
  /** Index in the converted manifest's content_scripts. */
  index: number;
  /** The extension's own files (viaduct's polyfill, shim and marker left out). */
  js: string[];
  world: "MAIN" | "ISOLATED";
  matches: string[];
  excludeMatches: string[];
  includeGlobs: string[];
  excludeGlobs: string[];
}

/** The marked content_scripts entries of a converted --test manifest. */
export function smokeEntries(manifest: Manifest): SmokeEntry[] {
  const out: SmokeEntry[] = [];
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  (manifest.content_scripts ?? []).forEach((cs, index) => {
    const js = list(cs.js);
    const mark = js.find((f) => MARK_RE.test(f));
    if (!mark) return;
    const raw = cs as Record<string, unknown>;
    out.push({
      index: Number(MARK_RE.exec(mark)![1]),
      js: js.filter((f) => !f.startsWith(MARK_PREFIX) && !/(^|\/)(safari-compat-shim|browser-polyfill\.min|viaduct-browser-polyfill\.min)\.js$/.test(f)),
      world: cs.world === "MAIN" ? "MAIN" : "ISOLATED",
      matches: list(cs.matches),
      excludeMatches: list(raw.exclude_matches),
      includeGlobs: list(raw.include_globs),
      excludeGlobs: list(raw.exclude_globs),
    });
  });
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Chrome match pattern against a URL (http/https/ws/wss/ftp/file). */
export function matchesPattern(pattern: string, url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const scheme = u.protocol.slice(0, -1);
  if (pattern === "<all_urls>") return ["http", "https", "ws", "wss", "ftp", "file"].includes(scheme);
  const m = /^(\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)$/i.exec(pattern);
  if (!m) return false;
  const [, ps, ph, pp] = m;
  if (ps === "*" ? !["http", "https", "ws", "wss"].includes(scheme) : ps.toLowerCase() !== scheme) return false;
  if (scheme !== "file") {
    const [host, port] = ph.toLowerCase().split(":");
    const uh = u.hostname.toLowerCase();
    if (host !== "*") {
      if (host.startsWith("*.")) {
        const base = host.slice(2);
        if (uh !== base && !uh.endsWith("." + base)) return false;
      } else if (uh !== host) return false;
    }
    if (port !== undefined && port !== "*" && port !== (u.port || (scheme === "https" || scheme === "wss" ? "443" : "80"))) return false;
  }
  const path = new RegExp("^" + pp.split("*").map(escapeRe).join(".*") + "$");
  return path.test(u.pathname + u.search);
}

/** content_scripts include_globs/exclude_globs: `*` any run, `?` one character. */
export function matchesGlob(glob: string, url: string): boolean {
  const re = glob.split("").map((c) => (c === "*" ? ".*" : c === "?" ? "." : escapeRe(c))).join("");
  return new RegExp("^" + re + "$").test(url);
}

/** Whether Safari should inject this entry into a top-level document at `url`. */
export function entryApplies(entry: SmokeEntry, url: string): boolean {
  if (!entry.matches.some((p) => matchesPattern(p, url))) return false;
  if (entry.excludeMatches.some((p) => matchesPattern(p, url))) return false;
  if (entry.includeGlobs.length && !entry.includeGlobs.some((g) => matchesGlob(g, url))) return false;
  if (entry.excludeGlobs.some((g) => matchesGlob(g, url))) return false;
  return true;
}

// ── Judging what was observed ────────────────────────────────────────────────

export interface PageObservation {
  url: string;
  /** Where the tab ended up (redirects); expectations are judged against this. */
  finalUrl?: string;
  loaded: boolean;
  /** The probe answered from the page, so content scripts can run there at all. */
  injectable: boolean;
  /** Marker ids seen in the top frame: entry indexes as strings, plus "probe". */
  ran: string[];
  /** Files that threw while running in the top frame, as "<entry index>:<file>". */
  threw: string[];
  error?: string;
}

export interface SmokeObservation {
  /** The extension declares a background (the test build may have added one). */
  backgroundDeclared: boolean;
  backgroundStarted: boolean;
  pages: PageObservation[];
  /** Ring-buffer entries written since the test began. */
  log: DebugLogEntry[];
  /** The harness never reached the extension; nothing else was observed. */
  setupError?: string;
}

export interface SmokeError {
  ctx: string;
  kind: "uncaught" | "unhandledrejection";
  message: string;
  count: number;
}

export interface SmokeReport {
  ok: boolean;
  failures: string[];
  background: { declared: boolean; started: boolean };
  pages: Array<{
    url: string;
    finalUrl: string | null;
    loaded: boolean;
    injectable: boolean;
    error: string | null;
    contentScripts: Array<{ index: number; js: string[]; world: "MAIN" | "ISOLATED"; expected: boolean; injected: boolean; threw: string[] }>;
  }>;
  errors: SmokeError[];
  consoleErrors: Array<{ ctx: string; message: string; count: number }>;
  /** Uncaught errors the content world heard that can't be tied to the extension:
   *  the page's own scripts, and Safari's message-less "Script error." (which a file
   *  that threw shows up as; those are caught per file in contentScripts[].threw). */
  unattributedErrors: Array<{ message: string; count: number }>;
}

const EXTENSION_URL_RE = /^(safari-web-extension|chrome-extension|moz-extension):\/\//;

interface Classified {
  errors: SmokeError[];
  consoleErrors: SmokeReport["consoleErrors"];
  unattributedErrors: SmokeReport["unattributedErrors"];
}

/** Sort ring-buffer entries into extension errors, console errors and page noise. */
export function classifyLog(log: DebugLogEntry[]): Classified {
  const out: Classified = { errors: [], consoleErrors: [], unattributedErrors: [] };
  const bump = <T extends { count: number }>(list: T[], same: (x: T) => boolean, make: () => T) => {
    const hit = list.find(same);
    if (hit) hit.count++;
    else list.push(make());
  };
  for (const e of log) {
    const msg = typeof e.msg === "string" ? e.msg : String(e.msg);
    const ctx = String(e.ctx);
    let m: RegExpExecArray | null;
    if ((m = /^\[uncaught\] ([\s\S]*)$/.exec(msg))) {
      const text = m[1];
      if (text.includes(RERUN_GUARD_TEXT)) continue;
      // A content script's window also hears the page's own uncaught errors, which
      // carry the page's script URL. Its own arrive as a bare "Script error.".
      const at = / @(\S+):\d+:\d+$/.exec(text);
      if (ctx === "content" && (!at || !EXTENSION_URL_RE.test(at[1]))) {
        bump(out.unattributedErrors, (x) => x.message === text, () => ({ message: text, count: 1 }));
        continue;
      }
      bump(out.errors, (x) => x.ctx === ctx && x.kind === "uncaught" && x.message === text, () => ({ ctx, kind: "uncaught", message: text, count: 1 }));
    } else if ((m = /^\[unhandled rejection\] ([\s\S]*)$/.exec(msg))) {
      const text = m[1];
      bump(out.errors, (x) => x.ctx === ctx && x.kind === "unhandledrejection" && x.message === text, () => ({ ctx, kind: "unhandledrejection", message: text, count: 1 }));
    } else if ((m = /^\[console\.error\] ?([\s\S]*)$/.exec(msg))) {
      const text = m[1];
      bump(out.consoleErrors, (x) => x.ctx === ctx && x.message === text, () => ({ ctx, message: text, count: 1 }));
    }
  }
  return out;
}

/**
 * Turn what the harness saw into a verdict. Fails on: the extension never reaching
 * the test page, a background that didn't start, a page that didn't load or can't
 * take content scripts, an entry that should have injected and didn't, and any
 * uncaught error or unhandled rejection from an extension context. console.error
 * calls are reported but don't fail the run: extensions log expected conditions
 * (offline, signed out) that way.
 */
export function evaluateSmoke(entries: SmokeEntry[], obs: SmokeObservation): SmokeReport {
  const { errors, consoleErrors, unattributedErrors } = classifyLog(obs.log);
  const failures: string[] = [];
  if (obs.setupError) failures.push(obs.setupError);
  else if (!obs.backgroundStarted) failures.push("The background did not start.");

  const pages = obs.pages.map((p) => {
    const judged = p.finalUrl ?? p.url;
    const contentScripts = entries.map((e) => ({
      index: e.index,
      js: e.js,
      world: e.world,
      expected: entryApplies(e, judged),
      injected: p.ran.includes(String(e.index)),
      threw: p.threw.filter((t) => t.startsWith(`${e.index}:`)).map((t) => t.slice(t.indexOf(":") + 1)),
    }));
    if (!p.loaded) {
      failures.push(`${p.url} did not load${p.error ? `: ${p.error}` : "."}`);
    } else if (!p.injectable) {
      failures.push(`${p.url}: content scripts can't run on this page (the test probe didn't inject either).`);
    } else {
      for (const c of contentScripts) {
        if (c.expected && !c.injected) failures.push(`${p.url}: content script #${c.index} (${c.js.join(", ")}) did not inject.`);
        for (const f of c.threw) failures.push(`${p.url}: ${f} (content script #${c.index}) threw an uncaught error.`);
      }
    }
    return { url: p.url, finalUrl: p.finalUrl ?? null, loaded: p.loaded, injectable: p.injectable, error: p.error ?? null, contentScripts };
  });

  for (const e of errors) {
    const what = e.kind === "uncaught" ? "Uncaught error" : "Unhandled rejection";
    failures.push(`${what} in ${e.ctx}: ${e.message}${e.count > 1 ? ` (×${e.count})` : ""}`);
  }

  return {
    ok: failures.length === 0,
    failures,
    background: { declared: obs.backgroundDeclared, started: obs.backgroundStarted },
    pages,
    errors,
    consoleErrors,
    unattributedErrors,
  };
}

/** Print a report as ✓ / ✗ / ! lines on stderr, like the rest of a run. */
export function printSmokeReport(report: SmokeReport, browser: string): void {
  const setup = report.pages.length === 0 && report.failures.length > 0 && !report.background.started;
  if (!setup) {
    if (report.background.started) ok(report.background.declared ? "Background started" : "Background started (the test build added one; the extension declares none)");
    else fail("Background did not start");
  }
  for (const p of report.pages) {
    const where = p.finalUrl && p.finalUrl !== p.url ? `${p.url} → ${p.finalUrl}` : p.url;
    if (!p.loaded) { fail(`${where}: did not load${p.error ? ` (${p.error})` : ""}`); continue; }
    if (!p.injectable) { fail(`${where}: content scripts can't run on this page`); continue; }
    const ran = p.contentScripts.filter((c) => c.injected);
    const missing = p.contentScripts.filter((c) => c.expected && !c.injected);
    const label = (c: (typeof p.contentScripts)[number]) => `#${c.index} ${c.js.join(", ")}${c.world === "MAIN" ? " (MAIN)" : ""}`;
    if (p.contentScripts.length === 0) ok(`${where}: loaded (the extension declares no content scripts)`);
    else if (ran.length === 0 && missing.length === 0) ok(`${where}: loaded, no content script matches it`);
    else if (ran.length) ok(`${where}: injected ${ran.map(label).join("; ")}`);
    for (const c of missing) fail(`${where}: content script ${label(c)} did not inject`);
    for (const c of p.contentScripts) {
      for (const f of c.threw) fail(`${where}: ${f} (content script #${c.index}) threw an uncaught error; Safari hides the message from content scripts, run it with the page's Web Inspector open to see it`);
    }
  }
  for (const e of report.errors) {
    const what = e.kind === "uncaught" ? "Uncaught error" : "Unhandled rejection";
    fail(`${what} in ${e.ctx}: ${e.message}${e.count > 1 ? ` (×${e.count})` : ""}`);
  }
  if (report.consoleErrors.length) {
    const n = report.consoleErrors.reduce((s, e) => s + e.count, 0);
    warn(`${n} console.error call(s) from the extension (reported, not failing the test):`);
    for (const e of report.consoleErrors) console.error(`    [${e.ctx}] ${e.message}${e.count > 1 ? ` (×${e.count})` : ""}`);
  }
  if (report.unattributedErrors.length) {
    const n = report.unattributedErrors.reduce((s, e) => s + e.count, 0);
    info(`${n} uncaught error(s) with no source the extension can be blamed for (the pages' own scripts, or Safari's message-less "Script error."); not counted.`);
  }
  // A setup failure has no per-part lines above; print its reason.
  if (setup) for (const f of report.failures) fail(f);
  if (report.ok) ok(color("bold", `Test passed in ${browser}`));
  else fail(color("bold", `Test failed in ${browser}: ${report.failures.length} problem(s)`));
}

// ── Safari Technology Preview ────────────────────────────────────────────────

/** Where Safari Technology Preview is installed, or null. */
export function findTechnologyPreview(): string | null {
  for (const dir of ["/Applications", join(homedir(), "Applications")]) {
    const p = join(dir, STP_APP);
    if (existsSync(p)) return p;
  }
  const found = run("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == "${STP_BUNDLE_ID}"`]).stdout.split("\n").find((l) => l.endsWith(".app"));
  return found ?? null;
}

function stpVersion(app: string): string {
  const plist = join(app, "Contents", "Info.plist");
  const short = run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist]).stdout.trim();
  const build = run("/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", "-o", "-", plist]).stdout.trim();
  return `Safari Technology Preview${short ? ` ${short}` : ""}${build ? ` (${build})` : ""}`;
}

function stpPids(): number[] {
  return run("/usr/bin/pgrep", ["-x", STP_PROCESS]).stdout.split("\n").map(Number).filter((n) => n > 0);
}

export const STP_RUNNING_MESSAGE =
  "Safari Technology Preview is running. Quit it and run again: --test enables its build in STP's settings, which only takes while STP is closed, and it won't quit a browser it didn't start.";

export function technologyPreviewRunning(): boolean {
  return stpPids().length > 0;
}

/** Synchronous sleep, for cleanup that may run inside an 'exit' handler. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// STP's Extensions.plist is a binary plist with dates; edit it through Foundation.
// "enable" turns the extension on with every manifest permission and all websites
// granted (what the user would click through in Settings); "remove" drops the entry.
const PLIST_JXA = `function run(argv) {
  ObjC.import("Foundation");
  var path = argv[0], key = argv[1], mode = argv[2];
  var dict = $.NSMutableDictionary.dictionaryWithContentsOfFile(path);
  if (dict.isNil()) dict = $.NSMutableDictionary.dictionary;
  if (mode === "remove") {
    if (dict.objectForKey(key).isNil()) return "absent";
    dict.removeObjectForKey(key);
  } else {
    var perms = JSON.parse(argv[3] || "[]");
    var forever = $.NSDate.distantFuture;
    var prev = dict.objectForKey(key);
    var e = prev.isNil() ? $.NSMutableDictionary.dictionary : $.NSMutableDictionary.dictionaryWithDictionary(prev);
    e.setObjectForKey($.NSNumber.numberWithBool(true), "Enabled");
    e.setObjectForKey($.NSNumber.numberWithBool(true), "EnabledByUserGesture");
    e.setObjectForKey($.NSDate.date, "EnabledModificationDate");
    e.removeObjectForKey("RemovedDate");
    var origins = $.NSMutableDictionary.dictionary;
    origins.setObjectForKey(forever, "*://*/*");
    e.setObjectForKey(origins, "GrantedPermissionOrigins");
    var granted = $.NSMutableDictionary.dictionary;
    var list = $.NSMutableArray.array;
    perms.forEach(function (p) { granted.setObjectForKey(forever, p); list.addObject(p); });
    e.setObjectForKey(granted, "GrantedPermissions");
    e.setObjectForKey(list, "Permissions");
    dict.setObjectForKey(e, key);
  }
  var data = $.NSPropertyListSerialization.dataWithPropertyListFormatOptionsError(dict, 200, 0, null);
  if (data.isNil() || !data.writeToFileAtomically(path, true)) throw new Error("could not write " + path);
  return "ok";
}`;

function editStpPlist(key: string, mode: "enable" | "remove", permissions: string[] = []): string | null {
  mkdirSync(dirname(STP_EXTENSIONS_PLIST), { recursive: true });
  const r = run("/usr/bin/osascript", ["-l", "JavaScript", "-e", PLIST_JXA, STP_EXTENSIONS_PLIST, key, mode, JSON.stringify(permissions)]);
  return r.code === 0 ? null : r.stderr.trim() || `osascript exited ${r.code}`;
}

// ── The harness page and its channel ─────────────────────────────────────────

interface RpcReply {
  ok: boolean;
  ctx?: string;
  result?: unknown;
  error?: string;
}

const HARNESS_HTML = `<!doctype html>
<meta charset="utf-8">
<title>viaduct --test</title>
<p>viaduct is testing an extension in this window. It closes when the test ends.</p>
<script>
(function () {
  window.addEventListener("message", function (e) {
    var r = e.source === window && e.data && e.data.__viaduct_rpc_reply;
    if (r) fetch("/reply", { method: "POST", body: JSON.stringify(r) }).catch(function () {});
  });
  function poll() {
    fetch("/next", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (cmds) {
      for (var i = 0; i < cmds.length; i++) {
        if (cmds[i].reload) { location.reload(); return; }
        window.postMessage({ __viaduct_rpc: cmds[i] }, "*");
      }
      poll();
    }, function () { setTimeout(poll, 500); });
  }
  poll();
})();
</script>
`;

/** A 127.0.0.1 server whose page relays RPC requests into its content script. */
class Harness {
  private server: Server;
  private queue: object[] = [];
  private waiting: ServerResponse | null = null;
  private waitTimer: NodeJS.Timeout | null = null;
  private pending = new Map<string, (r: RpcReply) => void>();
  private onPoll: (() => void) | null = null;
  private seq = 0;
  polls = 0;
  url = "";

  constructor(private token: string) {
    this.server = createServer((req, res) => this.handle(req, res));
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/`;
  }

  close(): void {
    clearTimeout(this.waitTimer ?? undefined);
    try { this.waiting?.end("[]"); } catch {}
    this.server.close();
    this.server.closeAllConnections?.();
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(HARNESS_HTML);
      return;
    }
    if (req.method === "GET" && path === "/next") {
      this.polls++;
      const cb = this.onPoll;
      this.onPoll = null;
      cb?.();
      if (this.waiting) this.respond([]);
      this.waiting = res;
      if (this.queue.length) this.flush();
      else this.waitTimer = setTimeout(() => this.respond([]), 20000);
      return;
    }
    if (req.method === "POST" && path === "/reply") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(204);
        res.end();
        try {
          const r = JSON.parse(body) as { id?: string; res?: RpcReply };
          const done = r.id ? this.pending.get(r.id) : undefined;
          if (done && r.res) done(r.res);
        } catch {}
      });
      return;
    }
    res.writeHead(404);
    res.end();
  }

  private respond(cmds: object[]): void {
    if (this.waitTimer) { clearTimeout(this.waitTimer); this.waitTimer = null; }
    const res = this.waiting;
    this.waiting = null;
    if (!res) return;
    try {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(cmds));
    } catch {}
  }

  private flush(): void {
    if (!this.waiting || !this.queue.length) return;
    const cmds = this.queue;
    this.queue = [];
    this.respond(cmds);
  }

  /** Resolves on the page's next poll, or false after `ms`. */
  nextPoll(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.onPoll = null; resolve(false); }, ms);
      this.onPoll = () => { clearTimeout(t); resolve(true); };
    });
  }

  reload(): void {
    this.queue.push({ reload: true });
    this.flush();
  }

  /** One RPC through the page's content script; null when nothing answered in time. */
  rpc(target: string, op: string, extra: Record<string, unknown> = {}, ms = 5000): Promise<RpcReply | null> {
    const id = `t${++this.seq}`;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.pending.delete(id); resolve(null); }, ms);
      this.pending.set(id, (r) => { clearTimeout(t); this.pending.delete(id); resolve(r); });
      this.queue.push({ token: this.token, id, target, op, ...extra });
      this.flush();
    });
  }

  /** browser.<path>(...args) in the background. */
  async call(path: string, args: unknown[], ms = 8000): Promise<RpcReply | null> {
    return this.rpc("background", "call", { path, args }, ms);
  }

  /** An RPC answered by the content script in a tab's top frame, via the background. */
  async inTab(tabId: number, op: string, extra: Record<string, unknown>, ms = 5000): Promise<RpcReply | null> {
    const inner = { __viaduct_rpc: { token: this.token, id: `tab${++this.seq}`, target: "content", op, ...extra } };
    const r = await this.call("tabs.sendMessage", [tabId, inner, { frameId: 0 }], ms);
    if (!r || !r.ok) return r;
    const res = r.result as RpcReply | null;
    return res && typeof res === "object" ? res : { ok: false, error: "no answer from the page" };
  }
}

// ── The run ──────────────────────────────────────────────────────────────────

export interface SmokeOptions {
  /** The built host app (in the output dir). */
  appPath: string;
  /** staged_extension, whose manifest.json the build was made from. */
  stagedPath: string;
  /** The host app's bundle id; the appex is <bundleId>.Extension. */
  bundleId: string;
  /** The team that signed the build. */
  team: string;
  /** The --debug RPC token of this build. */
  token: string;
  urls: string[];
}

export interface SmokeResult {
  report: SmokeReport;
  browser: string;
}

const PERMISSION_NAME_RE = /^[a-zA-Z][a-zA-Z.]*$/;

/**
 * Register the build, enable it in a hidden Safari Technology Preview, open each URL
 * and judge what ran. Leaves no trace behind: the STP instance it launched is quit,
 * the build is unregistered and its STP settings entry removed, also when the run is
 * interrupted (the cleanup is synchronous and runs from an exit handler).
 */
export async function runSmokeTest(o: SmokeOptions): Promise<SmokeResult> {
  const stp = findTechnologyPreview();
  if (!stp) throw new Error("Safari Technology Preview is not installed. --test runs the extension in it: get it from https://developer.apple.com/safari/resources/");
  const browser = stpVersion(stp);
  const manifest = JSON.parse(readFileSync(join(o.stagedPath, "manifest.json"), "utf-8")) as Manifest;
  const entries = smokeEntries(manifest);
  const extId = `${o.bundleId}.Extension`;
  const plistKey = `${extId} (${o.team})`;
  const appex = extensionBundlePath(o.appPath);
  const obs: SmokeObservation = {
    backgroundDeclared: !existsSync(join(o.stagedPath, SMOKE_ADDED_BACKGROUND_FILENAME)),
    backgroundStarted: false,
    pages: [],
    log: [],
  };
  const startedAt = Date.now();
  const stpWasRunning = stpPids().length > 0;
  let launched: number[] = [];
  let enabled = false;
  let registered = false;
  let cleaned = false;
  const harness = new Harness(o.token);

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    harness.close();
    if (launched.length) {
      // A quit Apple event lets STP save its state; SIGTERM only if it won't go.
      const ours = () => stpPids().filter((pid) => launched.includes(pid));
      run("/usr/bin/osascript", ["-e", `with timeout of 10 seconds\ntell application id "${STP_BUNDLE_ID}" to quit\nend timeout`]);
      for (let i = 0; i < 50 && ours().length; i++) sleepSync(200);
      for (const pid of ours()) { try { process.kill(pid, "SIGTERM"); } catch {} }
      for (let i = 0; i < 25 && ours().length; i++) sleepSync(200);
    }
    if (enabled && !stpPids().length) editStpPlist(plistKey, "remove");
    if (registered) {
      run("pluginkit", ["-r", appex]);
      run(LSREGISTER, ["-u", o.appPath]);
    }
  };
  process.on("exit", cleanup);

  try {
    // A running STP keeps its extension settings in memory and writes them back over
    // ours, and it may be someone's browsing session; leave it alone.
    if (stpWasRunning) throw new Error(STP_RUNNING_MESSAGE);
    info(`Testing in ${browser}, hidden …`);
    // Register the appex straight with PlugInKit; launching the host app isn't needed.
    registered = true;
    run(LSREGISTER, ["-f", o.appPath]);
    const add = run("pluginkit", ["-a", appex]);
    if (add.code !== 0) throw new Error(`pluginkit could not register ${appex}: ${add.stderr.trim() || `exit ${add.code}`}`);
    let elected = "";
    for (let i = 0; i < 40; i++) {
      elected = run("pluginkit", ["-m", "-v", "-i", extId]).stdout;
      if (elected.includes(appex)) break;
      await sleep(250);
    }
    if (!elected.includes(appex)) {
      const other = elected.trim().split("\t").pop();
      throw new Error(
        other
          ? `Another copy of ${extId} is registered (${other}), so STP would load that one. Remove it, or pass a different --bundle-id.`
          : `PlugInKit did not register ${extId}.`,
      );
    }

    const permissions = (manifest.permissions ?? []).filter((p) => typeof p === "string" && PERMISSION_NAME_RE.test(p));
    const err = editStpPlist(plistKey, "enable", permissions);
    if (err) throw new Error(`Could not enable the extension in Safari Technology Preview: ${err}`);
    enabled = true;

    await harness.listen();
    const firstPoll = harness.nextPoll(45000);
    const open = run("/usr/bin/open", ["-g", "-j", "-a", stp, harness.url]);
    if (open.code !== 0) throw new Error(`Could not launch Safari Technology Preview: ${open.stderr.trim() || `open exited ${open.code}`}`);
    for (let i = 0; i < 25 && !launched.length; i++) {
      launched = stpPids();
      if (!launched.length) await sleep(200);
    }
    if (!(await firstPoll)) throw new Error("Safari Technology Preview did not open the test page.");

    // The extension may load after the page did; content scripts only inject into
    // documents loaded after that, so reload the harness until the probe answers.
    let reached = false;
    const deadline = Date.now() + 45000;
    let reloadAt = Date.now() + 8000;
    while (Date.now() < deadline) {
      const r = await harness.rpc("content", "ping", {}, 2500);
      if (r?.ok) { reached = true; break; }
      if (Date.now() >= reloadAt) {
        const polled = harness.nextPoll(15000);
        harness.reload();
        await polled;
        reloadAt = Date.now() + 8000;
      }
    }
    if (!reached) throw new Error("The extension never ran on the test page in Safari Technology Preview: STP did not load it or kept it off.");

    for (let i = 0; i < 3 && !obs.backgroundStarted; i++) {
      const r = await harness.rpc("background", "ping", {}, 5000);
      obs.backgroundStarted = Boolean(r?.ok);
    }

    if (obs.backgroundStarted) {
      for (const url of o.urls) obs.pages.push(await visit(harness, url, entries, obs.log));
      // The ring flushes about once a second per context. Its persisted copy can miss
      // a batch two contexts flushed at once, so the background's and the harness
      // page's in-memory entries are read as well (each page's in visit()).
      await sleep(2000);
      for (const target of ["background", "content"]) {
        const recent = await harness.rpc(target, "get", { path: `self.${RECENT_GLOBAL}` });
        if (recent?.ok && Array.isArray(recent.result)) obs.log.push(...(recent.result as DebugLogEntry[]));
      }
      const r = await harness.call("storage.local.get", [[DEBUG_LOG_KEY]]);
      const log = r?.ok ? (r.result as Record<string, unknown> | null)?.[DEBUG_LOG_KEY] : undefined;
      if (Array.isArray(log)) obs.log.push(...(log as DebugLogEntry[]));
      const tabs = await harness.call("tabs.query", [{ url: `${harness.url}*` }], 3000);
      const ids = Array.isArray(tabs?.result) ? (tabs!.result as Array<{ id?: number }>).map((t) => t.id).filter((n) => typeof n === "number") : [];
      if (ids.length) void harness.call("tabs.remove", [ids], 1000);
      await sleep(300);
    } else {
      // No background to read the ring through; Safari keeps it on disk as well.
      await sleep(2000);
      try { obs.log = readDebugLog(o.bundleId, SAFARI_TP_EXTENSION_STORAGE_DIR).entries; } catch {}
    }
  } catch (e) {
    obs.setupError = (e as Error).message;
  } finally {
    cleanup();
    process.off("exit", cleanup);
  }
  // The same entry can come from memory and from storage, and from every copy of the
  // shim's ring in one page; keep one.
  const seen = new Set<string>();
  obs.log = obs.log.filter((e) => {
    if (!e || typeof e.t !== "number" || e.t < startedAt) return false;
    const key = `${e.t}|${e.ctx}|${e.msg}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { report: evaluateSmoke(entries, obs), browser };
}

/** Open one URL in a background tab, wait for it and read which entries ran there. */
async function visit(h: Harness, url: string, entries: SmokeEntry[], log: DebugLogEntry[]): Promise<PageObservation> {
  const page: PageObservation = { url, loaded: false, injectable: false, ran: [], threw: [] };
  const created = await h.call("tabs.create", [{ url, active: false }]);
  const tabId = created?.ok ? (created.result as { id?: number } | null)?.id : undefined;
  if (typeof tabId !== "number") {
    page.error = created?.error?.split("\n")[0] ?? "could not open a tab";
    return page;
  }
  try {
    const loadBy = Date.now() + 30000;
    while (Date.now() < loadBy) {
      const t = await h.call("tabs.get", [tabId], 3000);
      const tab = t?.ok ? (t.result as { status?: string; url?: string } | null) : null;
      if (tab?.url) page.finalUrl = tab.url;
      if (tab?.status === "complete") { page.loaded = true; break; }
      await sleep(300);
    }
    if (!page.loaded) { page.error = "timed out after 30s"; return page; }
    // document_idle entries land shortly after "complete"; give them a few seconds.
    const judged = page.finalUrl ?? url;
    const want = entries.filter((e) => entryApplies(e, judged)).map((e) => String(e.index));
    const settleBy = Date.now() + 6000;
    for (;;) {
      const iso = await h.inTab(tabId, "get", { path: `self.${RAN_GLOBAL}` });
      const main = entries.some((e) => e.world === "MAIN") ? await h.inTab(tabId, "dom", { action: "attrs", selector: "html" }) : null;
      page.injectable = Boolean(iso?.ok);
      const ran = new Set<string>(Array.isArray(iso?.result) ? (iso!.result as unknown[]).map(String) : []);
      const attrs = (main?.ok ? (main.result as { attrs?: Record<string, string> } | null)?.attrs : undefined) ?? {};
      for (const id of (attrs[RAN_ATTR] ?? "").split(" ").filter(Boolean)) ran.add(id);
      page.ran = [...ran];
      if (!iso?.ok && !page.error) page.error = iso?.error?.split("\n")[0];
      if (page.injectable && want.every((id) => ran.has(id))) break;
      if (Date.now() >= settleBy) break;
      await sleep(500);
    }
    if (page.injectable) {
      delete page.error;
      const threw = await h.inTab(tabId, "get", { path: `self.${THREW_GLOBAL}` });
      if (threw?.ok && Array.isArray(threw.result)) page.threw = (threw.result as unknown[]).map(String);
      const recent = await h.inTab(tabId, "get", { path: `self.${RECENT_GLOBAL}` });
      if (recent?.ok && Array.isArray(recent.result)) log.push(...(recent.result as DebugLogEntry[]));
    }
    return page;
  } finally {
    await h.call("tabs.remove", [tabId], 3000);
  }
}

/** The --json form of a run: the report plus what was tested and where. */
export function smokeJson(r: SmokeResult, meta: { extension: string; bundleId: string; appPath: string }): string {
  return JSON.stringify({ extension: meta.extension, bundleId: meta.bundleId, app: meta.appPath, browser: r.browser, ...r.report }, null, 2);
}

