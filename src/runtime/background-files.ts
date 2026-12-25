import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { Manifest } from "../types.js";
import { matchBalancedParen, matchesInCode, stripComments, walkCode } from "./js-source.js";

/**
 * Which files make up an extension's background, and what its importScripts() calls
 * name. The analyzer, the staging rewrites, the manifest transform and the service
 * worker conversion all ask here, so they agree on the answer.
 */

export interface ImportScriptsCall {
  /** Index of the `importScripts` identifier, or of the local name standing for it. */
  at: number;
  /** Index just past the closing ")". */
  end: number;
  /** The file names the call statically imports, as written. */
  literals: string[];
  /** True when an argument is computed at runtime. */
  dynamic: boolean;
}

// `\b` would also match inside `my$importScripts(`.
const IMPORT_SCRIPTS_RE = /(?<![\w$])importScripts\s*(?:\?\.\s*)?\(/g;
const BLOCK_FOLLOWS_RE = /\s*\{/y;
// `h=globalThis.importScripts`, the function itself rather than a call of it.
const IMPORT_SCRIPTS_VALUE_RE = /(?<![\w$])importScripts(?![\w$])(?!\s*(?:\?\.\s*)?\()/g;
const ALIAS_BEFORE_RE = /([A-Za-z_$][\w$]*)\s*=\s*(?:globalThis|self)\s*\.\s*$/;

/**
 * Calls webpack's chunk loader makes through a local name for importScripts:
 * `h=globalThis.importScripts; … c.f.i=(e,t)=>{n[e]||h(c.p+c.u(e))}` (MetaMask, whose
 * bundle keeps its globals in variables). Only the loader's own argument counts, public
 * path plus chunk file name: a minified `h` is reused for other things elsewhere.
 */
function aliasedLoaderCalls(src: string): RegExpExecArray[] {
  const names = new Set<string>();
  for (const m of matchesInCode(src, IMPORT_SCRIPTS_VALUE_RE)) {
    const alias = ALIAS_BEFORE_RE.exec(src.slice(Math.max(0, m.index - 80), m.index));
    if (alias) names.add(alias[1].replace(/\$/g, "\\$"));
  }
  if (names.size === 0) return [];
  return matchesInCode(src, new RegExp(`(?<![\\w$.])(?:${[...names].join("|")})\\s*\\((?=\\s*([A-Za-z_$][\\w$]*)\\s*\\.\\s*p\\s*\\+\\s*\\1\\s*\\.\\s*u\\s*\\()`, "g"));
}

/**
 * Every importScripts(...) call in a script. A mention in a comment or string isn't
 * one, and neither is a function or method of that name being defined.
 */
export function importScriptsCalls(src: string): ImportScriptsCall[] {
  const calls: ImportScriptsCall[] = [];
  let from = 0;
  const found = [...matchesInCode(src, IMPORT_SCRIPTS_RE), ...aliasedLoaderCalls(src)].sort((a, b) => a.index - b.index);
  for (const m of found) {
    if (m.index < from) continue; // inside the previous call's arguments
    const open = m.index + m[0].length - 1;
    const end = matchBalancedParen(src, open);
    if (end < 0) continue; // unbalanced (shouldn't happen in valid JS) → leave as-is
    const { literals, dynamic } = importScriptsTargets(src, m.index, rootLiteralsFromGetURL(src.slice(open + 1, end - 1)));
    BLOCK_FOLLOWS_RE.lastIndex = end;
    if (literals.length === 0 && BLOCK_FOLLOWS_RE.test(src)) continue; // `importScripts(url) { … }`
    calls.push({ at: m.index, end, literals, dynamic });
    from = end;
  }
  return calls;
}

// The chunk-loading global, dot or bracket form: globalThis.webpackChunkfoo = ... Built for
// a recent browser, webpack writes `globalThis.webpackChunkfoo ||= []` for all of it.
const WEBPACK_CHUNK_GLOBAL_RE = /(?:globalThis|self|window)\s*(?:\.\s*(webpackChunk[$\w]*)|\[\s*["'](webpackChunk[^"'\\]*)["']\s*\])\s*(?:\|\|)?=(?!=)/g;

/** The names of the webpack chunk globals a script declares. */
export function webpackChunkGlobals(src: string): string[] {
  return [...src.matchAll(WEBPACK_CHUNK_GLOBAL_RE)].map((m) => m[1] ?? m[2]);
}

// `importScripts(chrome.runtime.getURL("js/a.js"))` (Wappalyzer) names a file as surely
// as a bare literal does, but relative to the extension ROOT, not the worker's dir.
// Rewrite each such call to the root-absolute literal "/js/a.js" before the argument
// list is classified, so it is hoisted like any static target instead of being
// neutralized as "dynamic" with its code lost.
const GETURL_LITERAL_RE = /(?:[A-Za-z_$][\w$]*\s*\.\s*)*runtime\s*\.\s*getURL\s*\(\s*(["'`])([^"'`$\\]+)\1\s*\)/g;
function rootLiteralsFromGetURL(argList: string): string {
  return argList.replace(GETURL_LITERAL_RE, (_m, _q, lit: string) => JSON.stringify("/" + lit.replace(/^\/+/, "")));
}

/**
 * Classify one importScripts call's arguments (getURL literals already rewritten):
 * the file names it statically imports, and whether any argument is computed at
 * runtime. A whole string literal names a file. A literal that is only part of an
 * expression names nothing: Zotero's `importScripts('./' + script)` used to yield
 * the target "./", the worker's own directory, which exists, so background.html got
 * `<script src="./">` and none of the scripts the loop imports. That loop over a
 * literal list is resolved instead.
 */
function importScriptsTargets(src: string, callAt: number, argList: string): { literals: string[]; dynamic: boolean } {
  const literals: string[] = [];
  let dynamic = false;
  // "…" | '…' | an interpolation-free template (a `${…}` one is runtime-computed).
  const WHOLE_LITERAL = /^"([^"\\]*)"$|^'([^'\\]*)'$|^`((?:[^`$\\]|\$(?!\{))*)`$/;
  for (const raw of splitTopLevelArgs(argList)) {
    let arg = raw.trim();
    let whole = WHOLE_LITERAL.exec(arg);
    if (!whole) {
      arg = stripComments(raw).trim();
      if (!arg) continue;
      whole = WHOLE_LITERAL.exec(arg);
    }
    if (whole) { literals.push(whole[1] ?? whole[2] ?? whole[3]); continue; }
    const fromLoop = importsFromLiteralList(src, callAt, arg);
    if (fromLoop) literals.push(...fromLoop);
    else dynamic = true;
  }
  return { literals, dynamic };
}

/** Split a call's argument text at its top-level commas. */
function splitTopLevelArgs(argList: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  walkCode(argList, 0, (c, i) => {
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push(argList.slice(start, i));
      start = i + 1;
    }
    return false;
  });
  out.push(argList.slice(start));
  return out;
}

/**
 * The worker entry point that imports a list: `for (const s of SCRIPTS)
 * importScripts(s)`, or with a prefix/suffix (`'./' + s`), where SCRIPTS is an array
 * of string literals in the same file or inline in the loop (Zotero's
 * background-worker.js). Returns the names in order, or null when the argument or
 * the list is anything else.
 */
function importsFromLiteralList(src: string, callAt: number, arg: string): string[] | null {
  const shape = /^(?:(["'`])([^"'`\\$]*)\1\s*\+\s*)?([A-Za-z_$][\w$]*)(?:\s*\+\s*(["'`])([^"'`\\$]*)\4)?$/.exec(arg);
  if (!shape) return null;
  const prefix = shape[2] ?? "", name = shape[3], suffix = shape[5] ?? "";
  const loopRe = new RegExp(`\\bfor\\s*\\(\\s*(?:let|const|var)\\s+${name.replace(/\$/g, "\\$")}\\s+of\\s+`, "g");
  let loopAt = -1, loopEnd = -1;
  for (let m: RegExpExecArray | null; (m = loopRe.exec(src)) && m.index < callAt; ) { loopAt = m.index; loopEnd = m.index + m[0].length; }
  if (loopAt < 0) return null;
  let listText: string | null = null;
  if (src[loopEnd] === "[") {
    const close = src.indexOf("]", loopEnd);
    if (close > 0) listText = src.slice(loopEnd + 1, close);
  } else {
    const ident = /^([A-Za-z_$][\w$]*)\s*\)/.exec(src.slice(loopEnd));
    if (!ident) return null;
    const decl = new RegExp(`\\b(?:var|let|const)\\s+${ident[1].replace(/\$/g, "\\$")}\\s*=\\s*\\[`).exec(src);
    if (!decl) return null;
    const open = decl.index + decl[0].length;
    const close = src.indexOf("]", open);
    if (close > 0) listText = src.slice(open, close);
  }
  if (listText === null) return null;
  const body = stripComments(listText);
  if (!/^\s*(?:(["'`])[^"'`\\$]*\1\s*(?:,\s*|$))*$/.test(body)) return null;
  const items = [...body.matchAll(/(["'`])([^"'`\\$]*)\1/g)].map((m) => prefix + m[2] + suffix);
  return items.length ? items : null;
}

/**
 * The root-relative path a script URL names, resolved against `baseDir`: a leading "/"
 * is the extension root, the query and fragment name nothing on disk, and percent
 * escapes are decoded, as the browser does when it serves the file. A result that
 * starts with "../" points outside the extension.
 */
export function resolveScriptRef(ref: string, baseDir: string): string {
  let path = ref.split(/[?#]/)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    // A stray "%" stands for itself.
  }
  path = path.replace(/\\/g, "/");
  return posix.normalize(path.startsWith("/") ? path.replace(/^\/+/, "") : posix.join(baseDir, path));
}

/**
 * The background scripts that run without the compat shim, as manifest-relative paths. A
 * worker is rebuilt as background.html and a background page is an HTML page, so both load
 * it, but a background.scripts list doesn't get it (see transformManifest), and nothing the
 * shim defines may be called there.
 */
export function backgroundFilesWithoutShim(extPath: string, manifest: Manifest): Set<string> {
  const bg = manifest.background;
  if (!bg || typeof bg !== "object" || typeof bg.service_worker === "string" || typeof bg.page === "string") return new Set();
  return backgroundScriptPaths(extPath, manifest);
}

// A static ES import or re-export of a path (bare package names can't be files).
const STATIC_IMPORT_RE = /(?:^|[;}\s]|\*\/)(?:import|export)\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']((?:\.{1,2})?\/[^"'\n]+)["']/g;

/**
 * The manifest-relative paths of the extension's background code: the service
 * worker, background.scripts and the scripts background.page loads, plus what
 * those statically import (ES imports relative to the importing file;
 * importScripts relative to the worker's directory, as the worker resolves it).
 * File names say nothing reliable: a worker can be called main_compiled.js
 * (or be a one-line loader that imports the real bundle) and a content script
 * background-color.js. A path that climbs out of the extension is left out: callers
 * read these files, and some rewrite them.
 */
export function backgroundScriptPaths(extPath: string, manifest: Manifest): Set<string> {
  const files = new Set<string>();
  const bg = manifest.background;
  if (!bg || typeof bg !== "object") return files;
  // Adds one script reference; returns its path when it is new.
  const add = (ref: unknown, baseDir: string): string | undefined => {
    if (typeof ref !== "string" || !ref || /^[a-z][a-z0-9+.-]*:/i.test(ref)) return undefined;
    const rel = resolveScriptRef(ref, baseDir);
    if (files.has(rel) || rel.startsWith("../")) return undefined;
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
    for (const call of importScriptsCalls(src)) for (const literal of call.literals) push(add(literal, swDir));
  }
  return files;
}

