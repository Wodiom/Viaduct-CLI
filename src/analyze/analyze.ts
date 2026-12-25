import { readdirSync, readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { join, relative, posix } from "node:path";
import type { Issue, Manifest, Platforms } from "../types.js";
import { UNSUPPORTED_APIS, parseJsonc, resolveI18nStringStrict } from "../manifest/manifest.js";
import { matchBalancedParen } from "../runtime/js-source.js";
import { rootLiteralsFromGetURL, importScriptsTargets } from "../runtime/shim.js";

/**
 * Recursive file finder. Dirent-based so each entry costs no extra stat (only
 * symlinks are stat'ed to resolve their target kind); `seen` holds realpaths of
 * visited directories to break symlink cycles.
 */
function walkFiles(dir: string, exts: string[], acc: string[] = [], seen = new Set<string>()): string[] {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return acc;
  }
  if (seen.has(real)) return acc;
  seen.add(real);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const name = entry.name;
    // staged_extension is this tool's own output; scanning it duplicates every issue.
    if (name === "node_modules" || name === ".git" || name === "staged_extension" || name.startsWith("__MACOSX")) continue;
    const full = join(dir, name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = statSync(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) walkFiles(full, exts, acc, seen);
    else if (isFile && exts.some((e) => name.endsWith(e))) acc.push(full);
  }
  return acc;
}

/**
 * Lazy line resolver for one file: builds a newline-offset index on first use,
 * then answers each lookup with a binary search — instead of re-slicing and
 * splitting the whole content per match (quadratic on big bundled JS).
 */
