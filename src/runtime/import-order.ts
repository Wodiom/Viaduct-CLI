import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { importScriptsCalls, resolveScriptRef } from "./background-files.js";
import { type GlobalDeclaration, matchesInCode, outline } from "./js-source.js";

/**
 * Which importScripts() calls of a worker have to run where they stand. background.html
 * loads imported files as script tags ahead of the file that imports them, so one that
 * reads what the worker sets up first (`self.CONFIG = …; importScripts("lib.js")`) came up
 * without it.
 */

export interface ImportCall {
  /** Start of the call, its receiver included, or null when the receiver isn't a plain name. */
  start: number | null;
  end: number;
  /** The files it imports, relative to the extension's root. */
  targets: string[];
}

/**
 * How to keep a call's place. "run": the imported file becomes a function and the call runs
 * it, which only does for a file that declares no globals, since they would be the
 * function's own. "split": the importing file is cut in two there, and the imported files
 * load in between; the halves of a classic script still share their top-level names.
 */
export type InPlace = "run" | "split";

// `self.X =`, `globalThis["X"] ||=`, and webpack's `r.g.X =`.
const SETS_GLOBAL_RE = /(?<![\w$.])(?:globalThis|self|window|[\w$]{1,3}\s*\.\s*g)\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(["'])([^"'\\]+)\2\s*\])\s*(?:\|\||&&|\?\?)?=(?![=>])/g;

/**
 * What to do with each call, or null when all of them can be loaded ahead of the file:
 * nothing it sets up before a call is mentioned in what that call imports, or their order
 * can't be kept with certainty. From the first call that depends on it, all later ones
 * keep their place as well.
 */
export function importsInPlace(src: string, calls: ImportCall[], splittable: boolean, read: (rel: string) => string | null, baseDir: string): Array<InPlace | undefined> | null {
  const importing = calls.filter((c) => c.targets.length > 0);
  if (importing.length === 0) return null;
  const code = outline(src, importing.map((c) => c.start ?? c.end));
  if (!code) return null;
  const set = matchesInCode(src.slice(0, importing[importing.length - 1].end), SETS_GLOBAL_RE)
    .map((m) => ({ name: m[1] ?? m[3], at: m.index }));
  const runs = importing.map((call) => call.targets.every((t) => runsAsFunction(t, read)));
  const first = importing.findIndex((call, i) => {
    const names = set.filter((s) => s.at < call.end).map((s) => s.name);
    for (const g of code.globals) {
      // A name of one or two letters is a minifier's, and is in every other file too. A
      // function declared further down is there already too, unless the file is cut before it.
      if (g.name.length > 2 && (g.at < call.end || (runs[i] && g.kind === "function"))) names.push(g.name);
    }
    return names.length > 0 && call.targets.some((t) => mentions(t, names, read, baseDir));
  });
  if (first < 0) return null;

  const how = new Map<ImportCall, InPlace>();
  for (let i = first; i < importing.length; i++) {
    const call = importing[i];
    if (call.start === null || code.places[i] === null) return null;
    if (runs[i]) how.set(call, "run");
    else if (splittable && code.places[i] === "statement" && endsStatement(src, call.end) && !needsLaterNames(src, call.start, code.globals)) how.set(call, "split");
    else return null;
  }
  return calls.map((c) => how.get(c));
}

/** Does a file, or one it imports, contain any of these names? */
function mentions(rel: string, names: string[], read: (rel: string) => string | null, baseDir: string, seen = new Set<string>()): boolean {
  if (seen.has(rel)) return false;
  seen.add(rel);
  const src = read(rel);
  if (src === null) return false;
  const any = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  if (new RegExp(`(?<![\\w$])(?:${any})(?![\\w$])`).test(src)) return true;
  return importScriptsCalls(src).some((c) => c.literals.some((l) => mentions(resolveScriptRef(l, baseDir), names, read, baseDir, seen)));
}

function runsAsFunction(rel: string, read: (rel: string) => string | null): boolean {
  const src = read(rel);
  return src !== null && outline(src)?.globals.length === 0 && importScriptsCalls(src).every((c) => c.literals.length === 0);
}

/** Is the call a whole statement? `importScripts("a.js"), start()` isn't. */
function endsStatement(src: string, end: number): boolean {
  const rest = /(?:\s|\/\/[^\n]*|\/\*(?:[^*]|\*(?!\/))*\*\/)*/y;
  rest.lastIndex = end;
  rest.exec(src);
  return rest.lastIndex >= src.length || /[;\w$]/.test(src[rest.lastIndex]);
}

/** Does the code before a cut use a function or `var` declared after it? In one script it can. */
function needsLaterNames(src: string, cut: number, globals: GlobalDeclaration[]): boolean {
  const before = src.slice(0, cut);
  return globals.some((g) => g.kind !== "let" && g.at >= cut && (g.name === "" || new RegExp(`(?<![\\w$])${g.name.replace(/\$/g, "\\$")}(?![\\w$])`).test(before)));
}

/** A name beside `rel` for a script made from it, so a relative import() in it still resolves. */
export function besideName(rel: string, kind: string): string {
  return posix.join(posix.dirname(rel), `__viaduct-${kind}-${posix.basename(rel)}`);
}

/**
 * An imported file as a script that only registers its code, for runImports to run. Like a
 * script tag it doesn't take the worker down with it when it throws: the error is reported
 * and the worker goes on.
 */
export function importAsFunction(rel: string, src: string): string {
  return `(function (code) {
  var imports = globalThis.__viaductImports = globalThis.__viaductImports || { files: {}, run: function () {
    for (var i = 0; i < arguments.length; i++) {
      try { imports.files[arguments[i]].call(globalThis); } catch (e) { setTimeout(function () { throw e; }); }
    }
  } };
  imports.files[${JSON.stringify(rel)}] = code;
})(function () {${src.replace(/^\uFEFF/, "")}
});
`;
}

/** The expression that runs registered imports. It starts with a name, as the call it replaces did. */
export function runImports(rels: string[]): string {
  return `globalThis.__viaductImports.run(${rels.map((r) => JSON.stringify(r)).join(", ")})`;
}
