import { createHash } from "node:crypto";
import { writeFileSync, readFileSync, readdirSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join, dirname, relative, basename, resolve, sep, posix } from "node:path";
import { homedir } from "node:os";
import type { Manifest } from "../types.js";
import type { StaticHeaderRuleset } from "../manifest/dnr-header-rules.js";
import { TEMPLATE_DIR, RUNTIME_DIR } from "../paths.js";
import { resolveI18nString } from "../manifest/manifest.js";
import { walkScripts } from "../input/stage.js";
import { importScriptsCalls, resolveScriptRef, webpackChunkGlobals } from "./background-files.js";
import { besideName, importAsFunction, importsInPlace, runImports, type ImportCall } from "./import-order.js";
import { readActionClick } from "./action-click.js";
import type { EmbeddedSite } from "./embedded-sites.js";
import { matchBalancedParen, matchesInCode, memberChainStart, stripComments, walkCode } from "./js-source.js";
import { warn } from "../util.js";

export const SHIM_FILENAME = "safari-compat-shim.js";
export const POLYFILL_FILENAME = "browser-polyfill.min.js";
// Fallback name used when the extension already ships its OWN browser-polyfill.min.js
// (uBlock Origin does). Writing viaduct's polyfill over that file replaced the exact
// build the extension's content scripts were compiled against; uBlock's vapi.js then
// threw at load and every script after it in the content-script list (contentscript.js,
// the cosmetic filter) never ran. Keep the extension's file intact and load viaduct's
// under this distinct name instead.
export const POLYFILL_ALT_FILENAME = "viaduct-browser-polyfill.min.js";
export const BACKGROUND_PAGE_FILENAME = "background.html";
export const PAGE_SCRIPT_FILENAME = "viaduct-page-script.js";
export const SW_LIFECYCLE_FILENAME = "viaduct-sw-lifecycle.js";
export const ACTION_HOTKEY_FILENAME = "__viaduct-hotkey.js";
export const USERSCRIPTS_CS_FILENAME = "__viaduct-userscripts.js";
export const CDP_KEEPALIVE_FILENAME = "viaduct-cdp-keepalive.js";
// Spliced into the shim by shimSource() for --debug conversions only (they never
// stage as their own files): the persistent ring-buffer logger behind the
// __C2S_DEBUG__ gate, and the token-gated RPC bridge that lets a page drive the
// extension headlessly (see debug-rpc.js).
export const DEBUG_RING_FILENAME = "debug-ring.js";
export const DEBUG_RPC_FILENAME = "debug-rpc.js";
export const ICLOUD_SYNC_FILENAME = "icloud-sync.js";
/** Where convert() leaves a --debug build's RPC token: next to CONVERSION_REPORT.md. */
export const DEBUG_RPC_TOKEN_FILENAME = "debug-rpc.token";

/** Isolated-world half of the page-world fallback, and the directory of the MAIN-world halves. */
const PAGE_WORLD_FILENAME = "__viaduct-page-world.js";
const PAGE_WORLD_DIR = "__viaduct-page-world";

/** Scripts viaduct stages itself; a scan of the extension's own code passes over them. */
const OWN_FILES = [
  SHIM_FILENAME,
  POLYFILL_FILENAME,
  POLYFILL_ALT_FILENAME,
  SW_LIFECYCLE_FILENAME,
  ACTION_HOTKEY_FILENAME,
  USERSCRIPTS_CS_FILENAME,
  PAGE_SCRIPT_FILENAME,
  PAGE_WORLD_FILENAME,
];

/**
 * Resolve a path the extension supplied (a manifest field, an importScripts literal)
 * inside the stage, or null when it climbs out of it. These paths come from an
 * untrusted bundle, and the steps that follow them rewrite the file they land on, so
 * `../../<anywhere>` would otherwise have a conversion edit files elsewhere on the
 * user's disk. A leading "/" means the extension root, as it does in Chrome.
 */
export function stagePath(dir: string, rel: string): string | null {
  const root = resolve(dir);
  const full = resolve(root, rel.replace(/^\/+/, ""));
  return full.startsWith(root + sep) ? full : null;
}

/**
 * Copy the bundled webextension-polyfill into the staged extension so Chrome code
 * that calls promise-based `browser.*` runs on every browser. The polyfill no-ops
 * when a native `browser` already exists (Safari/Firefox) and otherwise wraps
 * `chrome.*` callbacks as promises. Must load BEFORE the compat shim so the shim's
 * `browser`-namespace patches apply to the polyfilled object. Returns the filename
 * or undefined if the template is unavailable.
 */
export function writePolyfill(targetDir: string): string | undefined {
  const src = join(TEMPLATE_DIR, POLYFILL_FILENAME);
  if (!existsSync(src)) return undefined;
  // Don't clobber the extension's own browser-polyfill.min.js. webextension-polyfill
  // is idempotent (it no-ops once `browser` exists), so loading viaduct's copy under a
  // second name alongside the extension's is harmless, whereas overwriting the
  // extension's build breaks scripts compiled against it.
  const name = existsSync(join(targetDir, POLYFILL_FILENAME)) ? POLYFILL_ALT_FILENAME : POLYFILL_FILENAME;
  copyFileSync(src, join(targetDir, name));
  return name;
}

/**
 * Wire the CDP keep-alive content script (declared on <all_urls>) for extensions that
 * use chrome.debugger. Safari suspends the non-persistent MV3 background between the
 * agent's CDP command bursts, stalling the connectNative poll loop and dropping the
 * agent's connection. Safari keeps the background LOADED while a runtime.connect port is
 * open to it, and (unlike an injected executeScript port) a DECLARED content script's
 * port persists — so this script holds that port for the duration of a debugger session.
 * Idempotent; a no-op if the extension has no matching content-script host.
 */
export function wireCdpKeepalive(dir: string, manifest: Manifest): boolean {
  const src = join(TEMPLATE_DIR, CDP_KEEPALIVE_FILENAME);
  if (!existsSync(src)) return false;
  copyFileSync(src, join(dir, CDP_KEEPALIVE_FILENAME));
  const cs = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];
  cs.push({ matches: ["<all_urls>"], js: [CDP_KEEPALIVE_FILENAME], run_at: "document_start", all_frames: false });
  manifest.content_scripts = cs;
  return true;
}

/**
 * Runtime compatibility shim, prepended to content scripts.
 * Patches the gaps documented in the engineering guide so calls degrade
 * gracefully instead of throwing.
 */
/** Build-time config baked into the shim. All values are derived generically
 *  from the source manifest — nothing extension-specific is hardcoded. */
export interface ShimConfig {
  /** chrome-extension://<id> origin to spoof on proxied requests, or "" if the
   *  source manifest had no `key` to derive an id from. */
  chromeOrigin?: string;
  /** Bare hostnames the extension declares it talks to (host_permissions +
   *  externally_connectable). A cross-origin request to one of these that the
   *  browser blocks (CORS/401/403) is retried through the native host. */
  proxyHosts?: string[];
  /** Install the chrome.debugger / CDP emulation block. convert.ts passes needsCdpShim; when omitted the shim block self-defaults ON (so direct shimSource() calls in tests keep it enabled). */
  cdp?: boolean;
  /** Emit the shim with debug tracing enabled: the compiled-in __C2S_DEBUG__ gate
   *  flipped on and the persistent ring-buffer logger spliced in (viaduct --debug).
   *  Default off — the release shim carries no ring-buffer write path at all. */
  debug?: boolean;
  /** Token gating the --debug RPC bridge (debug-rpc.js). Only spliced in when
   *  `debug` is on AND a token is given; a debug build without one has no bridge. */
  debugRpcToken?: string;
  /** Query parameters the side-panel document writes into its own URL at boot when
   *  they are absent (`mode=window`). Same slot the shim uses for `?tabId=`, applied
   *  synchronously before the page's scripts run. Empty/omitted → nothing written. */
  panelQuery?: string;
  /** The storage.session key in which the extension itself lists the windows its side
   *  panel is open in (openPanelKey). The panel page writes it on opening. */
  openPanelKey?: string;
  /** The source background service worker handles `fetch` events. A page with a
   *  controller expects its requests to reach that handler, which a converted
   *  background page cannot serve, so the navigator.serviceWorker emulation then
   *  leaves `controller` null and the bundle takes its no-worker path. */
  backgroundHandlesFetch?: boolean;
  /** The bundle takes the globals away once it has booted (scuttlesGlobals), so the shim
   *  pins the ones Safari itself needs. */
  scuttlesGlobals?: boolean;
  /** Static-ruleset `modifyHeaders` rules that can apply to the extension's own
   *  requests (collectStaticHeaderRules). applyDnr drops them from the rule files
   *  Safari loads, so the shim applies them itself, per ruleset enabled state. */
  staticHeaderRules?: StaticHeaderRuleset[];
  /** Sites the extension frames inside another site's pages (embeddedSites). In such a
   *  frame the shim asks Safari for the site's cookies when the user clicks. */
  embeddedSites?: EmbeddedSite[];
  /** viaduct --icloud-sync: splice icloud-sync.js in, so storage.sync keeps a replica
   *  in storage.local that the background page reconciles with iCloud key-value
   *  storage through the native handler. Off → the emitted shim is unchanged. */
  icloudSync?: boolean;
}

/**
 * Does any script carry LavaMoat's runtime with scuttling switched on
 * (`scuttleGlobalThis:{enabled:!0,…}`)? It replaces the properties of globalThis with
 * accessors that throw.
 */
