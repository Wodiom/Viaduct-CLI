import { cpSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync, lstatSync, statSync, realpathSync, copyFileSync } from "node:fs";
import { basename, join, dirname, resolve, relative, sep, posix } from "node:path";
import { cleanExtendedAttributes, makeWritable } from "./extract.js";
import { parseJsonc } from "../manifest/manifest.js";
import { walkCode } from "../runtime/js-source.js";
import type { Manifest } from "../types.js";
import { backgroundScriptPaths, resolveScriptRef } from "../runtime/background-files.js";

/** Names/globs excluded from the clean staged extension. */
const EXCLUDE_EXACT = new Set([
  ".DS_Store",
  "__MACOSX",
  ".git",
  ".gitignore",
  ".github",
  ".svn",
  "node_modules",
  "_metadata", // Chrome Web Store signing metadata
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "tsconfig.json",
]);

// Suffixes and doc names describe files. A directory that carries one ("changelog/" with
// the release-notes pages the background opens, "license/", "parser.ts/") is the
// extension's own and ships.
const EXCLUDE_SUFFIX = [".ts", ".tsx", ".md", ".log"];
// A source map carries the name of the file it maps. Any other .map is data: Adblock Plus
// and AdBlock keep a "<ruleset id>.map" next to each ruleset, from filter text to rule id,
// and fetch it by a computed path.
const SOURCE_MAP_RE = /\.(?:[cm]?[jt]sx?|css|scss|sass|less|wasm)\.map$/i;
// Doc/config files: bare name or name + extension only (e.g. "LICENSE",
// "LICENSE.txt"), never a prefix match — that would drop legit runtime files
// like "LICENSE_KEY.js" or "READMExporter.js".
// Only doc-typed variants (or the bare name). A runtime file that merely shares
// the name — changelog.html, license.js, Changelog.json — must ship, or it 404s
// at runtime (only manifest-referenced paths are otherwise protected).
const EXCLUDE_DOC_RE = /^(README|CHANGELOG|LICENSE)(\.(txt|md|markdown|rst|adoc))?$/i;
const EXCLUDE_DOTFILE = [".eslint", ".prettier"];

function shouldExclude(name: string, isDirectory: boolean): boolean {
  if (EXCLUDE_EXACT.has(name)) return true;
  if (EXCLUDE_DOTFILE.some((p) => name.startsWith(p))) return true;
  if (isDirectory) return false;
  return EXCLUDE_SUFFIX.some((s) => name.endsWith(s)) || SOURCE_MAP_RE.test(name) || EXCLUDE_DOC_RE.test(name);
}

const isExcludedPath = (rel: string, isDirectory = false): boolean =>
  rel.split("/").some((name, i, parts) => shouldExclude(name, isDirectory || i < parts.length - 1));