function makeLineResolver(content: string): (index: number) => number {
  let offsets: number[] | null = null;
  return (index) => {
    if (!offsets) {
      offsets = [0];
      for (let i = 0; i < content.length; i++) {
        if (content.charCodeAt(i) === 10) offsets.push(i + 1);
      }
    }
    let lo = 0;
    let hi = offsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (offsets[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

// Compile detection patterns once. Almost every key is a plain dotted name —
// after dot-escaping the regex matches a literal string, so indexOf (much
// faster than regex over the whole file) finds it directly. Only keys carrying
// real regex metachars (e.g. "chrome.tts\b") keep a compiled RegExp.
const API_PATTERNS = Object.entries(UNSUPPORTED_APIS).map(([api, info]) => {
  const name = api.replace(/\\b/g, "");
  if (api.includes("\\")) {
    // Widen a chrome. prefix to (?:chrome|browser). — polyfill code says browser.*.
    const source = api.replace(/\./g, "\\.").replace(/^chrome\\\./, "(?:chrome|browser)\\.");
    return { name, literal: null as string | null, re: new RegExp(source, "g"), info };
  }
  return { name, literal: api, re: null as RegExp | null, info };
});

// The first occurrence of an API pattern at or after `from`.
// webextension-polyfill extensions write browser.identity etc. — probe both prefixes.
function indexOfApi(content: string, pattern: (typeof API_PATTERNS)[number], from: number): number {
  const { literal, re } = pattern;
  if (literal === null) {
    re!.lastIndex = from;
    return re!.exec(content)?.index ?? -1;
  }
  const a = content.indexOf(literal, from);
  if (!literal.startsWith("chrome.")) return a;
  const b = content.indexOf("browser." + literal.slice("chrome.".length), from);
  if (a === -1) return b;
  if (b === -1) return a;
  return Math.min(a, b);
}

const enum LexState { Code, LineComment, BlockComment, Literal }

/**
 * Where content[to] lands when content[from, to) is lexed as code: in code, in a
 * // or /* comment, or inside a string, template or regex literal. Strings and
 * regex literals are skipped so "https://…" or "*\/*" don't read as comments; a
 * `/` after an operator or opener starts a regex, anything else is division.
 */
function lexState(content: string, from: number, to: number): LexState {
  let prev = ""; // last significant code character
  for (let i = from; i < to; i++) {
    const c = content[i];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < to && content[j] !== c) j += content[j] === "\\" ? 2 : 1;
      if (j >= to) return LexState.Literal;
      i = j;
      prev = c;
      continue;
    }
    if (c === "/") {
      const next = content[i + 1];
      if (next === "/") return LexState.LineComment;
      if (next === "*") {
        const close = content.indexOf("*/", i + 2);
        if (close < 0 || close + 2 > to) return LexState.BlockComment;
        i = close + 1;
        continue;
      }
      if (prev === "" || "(,=:[!&|?{};+-*%^~<>".includes(prev)) {
        let j = i + 1;
        for (let inClass = false; j < to; j++) {
          const r = content[j];
          if (r === "\\") j++;
          else if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) break;
        }
        if (j >= to) return LexState.Literal;
        i = j;
        prev = "/";
        continue;
      }
    }
    if (c !== " " && c !== "\t" && c !== "\r") prev = c;
  }
  return LexState.Code;
}

// Lines longer than this before the match are minified code. Minifiers keep only
// closed /*! license */ style comments, and lexing megabytes of one line is both
// slow and sure to lose track somewhere (nested templates, regex after `return`),
// so such a prefix is taken as code.
const MAX_LEXED_PREFIX = 2000;

/**
 * Does the match at content[at] sit in a comment? Lexes only the match's own line,
 * plus the line of a block comment opened earlier and still open, so the cost stays
 * on files that hit.
 */
function inComment(content: string, at: number): boolean {
  const lineStart = content.lastIndexOf("\n", at - 1) + 1;
  let from = lineStart;
  const open = lineStart > 0 ? content.lastIndexOf("/*", lineStart - 1) : -1;
  if (open >= 0) {
    const close = content.indexOf("*/", open + 2);
    const openLine = content.lastIndexOf("\n", open - 1) + 1;
    if ((close < 0 || close >= lineStart) && open - openLine <= MAX_LEXED_PREFIX) {
      const state = lexState(content, openLine, open);
      if (state === LexState.Code || state === LexState.BlockComment) {
        if (close < 0 || close + 2 > at) return true;
        from = close + 2;
      }
    }
  }
  if (at - from > MAX_LEXED_PREFIX) return false;
  if (content.lastIndexOf("//", at - 1) < from && content.lastIndexOf("/*", at - 1) < from) return false;
  const state = lexState(content, from, at);
  return state === LexState.LineComment || state === LexState.BlockComment;
}
const FAVICON_RE = /chrome:\/\/favicon|[/'"]_favicon\//;
// A hardcoded chrome-extension://<32-char-id>/ URL. Chrome's id is stable; Safari
// assigns a different random extension origin per install, so any such literal
// breaks (wrong origin → resource 404 / blocked). Match the 32-char a–p id form
// precisely to avoid flagging chrome-extension:// joined with a variable.
const HARDCODED_EXT_URL_RE = /chrome-extension:\/\/[a-p]{32}\b/;
// A hardcoded chrome://extensions/shortcuts (or chrome://settings) link. Extensions
// open these to let users rebind keys / change settings, but neither page exists in
// Safari — the navigation just errors. The shim swallows it at runtime, but the
// author still needs to add their own "edit in Safari → Settings → Extensions" UI.
const CHROME_SETTINGS_URL_RE = /chrome:\/\/(extensions|settings)\b/;
const BLOCKING_WEBREQUEST_RE = /(?:chrome|browser)\.webRequest\.on\w+/;
// Detect code that pulls a Chrome version number out of the UA string, the telltale
// of UA version sniffing (e.g. /Chrome\/(\d+)/, /Chrom(e|ium)\/([0-9]+)\./). The
// version capture is what breaks on Safari: there's no Chrome token, so the match is
// null and whatever was built from the number dies. So the pattern needs the token
// (Chrome, Chromium, or a Chrom(e|ium) / (?:e|ium) alternation), its slash (escaped
// in a regex literal, double-escaped in a RegExp string) and then a capture group
// opening on a digit class. That leaves out what merely detects Chrome and is right
// in Safari because the token is absent (/Chrome/.test(ua), !/(Chrome\/|Edge\/)/,
// indexOf(" Chrome/")), and URLs (github.com/GoogleChrome/…: never followed by a
// capture group, and a name glued to a preceding word or dot isn't the token).
// A warning fails --strict builds, so the match has to be this narrow.
const UA_CHROME_SNIFF_RE = /(?:(?<=\\b)|(?<![\w.-]))(?:Chrom(?:e|ium)\)?|Chrom\((?:\?:)?e\|ium\))\\{0,2}\/\((?:\?:|\?<\w+>)?\(*(?:\\{1,2}d|\[(?:\\{1,2}d|0-9))/g;
// core-js engine-v8-version reads Chrome/(\d+) only after ruling out Edge, and a
// missing token means "not V8" there by design: Safari is simply not V8.
const V8_VERSION_PROBE = "Edge\\/(\\d+)";
const TIMER_RE = /(setTimeout|setInterval)\s*\(/;
const IMPORT_SCRIPTS_RE = /\bimportScripts\s*\(/g;
// A static ES import or re-export of a path (bare package names can't be files).
const STATIC_IMPORT_RE = /(?:^|[;}\s])(?:import|export)\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']((?:\.{1,2})?\/[^"'\n]+)["']/g;

/**
 * The manifest-relative paths of the extension's background code: the service
 * worker, background.scripts and the scripts background.page loads, plus what
 * those statically import (ES imports relative to the importing file;
 * importScripts relative to the worker's directory, as the worker resolves it).
 * File names say nothing reliable: a worker can be called main_compiled.js
 * (or be a one-line loader that imports the real bundle) and a content script
 * background-color.js.
 */
function backgroundScriptPaths(extPath: string, manifest: Manifest): Set<string> {
  const files = new Set<string>();
  const bg = manifest.background;
  if (!bg || typeof bg !== "object") return files;
  // Adds one script reference; returns its path when it is new.
  const add = (ref: unknown, baseDir: string): string | undefined => {
    if (typeof ref !== "string" || !ref || /^[a-z][a-z0-9+.-]*:/i.test(ref)) return undefined;
    const path = ref.split(/[?#]/)[0];
    const rel = posix.normalize(path.startsWith("/") ? path.slice(1) : posix.join(baseDir, path));
    if (files.has(rel)) return undefined;
    files.add(rel);
    return rel;
  };
  const queue: string[] = [];
  const push = (rel: string | undefined) => rel && queue.push(rel);
  for (const s of Array.isArray(bg.scripts) ? bg.scripts : []) push(add(s, ""));
  if (typeof bg.page === "string") {
    const page = posix.normalize(bg.page.split(/[?#]/)[0].replace(/^\//, ""));
    let html = "";
    try {
      html = readFileSync(join(extPath, page), "utf-8");
    } catch {
      // A missing page is reported with the other missing manifest references.
    }
    for (const m of html.matchAll(/<script\b[^>]*?\bsrc\s*=\s*["']?([^"'\s>]+)/gi)) push(add(m[1], posix.dirname(page)));
  }
  const sw = add(bg.service_worker, "");
  push(sw);
  const swDir = sw === undefined ? undefined : posix.dirname(sw);
  for (let file; (file = queue.pop()) !== undefined; ) {
    let src: string;
    try {
      src = readFileSync(join(extPath, file), "utf-8");
    } catch {
      continue;
    }
    for (const m of src.matchAll(STATIC_IMPORT_RE)) push(add(m[1], posix.dirname(file)));
    // importScripts only exists in the worker and what it loads.
    if (swDir === undefined) continue;
    IMPORT_SCRIPTS_RE.lastIndex = 0;
    for (let m; (m = IMPORT_SCRIPTS_RE.exec(src)); ) {
      const open = m.index + m[0].length - 1;
      const end = matchBalancedParen(src, open);
      if (end < 0) break;
      IMPORT_SCRIPTS_RE.lastIndex = end;
      const argList = rootLiteralsFromGetURL(src.slice(open + 1, end - 1));
      for (const literal of importScriptsTargets(src, m.index, argList).literals) push(add(literal, swDir));
    }
  }
  return files;
}

// The Safari 18 port bug is specific to iframe ↔ content-script ports, reached
// via tabs.connect(tabId, {frameId}). Plain runtime.onConnect for popup↔background
// works fine in Safari, so don't warn on it (it fires on most extensions). Only
// tabs.connect — the tab/frame-targeting side — hits the bug.
const CONNECT_RE = /tabs\.connect\s*\(/;
// A listener on one of the events whose blocking response cancels, redirects or
// rewrites a request, the core of a webRequest content blocker. onAuthRequired is
// left out: password managers and proxy VPNs block it only to answer HTTP auth.
const REQUEST_BLOCKING_LISTENER_RE = /\bon(?:BeforeRequest|BeforeSendHeaders|HeadersReceived)\s*\.\s*addListener\s*\(/g;

function registersBlockingRequestListener(content: string): boolean {
  REQUEST_BLOCKING_LISTENER_RE.lastIndex = 0;
  for (let m; (m = REQUEST_BLOCKING_LISTENER_RE.exec(content)); ) {
    const open = m.index + m[0].length - 1;
    const end = matchBalancedParen(content, open);
    if (end < 0) continue;
    if (/["']blocking["']/.test(content.slice(open, end))) return true;
    REQUEST_BLOCKING_LISTENER_RE.lastIndex = end;
  }
  return false;
}

// A __MSG_name__ token, spelled the way Chrome (and resolveI18nString) accept it.
const MSG_TOKEN_RE = /__MSG_[A-Za-z0-9@][A-Za-z0-9_@]*?__/g;

function scanJsContent(content: string, rel: string, issues: Issue[], isServiceWorker: boolean, isBackground: boolean): void {
  const lineAt = makeLineResolver(content);

  const hits: Array<{ name: string; at: number; info: (typeof API_PATTERNS)[number]["info"] }> = [];
  for (const pattern of API_PATTERNS) {
    // A mention in a comment never runs; report the first one in code.
    let at = indexOfApi(content, pattern, 0);
    while (at >= 0 && inComment(content, at)) at = indexOfApi(content, pattern, at + 1);
    if (at >= 0) hits.push({ name: pattern.name, at, info: pattern.info });
  }
  for (const h of hits) {
    // A more specific match (chrome.identity.launchWebAuthFlow) subsumes the
    // generic namespace one (chrome.identity) — skip the duplicate.
    if (hits.some((o) => o !== h && o.name.startsWith(h.name + "."))) continue;
    issues.push({
      severity: h.info.severity,
      category: "api",
      message: h.info.message,
      file: rel,
      line: lineAt(h.at),
      fix: h.info.fix,
      shimmed: h.info.shimmed,
    });
  }

  // Chrome-version sniffing out of navigator.userAgent. Safari's UA has no Chrome
  // token, so the match returns null/undefined and the dependent feature silently
  // dies (e.g. download URLs built from the sniffed version). The shim appends a
  // synthetic Chrome token ONLY in content scripts running on http(s) pages — it
  // deliberately leaves popup/options/background UAs truthful (see safari-compat-shim
  // §UA spoof, guarded by `!__isExtPage`). So a sniff in extension-page code is NOT
  // resolved; flag it as a warning that still fails there.
  let ua: RegExpExecArray | null;
  UA_CHROME_SNIFF_RE.lastIndex = 0;
  while ((ua = UA_CHROME_SNIFF_RE.exec(content))) {
    const v8Probe = content.slice(Math.max(0, ua.index - 120), ua.index).includes(V8_VERSION_PROBE);
    if (!v8Probe && !inComment(content, ua.index)) break;
  }
  if (ua) {
    issues.push({
      severity: "warning",
      category: "api",
      message: "navigator.userAgent Chrome-version sniff detected; Safari's UA omits the Chrome token.",
      file: rel,
      line: lineAt(ua.index),
      fix: "The shim spoofs a Chrome token only in content scripts on http(s) pages; popup/options/background sniffs stay truthful and still fail. Remove the UA dependency.",
    });
  }

  const wr = BLOCKING_WEBREQUEST_RE.exec(content);
  // Blocking mode is opted into via the literal "blocking" string in the
  // addListener extraInfoSpec array. Match the quoted token, not the bare word
  // (which fires on comments, CSS classes, and unrelated identifiers).
  if (wr && /["']blocking["']/.test(content)) {
    // Blocking webRequest can't BLOCK in Safari, but it doesn't abort the
    // extension: the shim (and Safari's own webRequest) accept the listener
    // registration, the blocking return value is simply ignored, and every
    // other feature of the extension still works. Aborting conversion here
    // killed every ad-blocker / password-manager / VPN (Bitwarden, LastPass,
    // Honey, Urban VPN, uBlock…) — the single largest cause of "didn't convert".
    // Downgrade to a warning: the network-blocking feature degrades, the
    // extension still installs and runs. DNR migration is the real fix.
    issues.push({
      severity: "warning",
      category: "api",
      message: "Blocking webRequest detected; Safari ignores the blocking return (listeners still fire as observers). The network-modifying feature degrades, but the extension still loads.",
      file: rel,
      line: lineAt(wr.index),
      fix: "Migrate the blocking rules to declarativeNetRequest rulesets for them to actually take effect in Safari.",
      shimmed: true,
    });
  }

  if (isBackground) {
    const m = TIMER_RE.exec(content);
    if (m) {
      issues.push({
        severity: "warning",
        category: "background",
        message: "setTimeout/setInterval are unreliable in suspended Safari background contexts.",
        file: rel,
        line: lineAt(m.index),
        fix: "Use chrome.alarms for scheduled work; persist state to storage.local.",
      });
    }
  }

  // viaduct converts the MV3 service worker into a module background page, where
  // importScripts() is undefined. convertServiceWorkerToBackgroundPage() handles
  // this at staging: string-literal targets are hoisted into background.html as
  // classic <script>s before the SW module, and every call is neutralized so the
  // undefined global is never invoked. So static literals are auto-fixed (info);
  // only dynamic args (a variable/expression we can't statically hoist) lose their
  // imported code and need a manual rewrite (warning).
  // The converter neutralizes EVERY importScripts call, so a static first call
  // must not mask later dynamic ones (webpack/Workbox SWs commonly do a static
  // precache import first, then a dynamic chunk-loader call).
  // Static only when every arg is a string literal we can hoist verbatim (e.g.
  // "a.js", 'b.js'), counting runtime.getURL("x") as the literal "/x", or a loop
  // over a literal list of names, both of which the converter hoists the same way
  // (importScriptsTargets). Anything else — a variable, a concat (base + "a.js") —
  // can't be statically hoisted and silently loses its imported code, so it must
  // warn, not reassure.
  // Only the manifest-declared service worker is converted (importScripts hoisted
  // and neutralized). importScripts in any OTHER file — a genuine web worker —
  // keeps working in Safari untouched, so flagging it would be a false alarm.
  // Args are extracted with the same balanced-paren scan the converter uses
  // (matchBalancedParen); a [^)]* regex truncates at the first ")" inside an
  // argument (webpack's `importScripts(o.p+o.u(t))`) and misclassifies.
  const IS_OPEN_RE = /\bimportScripts\s*\(/g;
  let isFirstAt = -1;
  let isDynamicAt = -1;
  if (isServiceWorker) for (let m; (m = IS_OPEN_RE.exec(content)); ) {
    if (isFirstAt === -1) isFirstAt = m.index;
    const end = matchBalancedParen(content, m.index + m[0].length - 1);
    if (end < 0) break;
    const argList = rootLiteralsFromGetURL(content.slice(m.index + m[0].length, end - 1));
    IS_OPEN_RE.lastIndex = end;
    if (argList.trim() !== "" && importScriptsTargets(content, m.index, argList).dynamic) {
      isDynamicAt = m.index;
      break;
    }
  }
  // A dynamic call that is webpack's worker chunk loader is handled: the converter
  // pre-registers the bundle's async chunks in background.html (matching the
  // webpackChunk global), so r.e() finds them loaded and never calls importScripts.
  // Only a NON-webpack dynamic call still means dead code in the converted page.
  const WEBPACK_CHUNK_GLOBAL_RE = /(?:globalThis|self|window)\s*(?:\.\s*webpackChunk[$\w]*|\[\s*["']webpackChunk[^"'\\]*["']\s*\])\s*=(?!=)/;
  if (isFirstAt !== -1) {
    issues.push(isDynamicAt !== -1 ? (WEBPACK_CHUNK_GLOBAL_RE.test(content) ? {
      severity: "info",
      category: "background",
      message: "Dynamic importScripts() is webpack's worker chunk loader; the bundle's async chunks are pre-registered in background.html so chunk loading keeps working.",
      file: rel,
      line: lineAt(isDynamicAt),
    } : {
      severity: "warning",
      category: "background",
      message: "importScripts() with a dynamic (non-literal) argument can't be hoisted; the imported code won't run in the converted background page.",
      file: rel,
      line: lineAt(isDynamicAt),
      fix: 'Replace the dynamic importScripts(expr) with static ES imports (import "./a.js";) at the top of the worker.',
    }) : {
      severity: "info",
      category: "background",
      message: "importScripts() targets are auto-hoisted into background.html as classic scripts; the calls are neutralized.",
      file: rel,
      line: lineAt(isFirstAt),
    });
  }

  const cm = CONNECT_RE.exec(content);
  if (cm) {
    issues.push({
      severity: "warning",
      category: "safari18",
      message: "Safari 18: tabs.connect/onConnect fail for iframe ↔ content-script ports.",
      file: rel,
      line: lineAt(cm.index),
      fix: "Use contentWindow.postMessage from the page, then runtime.sendMessage from the iframe.",
    });
  }
}

/**
 * Single-pass source scan: walks the extension once, reads each file once, and
 * runs every disk-backed check (unsupported chrome.* APIs, blocking webRequest,
 * background timers, Safari 18 port gaps, favicon access, _locales consistency,
 * iOS caveats).
 */
export function scanExtension(extPath: string, manifest: Manifest, platforms: Platforms): Issue[] {
  const issues: Issue[] = [];

  // Declared icon paths that don't exist on disk → Safari fails to load the
  // extension (and the App Store rejects the upload). Collect every referenced
  // icon path from manifest.icons and each action's default_icon, then flag the
  // missing ones. Web-accessible/CSS icons aren't checked — only manifest-declared.
  const iconPaths = new Set<string>();
  for (const p of Object.values(manifest.icons ?? {})) {
    if (typeof p === "string") iconPaths.add(p);
  }
  for (const a of [manifest.action, manifest.browser_action, manifest.page_action]) {
    const di = (a as { default_icon?: unknown } | undefined)?.default_icon;
    if (typeof di === "string") iconPaths.add(di);
    else if (di && typeof di === "object") {
      for (const p of Object.values(di as Record<string, unknown>)) {
        if (typeof p === "string") iconPaths.add(p);
      }
    }
  }
  for (const p of iconPaths) {
    if (!existsSync(join(extPath, p))) {
      issues.push({
        severity: "error",
        category: "icons",
        message: `Declared icon "${p}" is missing from the package; Safari will fail to load the extension.`,
        file: "manifest.json",
        fix: "Add the icon file, or remove the reference from manifest.json.",
      });
      continue;
    }
    // Safari's extension toolbar/store pipeline only renders PNG icons; an .svg/.webp/.jpg
    // icon loads in Chrome but shows a blank glyph in Safari (and the App Store rejects it).
    // Sniff off the basename — a dot in a directory name ("assets.v2/icon48")
    // must not read as a bogus file extension.
    const base = p.slice(p.lastIndexOf("/") + 1);
    const dot = base.lastIndexOf(".");
    const ext = dot >= 0 ? base.slice(dot).toLowerCase() : "";
    if (ext && ext !== ".png") {
      issues.push({
        severity: "warning",
        category: "icons",
        message: `Icon "${p}" is ${ext}; Safari only renders PNG icons (Chrome accepts more formats).`,
        file: "manifest.json",
        fix: "Convert the icon to PNG and update the manifest path.",
      });
    }
  }

  // Manifest-referenced files that don't exist on disk → Safari silently drops the
  // content script / fails to load the page. Collected as {path → where} so a
  // missing file is reported once with a useful location. Only author-declared
  // paths are checked here (analyze runs on the raw manifest, before the converter
  // injects its own shim/polyfill/bridge scripts — so no false positives on those).
  const refs = new Map<string, string>();
  const addRef = (p: unknown, where: string) => {
    if (typeof p === "string" && p && !refs.has(p)) refs.set(p, where);
  };
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  // arr()/typeof guards keep a malformed manifest (non-array js/scripts, etc.) from
  // crashing the scan — Chrome would reject it, but the converter should report.
  arr(manifest.content_scripts).forEach((cs: any, i) => {
    for (const j of arr(cs?.js)) addRef(j, `content_scripts[${i}].js`);
    for (const c of arr(cs?.css)) addRef(c, `content_scripts[${i}].css`);
  });
  for (const b of arr(manifest.background?.scripts)) addRef(b, "background.scripts");
  addRef(manifest.background?.service_worker, "background.service_worker");
  addRef(manifest.background?.page, "background.page");
  for (const a of [manifest.action, manifest.browser_action, manifest.page_action]) {
    addRef((a as { default_popup?: unknown } | undefined)?.default_popup, "action.default_popup");
  }
  addRef(manifest.options_page, "options_page");
  addRef(manifest.options_ui?.page, "options_ui.page");
  addRef(manifest.devtools_page, "devtools_page");
  for (const p of arr(manifest.sandbox?.pages)) addRef(p, "sandbox.pages");
  for (const [p, where] of refs) {
    // HTML page references may carry a #fragment or ?query (e.g.
    // "devpanel.html#popup"); the browser resolves those at load, so strip them
    // before checking the file on disk or a valid page reads as "missing".
    const filePart = p.split(/[#?]/)[0];
    if (!existsSync(join(extPath, filePart))) {
      issues.push({
        severity: "error",
        category: "manifest",
        message: `${where} references "${p}", which is missing from the package.`,
        file: "manifest.json",
        fix: "Safari silently drops the script/page for a missing file; add it or remove the reference.",
      });
    }
  }

  // A non-string default_locale (a number, an object) is a manifest Chrome refuses to
  // load; report it rather than hand it to path joins below, which would throw.
  const defaultLocale = typeof manifest.default_locale === "string" ? manifest.default_locale : undefined;
  if (manifest.default_locale !== undefined && defaultLocale === undefined) {
    issues.push({
      severity: "error",
      category: "i18n",
      message: `default_locale must be a string naming a _locales subfolder, not ${JSON.stringify(manifest.default_locale)}.`,
      file: "manifest.json",
      fix: 'Set default_locale to a locale folder name such as "en".',
    });
  }

  // _locales dir present but no default_locale → Chrome AND Safari reject the load.
  if (existsSync(join(extPath, "_locales")) && (manifest.default_locale === undefined || defaultLocale === "")) {
    issues.push({
      severity: "error",
      category: "i18n",
      message: "_locales/ is present but default_locale is missing; the extension will fail to load.",
      file: "manifest.json",
      fix: "Add a default_locale key matching one of your _locales subfolders.",
    });
  }

  // default_locale set → its _locales/<locale>/messages.json must exist and parse,
  // or the load fails with an opaque error.
  if (defaultLocale) {
    const msgs = join(extPath, "_locales", defaultLocale, "messages.json");
    if (!existsSync(msgs)) {
      issues.push({
        severity: "error",
        category: "i18n",
        message: `default_locale "${defaultLocale}" has no _locales/${defaultLocale}/messages.json.`,
        file: "manifest.json",
        fix: "Create the messages.json for the default locale, or change default_locale to an existing one.",
      });
    } else {
      try {
        parseJsonc(readFileSync(msgs, "utf-8"));
      } catch {
        issues.push({
          severity: "error",
          category: "i18n",
          message: `_locales/${defaultLocale}/messages.json is not valid JSON; the extension will fail to load.`,
          file: `_locales/${defaultLocale}/messages.json`,
          fix: "Fix the JSON syntax.",
        });
      }
    }
  }

  // __MSG_key__ placeholders in name/description must resolve to a real message in
  // the DEFAULT locale, or Chrome AND Safari display the literal "__MSG_appName__" as
  // the extension name (and the App Store rejects a placeholder name). Use the strict
  // resolver: Chrome localizes manifest fields from default_locale only — a key that
  // exists in another locale but not the default one is still rendered literally, so
  // the lenient cross-locale resolver would hide a real failure here.
  for (const [field, raw] of [
    ["name", manifest.name],
    ["description", manifest.description],
  ] as const) {
    // Chrome substitutes a token anywhere in the string ("__MSG_appName__ Beta"),
    // so check every token, not only a whole-string placeholder.
    if (typeof raw !== "string") continue;
    // A blank message is a message: a description may be empty, a name may not.
    const blankName = field === "name" && resolveI18nStringStrict(raw, extPath, defaultLocale)?.trim() === "";
    const missing = [...new Set(raw.match(MSG_TOKEN_RE) ?? [])].filter(
      (token) => blankName || resolveI18nStringStrict(token, extPath, defaultLocale) === undefined,
    );
    if (missing.length > 0) {
      issues.push({
        severity: "error",
        category: "i18n",
        message: `manifest.${field} uses "${raw}" but no matching message exists in _locales; Safari shows the literal placeholder.`,
        file: "manifest.json",
        fix: `Add the ${missing.map((t) => `"${t.slice(6, -2)}"`).join(", ")} key${missing.length > 1 ? "s" : ""} to _locales/<default_locale>/messages.json, or use a plain string.`,
      });
    }
  }

  // Content blockers whose core is blocking webRequest do not block in Safari:
  // WebKit decides each network request before extension JS runs and ignores the
  // blocking return value. Unlike the generic per-file "blocking webRequest"
  // warning (scanJsContent), this is a class-level ERROR — for an ad/tracker
  // blocker, blocking IS the product, so a bundle that installs but blocks nothing
  // is a misleading failure. Gate narrowly so a password manager or proxy VPN does
  // not trip it, and skip extensions that already ship declarativeNetRequest (the
  // DNR path works in Safari). The manifest alone can't tell them apart: an MV2
  // password manager asks for webRequestBlocking and injects autofill on every
  // site, but only blocks onAuthRequired to answer HTTP auth. So the manifest gate
  // picks candidates here, and the error waits for source that registers a
  // blocking listener on an event that can cancel or rewrite requests.
  const cbPerms = [
    ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
    ...(Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : []),
  ];
  // A DNR permission counts as much as a static ruleset: extensions that build their
  // rules at runtime (updateDynamicRules/updateSessionRules) ship no rule_resources at
  // all, and the transform maps the Safari-rejected declarativeNetRequestWithHostAccess
  // token back onto plain declarativeNetRequest, so their blocking path survives too.
  const ruleResources = manifest.declarative_net_request?.rule_resources;
  const hasDnr =
    (Array.isArray(ruleResources) && ruleResources.length > 0) ||
    cbPerms.some((p) => typeof p === "string" && p.startsWith("declarativeNetRequest"));
  let blockerCandidate = false;
  if (cbPerms.includes("webRequestBlocking") && !hasDnr) {
    // <all_urls> or an http(s)/any-scheme host wildcard = web-wide blocking intent.
    const BROAD_HOST = /^(?:<all_urls>|\*:\/\/\*\/\*|https?:\/\/\*\/\*)$/;
    const hostStrings = [
      ...(Array.isArray(manifest.host_permissions) ? manifest.host_permissions : []),
      ...cbPerms, // MV2 carries host patterns in permissions
      ...arr(manifest.content_scripts).flatMap((cs: any) => arr(cs?.matches)),
    ].filter((s): s is string => typeof s === "string");
    blockerCandidate = hostStrings.some((h) => BROAD_HOST.test(h));
  }
  // Where the error goes once the source scan confirms it, so it keeps its place
  // among the manifest-level issues.
  const blockerAt = issues.length;
  let blocksRequests = false;

  // Manifest-relative SW path, used to gate the importScripts checks to the one
  // file the converter actually rewrites.
  const swRel = typeof manifest.background?.service_worker === "string"
    ? manifest.background.service_worker.replace(/^\.?\//, "")
    : undefined;
  const backgroundFiles = backgroundScriptPaths(extPath, manifest);

  let faviconNoted = false;
  let extUrlNoted = false;
  let chromeSettingsNoted = false;
  for (const file of walkFiles(extPath, [".js", ".mjs", ".html", ".css"])) {
    const isJs = file.endsWith(".js") || file.endsWith(".mjs");
    // html/css files are only read for the once-per-extension favicon,
    // hardcoded-extension-URL, and chrome://settings checks; skip them once all
    // three have been satisfied.
    if (!isJs && faviconNoted && extUrlNoted && chromeSettingsNoted) continue;
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    const rel = relative(extPath, file);
    // One lazy newline index per file, shared by all checks below (each builds its
    // offset table on first call, then reuses it).
    const lineAt = makeLineResolver(content);

    // _favicon / chrome://favicon has no Safari equivalent. One note is enough.
    if (!faviconNoted) {
      const m = FAVICON_RE.exec(content);
      if (m) {
        faviconNoted = true;
        issues.push({
          severity: "warning",
          category: "api",
          message: "Favicon access via chrome://favicon / _favicon has no Safari equivalent.",
          file: rel,
          line: lineAt(m.index),
          fix: "Fetch favicons directly (e.g. <link> from the page) or drop the favicon UI.",
          extensionWide: true,
        });
      }
    }

    // A hardcoded chrome-extension://<id>/ URL breaks under Safari's per-install
    // random origin. One note is enough to surface the whole class.
    if (!extUrlNoted) {
      const m = HARDCODED_EXT_URL_RE.exec(content);
      if (m) {
        extUrlNoted = true;
        issues.push({
          severity: "warning",
          category: "api",
          message: "Hardcoded chrome-extension://<id> URL found; Safari uses a different per-install origin, so it will not resolve.",
          file: rel,
          line: lineAt(m.index),
          fix: "Build extension URLs with chrome.runtime.getURL(path) instead of hardcoding the id.",
          extensionWide: true,
        });
      }
    }

    // A link to chrome://extensions/shortcuts or chrome://settings — no such page
    // in Safari. The shim swallows the navigation, but flag it so the author wires
    // their own shortcut/settings affordance. One note covers the class.
    if (!chromeSettingsNoted) {
      const m = CHROME_SETTINGS_URL_RE.exec(content);
      if (m) {
        chromeSettingsNoted = true;
        issues.push({
          severity: "warning",
          category: "api",
          // The matched URL stays out of the message: which of the two the scan
          // meets first is incidental, and the message is part of the baseline key.
          message: "Link to chrome://extensions or chrome://settings has no Safari equivalent (no chrome://extensions/shortcuts or settings page).",
          file: rel,
          line: lineAt(m.index),
          fix: "Shortcuts are edited in Safari → Settings → Extensions; show that hint instead of linking the chrome:// page (the shim swallows the dead navigation).",
          extensionWide: true,
        });
      }
    }

    if (isJs) {
      const relPosix = rel.split("\\").join("/");
      scanJsContent(content, rel, issues, relPosix === swRel, backgroundFiles.has(relPosix));
      if (blockerCandidate && !blocksRequests) blocksRequests = registersBlockingRequestListener(content);
    }
  }

  if (blocksRequests) {
    issues.splice(blockerAt, 0, {
      severity: "error",
      category: "content-blocker",
      message:
        "This is a content blocker built on blocking webRequest, and network blocking will NOT work in Safari (WebKit decides each request before extension JS runs and ignores the blocking return). The extension still installs and its cosmetic/element-hiding features still run.",
      file: "manifest.json",
      fix: "Blocking webRequest cannot block in Safari and no shim can change that. For real ad/tracker blocking, convert the extension's declarativeNetRequest build instead, such as uBlock Origin Lite (uBOL), which Safari honors.",
    });
  }

  if (platforms === "ios" || platforms === "all") {
    issues.push({
      severity: "info",
      category: "ios",
      message: "Targeting iOS/iPadOS: popup/options UI must be responsive; side-by-side layouts break on small screens.",
      file: "manifest.json",
      fix: "Add responsive CSS; test in Safari on iOS. Distribution is App Store only (no dev-direct for end users).",
    });
    const allPerms = [
      ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
      ...(Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : []),
    ];
    const platformGated = ["contextMenus", "notifications", "downloads", "cookies"].filter((p) => allPerms.includes(p));
    if (platformGated.length) {
      issues.push({
        severity: "info",
        category: "ios",
        message: `Some APIs (${platformGated.join(", ")}) behave differently or are gated on iOS.`,
        file: "manifest.json",
        fix: "Feature-detect and gate per platform; don't assume macOS parity on iOS.",
      });
    }
  }

  return issues;
}