export function scuttlesGlobals(dir: string): boolean {
  for (const file of walkScripts(dir)) {
    const src = readFileSync(file);
    if (src.includes("scuttleGlobalThis") && /["']?scuttleGlobalThis["']?\s*:\s*(?:!0|true|\{\s*["']?enabled["']?\s*:\s*(?:!0|true))/.test(src.toString("utf-8"))) return true;
  }
  return false;
}

/**
 * The storage.session key a bundle keeps its open side panels under, or "" when it has
 * none. ChatGPT fills this list from sidePanel.onOpened and refuses to start until the
 * panel's window is on it; Safari has no such event, and the shim's can come before the
 * bundle listens for it.
 */
export function openPanelKey(dir: string): string {
  const key = "codexSidePanelOpenWindowIds";
  return walkScripts(dir).some((file) => readFileSync(file).includes(key)) ? key : "";
}

export function shimSource(config: ShimConfig = {}): string {
  // The proxy allowlist + spoofed origin are injected as a JSON literal so the
  // shim needs no string interpolation of untrusted data into code. The runtime
  // JS lives in src/runtime/safari-compat-shim.js (a real, lintable .js file);
  // we read it and substitute the one placeholder. Reading bytes verbatim keeps
  // every regex backslash (/\\$(\\d+)/, /api\\.anthropic\\.com/) intact — no
  // template-literal escaping to corrupt them.
  // JSON.stringify leaves U+2028/U+2029 raw — legal in JSON but a line terminator
  // inside a JS string literal, so an exotic host carrying one would make the
  // emitted shim a SyntaxError (→ whole shim dead). Escape them to \u form.
  const proxyCfg = JSON.stringify({
    origin: config.chromeOrigin || "",
    hosts: config.proxyHosts || [],
    cdp: config.cdp !== false,
    panelQuery: config.panelQuery || "",
    openPanelKey: config.openPanelKey || "",
    swFetch: config.backgroundHandlesFetch === true,
    dnrStatic: config.staticHeaderRules || [],
    scuttled: config.scuttlesGlobals === true,
    embeds: (config.embeddedSites || []).map(({ host, by }) => ({ host, by })),
  }).replace(/[\u2028\u2029]/g, (c) => c === "\u2028" ? "\\u2028" : "\\u2029");
  let runtime = readFileSync(join(RUNTIME_DIR, SHIM_FILENAME), "utf-8");
  // --debug emit: flip the compiled-in trace gate and splice the ring-buffer
  // logger over its marker line. Exact-string split/join, same style as the
  // proxy-config token below — a release emit never sees the ring source, so no
  // persistent-log write path can ship disabled-but-present.
  if (config.debug) {
    runtime = runtime
      .split("var __C2S_DEBUG__ = false;").join("var __C2S_DEBUG__ = true;")
      .split("// __C2S_DEBUG_RING__").join(readFileSync(join(RUNTIME_DIR, DEBUG_RING_FILENAME), "utf-8"));
    if (config.debugRpcToken) {
      const rpc = readFileSync(join(RUNTIME_DIR, DEBUG_RPC_FILENAME), "utf-8")
        .split("__C2S_DEBUG_RPC_TOKEN_JSON__").join(JSON.stringify(config.debugRpcToken));
      runtime = runtime.split("// __C2S_DEBUG_RPC__").join(rpc);
    }
  }
  if (config.icloudSync) {
    runtime = runtime.split("// __C2S_ICLOUD_SYNC__").join(readFileSync(join(RUNTIME_DIR, ICLOUD_SYNC_FILENAME), "utf-8"));
  }
  // split/join = global replace; the placeholder appears once today, but a stray
  // second occurrence must not survive as invalid JS (matches oauth-bridge.ts).
  return runtime.split("__C2S_PROXY_CONFIG_JSON__").join(proxyCfg);
}

export function writeShim(targetDir: string, config: ShimConfig = {}): string {
  const p = join(targetDir, SHIM_FILENAME);
  writeFileSync(p, shimSource(config), "utf-8");
  return SHIM_FILENAME;
}

/** Hostnames the extension declares it talks to: host_permissions +
 *  externally_connectable.matches. These are the backends that may reject the
 *  Safari origin and therefore need native-host proxying. Generic — derived
 *  purely from the manifest. */
export function deriveProxyHosts(manifest: Manifest): string[] {
  const patterns: string[] = [];
  if (Array.isArray(manifest.host_permissions)) patterns.push(...manifest.host_permissions);
  const ec = manifest.externally_connectable;
  if (ec && Array.isArray(ec.matches)) patterns.push(...ec.matches);
  // CSP connect-src is where API endpoints are declared when host_permissions is
  // a broad wildcard (<all_urls>). These https/wss origins are the real backends.
  const csp = manifest.content_security_policy;
  const cspStr = typeof csp === "string" ? csp : csp?.extension_pages ?? "";
  const connect = /(?:^|;)\s*connect-src\s+([^;]+)/i.exec(cspStr);
  if (connect) {
    for (const tok of connect[1].split(/\s+/)) {
      if (/^(https?|wss?):\/\//i.test(tok)) patterns.push(tok);
    }
  }
  const hosts = new Set<string>();
  for (const pat of patterns) {
    if (typeof pat !== "string") continue;
    // Match patterns / CSP sources: "*://*.example.com/*", "https://api.foo.com/*",
    // "wss://api.foo.com". Strip scheme, leading "*.", port, and any path.
    const m = /^[^:]+:\/\/([^/]+)/.exec(pat);
    if (!m) continue;
    const host = m[1].replace(/^\*\./, "").replace(/:\d+$/, "");
    // Skip wildcard-only hosts (<all_urls>, "*") — too broad to proxy safely.
    if (!host || host === "*" || host.includes("*")) continue;
    hosts.add(host.toLowerCase());
  }
  return [...hosts];
}

/** The query the extension itself puts on its side-panel page when it opens that
 *  page as a standalone window, read off the bundle. Chrome opens a docked side panel
 *  with no query, and an extension that also has a detached form opens the same page
 *  through `windows.create({url: "<panel>?mode=window…"})` and branches on the
 *  query at first render. Safari has no docked panel: viaduct shows the page as a
 *  popover, which is a standalone window, so the window form is the one that
 *  matches, and for a panel whose docked form embeds something Safari cannot frame
 *  (Claude in Chrome 1.0.94, see the blocked-frame explainer) it is the form that works.
 *
 *  Only the literal head of the URL, up to the first interpolation, counts, and only
 *  complete `key=value` pairs in it: `sidepanel.html?mode=window&sessionId=${id}`
 *  yields `mode=window`, while a permission popup opened as
 *  `sidepanel.html?tabId=${t}&mcpPermissionOnly=true` yields nothing, since its head
 *  ends in a dynamic value and the constant after it is not the page's mode. A bundle
 *  that opens the page with two different heads disagrees with itself and nothing is
 *  derived: a wrong query can break a panel, no query is the status quo. Generic:
 *  driven by the manifest and the bundle's own calls, no extension named. */
export function derivePanelWindowQuery(dir: string, manifest: Manifest): string {
  // The page is identified exactly the way the shim's panel-doc block identifies it
  // at runtime (c2sIsSidePanelDoc): the manifest's side_panel path when declared,
  // else any path containing "sidepanel" (Claude in Chrome declares none and sets its
  // path through setOptions). A query derived here is only ever applied to a
  // document that test recognises, so the two must agree.
  const sp: unknown = "side_panel" in manifest ? manifest.side_panel : undefined;
  const declared = sp && typeof sp === "object" && "default_path" in sp && typeof sp.default_path === "string"
    ? sp.default_path.split(/[#?]/)[0].replace(/^\/+/, "")
    : "";
  const page = declared
    ? declared.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    : "[A-Za-z0-9_\\-./]*sidepanel[A-Za-z0-9_\\-./]*\\.html";
  // The URL literal is usually built just before `windows.create(` (a getURL call
  // assigned to a variable) or inline in its argument; look on both sides and take
  // the literal nearest the call, since a neighbouring setOptions path or a second
  // create site can sit inside the same window of text.
  const head = new RegExp("(?:^|[^A-Za-z0-9_.-])" + page + "\\?([A-Za-z0-9_\\-=&%.]*)", "gi");
  const REACH = 600;
  const heads = new Set<string>();
  for (const f of walkScripts(dir)) {
    let src: string;
    try { src = readFileSync(f, "utf-8"); } catch { continue; }
    let at = 0;
    for (;;) {
      const i = src.indexOf("windows.create(", at);
      if (i < 0) break;
      at = i + 15;
      const lo = Math.max(0, i - REACH);
      const win = src.slice(lo, i + REACH);
      let best: { dist: number; query: string } | undefined;
      head.lastIndex = 0;
      for (let m = head.exec(win); m; m = head.exec(win)) {
        const dist = Math.abs(lo + m.index - i);
        if (!best || dist < best.dist) best = { dist, query: m[1] };
      }
      if (!best) continue;
      const pairs = best.query.split("&").filter((kv) => /^[A-Za-z0-9_-]+=[A-Za-z0-9_%.-]+$/.test(kv));
      if (pairs.length > 0) heads.add(pairs.join("&"));
    }
  }
  if (heads.size !== 1) return "";
  return [...heads][0];
}

/**
 * Does the source background service worker handle `fetch` events? Read from the
 * worker script and the scripts it pulls in with importScripts() or a static
 * import. Such a worker serves requests its pages make (Stylus answers each page's
 * `<script src="data?…">` from onfetch), which the converted background page can't.
 */
export function backgroundHandlesFetch(dir: string, manifest: Manifest): boolean {
  const bg = manifest.background as { service_worker?: unknown } | undefined;
  const entry = typeof bg?.service_worker === "string" ? bg.service_worker : "";
  if (!entry) return false;
  const handlesFetch = /\bonfetch\s*=(?!=)|\baddEventListener\s*\(\s*["'`]fetch["'`]/;
  const importScriptsCall = /\bimportScripts\s*\(([^)]*)\)/g;
  const staticImport = /(?:^|[;\s}])(?:import|export)\s*(?:[\w$*{},\s]+?\s*from\s*)?["']([^"']+)["']/g;
  const seen = new Set<string>();
  const queue = [entry.replace(/^\//, "")];
  while (queue.length > 0 && seen.size < 200) {
    const rel = queue.shift() as string;
    if (seen.has(rel)) continue;
    seen.add(rel);
    let src: string;
    try {
      src = readFileSync(join(dir, rel), "utf-8");
    } catch {
      continue;
    }
    if (handlesFetch.test(src)) return true;
    const refs: string[] = [];
    for (const m of src.matchAll(importScriptsCall)) {
      for (const lit of m[1].matchAll(/["'`]([^"'`]+)["'`]/g)) refs.push(lit[1]);
    }
    for (const m of src.matchAll(staticImport)) refs.push(m[1]);
    for (const ref of refs) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) continue;
      const next = ref.startsWith("/") ? ref.slice(1) : join(dirname(rel), ref);
      if (!seen.has(next)) queue.push(next);
    }
  }
  return false;
}

/**
 * Index just past the first REAL `<head ...>` tag, skipping any `<head>` that
 * sits inside an HTML comment (`<!-- <head> -->`). Injecting a <script> after a
 * commented-out head buries it inside the comment → it never runs (blank popup /
 * dead page). Returns -1 when there's no usable head tag.
 */
function headInsertIndex(html: string): number {
  const re = /<head(?=[\s/>])[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    // Inside a comment if the last "<!--" before this point has no "-->" before
    // the head tag. indexOf returning -1 means the comment is never closed at
    // all (unterminated) — still inside it, so skip this head too.
    const open = html.lastIndexOf("<!--", m.index);
    if (open !== -1) {
      const close = html.indexOf("-->", open);
      if (close === -1 || close > m.index) continue;
    }
    return m.index + m[0].length;
  }
  return -1;
}

// A page is read and written as latin1, one character per byte: it can be in any
// encoding (windows-1251, Shift_JIS), the markup looked for and inserted is ASCII, and
// decoding it as UTF-8 would replace every other character for good.
const readPage = (file: string) => readFileSync(file, "latin1");
const writePage = (file: string, page: string) => writeFileSync(file, page, "latin1");
const UTF8_BOM = "\u00EF\u00BB\u00BF";

/**
 * Insert markup at the top of the page's head. A page with no `<head>` tag gets it
 * after its doctype: anything but whitespace or comments ahead of `<!DOCTYPE html>`
 * drops the page into quirks mode, which reflows layout built for standards mode
 * (Violentmonkey's install page ships `<!DOCTYPE html>` with no head).
 */
function insertAtHeadStart(page: string, markup: string): string {
  // A byte order mark counts only as the file's first bytes.
  const bom = page.startsWith(UTF8_BOM) ? UTF8_BOM : "";
  return bom + insertAtTop(page.slice(bom.length), markup);
}

function insertAtTop(html: string, markup: string): string {
  const at = headInsertIndex(html);
  if (at >= 0) return html.slice(0, at) + "\n    " + markup + html.slice(at);
  const doctype = /^(?:\s|<!--[\s\S]*?-->)*<!doctype\b[^>]*>/i.exec(html);
  if (doctype) return html.slice(0, doctype[0].length) + "\n" + markup + html.slice(doctype[0].length);
  return markup + "\n" + html;
}

function walkHtmlFiles(dir: string, acc: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const name = entry.name;
    if (name === "node_modules" || name === ".git" || name.startsWith("__MACOSX")) continue;
    const full = join(dir, name);
    if (entry.isDirectory()) walkHtmlFiles(full, acc);
    else if (entry.isFile() && /\.html?$/i.test(name)) acc.push(full);
  }
  return acc;
}

/**
 * Inject the polyfill (optional) + shim as the first <head> scripts of every
 * extension HTML page (recursively — options/sidepanel pages often live in
 * subdirs). The tags use root-absolute src so they resolve from any depth.
 * Module scripts are deferred, so classic scripts placed in <head> run first —
 * the polyfill defines `browser`, then the shim patches missing chrome / browser
 * namespaces, all before bundle module-eval.
 */
const COLOR_SCHEME_MARKER = "c2s-color-scheme";

/**
 * Does the page (or a stylesheet it links) handle dark mode itself? A page that
 * declares `color-scheme` or has any `prefers-color-scheme` media query is
 * theme-aware and must be left alone. Everything else is treated as a light page:
 * Chrome renders extension pages light regardless of the OS theme, but Safari honors
 * the OS dark mode — so a page that relied on Chrome's white default gets a dark
 * default text color over its explicit `background:white` islands and goes
 * white-on-white (live: "Chrome extension source viewer" file list is invisible in
 * Safari dark mode).
 */
function pageHandlesDarkMode(dir: string, htmlFile: string, html: string): boolean {
  const declaresTheme = (css: string): boolean =>
    /prefers-color-scheme/i.test(css) || /\bcolor-scheme\s*:/i.test(css);
  if (declaresTheme(html)) return true;
  // Also honor a <meta name="color-scheme"> the page already ships.
  if (/<meta[^>]+name\s*=\s*["']color-scheme["']/i.test(html)) return true;
  // Read every stylesheet the page links from the staged tree (skip remote hrefs).
  // A root-absolute href resolves from the extension root, not the page's directory —
  // extension pages routinely link "/css/app.css", and joining that onto the page dir
  // pointed at a file that does not exist, so the stylesheet went unread.
  const linkRe = /<link\b[^>]*\brel\s*=\s*["']?stylesheet["']?[^>]*>/gi;
  const hrefRe = /\bhref\s*=\s*["']([^"']+)["']/i;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const href = hrefRe.exec(m[0])?.[1];
    if (!href || /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(href) || href.startsWith("data:")) continue;
    const ref = href.split("?")[0].split("#")[0];
    if (!ref) continue;
    const cssPath = ref.startsWith("/") ? join(dir, ref.slice(1)) : join(dirname(htmlFile), ref);
    try {
      if (declaresTheme(readFileSync(cssPath, "utf-8"))) return true;
    } catch {
      /* missing stylesheet → ignore */
    }
  }
  return false;
}

/**
 * Is this HTML file a page, rather than a markup partial the extension fetches and
 * inserts into a live document? A partial (LastPass ships `<div id='alertText'></div>`
 * dialogs that jQuery `.load()`s into its vault) must be left alone: tags injected into
 * it are inserted along with it, and jQuery runs each `<script src>` it inserts through
 * a synchronous XHR plus eval, the shim included, on every dialog open. A page shows
 * itself by a doctype or any of html/head/body, and pages that omit all of those
 * (every tag is optional) still load something: React DevTools' popups and offscreen
 * documents are a bare `<script>` plus markup, so a script, title or meta tag counts too.
 */
function isHtmlDocument(html: string): boolean {
  return /<(?:!doctype|html|head|body|script|title|meta)(?=[\s/>])/i.test(html);
}

export function injectShimIntoHtmlPages(dir: string, polyfillFile?: string): number {
  const shimTag = `<script src="/${SHIM_FILENAME}"></script>`;
  const polyTag = polyfillFile ? `<script src="/${polyfillFile}"></script>` : "";
  let count = 0;
  for (const file of walkHtmlFiles(dir)) {
    let html = readPage(file);
    if (!isHtmlDocument(html)) continue;
    // A light page needs Chrome's light rendering. `color-scheme:light` alone is not
    // enough: Safari sets the scheme but leaves the canvas transparent and the
    // DEFAULT text color light, so a page that never set its own body
    // background/color (it relied on Chrome's white default) ends up white text on a
    // transparent body over Safari's dark window — invisible, with transparent panes
    // showing through as black (live: crxviewer source pane). Chrome's UA default for
    // an extension page is white bg + black text; replicate it, but only as a FLOOR
    // (no !important) so any explicit color the page's own CSS sets still wins.
    // Theme-aware pages are detected and left untouched.
    //
    // The floor paints `body`, NOT `html`. An extension that themes itself from
    // JavaScript (TWP's popup appends `html *{background-color:#181a1b!important}`
    // when it reads a dark `prefers-color-scheme`; Bitwarden and Tampermonkey ship
    // their theme CSS inside the app bundle) looks like a light page here, because
    // nothing in its markup or linked CSS mentions a color scheme. A floor on `html`
    // is unbeatable in that case — `html *` matches the body, never the root — so the
    // canvas stayed white behind the app's own dark UI and the page rendered half
    // light, half dark. On `body` the same rule still whitens the canvas for a real
    // light page (a transparent `html` propagates the body background to the canvas),
    // and the app's own dark rule wins the moment it lands.
    const csTag =
      !html.includes(COLOR_SCHEME_MARKER) && !pageHandlesDarkMode(dir, file, html)
        ? `<style id="${COLOR_SCHEME_MARKER}">:root{color-scheme:light;}body{background-color:#fff;color:#000;}</style>`
        : "";
    // Insert only the missing tag(s) so a partial prior injection (any tag)
    // never produces duplicates. Polyfill stays before the shim.
    const missing = [polyTag, shimTag, csTag].filter((t) => t && !html.includes(t));
    if (missing.length === 0) continue;
    html = insertAtHeadStart(html, missing.join("\n    "));
    writePage(file, html);
    count++;
  }
  return count;
}

// --page-script: the user's own script, copied in and loaded in every shipped HTML page
// right after the shim (or first in <head> when the shim is off), so it sees the same
// backfilled APIs the page will and runs before any of the page's own scripts.
export function injectPageScript(dir: string, source: string): number {
  if (!existsSync(source) || !statSync(source).isFile()) throw new Error(`--page-script: no such file: ${source}`);
  copyFileSync(source, join(dir, PAGE_SCRIPT_FILENAME));
  const tag = `<script src="/${PAGE_SCRIPT_FILENAME}"></script>`;
  const shimTag = `<script src="/${SHIM_FILENAME}"></script>`;
  let count = 0;
  for (const file of walkHtmlFiles(dir)) {
    let html = readPage(file);
    if (html.includes(tag) || !isHtmlDocument(html)) continue;
    const at = html.indexOf(shimTag);
    html = at >= 0 ? html.slice(0, at + shimTag.length) + "\n    " + tag + html.slice(at + shimTag.length) : insertAtHeadStart(html, tag);
    writePage(file, html);
    count++;
  }
  return count;
}

// Page scripts kept per extension, so a fix one bundle needs is applied on every
// conversion of it without passing --page-script each time. The file is named after the
// extension's Chrome id (derived from the manifest key, so the same bundle always maps to
// the same file across updates). The directory can be moved with VIADUCT_PAGE_SCRIPTS.
export function pageScriptsDir(): string {
  return process.env.VIADUCT_PAGE_SCRIPTS || join(homedir(), ".viaduct", "page-scripts");
}

export function findPageScript(chromeId: string | undefined): string | undefined {
  if (!chromeId) return undefined;
  const file = join(pageScriptsDir(), `${chromeId}.js`);
  try {
    return statSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Side-panel/full-height pages wired as a Safari action popup collapse to a tiny
 * window because they carry no intrinsic size. Inject a sizing style so the popup
 * opens at usable dimensions. style-src allows 'unsafe-inline' in typical MV3 CSPs.
 */
export function injectPopupSizing(dir: string, popupFile: string, fullHeight = false): void {
  const file = stagePath(dir, popupFile);
  if (!file) {
    warn(`The action popup "${popupFile}" points outside the extension; left it unsized.`);
    return;
  }
  let html: string;
  try {
    html = readPage(file);
  } catch {
    return;
  }
  const marker = "c2s-popup-size";
  if (html.includes(marker)) return;
  // color-scheme lets Safari paint the popup canvas in the OS theme *before* the
  // app's CSS/JS boots — without it the popover flashes light even in dark mode.
  //
  // The ONLY job here is to stop a popover collapsing to nothing when the page
  // carries no intrinsic size (empty <body> filled by JS) — NOT to dictate size.
  // An extension knows its own dimensions; overriding them with !important fixed
  // sizes makes correctly-sized popups too big/small (Urban VPN's app forced to
  // 780x600). So:
  //  - margins stay the page's own, down to the browser's default 8px on body, which
  //    plenty of popups rely on for their only spacing (ShortcutKey2URL). An `auto`
  //    one (Tampermonkey) would offset the page in a popover wider than it is; the
  //    shim zeroes just those, because CSS can't tell `auto` from a length.
  //  - min-width/min-height as a FLOOR only, NO !important — a non-important rule
  //    that loses to any size the app's own CSS sets, so it only takes effect when
  //    the app declares nothing (the empty-at-load case). No fixed width/height,
  //    no max caps: the popover follows the content/app, Safari clamps the ceiling.
  // Floor-only; if some app still opens too small add a per-extension
  // size override, don't reintroduce a global fixed size.
  //
  // fullHeight: a SIDE-PANEL page wired as the popup (Claude's sidepanel.html).
  // Side panels lay out against the panel's full height (height:100%/100vh). In a
  // popover with no fixed height, 100% resolves to ~0 and the app collapses to a
  // sliver. Give html/body an explicit large height so the app's % layout fills.
  // Use !important on height ONLY (the collapse is the bug); width still follows
  // the app. This is gated to side-panel pages, so normal popups are untouched.
  // The min-* values are a FLOOR (no !important) to stop an empty-at-load popup
  // collapsing to nothing — NOT a target size. Keep them small: a popup WITH content
  // (e.g. CRX Viewer's two buttons, ~250px) sizes to its content and must not be
  // inflated with empty space. Too-large floors (the old 320x160) padded compact
  // popups; a modest width floor + fit-content height lets content-sized popups stay
  // tight while still rescuing a genuinely empty body. `width:fit-content` makes the
  // body shrink-wrap its content in Safari's over-wide popover so there's no slack.
  // fullHeight is the side-panel-converted-to-popup case. A Chrome side panel has a
  // defined width; as a Safari popover the app's own CSS (built for a sized side-panel
  // container) collapses to a strip, so force a standard side-panel width AND height.
  // <html> is that box and <body> stretches inside it, so the page's margin comes out of
  // the 400x600 instead of adding to it. The body still counts as a definite height, so a
  // `height:100%` child fills it. Safari before 27 has no `stretch`: there the body takes
  // the fixed size itself, and a margin on top of it would overflow the panel.
  // The shim's side panel sheet (safari-compat-shim.js) carries the same rules.
  const sizeFloor = fullHeight
    ? `html,body{height:600px!important;width:400px!important;min-width:400px!important;}html{margin:0!important;}` +
      `@supports (height:stretch){body{height:stretch!important;width:auto!important;min-width:stretch!important;}}` +
      `@supports not (height:stretch){body{margin:0!important;}}`
    : `body{min-width:180px;width:-webkit-fit-content;width:fit-content;}`;
  // Anchor a flex `:root` to the start. uBlock makes `<html>` a flex container with
  // `justify-content:flex-end` (popup-fenix.css `:root.desktop`) and relies on Chrome
  // sizing the popover to the exact body width so flex-end never has slack to act on.
  // Safari's popover is wider than the content (our min-width floor + Safari's own
  // popover minimum), so that flex-end shoves the whole popup to the right edge.
  // `:root:root:root` (specificity 0,3,0) beats uBlock's class-qualified
  // `:root.desktop` (0,2,0) — a bare `:root!important` ties on importance but LOSES
  // the specificity tiebreak, which is why a plain `:root` override didn't take.
  const flexAnchor = `:root:root:root{justify-content:flex-start!important;align-items:flex-start!important;}`;
  const style = `<style id="${marker}">:root{color-scheme:light dark;}${sizeFloor}${flexAnchor}</style>`;
  writePage(file, insertAtHeadStart(html, style));
}

const MODULE_SYNTAX_RE =
  /(?<![\w$.])(?:import\s*(?:\.\s*meta\b|["'`{*])|import\s+[\w$]+\s*(?:,\s*[{*]|from\b)|export\s*(?:default\b|[{*]|(?:const|let|var|function|class|async)\b))/g;

/**
 * True when a script can only run as an ES module: it uses `import`/`export` statements
 * or `import.meta`. Dynamic `import()` is legal in a classic script and does NOT count,
 * nor does an example in a comment or a string.
 */
function hasModuleSyntax(src: string): boolean {
  return matchesInCode(src, MODULE_SYNTAX_RE).length > 0;
}

/** The import applyOAuthBridge puts at the top of the worker. */
const INJECTED_IMPORT_RE = /^import\s+["'][^"']*identity-polyfill\.js["'];\s*\n?/;

/**
 * Safari starts module service workers unreliably for temp-loaded extensions —
 * the SW often never runs, so anything probing it (e.g. the OAuth content-script
 * bridge) times out with "background not running/reachable". Convert the MV3
 * service worker into a non-persistent background page that loads the compat shim
 * first (so missing chrome.* events are backfilled before the bundle module-evals
 * and aborts) then the SW loader as a module. Mutates `manifest`. No-op when there
 * is no service_worker. Must run AFTER the OAuth bridge so the loader already
 * imports its polyfill. `declaredModule` is the source manifest's
 * `background.type: "module"`, which the manifest transform has removed by now.
 */
export function convertServiceWorkerToBackgroundPage(
  dir: string,
  manifest: Manifest,
  polyfillFile?: string,
  declaredModule = false,
): boolean {
  const sw = manifest.background?.service_worker;
  if (!sw) return false;
  const swPath = stagePath(dir, sw);
  if (!swPath) {
    warn(`background.service_worker "${sw}" points outside the extension; left the background as declared.`);
    return false;
  }

  const polyTag = polyfillFile && existsSync(join(dir, polyfillFile)) ? `<script src="${polyfillFile}"></script>\n` : "";
  // --no-shim conversions have no shim file; don't reference a missing script.
  const shimTag = existsSync(join(dir, SHIM_FILENAME)) ? `<script src="${SHIM_FILENAME}"></script>\n` : "";

  // Staged by wireActionClickBridge when there is no shim to record the click listeners.
  const clickTag = existsSync(join(dir, ACTION_BACKGROUND_JS)) ? `<script src="${ACTION_BACKGROUND_JS}"></script>\n` : "";

  // importScripts() is undefined in a module background page, so the first call
  // throws and aborts SW evaluation BEFORE its onConnect/onMessage listeners
  // register (→ popup's runtime.connect() gets "No onConnect listeners found").
  // The default extension CSP is script-src 'self' (no eval), so a runtime
  // fetch+eval polyfill can't substitute. Instead hoist each importScripts target
  // into background.html as a classic <script> BEFORE the SW module (the imported
  // files are self-contained IIFEs that just need to run in global scope first —
  // exactly what a prior <script> tag gives), then neutralize the calls in the SW
  // so the now-undefined global is never invoked. CSP-safe and generic. A target that
  // needs what the SW sets up before the call runs at its place instead (import-order.ts).
  // A module worker can't call importScripts, so there is no order to keep in one.
  const keepOrder = !declaredModule && manifest.background?.type !== "module" && existsSync(swPath);
  if (keepOrder) {
    // The import the OAuth bridge added goes first when the SW will load classic (below):
    // a file with module syntax can't be cut in two.
    const src = readFileSync(swPath, "utf-8");
    const own = src.replace(INJECTED_IMPORT_RE, "");
    if (own !== src && !hasModuleSyntax(own) && webpackChunkGlobals(own).length === 0) writeFileSync(swPath, own, "utf-8");
  }
  const hoist = hoistImportScripts(dir, sw, keepOrder);
  const importTags = hoist.tags;

  // A dynamic-arg importScripts (webpack worker builds: importScripts(r.p+r.u(id)))
  // can't be hoisted — after neutralization the async chunks would simply never
  // load and the bundle dies mid-boot (MetaMask). Pre-register the chunks instead:
  // load every pure chunk-push file AFTER the SW module. Deferred classic scripts
  // and module scripts share one in-order execution queue, so each chunk pushes
  // through the runtime's wrapped webpackChunk.push and marks itself loaded before
  // DOMContentLoaded — by the time the SW's install handler asks for a chunk, the
  // runtime sees it registered and the neutralized importScripts is never reached.
  // The runtime can sit in a file the worker imports rather than in the worker.
  const swRel = resolveScriptRef(sw, "");
  const chunkFiles = hoist.dynamic ? collectWebpackChunks(dir, [swRel, ...hoist.hoisted]) : [];
  const chunkTags = chunkFiles.length
    ? chunkFiles.map((rel) => `<script defer src="${srcAttr(rel)}"></script>`).join("\n") + "\n"
    : "";

  // SW-lifecycle emulation (self.serviceWorker state machine + synthetic
  // install/activate) — must be the FIRST script so the surface exists before
  // anything evaluates. See src/templates/viaduct-sw-lifecycle.js for why.
  let lifecycleTag = "";
  const lifecycleTemplate = join(TEMPLATE_DIR, SW_LIFECYCLE_FILENAME);
  if (existsSync(lifecycleTemplate)) {
    copyFileSync(lifecycleTemplate, join(dir, SW_LIFECYCLE_FILENAME));
    lifecycleTag = `<script src="${SW_LIFECYCLE_FILENAME}"></script>\n`;
  }

  // The OAuth bridge's onMessageExternal capture must install BEFORE any hoisted
  // importScripts chunk runs — SW-loader bundles register their listeners inside
  // those chunks, and the polyfill import injected into the SW module runs too
  // late (modules are deferred). Load it as a classic script first; the polyfill
  // is install-once, so the SW module's own import becomes a no-op.
  const idPolyTag = existsSync(join(dir, "identity-polyfill.js")) ? `<script src="identity-polyfill.js"></script>\n` : "";

  // manifest.name may be an unresolved "__MSG_*__" i18n key (Honey: "__MSG_Honey_Title__")
  // — resolve it from _locales first so the title isn't a raw placeholder. Then escape:
  // the name can still contain <,>,& (e.g. "Save to Notion <Beta>"), so a stray "<" /
  // "</title>" must not break out of the title and corrupt the background page's HTML.
  const resolvedName = resolveI18nString(manifest.name, dir, manifest.default_locale) ?? manifest.name;
  const title = String(resolvedName ?? "Extension")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  // Load the converted SW CLASSIC (not type="module") when it has no ES-module syntax
  // of its own. A classic script runs during the page's synchronous parse, so the
  // shim's action.onClicked capture AND the bundle's own listener registration are
  // complete by the time the synthetic action popup calls chrome.runtime.
  // getBackgroundPage() — a deferred module leaves getBackgroundPage with an un-run
  // background, so the click bridge finds no listeners and the toolbar button stays
  // dead. (Also avoids the module-background "silent popup failure" the README notes.)
  // Keep module only for bundles that truly need it (own import/export, import.meta)
  // or that hold the webpack runtime whose chunks are deferred <script>s. A worker that
  // only imports that runtime stays classic: it is a loader, and module scope would
  // cut its globals off from the files it loads. A background.type
  // "module" that survived the manifest transform (--keep-module) is the user saying
  // so explicitly, and wins over the guess.
  const swSrc = existsSync(swPath) ? readFileSync(swPath, "utf-8") : "";
  // The OAuth bridge injected `import "./identity-polyfill.js";`. In an otherwise
  // classic IIFE bundle that lone import is the only module syntax, and it's redundant
  // — identity-polyfill.js already loads as a classic <script> above. Strip it so the
  // bundle can load classic; keep it (and module) when the SW has other ESM syntax.
  const swWithoutInjected = swSrc.replace(INJECTED_IMPORT_RE, "");
  const useModule = manifest.background?.type === "module" || (chunkFiles.length > 0 && webpackChunkGlobals(swSrc).length > 0) || hasModuleSyntax(swWithoutInjected);
  if (!useModule) {
    // Written as a module, run as a classic script on a page: its top level would be
    // the window's. `const top` is a syntax error there, `var status = false` becomes
    // the string "false" and `var history = []` is ignored. Give it back a strict scope
    // of its own; with no import or export in it, a function body can hold it.
    const bom = swWithoutInjected.startsWith("\uFEFF") ? 1 : 0;
    const classic = declaredModule && swSrc ? `(function(){"use strict";${swWithoutInjected.slice(bom)}\n})();\n` : swWithoutInjected;
    if (classic !== swSrc) writeFileSync(swPath, classic, "utf-8");
  }
  const swScriptTag = useModule
    ? `<script type="module" src="${sw}"></script>`
    : `<script src="${sw}"></script>`;

  const html = `<!DOCTYPE html>
<meta charset="utf-8">
<title>${title} background</title>
${lifecycleTag}${polyTag}${shimTag}${clickTag}${idPolyTag}${importTags}${swScriptTag}
${chunkTags}`;
  // A worker's location is its own file, and relative URLs and "is this the background?"
  // checks (`location.href.startsWith(getURL("/src/background/"))`) go by it, so the page
  // goes in the same directory, unless the extension has a page of that name there.
  const beside = posix.join(posix.dirname(swRel), BACKGROUND_PAGE_FILENAME);
  const page = existsSync(join(dir, beside)) ? BACKGROUND_PAGE_FILENAME : beside;
  // The tags above name their files from the root.
  const placed = page === BACKGROUND_PAGE_FILENAME ? html : html.replace(/(<script\b[^>]*\bsrc=")(?:\.?\/)?/g, "$1/");
  writeFileSync(join(dir, page), placed, "utf-8");
  // MV3 (Safari) rejects persistent background: "A manifest_version >= 3 must be non-persistent."
  manifest.background = { page, persistent: false };
  return true;
}

/** Synthetic-popup filenames for the action-click bridge (see wireActionClickBridge). */
const ACTION_BRIDGE_HTML = "__viaduct-action.html";
const ACTION_BRIDGE_JS = "__viaduct-action.js";
/** Records the click listeners in a background that loads no shim to do it. */
const ACTION_BACKGROUND_JS = "__viaduct-action-background.js";

function actionSlot(manifest: Manifest): "action" | "browser_action" | "page_action" {
  if (manifest.action) return "action";
  if (manifest.browser_action) return "browser_action";
  if (manifest.page_action) return "page_action";
  return (manifest.manifest_version ?? 2) === 3 ? "action" : "browser_action";
}

/**
 * Safari never dispatches `action.onClicked` to a converted background context, so a
 * toolbar button with no popup is inert — an extension that toggles in-page UI from
 * onClicked (a sidebar, an overlay) does nothing when clicked. Safari DOES reliably
 * open a `default_popup`, though. So when the action has no popup but the background
 * registers action.onClicked, wire a tiny synthetic popup that, on open, reaches the
 * background page via chrome.runtime.getBackgroundPage() and replays the listeners the
 * shim captured (self.__viaductOnClicked) with the active tab, then closes itself —
 * reproducing the Chrome click. Mutates `manifest`; returns true when wired. Must run
 * BEFORE convertServiceWorkerToBackgroundPage so the background scripts are still on
 * the manifest for the scan and the popup resolves the page the conversion produces.
 */
export function wireActionClickBridge(dir: string, manifest: Manifest): boolean {
  const slot = actionSlot(manifest);
  const current = manifest[slot];
  // A real popup already handles the click (and suppresses onClicked anyway).
  if (current?.default_popup) return false;
  if (!readActionClick(dir, manifest, OWN_FILES).codeDriven) return false;

  // Transparent so the popover shows no white/colored fill. (Safari enforces a minimum
  // popover size and draws its own gray chrome, so the popover can't be hidden or shrunk
  // to nothing — this only removes the page's own background.)
  const html = `<!doctype html><html style="background:transparent"><meta charset="utf-8"><title></title><body style="margin:0;padding:0;background:transparent;color-scheme:normal"></body><script src="${ACTION_BRIDGE_JS}"></script></html>\n`;
  const js = `(function () {
  var api = (typeof browser !== "undefined" && browser && browser.runtime) ? browser : chrome;
  // Safari refuses to fire action.onClicked, so this (transparent) popover is the only
  // click signal we get. getBackgroundPage() both WAKES the suspended background and
  // returns the one canonical background page; we call __viaductFireClick on it, which
  // replays the real onClicked listeners with the active tab, in the background realm.
  // (runtime.sendMessage does NOT wake a suspended Safari background, so it can't be used
  // here.) Retry until the call lands (covers wake latency); the background dedups on the
  // id, so retries fire exactly one toggle. Safari ignores window.close() while it is
  // still presenting the popover (a close in the first ~150ms is dropped), and an awake
  // background answers within a millisecond, so keep asking until the popover is gone.
  var id = String(Date.now()) + ":" + Math.random().toString(36).slice(2);
  var done = false, tries = 0;
  function finish() {
    if (done) return;
    done = true;
    var closes = 0;
    (function close() {
      try { window.close(); } catch (e) {}
      if (++closes < 100) setTimeout(close, 100);
    })();
  }
  function hit(bg) {
    if (done || !bg || typeof bg.__viaductFireClick !== "function") return false;
    try { bg.__viaductFireClick(id); } catch (e) {}
    finish();
    return true;
  }
  (function poke() {
    tries++;
    try {
      var r = api.runtime.getBackgroundPage(function (bg) { var _ = api.runtime && api.runtime.lastError; hit(bg); });
      if (r && typeof r.then === "function") r.then(hit, function () {});
    } catch (e) {}
    if (!done && tries < 80) setTimeout(poke, 100);
    else if (!done) finish();
  })();
  setTimeout(finish, 10000);
})();
`;
  writeFileSync(join(dir, ACTION_BRIDGE_HTML), html, "utf-8");
  writeFileSync(join(dir, ACTION_BRIDGE_JS), js, "utf-8");
  // The popup calls __viaductFireClick on the background, which the shim defines. A
  // background.scripts list never gets the shim, and with --no-shim nothing does.
  const background = manifest.background;
  const scripts = !background?.service_worker && Array.isArray(background?.scripts) ? background.scripts : null;
  if (scripts || !existsSync(join(dir, SHIM_FILENAME))) {
    copyFileSync(join(TEMPLATE_DIR, ACTION_BACKGROUND_JS), join(dir, ACTION_BACKGROUND_JS));
    scripts?.unshift(ACTION_BACKGROUND_JS);
  }
  manifest[slot] = { ...(current ?? {}), default_popup: ACTION_BRIDGE_HTML };
  return true;
}

interface HotkeyCombo { meta: boolean; ctrl: boolean; shift: boolean; alt: boolean; key: string; label: string; }

// WebExtensions command key tokens whose DOM KeyboardEvent.key differs from the token
// (all compared lowercased against `e.key` in the generated hotkey script). The arrow
// keys are the trap: token "Up" → e.key "ArrowUp", so a bare lowercase "up" never
// matches and the hotkey silently never fires. Anything not here and longer than one
// char is a token we can't reliably map to an e.key, so parseCombo bails (→ the caller
// uses its Ctrl+Shift+Y default rather than wiring a dead shortcut).
const COMMAND_KEY_TO_DOM: Record<string, string> = {
  up: "arrowup", down: "arrowdown", left: "arrowleft", right: "arrowright",
  space: " ", comma: ",", period: ".",
  pageup: "pageup", pagedown: "pagedown", home: "home", end: "end",
  insert: "insert", delete: "delete", tab: "tab",
};

/** Parse a WebExtensions command key ("Command+Shift+S", "Ctrl+Shift+Y") into a combo,
 *  read the way Chrome reads it on macOS: `Ctrl` is Command there, and the Control key
 *  is spelled `MacCtrl`. The label names the keys a Mac user actually presses.
 *  Returns null when the key token can't be mapped to a DOM KeyboardEvent.key, so the
 *  caller falls back to a working default instead of wiring a hotkey that never fires. */
function parseCombo(key: unknown): HotkeyCombo | null {
  if (typeof key !== "string" || !key) return null;
  const combo: HotkeyCombo = { meta: false, ctrl: false, shift: false, alt: false, key: "", label: "" };
  const names: string[] = [];
  let unmappable = false;
  for (const raw of key.split("+").map((s) => s.trim())) {
    const part = raw.toLowerCase();
    if (part === "command" || part === "cmd" || part === "ctrl" || part === "control") { combo.meta = true; names.push("Command"); }
    else if (part === "macctrl") { combo.ctrl = true; names.push("Control"); }
    else if (part === "shift") { combo.shift = true; names.push("Shift"); }
    else if (part === "alt" || part === "option") { combo.alt = true; names.push("Option"); }
    else if (part) {
      const named = part.replace(/^key/, "");
      if (named.length === 1) combo.key = named;
      else if (COMMAND_KEY_TO_DOM[named]) combo.key = COMMAND_KEY_TO_DOM[named];
      else unmappable = true; // a named key we can't match against e.key → bail
      names.push(named.length === 1 ? named.toUpperCase() : raw);
    }
  }
  combo.label = names.join("+");
  return combo.key && !unmappable ? combo : null;
}

/**
 * Safari's only popover-free way to trigger an in-page toggle: a page-level keydown. The
 * shim captures the content script's runtime.onMessage listeners; this wires a generated
 * content script that, on a shortcut, replays the action's message (see readActionClick)
 * to them — reproducing the onClicked toggle with NO toolbar popover. Reuses a declared
 * command's shortcut when present (Safari never fires commands.onCommand, so that key is
 * otherwise dead) and removes that now-inert command. Returns the human shortcut label, or
 * null when it can't be wired (no message, no content scripts). Must run BEFORE the SW→page
 * conversion so the background scripts are still on the manifest for the scan.
 *
 * Never wired for an action with a default_popup: Chrome opens the popup and never fires
 * onClicked there, so the button already works, and the command reuse below would take
 * away `_execute_action`, the keyboard path Safari gives that popup.
 */
export function wireActionHotkey(dir: string, manifest: Manifest): string | null {
  if (manifest[actionSlot(manifest)]?.default_popup) return null;
  if (!Array.isArray(manifest.content_scripts) || manifest.content_scripts.length === 0) return null;
  const msg = readActionClick(dir, manifest, OWN_FILES).message;
  if (!msg) return null;

  // Pick the shortcut. Prefer the extension's own action command so the binding matches
  // what users expect: `_execute_action` (the standard "activate the action" command), or
  // a lone declared command (unambiguously the action for a single-purpose toggle). Reusing
  // its key is safe because Safari never fires commands.onCommand — the key is otherwise
  // dead — and we remove that now-inert command so Safari doesn't reserve the combo. With
  // several ambiguous commands, don't guess: use a viaduct default and leave commands alone.
  const commands = (manifest.commands ?? {}) as Record<string, { suggested_key?: unknown }>;
  const keyOf = (name: string): string | undefined => {
    const sk = commands[name]?.suggested_key as string | { mac?: string; default?: string } | undefined;
    return typeof sk === "string" ? sk : sk?.mac || sk?.default;
  };
  const names = Object.keys(commands);
  const preferred = names.includes("_execute_action") ? "_execute_action" : names.length === 1 ? names[0] : null;
  let combo: HotkeyCombo | null = preferred ? parseCombo(keyOf(preferred)) : null;
  const usedCmd = combo ? preferred : null;
  if (!combo) combo = { meta: false, ctrl: true, shift: true, alt: false, key: "y", label: "Control+Shift+Y" };
  const label = combo.label;
  if (usedCmd) {
    delete commands[usedCmd];
    if (Object.keys(commands).length === 0) delete manifest.commands;
    else manifest.commands = commands;
  }

  const js = `(function () {
  if (typeof window === "undefined" || self.__viaductHotkeyBound) return;
  self.__viaductHotkeyBound = true;
  var COMBO = ${JSON.stringify({ meta: combo.meta, ctrl: combo.ctrl, shift: combo.shift, alt: combo.alt, key: combo.key })};
  // Safari never fires action.onClicked/commands.onCommand for a converted extension, and
  // draws a popover for any toolbar popup. This page-level keydown is the
  // popover-free path: replay the action's own message to the runtime.onMessage listeners
  // the compat shim captured (self.__viaductMsgListeners), reproducing the onClicked toggle.
  //
  // Option, and Shift on anything but a letter, change the character a key types (⌥S is
  // "ß", ⇧1 is "!"), so e.key never names the shortcut's key: go by the key itself.
  var CODE = /^[a-z]$/.test(COMBO.key) ? "Key" + COMBO.key.toUpperCase()
    : /^[0-9]$/.test(COMBO.key) ? "Digit" + COMBO.key
    : { ",": "Comma", ".": "Period", " ": "Space" }[COMBO.key];
  var byCode = CODE && (COMBO.alt || (COMBO.shift && !/^Key/.test(CODE)));
  window.addEventListener("keydown", function (e) {
    if (!!COMBO.meta !== !!e.metaKey || !!COMBO.ctrl !== !!e.ctrlKey || !!COMBO.shift !== !!e.shiftKey || !!COMBO.alt !== !!e.altKey) return;
    if (byCode ? e.code !== CODE : String(e.key || "").toLowerCase() !== COMBO.key) return;
    try { e.preventDefault(); } catch (e0) {}
    var api = (typeof browser !== "undefined" && browser && browser.runtime) ? browser : chrome;
    var sender = { id: api && api.runtime && api.runtime.id, url: location.href, tab: { id: 0, url: location.href } };
    var list = self.__viaductMsgListeners || [];
    for (var i = 0; i < list.length; i++) { try { list[i](${msg}, sender, function () {}); } catch (e2) {} }
  }, true);
})();
`;
  writeFileSync(join(dir, ACTION_HOTKEY_FILENAME), js, "utf-8");
  for (const cs of manifest.content_scripts) {
    if (Array.isArray(cs.js) && (cs as { world?: string }).world !== "MAIN" && !cs.js.includes(ACTION_HOTKEY_FILENAME)) {
      cs.js.push(ACTION_HOTKEY_FILENAME);
    }
  }
  return label;
}

// A content script staging a page-world <script>: `<el>.src = <ns>.runtime.getURL("x.js")`,
// or the same through `<el>.setAttribute("src", …)` (Language Reactor). The captured group
// is the resource path. Chrome exempts web-accessible-resource scripts from the page's CSP;
// Safari does NOT, so `<script src="safari-web-extension://…">` is refused by a strict page
// CSP (e.g. YouTube's script-src) and the page-world code never runs — the extension's
// MAIN-world logic silently dies (live report: Jump Cutter's MediaSource-clone bridge → no
// audio analysis → playback stuck at silence speed).
const PAGE_WORLD_INJECT_RES = [
  /\.src\s*=\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.runtime\.getURL\(\s*(["'])([^"'`]+\.m?js)\1\s*\)/g,
  /\.setAttribute\(\s*["']src["']\s*,\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.runtime\.getURL\(\s*(["'])([^"'`]+\.m?js)\1\s*\)/g,
];

/**
 * Give chrome.userScripts a way to actually reach the page.
 *
 * The shim's userScripts registry has no way to inject on its own: it lives in the
 * background, and the background cannot reach a page uninvited. A DECLARED content
 * script does run, so wire one that reads the published registry out of storage and
 * evaluates whatever matches its URL. It runs in the isolated world, where
 * chrome.runtime is available for a manager's own bridge.
 *
 * Storage rather than messaging, deliberately: runtime.sendMessage broadcasts to every
 * listener and the first sendResponse wins, and an extension's own background handler
 * consumed the request and answered with nothing (live, Tampermonkey). Storage also
 * survives the background being torn down, so a document_start injector that runs
 * before the background has woken still finds the scripts.
 *
 * Only wired when the extension declares the userScripts permission, so nothing else
 * gains a content script it never asked for. Call BEFORE transformManifest, which
 * strips that permission for Safari. Returns the filename, or null when not applicable.
 */
export function wireUserScriptsContentScript(
  dir: string,
  manifest: Manifest,
  original: Manifest = manifest,
): string | null {
  const perms = [
    ...(Array.isArray(original.permissions) ? original.permissions : []),
    ...(Array.isArray(original.optional_permissions) ? original.optional_permissions : []),
  ];
  if (!perms.includes("userScripts")) return null;

  const js = `// Injected by viaduct: runs the scripts registered through chrome.userScripts.
// The registry is read from storage, not requested over runtime.sendMessage: that
// broadcast reaches every listener, the first sendResponse wins, and the extension's own
// background handler consumed the request and answered with nothing. Storage also has no
// boot race — it outlives the background being torn down, so this still finds the scripts
// when it runs before the background has finished waking.
(function () {
  if (window.__viaductUserScriptsRan) return;
  window.__viaductUserScriptsRan = true;
  var STORE_KEY = "__viaductUserScripts";
  function log(msg) { try { console.log("[viaduct:userScripts] " + msg); } catch (e) {} }

  function escapeRe(str) { return String(str).replace(/[.+^\${}()|[\\]\\\\?]/g, "\\\\$&"); }
  function patternToRe(pattern) {
    if (pattern === "<all_urls>") return /^(?:https?|file|ftp):\\/\\//;
    var m = /^(\\*|[a-z][a-z0-9+.-]*):\\/\\/(\\*|(?:\\*\\.)?[^/*]*)(\\/.*)\$/i.exec(pattern);
    if (!m) return null;
    var scheme = m[1] === "*" ? "https?" : escapeRe(m[1]);
    var host = m[2];
    // A pattern without a port matches every port (http://localhost/* covers
    // localhost:3000), as in Chrome; "*" already spans one.
    var hostRe = host === "*" ? "[^/]+"
      : (host.indexOf("*.") === 0 ? "(?:[^/]+\\\\.)?" + escapeRe(host.slice(2)) : escapeRe(host)) +
        (/:\\d*\$/.test(host) ? "" : "(?::\\\\d+)?");
    var pathRe = escapeRe(m[3]).replace(/\\*/g, ".*");
    try { return new RegExp("^" + scheme + ":\\\\/\\\\/" + hostRe + pathRe + "\$"); } catch (e) { return null; }
  }
  function globToRe(glob) {
    try { return new RegExp("^" + escapeRe(glob).replace(/\\*/g, ".*").replace(/\\\\\\?/g, ".") + "\$"); }
    catch (e) { return null; }
  }
  function anyMatch(list, url, toRe) {
    if (!list || !list.length) return false;
    for (var i = 0; i < list.length; i++) { var re = toRe(list[i]); if (re && re.test(url)) return true; }
    return false;
  }
  function appliesTo(rec, url, isTop) {
    if (!isTop && !rec.allFrames) return false;
    // includeGlobs adds pages to matches here; only a manifest content script needs both.
    if (!anyMatch(rec.matches, url, patternToRe) && !anyMatch(rec.includeGlobs, url, globToRe)) return false;
    if (anyMatch(rec.excludeMatches, url, patternToRe)) return false;
    if (anyMatch(rec.excludeGlobs, url, globToRe)) return false;
    return true;
  }

  function exec(s) {
    try { (0, eval)(s.code); }
    catch (e) { try { console.error("[viaduct] user script " + s.id + " failed:", e); } catch (e2) {} }
  }
  function run(list) {
    var later = [];
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (!s || !s.code) continue;
      if (s.runAt === "document_start" || document.readyState !== "loading") exec(s);
      else later.push(s);
    }
    if (later.length) {
      document.addEventListener("DOMContentLoaded", function () {
        for (var j = 0; j < later.length; j++) exec(later[j]);
      });
    }
  }

  // The background may not have registered anything yet when this runs, so poll briefly.
  var attempts = 0, MAX_ATTEMPTS = 12, RETRY_MS = 250;
  var url = location.href, isTop = window.top === window;
  function load() {
    attempts++;
    try {
      chrome.storage.local.get(STORE_KEY, function (res) {
        var all = (res && res[STORE_KEY]) || [];
        if (!all.length) {
          if (attempts < MAX_ATTEMPTS) { setTimeout(load, RETRY_MS); return; }
          log("no scripts published after " + attempts + " attempts");
          return;
        }
        var mine = [];
        for (var i = 0; i < all.length; i++) if (appliesTo(all[i], url, isTop)) mine.push(all[i]);
        log("running " + mine.length + " of " + all.length + " published script(s)");
        run(mine);
      });
    } catch (e) { log("could not read the registry: " + ((e && e.message) || e)); }
  }
  log("injector running on " + url);
  load();
})();
`;
  writeFileSync(join(dir, USERSCRIPTS_CS_FILENAME), js, "utf-8");

  if (!Array.isArray(manifest.content_scripts)) manifest.content_scripts = [];
  const already = manifest.content_scripts.some(
    (cs) => Array.isArray(cs.js) && cs.js.includes(USERSCRIPTS_CS_FILENAME),
  );
  if (!already) {
    manifest.content_scripts.push({
      matches: ["<all_urls>"],
      js: [USERSCRIPTS_CS_FILENAME],
      run_at: "document_start",
      all_frames: true,
    });
  }
  return USERSCRIPTS_CS_FILENAME;
}

/**
 * Where a page may load `path` as a web-accessible resource: match patterns, or null
 * when the manifest doesn't list it. MV2 lists plain names, open to every page.
 */
function webAccessibleFrom(manifest: Manifest, path: string): string[] | null {
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const names = (resources: string[]) => resources.some((glob) =>
    new RegExp(`^/*${glob.replace(/^\/+/, "").replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, ".*")}$`).test(path));
  const war = manifest.web_accessible_resources;
  if (names(strings(war))) return ["<all_urls>"];
  const from = new Set<string>();
  for (const entry of Array.isArray(war) ? war : []) {
    if (entry && typeof entry === "object" && names(strings(entry.resources))) strings(entry.matches).forEach((m) => from.add(m));
  }
  return from.size > 0 ? [...from] : null;
}

/**
 * Code that puts the names a script declares at its top level on the window. In a
 * <script> every later script on the page sees them; from a function body they have to
 * be handed out.
 */
function handOutTopLevelNames(src: string): string {
  const out = new Map<string, string>();
  const declaration = /(?<![\w$.])(?:(let|const|class)|var|(?:async\s+)?function\s*\*?)\s+([A-Za-z_$][\w$]*)/y;
  let depth = 0;
  walkCode(src, 0, (c, i) => {
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && (c === "v" || c === "l" || c === "c" || c === "f" || c === "a")) {
      declaration.lastIndex = i;
      const m = declaration.exec(src);
      // `const name` leaves window.name alone; `var name` is window.name.
      if (m) out.set(m[2], `${m[1] ? `if(!(${JSON.stringify(m[2])} in window))` : ""}window[${JSON.stringify(m[2])}]=${m[2]};`);
    }
    return false;
  });
  return [...out.values()].join("");
}

/**
 * Keep page-world scripts working where the page's CSP refuses them. A content script
 * puts one in the page with `<script src=runtime.getURL(X)>`; Chrome exempts
 * web-accessible resources from the page CSP and Safari versions have not, so under a
 * strict policy (YouTube) the element fires `error` and X never runs. A world:"MAIN"
 * content script is exempt (Safari 18.4+), so each X gets a twin declared as one.
 *
 * The twin holds X's code without running it. An isolated-world script watches the
 * elements the extension's own code points at X, and only when one fails does it have
 * the twin run, in that element's place: `document.currentScript` is the element, and
 * the element then fires `load`. So X runs once per injection, when Chrome would run
 * it, whether the page allows the element or not. (Declaring X itself as a MAIN-world
 * script ran it at document_start on every matched page, and a second time wherever the
 * element was allowed.) Where the entry is ignored the failed element fails as before.
 *
 * Scans ALL bundled scripts, not just declared content_scripts, because the injecting
 * script is often registered dynamically from background code (chrome.scripting.
 * registerContentScripts). Only web-accessible targets count: a page can load nothing
 * else, so any other is a script an extension page loads for itself.
 *
 * Returns each wired resource with the content script that stands in for it.
 */
export function wirePageWorldMainInjection(dir: string, manifest: Manifest): Array<{ target: string; twin: string }> {
  // target → the files (staged-relative) that inject it
  const targets = new Map<string, Set<string>>();
  for (const file of walkScripts(dir)) {
    const rel = relative(dir, file).replace(/\\/g, "/");
    if (OWN_FILES.includes(basename(file)) || rel.startsWith(`${PAGE_WORLD_DIR}/`)) continue;
    let src: string;
    try { src = readFileSync(file, "utf-8"); } catch { continue; }
    if (src.indexOf(".getURL") === -1) continue;
    for (const re of PAGE_WORLD_INJECT_RES) {
      for (const m of src.matchAll(re)) {
        const t = m[2].replace(/^\.?\/+/, "");
        if (!targets.has(t)) targets.set(t, new Set());
        targets.get(t)!.add(rel);
      }
    }
  }
  if (targets.size === 0) return [];

  // Mirror the content-script reach (match patterns + frame options) of the entries whose
  // files inject the target, so the MAIN-world twin is there exactly where its injector is.
  // One extension can stage a different page script per site (Language Reactor: YouTube,
  // Netflix, Amazon); each twin keeps to its own site. An injector no declared entry lists
  // (registered at runtime) falls back to the reach of every declared entry, or with none
  // to the pages the resource is open to.
  type ContentScripts = NonNullable<Manifest["content_scripts"]>;
  const reachOf = (entries: ContentScripts, orElse: string[]) => {
    const matches = new Set(entries.flatMap((cs) => cs.matches ?? []));
    return {
      matches: matches.size > 0 ? [...matches] : orElse,
      all_frames: entries.some((cs) => cs.all_frames) || undefined,
      match_about_blank: entries.some((cs) => cs.match_about_blank) || undefined,
    };
  };
  const files = (cs: ContentScripts[number]) =>
    (Array.isArray(cs.js) ? cs.js : []).map((p) => (typeof p === "string" ? p.replace(/^\.?\/+/, "").replace(/\\/g, "/") : ""));
  const scripts: ContentScripts = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : [];
  const isolated = scripts.filter((cs) => cs.world !== "MAIN");
  // The page can see and send this event, which gets it nothing it can't have by loading
  // the web-accessible file itself. The hash keeps two converted extensions apart.
  const event = `__viaduct-page-world-${createHash("sha256").update(JSON.stringify([manifest.name, [...targets.keys()]])).digest("hex").slice(0, 16)}`;

  const wired: Array<{ target: string; twin: string }> = [];
  const twins: ContentScripts = [];
  for (const [target, injectors] of targets) {
    if (OWN_FILES.includes(basename(target))) continue;
    // Must be a real file we can run as a content script.
    const file = stagePath(dir, target);
    if (!file || !isFile(file)) continue;
    const openTo = webAccessibleFrom(manifest, target);
    if (!openTo) continue;
    // Skip one already declared for the MAIN world: by the author, by the OAuth
    // page bridge, or by an earlier run of this step.
    const twin = `${PAGE_WORLD_DIR}/${target}`;
    if (scripts.some((cs) => cs.world === "MAIN" && files(cs).some((f) => f === target || f === twin))) continue;
    const src = readFileSync(file, "utf-8").replace(/^\uFEFF/, "");
    // A content script is a classic script and its body can't sit in a function.
    if (hasModuleSyntax(src)) continue;
    const owners = isolated.filter((cs) => files(cs).some((f) => injectors.has(f)));
    mkdirSync(dirname(join(dir, twin)), { recursive: true });
    writeFileSync(join(dir, twin), `(function(){var run=function(){${src}
;${handOutTopLevelNames(src)}};
document.addEventListener(${JSON.stringify(event)}, function (e) {
  if (e.detail !== ${JSON.stringify(target)} || e.defaultPrevented) return;
  e.preventDefault();
  var el = e.target;
  var isScript = !!el && el.nodeName === "SCRIPT";
  if (isScript) try { Object.defineProperty(document, "currentScript", { configurable: true, get: function () { return el; } }); } catch (x) {}
  try { run.call(window); } finally { if (isScript) delete document.currentScript; }
}, true);
})();
`, "utf-8");
    twins.push({ ...reachOf(owners.length > 0 ? owners : isolated, openTo), js: [twin], run_at: "document_start", world: "MAIN" });
    wired.push({ target, twin });
  }
  if (wired.length === 0) return [];

  writeFileSync(join(dir, PAGE_WORLD_FILENAME), `(function () {
  // Extension code runs in this world, and setting a script's src here is how it puts a
  // file of its own into the page. When the page's CSP refuses one, have the world:"MAIN"
  // script that holds the same code run it instead. The page has its own prototypes and
  // sees none of this.
  var TARGETS = ${JSON.stringify(wired.map((w) => w.target))};
  var EVENT = ${JSON.stringify(event)};
  var api = typeof browser !== "undefined" && browser && browser.runtime ? browser : chrome;
  var proto = HTMLScriptElement.prototype;
  var src = Object.getOwnPropertyDescriptor(proto, "src");
  if (!src || !src.set) return;
  var root = new URL(api.runtime.getURL(""));
  function targetOf(url) {
    try {
      var u = new URL(String(url), location.href);
      // Safari spells the extension's host in upper case in some places, lower in others.
      if (u.protocol !== root.protocol || u.host.toLowerCase() !== root.host.toLowerCase()) return "";
      var path = decodeURIComponent(u.pathname).replace(/^\\/+/, "");
      return TARGETS.indexOf(path) >= 0 ? path : "";
    } catch (e) { return ""; }
  }
  var watched = new WeakMap();
  function watch(el, url) {
    var target = targetOf(url);
    var known = watched.has(el);
    if (known || target) watched.set(el, target);
    if (known || !target) return;
    el.addEventListener("error", function (e) {
      var target = watched.get(el);
      if (!target) return;
      var ask = new CustomEvent(EVENT, { detail: target, bubbles: true, composed: true, cancelable: true });
      (el.isConnected ? el : document).dispatchEvent(ask);
      // Nobody took it (Safari before 18.4 ignores world:"MAIN"): the failure stands.
      if (!ask.defaultPrevented) return;
      e.stopImmediatePropagation();
      el.dispatchEvent(new Event("load"));
    }, true);
  }
  var setAttribute = proto.setAttribute;
  try {
    Object.defineProperty(proto, "src", {
      configurable: true, enumerable: src.enumerable, get: src.get,
      set: function (url) { watch(this, url); src.set.call(this, url); },
    });
    proto.setAttribute = function (name, value) {
      if (String(name).toLowerCase() === "src") watch(this, value);
      return setAttribute.apply(this, arguments);
    };
  } catch (e) {}
})();
`, "utf-8");
  // First, so it is in place before the extension's own document_start scripts.
  manifest.content_scripts = [
    { ...reachOf(twins, []), js: [PAGE_WORLD_FILENAME], run_at: "document_start" },
    ...scripts,
    ...twins,
  ];
  return wired;
}

interface HoistResult {
  /** <script> tags for the resolved string-literal targets, "" when none. */
  tags: string;
  /** Root-relative paths of the hoisted files (so chunk collection can skip them). */
  hoisted: Set<string>;
  /** True when at least one call had a non-literal argument — those targets are
   *  unknowable at staging time, so the caller pre-registers webpack chunks. */
  dynamic: boolean;
}

/**
 * Find importScripts("a.js", "b.js") calls in the SW bundle, resolve each path
 * relative to the SW file, and return <script src="..."> tags for the ones that
 * exist on disk (root-relative so they resolve from background.html). The calls
 * themselves are replaced in the SW source with a void 0 no-op so the undefined
 * worker global is never invoked. Paths are resolved against the SW's directory;
 * the emitted src is relative to the extension root (where background.html lives).
 * With `keepOrder`, a target that reads what the code before its call sets up runs at
 * that place (importsInPlace): from inside the file, or between two halves of it.
 */
function hoistImportScripts(dir: string, swPath: string, keepOrder: boolean): HoistResult {
  const none: HoistResult = { tags: "", hoisted: new Set(), dynamic: false };
  const swFile = stagePath(dir, swPath);
  if (!swFile || !existsSync(swFile)) return none;

  // Hoisted files can THEMSELVES call importScripts (a lib pulled in by the SW
  // pulling in its own dep), so neutralize + hoist depth-first: a file's targets
  // are tagged before the file, matching "the import has run by the time the
  // importer's later code executes". Per spec, importScripts resolves every URL
  // against the worker's own location — i.e. the SW's dir — not the importing
  // file's dir, so one resolve base serves the whole tree. `seen` doubles as the
  // cycle guard. Neutralizing EVERY call in every hoisted file also means no page
  // ever needs a runtime importScripts stub — defining one would break the
  // standard `typeof importScripts === "function"` worker-detection idiom
  // (crxviewer's Prism glue clobbers its own page-loaded Prism when that check
  // lies).
  const swDir = dirname(swPath.replace(/^\/+/, "")); // e.g. "service-worker"
  const tags: string[] = [];
  const seen = new Set<string>();
  let dynamic = false;
  const read = (rel: string): string | null => {
    const file = stagePath(dir, rel);
    try {
      return file && readFileSync(file, "utf-8");
    } catch {
      return null;
    }
  };
  const write = (rel: string, src: string) => writeFileSync(join(dir, rel), src, "utf-8");
  const tag = (rel: string) => tags.push(`<script src="${srcAttr(rel)}"></script>`);

  const hoistFile = (rootRel: string): void => {
    const src = read(rootRel);
    if (src === null) return;
    const calls = readImports(dir, rootRel, src, swDir);
    if (calls.length === 0) return;
    if (calls.some((c) => c.dynamic)) dynamic = true;
    // A worker with module syntax or a webpack runtime of its own may load as a module,
    // whose top-level names a second script wouldn't see.
    const splittable = !hasModuleSyntax(src) && webpackChunkGlobals(src).length === 0;
    const inPlace = keepOrder ? importsInPlace(src, calls, splittable, read, swDir) : null;

    let out = "";
    let last = 0;
    calls.forEach((call, i) => {
      const targets = [...new Set(call.targets)].filter((t) => !seen.has(t));
      const how = targets.length > 0 ? inPlace?.[i] : undefined;
      const start = call.start ?? call.at;
      out += src.slice(last, start);
      last = call.end;
      if (how === "split") {
        const part = besideName(rootRel, `part${i + 1}`);
        write(part, out);
        tag(part);
        out = USE_STRICT_RE.test(stripComments(src.slice(0, start))) ? '"use strict";' : "";
      } else {
        out += how === "run" ? runImports(targets) : neutralCall(src, call);
      }
      for (const target of targets) {
        seen.add(target);
        hoistFile(target);
        if (how === "run") {
          const code = besideName(target, "import");
          write(code, importAsFunction(target, read(target) ?? ""));
          tag(code);
        } else {
          tag(target);
        }
      }
    });
    // Whenever there was ANY call: even one whose targets don't resolve must be de-fanged
    // (it would throw on the undefined global), not just hoisted ones.
    write(rootRel, out + src.slice(last));
  };
  hoistFile(swPath);

  return { tags: tags.length ? tags.join("\n") + "\n" : "", hoisted: seen, dynamic };
}

// webpack's worker chunk loader, minified or not:
//   r.f.i=(t,n)=>{e[t]||importScripts(r.p+r.u(t))}
//   __webpack_require__.f.i = (chunkId, promises) => { if(!installedChunks[chunkId]) { … importScripts(…) } }
// The header has to sit just before the call; the installed-chunks map is the
// object indexed by the chunk id between the two.
const WEBPACK_LOADER_HEADER_RE = /\.\s*f\s*\.\s*i\s*=\s*(?:function\s*)?\(\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\)\s*(?:=>\s*)?\{/g;

/**
 * The expression that replaces the importScripts call inside webpack's worker chunk
 * loader, or null when the call isn't in one. The chunks are pre-registered as
 * deferred tags that run after the worker's own script, so a chunk the worker asks
 * for at top level (Bitwarden's WASM SDK, `o.e(719).then(o.bind(o, 719))`) isn't
 * installed yet when the loader is called; returning without a promise made the
 * require run first and throw on the missing module. Hand webpack a promise that
 * settles once the tag has pushed the chunk, and fails like a chunk load error after
 * 10 s for a chunk that was never pre-registered.
 */
function webpackChunkWait(src: string, callAt: number): string | null {
  const from = Math.max(0, callAt - 400);
  const before = src.slice(from, callAt);
  let header: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  WEBPACK_LOADER_HEADER_RE.lastIndex = 0;
  while ((m = WEBPACK_LOADER_HEADER_RE.exec(before))) header = m;
  if (!header) return null;
  const [, id, promises] = header;
  const body = before.slice(header.index + header[0].length);
  // The call has to be inside the loader's body: a "}" that closes it first means
  // the header belongs to some other code.
  let depth = 0;
  for (const c of body) {
    if (c === "{") depth++;
    else if (c === "}" && --depth < 0) return null;
  }
  const esc = id.replace(/\$/g, "\\$");
  const installed = new RegExp(`([A-Za-z_$][\\w$]*)\\s*\\[\\s*${esc}\\s*\\]`).exec(body);
  if (!installed) return null;
  const map = installed[1];
  return `${promises}.push(new Promise(function (ok, fail) { var waited = 0; (function check() { ` +
    `if (${map}[${id}]) ok(); else if (++waited > 400) fail(new Error("Loading chunk " + ${id} + " failed: it isn't pre-registered in background.html")); ` +
    `else setTimeout(check, 25); })(); })) /* importScripts hoisted to background.html; waits for the pre-registered chunk */`;
}

const USE_STRICT_RE = /^\s*(["'])use strict\1/;

interface FoundImport extends ImportCall {
  /** Index of the `importScripts` name itself. */
  at: number;
  /** An argument is computed at runtime. */
  dynamic: boolean;
}

/**
 * The importScripts(...) calls of ONE file, each with the string-literal targets that
 * resolve (root-relative, existing on disk). Warns about those that don't.
 */
function readImports(dir: string, rootRel: string, src: string, resolveDir: string): FoundImport[] {
  return importScriptsCalls(src).map((call) => {
    const targets: string[] = [];
    for (const literal of call.literals) {
      // importScripts resolves each URL against the worker's location, so a leading
      // "/" is root-absolute (the extension root) while everything else is relative to
      // the worker's own dir. Joining both onto the worker's dir once dropped every
      // library of a worker in a subdirectory while still neutralizing the call; live
      // on Replace AI Translator API, whose background came up without a single one of
      // its globals and answered every message with an exception.
      const rel = resolveScriptRef(literal, resolveDir);
      // A target outside the extension is never read, rewritten or tagged: the hoist
      // would otherwise neutralize the importScripts calls inside it, in place.
      const target = /^[a-z][a-z0-9+.-]*:/i.test(literal) ? undefined : stagePath(dir, rel);
      if (target === null) warn(`importScripts("${literal}") in ${rootRel} points outside the extension; not hoisted.`);
      // The call is neutralized either way, so say when its code is lost with it.
      else if (target === undefined || !isFile(target)) warn(`importScripts("${literal}") in ${rootRel} names no file in the extension; its code won't run.`);
      else targets.push(rel);
    }
    // The receiver goes with the call: `self.importScripts(...)` is the idiomatic
    // Workbox / TS-WebWorker form, bundlers alias it (`var g=self; g.importScripts(…)`),
    // and `self.void 0` is a syntax error. A receiver that isn't a plain member chain
    // (`(self||x).importScripts(…)`) stays, with a harmless member call after it.
    return { start: memberChainStart(src, call.at), at: call.at, end: call.end, targets, dynamic: call.dynamic };
  });
}

/** What stands in for a call whose targets background.html has loaded already. */
function neutralCall(src: string, call: FoundImport): string {
  if (call.start === null) return "valueOf()";
  return webpackChunkWait(src, call.start) ?? "void 0 /* importScripts hoisted to background.html */";
}

/** A staged path as a <script src>: the characters that would end the path or the attribute are escaped. */
function srcAttr(rel: string): string {
  return rel.replace(/[%?#"]/g, encodeURIComponent);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const SKIPPED_RE = /[\s;\uFEFF]+|["']use strict["']|\/\/[^\n]*/y;

/**
 * Is src[from, to) free of statements: whitespace, `;`, comments and "use strict"?
 * A pure webpack async chunk is a single statement:
 *   (globalThis.webpackChunkNAME = globalThis.webpackChunkNAME || []).push([[ids], {modules}]);
 * optionally behind a license banner or "use strict" and ahead of a sourcemap pragma.
 * Real top-level code around it means an entry script, not a registration, which must
 * not be loaded into the background page. A scan rather than one regex over the lot:
 * a lazy block-comment pattern runs on to any later comment end, code between them
 * included, and tries every grouping of a file with many banners.
 */
function hasNoStatements(src: string, from: number, to: number): boolean {
  let i = from;
  while (i < to) {
    if (src.startsWith("/*", i)) {
      const close = src.indexOf("*/", i + 2);
      if (close < 0) return false;
      i = close + 2;
      continue;
    }
    SKIPPED_RE.lastIndex = i;
    if (!SKIPPED_RE.test(src)) return false;
    i = SKIPPED_RE.lastIndex;
  }
  // Past the end: the range stopped inside a comment, so what follows isn't code.
  return i === to;
}

/**
 * Find every webpack async chunk belonging to the worker's bundle: the worker, or a
 * file it imports, declares a `webpackChunk*` loading global, and each chunk file
 * starts with a push into that SAME global (different bundles in the extension use
 * different globals or none).
 * Only 2-element pushes ([chunkIds, modules]) qualify — a 3rd element is webpack's
 * runtime/startup callback, which the wrapped push EXECUTES, so loading such a
 * file would boot a foreign entry point inside the background page. Registration
 * pushes only define modules; nothing runs until the SW require()s them.
 * `loaded` lists the root-relative files background.html already runs. Returns
 * root-relative paths, sorted for a deterministic background.html.
 */
function collectWebpackChunks(dir: string, loaded: string[]): string[] {
  const names = new Set<string>();
  for (const rel of loaded) {
    try {
      for (const name of webpackChunkGlobals(readFileSync(join(dir, rel), "utf-8"))) names.add(name);
    } catch {
      // Not there: background.html names it, and the load error says so.
    }
  }
  if (names.size === 0) return [];
  const anyName = [...names].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const ref = `(?:globalThis|self|window)\\s*(?:\\.\\s*(?:${anyName})(?![$\\w])|\\[\\s*["'](?:${anyName})["']\\s*\\])`;
  const pushRe = new RegExp(`\\(\\s*${ref}\\s*(?:=\\s*${ref}\\s*\\|\\||\\|\\|=)\\s*\\[\\s*\\]\\s*\\)\\s*\\.push\\s*\\(`);

  const chunks: string[] = [];
  for (const abs of walkScripts(dir)) {
    const rel = relative(dir, abs).split("\\").join("/");
    if (loaded.includes(rel)) continue;
    let src: string;
    try {
      src = readFileSync(abs, "utf-8");
    } catch {
      continue;
    }
    // Scan the whole file, not a fixed head window: a chunk push is a single
    // top-level statement, but a third-party-license banner can run to many KB and
    // shove it well past any fixed offset (LicenseWebpackPlugin headers routinely
    // exceed 4KB), so a windowed search silently drops the chunk. The push must
    // still be the FIRST real statement — hasNoStatements rejects a match
    // with any real code before it, so a mid-file coincidental push never qualifies.
    const m = pushRe.exec(src);
    if (!m || !hasNoStatements(src, 0, m.index)) continue;
    const open = m.index + m[0].length - 1; // the push's "("
    const end = matchBalancedParen(src, open);
    if (end < 0) continue;
    if (pushArrayElementCount(src.slice(open + 1, end - 1)) !== 2) continue;
    if (!hasNoStatements(src, end, src.length)) continue;
    chunks.push(rel);
  }
  return chunks.sort();
}

/**
 * Given the text between push( and ), verify it is a single array literal and
 * count its top-level elements. Shares walkCode's lexing with matchBalancedParen,
 * tracking all bracket kinds so a comma only counts at the array's own level.
 * Returns -1 when the text isn't one bare array literal.
 */
export function pushArrayElementCount(s: string): number {
  let start = 0;
  while (start < s.length && /\s/.test(s[start])) start++;
  if (s[start] !== "[") return -1;
  let depth = 0;
  let count = 1;
  const at = walkCode(s, start, (c) => {
    if (c === "[" || c === "(" || c === "{") depth++;
    else if (c === "]" || c === ")" || c === "}") {
      depth--;
      if (depth === 0) return true; // closed the outer array
    } else if (c === "," && depth === 1) count++;
    return false;
  });
  if (at < 0) return -1;
  // Only trailing whitespace may follow the outer array.
  for (let j = at + 1; j < s.length; j++) if (!/\s/.test(s[j])) return -1;
  return count;
}