// The exclusion list goes by name, but an unbundled extension can load files under
// those names at runtime: popup.html with
// <script src="node_modules/webextension-polyfill/dist/browser-polyfill.js">, the same
// file through importScripts in the worker, or a "what's new" page fetching
// getURL("CHANGELOG.md"). Dropping them breaks the extension (importScripts throwing
// kills the worker) with nothing at build time to say why. So the extension's own
// pages, scripts and stylesheets are scanned for literal references, and an excluded
// file they name is kept. Files kept this way are scanned too, so a kept ES module's
// own imports come along.
//
// Symlinks are the other thing staging leaves out, whatever their name, and a file only
// reachable through one goes the same way: it is kept if the extension names it.
//
// Literal matching, not a parser: HTML src/href, string-literal importScripts,
// import/export specifiers, getURL/fetch/import() with a literal argument, CSS url()
// and @import. A computed path is missed. A false match only keeps a file that exists
// and was literally named, which costs a few bytes.
const SCANNED_EXTS = [".html", ".htm", ".js", ".mjs", ".css"];
const LIT = `("[^"\\n]*"|'[^'\\n]*'|\`[^\`$\\n]*\`)`;
const HTML_ATTR_REF_RE = /\b(?:src|href)\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi;
const JS_REF_RES = [
  new RegExp(String.raw`\b(?:getURL|fetch|import)\s*\(\s*` + LIT, "g"),
  new RegExp(String.raw`(?:\bfrom|\bimport)\s*` + LIT, "g"),
];
const IMPORT_SCRIPTS_RE = /\bimportScripts\s*\(([^()]*)\)/g;
const STRING_LIT_RE = new RegExp(LIT, "g");
const CSS_REF_RES = [/\burl\(\s*("[^"\n]*"|'[^'\n]*'|[^)\s"'`]+)\s*\)/gi, new RegExp(String.raw`@import\s+` + LIT, "g")];

function literalRefs(text: string, ext: string): string[] {
  const refs: string[] = [];
  const collect = (re: RegExp) => { for (const m of text.matchAll(re)) refs.push(m[1]); };
  const isHtml = ext === ".html" || ext === ".htm";
  if (isHtml) collect(HTML_ATTR_REF_RE);
  if (isHtml || ext === ".css") CSS_REF_RES.forEach(collect);
  if (ext !== ".css") {
    JS_REF_RES.forEach(collect);
    for (const m of text.matchAll(IMPORT_SCRIPTS_RE)) for (const s of m[1].matchAll(STRING_LIT_RE)) refs.push(s[1]);
  }
  return refs.map((r) => (/^["'`]/.test(r) ? r.slice(1, -1) : r));
}

/** Root-relative paths a literal reference from `fromRel` could point at (its dir, then the root). */
function refCandidates(fromRel: string, ref: string): string[] {
  let p = ref.trim();
  if (!p || p.includes("${") || p.startsWith("#") || p.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(p)) return [];
  p = p.split(/[?#]/)[0].replace(/\\/g, "/");
  try { p = decodeURIComponent(p); } catch { /* keep it raw */ }
  const bases = p.startsWith("/") ? [""] : [posix.dirname(fromRel), ""];
  p = p.replace(/^\/+/, "");
  const out: string[] = [];
  for (const base of bases) {
    const c = posix.normalize(posix.join(base, p));
    if (c === "." || c === ".." || c.startsWith("../") || c.endsWith("/")) continue;
    out.push(c);
  }
  return out;
}

/**
 * Files staging leaves out, by name or because a symlink leads to them, that the
 * extension's own pages, scripts or stylesheets reference. Includes a symlink whose
 * target is gone, for the caller to report. `root` must be a real path.
 */
function referencedExcludedPaths(root: string, keep: Set<string>): string[] {
  const scanned = (rel: string) => SCANNED_EXTS.includes(posix.extname(rel).toLowerCase());
  const queue: string[] = [];
  const walk = (dir: string, relDir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || shouldExclude(entry.name, entry.isDirectory())) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile() && scanned(rel)) queue.push(rel);
    }
  };
  walk(root, "");
  for (const k of keep) if (isExcludedPath(k) && scanned(k)) queue.push(k);

  const found = new Set<string>();
  for (let rel = queue.pop(); rel !== undefined; rel = queue.pop()) {
    let text: string;
    try { text = readFileSync(join(root, rel), "utf-8"); } catch { continue; }
    for (const ref of literalRefs(text, posix.extname(rel).toLowerCase())) {
      for (const c of refCandidates(rel, ref)) {
        if (found.has(c) || keep.has(c)) continue;
        const file = join(root, c);
        try {
          if (!statSync(file).isFile()) continue;
          if (!isExcludedPath(c) && realpathSync(file) === file) continue;
        } catch {
          try { if (!lstatSync(file).isSymbolicLink()) continue; } catch { continue; }
        }
        found.add(c);
        if (scanned(c)) queue.push(c);
      }
    }
  }
  return [...found];
}

/**
 * Copy the extension into stageDir, dropping dev cruft and store metadata.
 * The manifest + shim are written separately by the caller afterward.
 * stageDir is recreated fresh each run.
 *
 * `keep` is a set of manifest-relative paths (forward-slash) that the manifest
 * declares as runtime assets; these are copied even if their name matches an
 * exclusion rule — otherwise a web-accessible LICENSE.txt or a .map served to a
 * page would be dropped and 404 in Safari. Excluded files the extension's own code
 * references are kept the same way (see referencedExcludedPaths).
 */
// Returns the referenced asset paths that could NOT be staged (a kept symlink
// whose target escaped the tree, vanished, or failed to copy). The caller warns on
// these — otherwise they 404 in Safari with no build-time signal.
export function stageExtension(sourceDir: string, stageDir: string, manifestKeep: Set<string> = new Set()): string[] {
  if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  // Copy from the realpath'd root. resolve() doesn't collapse symlinks, and when the
  // input directory itself is a link (or the manifest subdir it was resolved to),
  // cpSync copies the link instead of its contents and fails with EEXIST on the
  // stage dir. It is also what the kept-symlink containment check below compares
  // against: realpathSync(srcLink) collapses symlinked ancestors, so on macOS where
  // scratch dirs live under /tmp (a symlink to /private/tmp), an in-tree target would
  // realpath to /private/... and fail a check against the unresolved root.
  let root = resolve(sourceDir);
  try { root = realpathSync(root); } catch { /* source missing → cpSync errors anyway */ }
  const keep = new Set([...manifestKeep, ...referencedExcludedPaths(root, manifestKeep)]);
  cpSync(root, stageDir, {
    recursive: true,
    filter: (src) => {
      const rel = relative(root, resolve(src)).split(sep).join("/");
      if (rel === "") return true; // the stage root itself
      // Never copy symlinks into the package. cpSync reproduces them verbatim, so a
      // link in the source (evil.txt -> /etc/hosts) would ship a dangling/absolute
      // link that leaks the build host's layout and 404s in Safari. Drop them.
      // lstat can throw on a broken/racing entry; an unguarded throw here escapes the
      // filter and aborts the whole copy with an opaque ENOENT — exclude on error.
      let st;
      try { st = lstatSync(src); } catch { return false; }
      if (st.isSymbolicLink()) return false;
      // A manifest-referenced path is always kept, even under an excluded ancestor.
      if (keep.has(rel)) return true;
      // Excluded if its own name OR any ancestor segment is excluded — this stops a
      // file like _metadata/junk.js (parent excluded) from riding in just because
      // its own basename is clean.
      if (isExcludedPath(rel, st.isDirectory())) {
        // Still allow an excluded directory to be entered when a kept path lives
        // inside it; cpSync won't recurse otherwise and the kept child is lost.
        const asDir = rel + "/";
        for (const k of keep) if (k.startsWith(asDir)) return true;
        return false;
      }
      return true;
    },
  });

  // The filter above drops ALL symlinks (verbatim-copied links 404 in Safari and
  // leak the build host's layout). But a manifest-referenced asset that happens to
  // be a symlink in the source (common with pnpm/monorepo asset linking) is a real
  // runtime dependency — dropping it 404s the page that needs it. For kept paths
  // only, dereference the link and copy the actual target file (staying inside the
  // source tree) so the bytes ship without the dangling-link hazard.
  const dropped: string[] = [];
  for (const rel of keep) {
    const srcLink = join(root, rel);
    let lst;
    try { lst = lstatSync(srcLink); } catch { continue; }
    // Skip only when it's a plain file cpSync already staged. A non-link that never
    // got staged means an ancestor directory was a symlink (dropped by the filter),
    // so fall through and dereference it via realpathSync below.
    if (!lst.isSymbolicLink() && existsSync(join(stageDir, rel))) continue;
    let target;
    try {
      target = realpathSync(srcLink);
      // Only follow links whose target stays inside the source tree.
      if (target !== root && !target.startsWith(root + sep)) { dropped.push(rel); continue; }
      if (!statSync(target).isFile()) { dropped.push(rel); continue; }
    } catch { dropped.push(rel); continue; }
    const dest = join(stageDir, rel);
    try { mkdirSync(dirname(dest), { recursive: true }); copyFileSync(target, dest); }
    catch { dropped.push(rel); }
  }

  makeWritable(stageDir);
  cleanExtendedAttributes(stageDir);
  return dropped;
}

const SOURCEMAP_RE = /^[ \t]*\/\/[#@] sourceMappingURL=(\S+)[ \t]*\r?$/gm;

// Safari drops the LAST entry of _locales/<locale>/messages.json. Live on
// Tampermonkey: `v0version0` ("v$version$") is the final message and getMessage
// returned "" for it in every form — no substitution, string substitution, array
// substitution — while `top_level_await`, the entry immediately before it, resolved
// fine. Nothing about the entry is special (its neighbours past the same byte offset
// work, and other placeholder messages work); it is dropped for being last. The
// extension then falls back to displaying the raw message key, which is how the
// Tampermonkey dashboard came to render a literal "v0version0" as its version.
//
// Append a sacrificial message so the extension's own last string is no longer last.
// The insert is textual, before the closing brace, so every existing byte (formatting,
// escapes, unicode) survives exactly as shipped. Returns files modified.
const LOCALE_TAIL_GUARD = "viaduct_locale_tail_guard";

export function guardLocaleTailMessage(stageDir: string): number {
  const localesDir = join(stageDir, "_locales");
  if (!existsSync(localesDir)) return 0;
  let modified = 0;
  for (const entry of readdirSync(localesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(localesDir, entry.name, "messages.json");
    if (!existsSync(file)) continue;
    let raw: string;
    let rewritten = false;
    try {
      raw = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    // Only touch a catalog we can confirm is a non-empty JSON object — a broken or
    // empty one has no last message to lose, and rewriting it could only make things
    // worse. A leading BOM is fine (Chrome accepts it, and many catalogs ship one), and
    // the textual insert below keeps it.
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch {
      // Chrome also accepts comments in a catalog. Safari doesn't: it drops the whole
      // file, so every getMessage is "" and a __MSG_ name leaves the manifest without
      // one. Write those back as plain JSON (a trailing comma goes the same way).
      try {
        parsed = parseJsonc(raw);
      } catch {
        continue;
      }
      raw = JSON.stringify(parsed, null, 2);
      rewritten = true;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const keys = Object.keys(parsed as Record<string, unknown>);
    if (keys.length === 0) continue;
    if (keys[keys.length - 1] !== LOCALE_TAIL_GUARD) {
      const close = raw.lastIndexOf("}");
      raw = raw.slice(0, close) + `,"${LOCALE_TAIL_GUARD}":{"message":"viaduct"}` + raw.slice(close);
    } else if (!rewritten) continue;
    writeFileSync(file, raw, "utf-8");
    modified++;
  }
  return modified;
}

export function walkScripts(dir: string, acc: string[] = [], exts: string[] = [".js", ".mjs"]): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith("__MACOSX")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkScripts(full, acc, exts);
    else if (entry.isFile() && exts.some((e) => entry.name.toLowerCase().endsWith(e))) acc.push(full);
  }
  return acc;
}

/**
 * Strip `//# sourceMappingURL=…` comments that point at a .map file no longer
 * present in the staged extension (stageExtension leaves source maps out).
 * A dangling reference makes Safari's Web Inspector emit a 404 for the missing
 * map on every load. Only strips refs whose target is gone and is a local path —
 * data: URIs (inline maps) and existing maps are left untouched. Returns the
 * number of files modified.
 */
export function stripDanglingSourcemaps(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    let changed = false;
    const next = content.replace(SOURCEMAP_RE, (whole, url: string) => {
      if (url.startsWith("data:")) return whole; // inline map, self-contained
      // Resolve relative to the script; keep the ref if the map actually shipped.
      const mapPath = resolve(dirname(file), url);
      if (existsSync(mapPath)) return whole;
      changed = true;
      return "";
    });
    if (changed) {
      writeFileSync(file, next, "utf-8");
      modified++;
    }
  }
  return modified;
}

// Safari's `chrome.scripting` (and `chrome.runtime` etc.) are EXOTIC, IMMUTABLE host
// slots: the shim cannot install the `ExecutionWorld`/`RegistrationWorld` enum objects
// onto them (assign/defineProperty are silent no-ops, delete re-materializes the empty
// native slot — proven live). Bundles read e.g. `chrome.scripting.ExecutionWorld.ISOLATED`
// at runtime and get `undefined.ISOLATED` → TypeError that aborts the call (Bitwarden:
// "undefined is not an object (evaluating 'chrome.scripting.ExecutionWorld.ISOLATED')").
// Since the enum members are fixed string constants, rewrite the reads to their literal
// values directly in the staged source. Covers chrome|browser, dot or ["bracket"] access
// for the namespace step, and the two enums Safari omits. Returns files modified.
//
// Literal-substitution, not a JS parser. These enums are only ever read as
// `.ExecutionWorld.<MEMBER>` member chains in real bundles (verified across the corpus);
// a regex is enough and can't mangle unrelated code. If a bundle ever aliased the enum
// object itself (`const W = chrome.scripting.ExecutionWorld`) we'd need AST work — add
// then.
// ExecutionWorld and RegistrationWorld are identical enums whose value === member
// name, so this is just an allowlist of valid members (any unknown member is left
// untouched). If a future enum ever has value !== name, switch back to a name→value map.
const ENUM_MEMBERS = new Set(["ISOLATED", "MAIN"]);
// e.g.  chrome.scripting.ExecutionWorld.ISOLATED  |  browser["scripting"].RegistrationWorld.MAIN
// (?<![\w$.]) plus the optional global prefix: `self.chrome.scripting...` must be
// consumed WHOLE (matching from `chrome` would leave `self."ISOLATED"` — a
// SyntaxError), while `myObj.chrome.scripting...` must not match at all.
const ENUM_RE =
  /(?<![\w$.])(?:(?:self|globalThis|window)\s*\.\s*)?(?:chrome|browser)\s*(?:\.\s*scripting|\[\s*["']scripting["']\s*\])\s*\.\s*(ExecutionWorld|RegistrationWorld)\s*\.\s*([A-Z_]+)\b/g;

export function inlineImmutableEnums(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    let changed = false;
    const next = content.replace(ENUM_RE, (whole, _enumName: string, member: string) => {
      if (!ENUM_MEMBERS.has(member)) return whole; // unknown member — leave it untouched
      changed = true;
      return JSON.stringify(member); // "ISOLATED"
    });
    if (changed) {
      writeFileSync(file, next, "utf-8");
      modified++;
    }
  }
  return modified;
}

// Chrome bundles bake the literal scheme of their own pages into compiled
// platform tables and URL checks:
//   INTERNAL_PAGE_PROTOCOLS: ["chrome-extension:"]        (Tampermonkey)
//   sender.url.startsWith("chrome-extension://")           (common idiom)
// On Safari every extension page is safari-web-extension://…, so each of these
// checks is false at runtime. The damage is silent and structural: message
// dispatchers that gate privileged methods on "is the sender one of my own
// pages?" refuse every popup/options RPC, and the page waiting on the reply
// renders nothing (Tampermonkey's action popup: loadTree refused → blank).
// A chrome-extension:// URL can never legitimately occur inside Safari, so the
// literal is dead code unless rewritten. Swap the scheme token to Safari's in
// the staged sources; host/path parts of any such URL are left untouched.
// Must run BEFORE the shim/polyfill are written — those templates carry
// chrome-extension:// strings on purpose (origin spoofing) and must keep them.
//
// Token substitution, not a JS parser. Matches the scheme token
// wherever it appears (comments too — harmless). A dual-browser bundle that
// compares against BOTH schemes ends up with two equal branches; the first
// wins, same outcome either way.
//
// EXCEPT concrete-host URLs: "chrome-extension://<id>/…" (id literal or ${…}
// interpolation) is never a local check the swap can fix — Safari's page host
// is a per-install UUID, so the host part can't match regardless of scheme.
// Such literals are server-bound tokens instead, above all OAuth redirect_uris
// registered verbatim with the provider (Claude in Chrome:
// chrome-extension://<id>/oauth_callback.html); rewriting one turns a working
// login into "Redirect URI … is not supported by client". Keep them intact.
// A wildcard host ("chrome-extension://*/…", match patterns) still rewrites —
// there the scheme is the only thing that can mismatch.
const CHROME_SCHEME_RE = /(?<![-\w])chrome-extension:(?!\/\/[\w$])/g;

export function rewriteChromeSchemeLiterals(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!CHROME_SCHEME_RE.test(content)) continue;
    CHROME_SCHEME_RE.lastIndex = 0;
    writeFileSync(file, content.replace(CHROME_SCHEME_RE, "safari-web-extension:"), "utf-8");
    modified++;
  }
  return modified;
}

// Safari's runtime.sendNativeMessage/connectNative cannot be overridden in JS:
// they are custom-value slots (assignment, defineProperty and delete all report
// success and the native reads back), runtime itself is the same kind of slot on
// the root, and the one binding that IS reassignable, the global chrome/browser,
// must stay native or WebKit skips the frame at message dispatch (Safari Quirks
// E15). So the shim publishes its native-messaging bridge under two NEW members
// the extensible native runtime accepts, and the bundle's call sites are pointed
// at them here. Token substitution on the `runtime.method(` form; a destructured
// or bracket-accessed method is left alone and reaches Safari's native slot.
//
// The receiver has to be spelled `runtime` (dotted, optional-chained or
// ["runtime"]). Bundles wrap native messaging in their own classes with methods of
// the same name, and only runtime gets the bridge members: Bitwarden's
// `static connectNative(e){return …browser.runtime.connectNative(e)…}` is called as
// `WD.connectNative("com.8bit.bitwarden")`, and renaming that outer call left
// `WD.__viaductConnectNative is not a function`. An aliased runtime
// (`const r = chrome.runtime; r.connectNative()`) is missed and reaches the native
// slot, which only costs the bridge; renaming every receiver breaks wrappers outright.
// An optional call (`runtime.connectNative?.(…)`) is rewritten too.
//
// `skip` names the scripts that run without the shim (backgroundFilesWithoutShim): the
// bridge doesn't exist there, so a rewritten call throws and takes the rest of the
// background with it, while Safari's own slot at worst fails the one call.
const NATIVE_MESSAGING_CALL_RE =
  /((?<![\w$])runtime\s*(?:\?\.|\.)\s*|\[\s*(["'])runtime\2\s*\]\s*(?:\?\.|\.)\s*)(connectNative|sendNativeMessage)(\s*(?:\?\.\s*)?\()/g;

export function rewriteNativeMessagingCalls(stageDir: string, skip: ReadonlySet<string> = new Set()): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    if (skip.has(relative(stageDir, file).split(sep).join("/"))) continue;
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!NATIVE_MESSAGING_CALL_RE.test(content)) continue;
    NATIVE_MESSAGING_CALL_RE.lastIndex = 0;
    writeFileSync(
      file,
      content.replace(
        NATIVE_MESSAGING_CALL_RE,
        (_m, receiver: string, _q: string, name: string, call: string) =>
          `${receiver}__viaduct${name[0].toUpperCase()}${name.slice(1)}${call}`,
      ),
      "utf-8",
    );
    modified++;
  }
  return modified;
}

// `chrome-extension://__MSG_@@extension_id__/…` is how a bundle points at its own
// files from CSS (and from markup), because the browser resolves @@extension_id at
// load time. Safari DOES substitute the placeholder — with the per-install UUID —
// but leaves the scheme alone, so the request goes out as
// chrome-extension://<uuid>/… from an https page and WebKit blocks every one:
// "requested insecure content … must be served over HTTPS". Live: Cloaked's
// content.css, 18 blocked webfonts on each injection into my.cloaked.com, which is
// also what buried its console.
//
// CHROME_SCHEME_RE skips this (its host guard can't tell a placeholder from a real
// id), and it has to: a concrete-host URL may be an OAuth redirect_uri registered
// with the provider. A placeholder host never is — nothing outside the browser can
// resolve it — so the scheme is safe to fix here. Covers CSS, which the script-only
// rewrites never see.
const EXT_ID_PLACEHOLDER_RE = /chrome-extension:(?=\/\/__MSG_@@extension_id__\b)/g;

export function rewriteExtensionIdPlaceholderUrls(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir, [], [".js", ".mjs", ".css", ".html", ".htm"])) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!content.includes("chrome-extension://__MSG_@@extension_id__")) continue;
    writeFileSync(file, content.replace(EXT_ID_PLACEHOLDER_RE, "safari-web-extension:"), "utf-8");
    modified++;
  }
  return modified;
}

// Bundles route extension-page ports (popup / side panel / devtools) by testing the
// sender's URL against a RegExp built from chrome.runtime.id:
//   new RegExp(chrome.runtime.id + "/src/popup.html").test(port.sender.url)
// On Chrome that works because runtime.id IS the host of every extension URL. On Safari
// it CANNOT: runtime.id is the App-Extension BUNDLE id ("com.x.Extension (TEAM)"), while
// sender.url's host is the per-install UUID — two different strings, and the bundle id even
// contains regex metacharacters. Safari exposes chrome.runtime.id as a frozen/exotic slot
// (assignment AND defineProperty silently no-op, and chrome.runtime itself can't be replaced
// — all proven live), so the shim cannot fix runtime.id at runtime. The port is never
// routed → the bg posts no reply → the popup's init RPC never resolves (e.g. Grammarly hangs
// on "starting…").
//
// Fix at conversion time: drop the `runtime.id +` prefix so the matcher becomes
//   new RegExp("/src/popup.html").test(sender.url)
// which is host-agnostic and matches the real Safari URL (any UUID host, and tolerant of
// Safari's "?tabId=N" query — the path substring still matches). It stays path-specific, so
// popup/sidePanel/devtools matchers remain distinct and content-script URLs don't match.
//
// Literal substitution, not a JS parser. Targets the exact, common shape
// `new RegExp(<chrome|browser>[.|["..."]]runtime.id + "<path>")`. A bundle that built the
// pattern some other way (string concat into a var first) would need AST work — add then.
const RUNTIME_ID_URL_RE =
  /new\s+RegExp\s*\(\s*(?:chrome|browser|self|globalThis|window)?\s*(?:\.\s*chrome|\.\s*browser)?\s*\.\s*runtime\s*\.\s*id\s*\+\s*(["'])((?:\\.|(?!\1).)*)\1\s*\)/g;

export function rewriteRuntimeIdUrlMatchers(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    let changed = false;
    const next = content.replace(RUNTIME_ID_URL_RE, (whole, quote: string, path: string) => {
      // Only rewrite when the appended literal looks like a URL path (starts with "/").
      // That's the port-routing idiom; anything else we leave alone to stay conservative.
      if (!path.startsWith("/")) return whole;
      changed = true;
      return "new RegExp(" + quote + path + quote + ")";
    });
    if (changed) {
      writeFileSync(file, next, "utf-8");
      modified++;
    }
  }
  return modified;
}

// Chrome extension pages sit in a nested browsing context, so bundles read
// `location.ancestorOrigins[0]` to learn who framed them (e.g. "am I the top-level
// extension page?"). In Safari the extension popup/options page is TOP-LEVEL, so
// ancestorOrigins is an EMPTY DOMStringList — present (the `?.` guard passes) but
// [0] is undefined, and the trailing `.includes(...)` throws at module top level.
// A module that throws before it renders leaves a blank white popup (Salesforce
// Inspector Reloaded: popup.js line 1 → empty popover).
//
// Guard the index read so the method call sees an empty string instead of undefined:
//   location.ancestorOrigins?.[0].includes(x)  ->  (location.ancestorOrigins?.[0] || "").includes(x)
//   location.ancestorOrigins[0].includes(x)    ->  (location.ancestorOrigins[0] || "").includes(x)
// "" is falsy and safely answers every string method (.includes/.indexOf/.startsWith
// → false/-1), matching what the check wants when there's no ancestor: "not framed".
//
// Literal substitution, not a JS parser. Matches the `.ancestorOrigins` access with an
// immediate `[0]` (optional-chained or plain) that is followed by a method call. Only that
// followed-by-`.`method shape can throw here; a bare `ancestorOrigins[0]` assigned to a var
// is left alone (already undefined-tolerant).
// The receiver of `.ancestorOrigins` is always a dotted-identifier Location chain
// (location, window.location, self.location, document.location, top.location), so the
// walk-back class is plain identifier chars + `.`/`?.`. It must NOT include `)` or `]`:
// a `)`/`]` in the class lets the match START mid-expression (e.g. at the `)` of
// `foo().ancestorOrigins…`), and the `|| ""` wrap then emits unbalanced `foo((…))` —
// a SyntaxError that kills the whole file. (Latent: real bundles never call-through to
// ancestorOrigins, but a token class must not be able to produce invalid output.)
//
// Found from the `.ancestorOrigins[0]` end and walked back, never by a pattern that
// starts with the receiver: `(?:[\w$.]|\?\.)+\.ancestorOrigins` retries from every
// position of every long word run and backtracks over the rest of it, which is
// quadratic. Floccus ships multi-megabyte runs of identifier characters (inlined
// data), and conversion sat in this step for over half an hour.
const ANCESTOR_INDEX_RE = /\.ancestorOrigins(?:\?\.\[0\]|\[0\])(?=\s*\.)/g;

/** Start of the dotted identifier chain (`a.b?.c`) that ends just before `end`. */
function receiverChainStart(src: string, end: number): number {
  let i = end;
  while (i > 0) {
    const c = src.charCodeAt(i - 1);
    const word = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c === 46;
    if (word) { i--; continue; }
    if (c === 63 && src.charCodeAt(i) === 46) { i--; continue; } // the "?" of "?."
    break;
  }
  return i;
}

export function guardAncestorOriginsAccess(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!content.includes("ancestorOrigins")) continue;
    let out = "";
    let last = 0;
    for (let m: RegExpExecArray | null; (m = ANCESTOR_INDEX_RE.exec(content)); ) {
      const start = receiverChainStart(content, m.index);
      // `.ancestorOrigins` needs a receiver; a bare one is not this shape.
      if (start === m.index || start < last) continue;
      const end = m.index + m[0].length;
      out += content.slice(last, start) + "(" + content.slice(start, end) + ' || "")';
      last = end;
    }
    if (last > 0) {
      writeFileSync(file, out + content.slice(last), "utf-8");
      modified++;
    }
  }
  return modified;
}

// A cross-browser bundle reads its FIREFOX settings block to decide whether it
// self-hosts its own updates, and the idiom guards the container but not the block:
//   manifest.browser_specific_settings && manifest.browser_specific_settings.gecko.update_url
// On Chrome `browser_specific_settings` is absent, so the `&&` short-circuits and the
// `.gecko` read never happens. viaduct ADDS `browser_specific_settings.safari` (that is
// the only place `strict_min_version` can live), so after conversion the container
// exists with no `gecko` in it and the read throws.
//
// Where that lands decides how bad it is. At the top level of a background script it
// kills every statement after it: Bypass Paywalls Clean (background.js:260) registered
// none of its 802 DNR rules and injected no content scripts at all. Inside a promise it
// is "only" an unhandled rejection that silently drops that feature (the same bundle's
// update check, background.js:1843).
//
// Optional-chain the block so the read yields undefined instead of throwing:
//   bss.gecko.update_url  ->  bss.gecko?.update_url
// undefined is falsy, which is the honest answer on Safari ("no Firefox settings"), and
// it keeps a `bss.gecko` presence test false — injecting an empty `gecko: {}` into the
// manifest instead would flip such a test to true and send the bundle down its Firefox
// path. Safari 13.1+ parses optional chaining, well under viaduct's 15.4 floor.
//
// Literal substitution, not a JS parser: the property name is distinctive enough that a
// textual match cannot hit anything else, and `(?!\?)` keeps it idempotent.
const GECKO_SETTINGS_RE = /(\bbrowser_specific_settings(?:\?)?\.gecko)\.(?!\?)/g;

export function guardGeckoSettingsAccess(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!content.includes("browser_specific_settings")) continue;
    const next = content.replace(GECKO_SETTINGS_RE, "$1?.");
    if (next !== content) {
      writeFileSync(file, next, "utf-8");
      modified++;
    }
  }
  return modified;
}

// A bundle recognizes its OWN pages by rebuilding their origin out of runtime.id and
// comparing it to a port's sender:
//   new URL(port.sender.url).origin === `chrome-extension://${chrome.runtime.id}`
// On Chrome that holds, because runtime.id is the host of every extension URL. On
// Safari it cannot: runtime.id is the App-Extension BUNDLE id
// ("com.viaduct.MetaMask.Extension (V8K8L3ZSD5)") while the page's host is the
// per-install UUID, and runtime.id is a frozen slot the shim can't rewrite (see
// rewriteRuntimeIdUrlMatchers for the RegExp form of the same idiom).
//
// Measured live on MetaMask (Safari 26), where this decided everything:
//   sender.url                  safari-web-extension://297CD490-…/home.html
//   new URL(sender.url).origin  safari-web-extension://297cd490-…      (lowercased)
//   getURL("/")                 safari-web-extension://297CD490-…/
//   new URL(getURL("/")).origin safari-web-extension://297cd490-…      (equal)
//   runtime.id                  com.viaduct.MetaMask.Extension (V8K8L3ZSD5)
// Its background answers a port's liveness ping unconditionally but only sends
// BACKGROUND_INITIALIZED to a port it believes is its own UI, so with the comparison
// false the popup got the ping, waited 16 s for the init message that was never sent,
// and showed "MetaMask had trouble starting — Background initialization timeout".
//
// So derive the origin from getURL instead of from runtime.id. `new URL()` lowercases
// the host on both sides, which also settles the UUID-case mismatch (see Safari Quirks
// B4), and the rewritten expression means exactly the same thing on Chrome.
//
// Only an origin-ONLY literal is rewritten: nothing may follow the interpolation
// inside the template. A concrete-host URL WITH a path is usually a server-bound
// token — above all an OAuth redirect_uri registered verbatim with the provider —
// and rewriting one breaks the login (the reason CHROME_SCHEME_RE skips these too).
// The namespace chain allows empty calls (`C().runtime.id`, minifier-emitted) and
// dotted steps, but no call arguments: a quote or paren inside the class could let a
// match start mid-expression and emit unbalanced output.
//
// `.runtime.id` itself must be plain-dotted. An optional-chained `browser?.runtime?.id`
// evaluates to undefined instead of throwing when the namespace is missing, and the
// replacement — which has to call getURL and hand the result to new URL() — cannot
// reproduce that, so those are left alone rather than given new throw behavior.
const NS_CHAIN = "[A-Za-z_$][\\w$]*(?:\\s*\\(\\s*\\)|\\s*\\??\\.\\s*[\\w$]+)*";
const EXT_ORIGIN_TEMPLATE_RE = new RegExp(
  "`chrome-extension://\\$\\{\\s*(" + NS_CHAIN + ")\\s*\\.\\s*runtime\\s*\\.\\s*id\\s*\\}`",
  "g",
);
const EXT_ORIGIN_CONCAT_RE = new RegExp(
  "([\"'])chrome-extension://\\1\\s*\\+\\s*(" + NS_CHAIN + ")\\s*\\.\\s*runtime\\s*\\.\\s*id\\b",
  "g",
);

export function rewriteExtensionOriginFromRuntimeId(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!content.includes("chrome-extension://")) continue;
    let changed = false;
    const origin = (ns: string): string => {
      changed = true;
      return 'new URL(' + ns + '.runtime.getURL("/")).origin';
    };
    const next = content
      .replace(EXT_ORIGIN_TEMPLATE_RE, (_whole, ns: string) => origin(ns))
      .replace(EXT_ORIGIN_CONCAT_RE, (_whole, _q: string, ns: string) => origin(ns));
    if (changed) {
      writeFileSync(file, next, "utf-8");
      modified++;
    }
  }
  return modified;
}

// Safari runs a content-script group a second time into a global that already ran it when a
// page writes into a blank frame: `iframe.contentDocument.open(); .write(…); .close()`
// keeps the frame's window and document, and with match_about_blank every file in the group
// is evaluated again there. The rerun guard below doesn't stop that one, and shouldn't: it
// is a later task, and the written page has none of what the first run set up.
//
// The second evaluation is fatal only where a file has a top-level `const`/`let`/`class`:
// re-declaring a lexical binding throws "Can't create duplicate variable" before the file's
// first statement, so the file is missing in that frame (TWP: `const twpI18n` in i18n.js
// then `const startMark` in pageTranslator.js — the exact two errors reported). Viaduct's
// own shim/polyfill survive the same double-eval purely because they declare with `var`,
// whose re-declaration is a silent no-op.
//
// Do the same for the extension: demote each top-level `const`/`let` to `var`. These are
// module-scoped singletons assigned once; `var` keeps them global — which they MUST stay,
// since TWP's files share `twpI18n` / `startMark` across the group — and makes the
// redeclaration harmless. Scoped to files referenced by an isolated-world content_scripts
// entry; background/popup/library files and world:"MAIN" scripts are untouched.
//
// Only declarations that start a line outside every bracket count. Column 0 alone isn't
// top level: minifiers wrap long lines anywhere, and demoting a `let` inside a function
// put a `var` next to an outer `let` of the same name, a SyntaxError that lost the whole
// file (Tampermonkey's bundles are wrapped like that). Top-level `class` is left as-is — no
// real content-script bundle declares one bare at top level; if one ever does,
// `var C = class {…}` needs AST work, add then.
const TOPLEVEL_LEXICAL_RE = /(?:const|let)[ \t]+([$\w]+)/y;
const NEXT_DECLARATOR_RE = /,\s*([$\w]+)/y;

// Names window already has. `let status = false` makes a variable of its own, but
// `var status = false` assigns window.status, which stores the string "false"; `history`
// ignores the assignment, and `const open = () => window.open(u)` would call itself. A
// declaration with one of these stays lexical. The own property names of a WebKit window
// (Safari 27) that start in lower case, without webkit*, the language's
// builtins and chrome/browser, which are plain slots, and on*, which ON_HANDLER_RE covers.
const WINDOW_NAMES = new Set(
  (
    "alert atob blur btoa caches cancelAnimationFrame captureEvents clearInterval clearTimeout clientInformation " +
    "close closed confirm console cookieStore createImageBitmap crossOriginIsolated crypto customElements " +
    "devicePixelRatio document event fetch find focus frameElement frames getComputedStyle " +
    "getMatchedCSSRules getSelection history indexedDB innerHeight innerWidth isSecureContext length localStorage " +
    "location locationbar matchMedia menubar moveBy moveTo name navigation navigator offscreenBuffering open " +
    "openDatabase opener origin originAgentCluster outerHeight outerWidth pageXOffset pageYOffset parent " +
    "performance personalbar postMessage print prompt pushManager queueMicrotask releaseEvents reportError " +
    "requestAnimationFrame resizeBy resizeTo screen screenLeft screenTop " +
    "screenX screenY scroll scrollBy scrollTo scrollX scrollY scrollbars self sessionStorage setInterval " +
    "setTimeout speechSynthesis status statusbar stop structuredClone styleMedia toolbar top trustedTypes " +
    "visualViewport window"
  ).split(" "),
);
const ON_HANDLER_RE = /^on[a-z]+$/;
const isWindowName = (name: string): boolean => WINDOW_NAMES.has(name) || ON_HANDLER_RE.test(name);

/** `src` with its top-level `const`/`let` declarations turned into `var`. */
function demoteTopLevelLexicals(src: string): string {
  const demoted: number[] = [];
  let depth = 0;
  let open = false; // inside a declaration that is the last entry of `demoted`
  walkCode(src, 0, (c, i) => {
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth !== 0) return false;
    else if (c === ";") open = false;
    else if (c === "," && open) {
      NEXT_DECLARATOR_RE.lastIndex = i;
      const next = NEXT_DECLARATOR_RE.exec(src);
      if (next && isWindowName(next[1])) {
        demoted.pop();
        open = false;
      }
    } else if ((c === "c" || c === "l") && (i === 0 || src[i - 1] === "\n")) {
      TOPLEVEL_LEXICAL_RE.lastIndex = i;
      const m = TOPLEVEL_LEXICAL_RE.exec(src);
      if (!m) return false;
      open = !isWindowName(m[1]);
      if (open) demoted.push(i);
    }
    return false;
  });
  let out = "";
  let last = 0;
  for (const at of demoted) {
    out += src.slice(last, at) + "var";
    last = at + (src[at] === "c" ? "const" : "let").length;
  }
  return last === 0 ? src : out + src.slice(last);
}

export function idempotentContentScriptGlobals(
  stageDir: string,
  manifest: { content_scripts?: Array<{ js?: unknown; world?: string }> }
): number {
  const files = new Set<string>();
  for (const cs of manifest.content_scripts ?? []) {
    if (cs.world === "MAIN") continue; // page world; not re-injected into a shared isolated world
    if (!Array.isArray(cs.js)) continue;
    for (const j of cs.js) {
      // Normalize like collectReferencedPaths so we hit the same on-disk file the
      // stager wrote: "/lib/x.js", "./lib/x.js", and backslash paths all resolve.
      if (typeof j === "string" && j) files.add(j.replace(/^\.?\//, "").replace(/\\/g, "/"));
    }
  }
  let modified = 0;
  for (const rel of files) {
    const file = join(stageDir, rel);
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (!/^(?:const|let)[ \t]/m.test(content)) continue; // spare most bundles the walk
    const next = demoteTopLevelLexicals(content);
    if (next === content) continue;
    writeFileSync(file, next, "utf-8");
    modified++;
  }
  return modified;
}

// Safari also evaluates a content-script group once per GRANTED origin pattern whose host
// covers the page, not once per page. An extension that never asks for <all_urls> gets
// each of its requested patterns granted individually (Safari's site-access grant writes
// the whole requested list, host_permissions plus every content_scripts `matches`), so a
// bundle with many path-specific matches on one host runs that many times into the same
// world and document. Measured on Augmented Steam: 49 of its 196 patterns are on
// *.steampowered.com, and every store page got 49 copies of each widget; granting two of
// them gave exactly two runs. A grant of *.youtube.com plus www.youtube.com (Return
// YouTube Dislike's) would double up the same way.
//
// So each content-script file records on `document` that it ran and throws at its top on
// a repeat, which stops that one file. The repeats all land in one task (measured: 49
// evaluations over ~420 ms, none of their zero-delay timers fired before the last), so
// the mark clears on the next macrotask: a later, deliberate run of the same file
// (scripting.executeScript re-injecting it, a second content_scripts entry at another
// run_at) still runs, as in Chrome. DOM expandos are per world, so the isolated and page
// worlds keep separate marks. Inserted after a "use strict" prologue so strictness is
// kept, and on the first line so source-map line numbers don't move. Each comment ends at
// its own first */ and whitespace is taken one character at a time, so there's only one
// way to read the leading run: a lazy [\s\S]*? comment could stretch to any later */ and
// backtracked through every grouping on webpack and LavaMoat bundles, hanging the stage.
export const RERUN_GUARD_KEY = "__c2sRanContentScripts";
const PROLOGUE_RE = /^(?:\s|\/\/[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*(["'])use strict\1[ \t]*;?/;

export function guardContentScriptReruns(
  stageDir: string,
  manifest: { content_scripts?: Array<{ js?: unknown }> }
): number {
  const files = new Set<string>();
  for (const cs of manifest.content_scripts ?? []) {
    if (!Array.isArray(cs.js)) continue;
    for (const j of cs.js) {
      if (typeof j === "string" && j) files.add(j.replace(/^\.?\//, "").replace(/\\/g, "/"));
    }
  }
  let modified = 0;
  for (const rel of files) {
    const file = join(stageDir, rel);
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    if (content.includes(RERUN_GUARD_KEY)) continue;
    const k = JSON.stringify(rel);
    const mark = `document.${RERUN_GUARD_KEY}`;
    // The try is for a file that follows one that scuttled the world's globals (LavaMoat in
    // MetaMask): there setTimeout itself throws, and the file must still run.
    const guard =
      `if(typeof document!=="undefined"){if((${mark}=${mark}||{})[${k}])` +
      `throw new Error("Safari evaluated this content script again in the same document; the repeat is skipped");` +
      `${mark}[${k}]=1;try{setTimeout(function(){try{delete ${mark}[${k}]}catch(e){}},0)}catch(e){}}`;
    const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
    const body = bom ? content.slice(1) : content;
    const m = PROLOGUE_RE.exec(body);
    const out = m ? body.slice(0, m[0].length) + ";" + guard + body.slice(m[0].length) : guard + body;
    writeFileSync(file, bom + out, "utf-8");
    modified++;
  }
  return modified;
}

// A template literal whose ENTIRE value is `chrome-extension://${<ext-id>}/<path>` is a
// self-page navigation (fed to tabs.create / window.open / location=), NOT an OAuth
// redirect_uri. rewriteChromeSchemeLiterals deliberately skips `chrome-extension://${…}`
// to preserve redirect_uris registered with the provider — but that also skips these real
// navigations, which then point at a scheme+host that don't exist in Safari (the scheme is
// safari-web-extension:// and the host is a per-install UUID, not @@extension_id). Result:
// Salesforce Inspector's keyboard-command page opens (data-export, options, …) land on a
// dead chrome-extension://<bundle-id>/foo.html tab.
//
// Rewrite them to chrome.runtime.getURL(`<path>`), which resolves to the correct Safari
// scheme + UUID host at runtime. Safe because we ONLY match when the backtick immediately
// precedes `chrome-extension://` (the literal IS the whole URL) and the host is an
// extension-id expression — so an embedded redirect_uri like `…redirect_uri=${browser}-
// extension://…` inside a larger authorize URL never matches (its scheme is interpolated,
// and it isn't at the start of the literal).
//
// Host expr covered: chrome.i18n.getMessage("@@extension_id"), (chrome|browser).runtime.id.
const SELF_PAGE_URL_RE =
  /`chrome-extension:\/\/\$\{\s*(?:(?:chrome|browser)\s*\.\s*i18n\s*\.\s*getMessage\s*\(\s*(["'])@@extension_id\1\s*\)|(?:chrome|browser)\s*\.\s*runtime\s*\.\s*id)\s*\}\/([^`]*)`/g;

export function rewriteSelfPageExtensionUrls(stageDir: string): number {
  let modified = 0;
  for (const file of walkScripts(stageDir)) {
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    let changed = false;
    const next = content.replace(SELF_PAGE_URL_RE, (_whole, _q, path: string) => {
      changed = true;
      return "chrome.runtime.getURL(`" + path + "`)";
    });
    if (changed) {
      writeFileSync(file, next, "utf-8");
      modified++;
    }
  }
  return modified;
}

// MV3 bundles decide "am I the background?" by the absence of `window`, because in Chrome
// the background is a service worker. Safari has no offscreen documents and an unreliable
// SW background, so the conversion turns the worker into a background PAGE — which HAS a
// window, so the check says no and the bundle concludes it is a content script. Anything
// keyed off that identity then misroutes silently: no error, no log, just a promise that
// never settles. Live: Cloaked's crx-kit dispatcher opens with
// `if (msg.to !== this.myEndpoint) return false`, and its background page reported
// FOREGROUND — so clicking "Log in" delivered {to:"BACKGROUND", name:"openAuthUrl"} to a
// listener that dropped it on the floor, and the popup spun forever.
//
// Only rewritten inside the files the background itself loads, and only where the check
// directly produces a background-ish value — so a bundled library using the same idiom to
// pick a Node path, or the identical detector inside the POPUP bundle (which must keep
// answering "foreground"), is never touched.
const WINDOW_IS_UNDEFINED = [
  String.raw`void\s+0\s*===?\s*(?:globalThis\.|self\.)?window`,
  String.raw`(?:globalThis\.|self\.)?window\s*===?\s*void\s+0`,
  String.raw`typeof\s+(?:globalThis\.|self\.)?window\s*===?\s*(?:"undefined"|'undefined')`,
  String.raw`(?:"undefined"|'undefined')\s*===?\s*typeof\s+(?:globalThis\.|self\.)?window`,
  // terser shorthand: a type string sorts after "u" only when it is "undefined"
  String.raw`typeof\s+(?:globalThis\.|self\.)?window\s*>\s*(?:"u"|'u')`,
].join("|");

const BACKGROUND_LITERAL =
  String.raw`(?:"|')(?:background|background_script|backgroundScript|background-script|service_worker|serviceWorker|sw)(?:"|')`;

/** `if (typeof window === "undefined") return "background_script"` */
const BG_CHECK_RETURN_RE = new RegExp(
  // `return` may butt straight against the quote — minifiers emit `return"background"`.
  String.raw`(\bif\s*\(\s*)(${WINDOW_IS_UNDEFINED})(\s*\)\s*\{?\s*return\s*${BACKGROUND_LITERAL})`,
  "g",
);

/** `typeof window === "undefined" ? "background" : …` */
const BG_CHECK_TERNARY_RE = new RegExp(
  String.raw`(${WINDOW_IS_UNDEFINED})(\s*\?\s*${BACKGROUND_LITERAL})`,
  "g",
);

/**
 * The worker's or background.scripts' own files are the background, page or worker, so
 * their check's answer is unconditionally yes. A file they import may be shared with the
 * popup, which has to keep answering no, so there the check is widened instead: the
 * generated background.html is the one page with a ServiceWorkerGlobalScope
 * (viaduct-sw-lifecycle.js defines it before anything else runs).
 */
export function rewriteBackgroundContextChecks(stageDir: string, manifest: Manifest): number {
  const bg = manifest.background;
  const entries = new Set(
    [bg?.service_worker, ...(Array.isArray(bg?.scripts) ? bg.scripts : [])]
      .filter((f): f is string => typeof f === "string")
      .map((f) => resolveScriptRef(f, "")),
  );
  let modified = 0;
  for (const rel of backgroundScriptPaths(stageDir, manifest)) {
    const file = join(stageDir, rel);
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    const answer = (check: string) =>
      entries.has(rel) ? "true" : `(${check}||"undefined"!=typeof ServiceWorkerGlobalScope)`;
    const next = content
      .replace(BG_CHECK_RETURN_RE, (_m, open: string, check: string, rest: string) => open + answer(check) + rest)
      .replace(BG_CHECK_TERNARY_RE, (_m, check: string, rest: string) => answer(check) + rest);
    if (next !== content) {
      writeFileSync(file, next, "utf-8");
      modified++;
    }
  }
  return modified;
}
