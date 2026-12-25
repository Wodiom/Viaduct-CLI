import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync, rmSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname, basename, relative, extname, sep, resolve } from "node:path";
import { readProjectFile, writeProjectFile, type ProjectFile } from "./xcproj.js";
import { run, info, ok, warn } from "../util.js";

/**
 * Re-running viaduct into an existing output directory used to throw away every
 * Swift file a developer had written. `safari-web-extension-packager --force`
 * deletes `<output>/<App>/` and writes a fresh project, so a file added to a target,
 * an edit to SafariWebExtensionHandler.swift, and the targets' membership of both
 * were gone without a word.
 *
 * Now the previous project is moved aside before the packager runs, and once the
 * new project has every file viaduct writes, the developer's files are moved back
 * and re-added to the targets they were in. Which files are viaduct's comes from
 * `.viaduct-files.json`, the list (with hashes) of everything viaduct generated last
 * time; a generated file the developer edited is regenerated anyway, and the edited
 * copy goes to `<output>/viaduct-backups/`. Nothing is deleted without being named.
 *
 * ViaductNativeHooks.swift is the extension point the generated handler calls for
 * messages that aren't viaduct's. viaduct writes it once, never records it as
 * generated, and so carries it over like any other developer file.
 */

export const HOOKS_FILE = "ViaductNativeHooks.swift";
export const RECORD_FILE = ".viaduct-files.json";
export const BACKUP_DIR = "viaduct-backups";

export const DEFAULT_HOOKS_SWIFT = `//
//  ViaductNativeHooks.swift
//
//  Your native code for this extension. viaduct created this file once and never
//  overwrites it: re-running viaduct into the same output directory keeps it, and
//  keeps any other file you add to the project along with its target membership.
//  SafariWebExtensionHandler.swift is regenerated on every run, so put your code
//  here or in files of your own, not there.
//
//  The extension reaches handle(_:context:reply:) through Safari's own native
//  messaging, from its background or an extension page:
//
//      browser.runtime["sendNativeMessage"]("application.id", { type: "ping" })
//
//  (The bracket keeps viaduct from routing the call to a Chrome native-messaging
//  host.) Messages viaduct sends itself, every one carrying a key that starts with
//  __c2s, never reach this file.
//
import Foundation
import SafariServices

enum ViaductNativeHooks {
    /// Called for each message the extension sends that isn't one of viaduct's.
    /// Return true and call \`reply\` exactly once, now or later, with anything
    /// JSONSerialization accepts. Return false to let viaduct answer, which echoes
    /// the message back as ["echo": message].
    ///
    ///     if let dict = message as? [String: Any], dict["type"] as? String == "ping" {
    ///         reply(["type": "pong"])
    ///         return true
    ///     }
    static func handle(_ message: Any?, context: NSExtensionContext, reply: @escaping (Any) -> Void) -> Bool {
        return false
    }
}
`;

// ── project model ────────────────────────────────────────────────────────────

/** A build phase a file belongs to, in the xcproj spelling (`<target>/<phase>`). */
export type Membership = { target: string; phase: string };
export type ProjectRef = { rel: string; memberships: Membership[]; unsupported: number };
export type ProjectModel = { refs: ProjectRef[]; targets: Map<string, Set<string>> };

const PHASES = ["compile-sources", "resources", "frameworks", "headers"] as const;
const PBX_PHASE: Record<string, string> = {
  PBXSourcesBuildPhase: "compile-sources",
  PBXResourcesBuildPhase: "resources",
  PBXFrameworksBuildPhase: "frameworks",
  PBXHeadersBuildPhase: "headers",
};
const PBX_PHASE_LABEL: Record<string, string> = { "compile-sources": "Sources", resources: "Resources", frameworks: "Frameworks", headers: "Headers" };

const toPosix = (p: string) => p.split(sep).join("/");

/** Normalize a project-relative path; null when it leaves the project directory. */
function insideRel(p: string): string | null {
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

/** Xcode 27's project.xcproj is JSON with trailing commas; drop those outside strings. */
export function parseLooseJson(text: string): unknown {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += c;
  }
  return JSON.parse(out);
}

type XcprojEntry = { kind?: string; path?: string; name?: string; children?: XcprojEntry[]; "target-membership"?: unknown[] };

// A path in an xcproj entry: relative to its group, `<PROJECT>/…` from the project
// directory, or `<PRODUCTS>/…` and friends that never point into the source tree.
function xcprojPath(dir: string, p: string | undefined): string | null {
  if (p === undefined) return dir;
  if (p === "<PROJECT>") return "";
  if (p.startsWith("<PROJECT>/")) return insideRel(p.slice("<PROJECT>/".length));
  if (p.startsWith("<") || p.startsWith("/")) return null;
  return insideRel(dir ? `${dir}/${p}` : p);
}

function xcprojModel(content: string): ProjectModel | null {
  let doc: { files?: XcprojEntry[]; targets?: { name?: string; "build-phases"?: unknown[] }[] };
  try {
    doc = parseLooseJson(content) as typeof doc;
  } catch {
    return null;
  }
  const refs: ProjectRef[] = [];
  const walk = (entries: XcprojEntry[] | undefined, dir: string) => {
    for (const e of entries ?? []) {
      if (e.kind === "variant-group") continue;
      const rel = xcprojPath(dir, e.path);
      if (rel === null) continue;
      if (e.kind === "group") {
        walk(e.children, rel);
        continue;
      }
      if (e.path === undefined || rel === "") continue;
      const memberships: Membership[] = [];
      let unsupported = 0;
      for (const m of e["target-membership"] ?? []) {
        const hit = typeof m === "string" ? /^(.+)\/([a-z-]+)$/.exec(m) : null;
        if (hit && (PHASES as readonly string[]).includes(hit[2])) memberships.push({ target: hit[1], phase: hit[2] });
        else unsupported++;
      }
      refs.push({ rel, memberships, unsupported });
    }
  };
  walk(doc.files, "");
  const targets = new Map<string, Set<string>>();
  for (const t of doc.targets ?? []) {
    if (typeof t.name !== "string") continue;
    targets.set(t.name, new Set((t["build-phases"] ?? []).filter((p): p is string => typeof p === "string")));
  }
  return { refs, targets };
}

type PbxObject = { isa?: string; path?: string; name?: string; sourceTree?: string; children?: string[]; files?: string[]; fileRef?: string; buildPhases?: string[]; mainGroup?: string };
type PbxDoc = { rootObject: string; objects: Record<string, PbxObject> };

function pbxDoc(path: string): PbxDoc | null {
  const res = run("plutil", ["-convert", "json", "-o", "-", path]);
  if (res.code !== 0) return null;
  try {
    return JSON.parse(res.stdout) as PbxDoc;
  } catch {
    return null;
  }
}

function pbxModel(path: string): ProjectModel | null {
  const doc = pbxDoc(path);
  const objs = doc?.objects;
  const main = doc && objs?.[doc.rootObject]?.mainGroup;
  if (!objs || !main) return null;

  const byRef = new Map<string, Membership[]>();
  // Copy-files and script phases have no counterpart to carry a file into.
  const unsupported = new Map<string, number>();
  const targets = new Map<string, Set<string>>();
  for (const o of Object.values(objs)) {
    if (o.isa !== "PBXNativeTarget" || typeof o.name !== "string") continue;
    const phases = new Set<string>();
    for (const phaseId of o.buildPhases ?? []) {
      const phase = PBX_PHASE[objs[phaseId]?.isa ?? ""];
      if (phase) phases.add(phase);
      for (const bf of objs[phaseId]?.files ?? []) {
        const ref = objs[bf]?.fileRef;
        if (!ref) continue;
        if (phase) byRef.set(ref, [...(byRef.get(ref) ?? []), { target: o.name, phase }]);
        else unsupported.set(ref, (unsupported.get(ref) ?? 0) + 1);
      }
    }
    targets.set(o.name, phases);
  }

  const refs: ProjectRef[] = [];
  const at = (dir: string, o: PbxObject): string | null => {
    if (o.sourceTree === "<group>") return o.path ? insideRel(dir ? `${dir}/${o.path}` : o.path) : dir;
    if (o.sourceTree === "SOURCE_ROOT") return insideRel(o.path ?? "");
    return null;
  };
  const walk = (id: string, dir: string, depth: number) => {
    if (depth > 32) return;
    for (const child of objs[id]?.children ?? []) {
      const o = objs[child];
      if (!o || o.isa === "PBXVariantGroup") continue;
      const rel = at(dir, o);
      if (rel === null) continue;
      if (o.isa === "PBXGroup") walk(child, rel, depth + 1);
      else if (o.path && rel !== "") refs.push({ rel, memberships: byRef.get(child) ?? [], unsupported: unsupported.get(child) ?? 0 });
    }
  };
  walk(main, "", 0);
  return { refs, targets };
}

/** The files a project references inside its own directory, with their memberships. */
export function readProjectModel(xcodeproj: string): ProjectModel | null {
  const file = readProjectFile(xcodeproj);
  if (!file) return null;
  return file.format === "xcproj" ? xcprojModel(file.content) : pbxModel(file.path);
}

// ── registering files in the new project ─────────────────────────────────────

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function insertAfter(content: string, re: RegExp, text: string): string | null {
  const m = re.exec(content);
  if (!m) return null;
  const at = m.index + m[0].length;
  return content.slice(0, at) + text + content.slice(at);
}

// The packager writes each top-level group as `"kind": "group",` / `"path": …` /
// `"children": [` at six spaces; a file under one goes first in its children, a
// file anywhere else goes at the top of the project's root file list.
function registerXcproj(content: string, rel: string, memberships: Membership[]): string | null {
  const entry = (path: string) =>
    memberships.length > 0
      ? `{ "path": ${JSON.stringify(path)}, "target-membership": [ ${memberships.map((m) => JSON.stringify(`${m.target}/${m.phase}`)).join(", ")} ] },`
      : `{ "path": ${JSON.stringify(path)} },`;
  const slash = rel.indexOf("/");
  if (slash > 0) {
    const group = new RegExp(`\\n      "path": ${escapeRe(JSON.stringify(rel.slice(0, slash)))},\\n      "children": \\[\\n`);
    const next = insertAfter(content, group, `        ${entry(rel.slice(slash + 1))}\n`);
    if (next) return next;
  }
  return insertAfter(content, /\n  "files": \[\n/, `    ${entry(rel)}\n`);
}

const FILE_TYPES: Record<string, string> = {
  ".swift": "sourcecode.swift",
  ".m": "sourcecode.c.objc",
  ".mm": "sourcecode.cpp.objcpp",
  ".h": "sourcecode.c.h",
  ".c": "sourcecode.c.c",
  ".cpp": "sourcecode.cpp.cpp",
  ".js": "sourcecode.javascript",
  ".json": "text.json",
  ".plist": "text.plist.xml",
  ".strings": "text.plist.strings",
  ".entitlements": "text.plist.entitlements",
  ".html": "text.html",
  ".css": "text.css",
  ".png": "image.png",
  ".xcassets": "folder.assetcatalog",
  ".storyboard": "file.storyboard",
  ".xib": "file.xib",
  ".md": "net.daringfireball.markdown",
};

const pbxString = (s: string) => (/^[A-Za-z0-9_./]+$/.test(s) ? s : `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
const pbxComment = (s: string) => s.replace(/\*\//g, "* /");
const pbxId = (seed: string) => createHash("sha1").update(seed).digest("hex").slice(0, 24).toUpperCase();

function registerPbx(content: string, doc: PbxDoc, rel: string, memberships: Membership[]): string | null {
  const objs = doc.objects;
  const main = objs[doc.rootObject]?.mainGroup;
  if (!main) return null;
  let groupId = main;
  let path = rel;
  const slash = rel.indexOf("/");
  if (slash > 0) {
    const top = rel.slice(0, slash);
    const g = (objs[main].children ?? []).find((id) => objs[id]?.isa === "PBXGroup" && objs[id].sourceTree === "<group>" && objs[id].path === top);
    if (g) {
      groupId = g;
      path = rel.slice(slash + 1);
    }
  }
  const name = basename(rel);
  const refId = pbxId(`viaduct-kept-ref:${rel}`);
  const type = FILE_TYPES[extname(name).toLowerCase()] ?? "file";
  const nameField = path === name ? "" : `name = ${pbxString(name)}; `;
  let next = insertAfter(content, /\/\* Begin PBXFileReference section \*\/\n/,
    `\t\t${refId} /* ${pbxComment(name)} */ = {isa = PBXFileReference; lastKnownFileType = ${type}; ${nameField}path = ${pbxString(path)}; sourceTree = "<group>"; };\n`);
  if (next) next = insertAfter(next, new RegExp(`\\n\\t\\t${groupId}[^\\n]*= \\{\\n\\t\\t\\tisa = PBXGroup;\\n\\t\\t\\tchildren = \\(\\n`), `\t\t\t\t${refId} /* ${pbxComment(name)} */,\n`);
  if (!next) return null;
  for (const m of memberships) {
    const target = Object.values(objs).find((o) => o.isa === "PBXNativeTarget" && o.name === m.target);
    const phaseId = target?.buildPhases?.find((id) => PBX_PHASE[objs[id]?.isa ?? ""] === m.phase);
    if (!phaseId) continue;
    const buildId = pbxId(`viaduct-kept-build:${rel}:${phaseId}`);
    const label = `${pbxComment(name)} in ${PBX_PHASE_LABEL[m.phase]}`;
    const withBuild = insertAfter(next, /\/\* Begin PBXBuildFile section \*\/\n/,
      `\t\t${buildId} /* ${label} */ = {isa = PBXBuildFile; fileRef = ${refId} /* ${pbxComment(name)} */; };\n`);
    const withPhase = withBuild && insertAfter(withBuild, new RegExp(`\\n\\t\\t${phaseId}[^\\n]*= \\{\\n(?:\\t\\t\\t[^\\n]*\\n)*?\\t\\t\\tfiles = \\(\\n`), `\t\t\t\t${buildId} /* ${label} */,\n`);
    if (withPhase) next = withPhase;
  }
  return next;
}

/**
 * Add files (paths relative to the project directory) to the project, each in the
 * build phases given. Memberships naming a target or phase the project lacks are
 * dropped. Returns what each registered file ended up in; a missing key means the
 * file could not be added.
 */
export function registerFiles(xcodeproj: string, files: { rel: string; memberships: Membership[] }[]): Map<string, Membership[]> {
  const done = new Map<string, Membership[]>();
  const file: ProjectFile | null = readProjectFile(xcodeproj);
  const model = file && readProjectModel(xcodeproj);
  if (!file || !model || files.length === 0) return done;
  const doc = file.format === "pbxproj" ? pbxDoc(file.path) : null;
  if (file.format === "pbxproj" && !doc) return done;
  let content = file.content;
  for (const f of files) {
    const memberships = f.memberships.filter((m) => model.targets.get(m.target)?.has(m.phase));
    const next = file.format === "xcproj" ? registerXcproj(content, f.rel, memberships) : registerPbx(content, doc!, f.rel, memberships);
    if (next === null) continue;
    content = next;
    done.set(f.rel, memberships);
  }
  writeProjectFile(file, content);
  return done;
}

// ── the hooks file ───────────────────────────────────────────────────────────

/**
 * Make sure ViaductNativeHooks.swift sits next to the generated handler and is
 * compiled into the same targets. Written only when missing, never overwritten.
 */
export function ensureNativeHooks(xcodeproj: string, handlerPath: string): string {
  const hooks = join(dirname(handlerPath), HOOKS_FILE);
  if (!existsSync(hooks)) writeFileSync(hooks, DEFAULT_HOOKS_SWIFT, "utf-8");
  const model = readProjectModel(xcodeproj);
  if (!model) return hooks;
  const root = dirname(xcodeproj);
  const rel = toPosix(relative(root, hooks));
  if (model.refs.some((r) => r.rel === rel)) return hooks;
  const handlerRel = toPosix(relative(root, handlerPath));
  const handler = model.refs.find((r) => r.rel === handlerRel);
  if (handler) registerFiles(xcodeproj, [{ rel, memberships: handler.memberships }]);
  return hooks;
}

// ── carrying the previous project over ───────────────────────────────────────

interface ProjectRecord {
  version: number;
  /** projectSources() of the run that made the project; empty in a version 1 record. */
  sources: string[];
  /** rel path → sha256 of every file viaduct generated. */
  files: Record<string, string>;
}

export interface PreviousProject {
  outputDir: string;
  /** Where the new project goes. */
  projectDir: string;
  asideDir: string;
  /** The app name the previous project was made with. */
  appName: string;
  /** What viaduct generated last time; null for a project made before the record existed. */
  record: ProjectRecord | null;
  /** projectSources() of this run. */
  sources: string[];
  settled: boolean;
}

/**
 * What says two runs convert the same extension even when its name changed: the input
 * path (hashed, the record sits in a project people commit) and its Chrome id.
 */
export function projectSources(input: string, chromeId: string | null | undefined): string[] {
  const path = `path:${createHash("sha256").update(input).digest("hex")}`;
  return chromeId ? [path, `id:${chromeId}`] : [path];
}

const nfc = (s: string) => s.normalize("NFC");
const asideName = (appName: string) => `.${appName}.previous`;

/**
 * The name `name` has in `dir`, or null when nothing is there. It can differ from the
 * one asked for: the packager writes names decomposed, and on the usual case-insensitive
 * volume "Myext" finds what an earlier run wrote as "MyExt".
 */
function onDisk(dir: string, name: string): string | null {
  if (!existsSync(join(dir, name))) return null;
  const names = readdirSync(dir);
  const want = nfc(name);
  return names.find((n) => nfc(n) === want) ?? names.find((n) => nfc(n).toLowerCase() === want.toLowerCase()) ?? name;
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** Files under `root` as posix relative paths. Finder litter and `bundle`, the generated .xcodeproj, are left out. */
function listFiles(root: string, bundle?: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === ".DS_Store") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && (e.name === RECORD_FILE || (bundle !== undefined && nfc(e.name) === nfc(bundle)))) continue;
      if (e.isDirectory()) walk(join(dir, e.name), r);
      else out.push(r);
    }
  };
  walk(root, "");
  return out;
}

function hashFile(path: string): string | null {
  try {
    const st = lstatSync(path);
    const h = createHash("sha256");
    h.update(st.isSymbolicLink() ? `link:${readlinkSync(path)}` : readFileSync(path));
    return h.digest("hex");
  } catch {
    return null;
  }
}

function moveInto(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(src, dest);
}

function readRecord(projectDir: string): ProjectRecord | null {
  try {
    const doc = JSON.parse(readFileSync(join(projectDir, RECORD_FILE), "utf-8")) as { viaduct?: number; sources?: unknown; files?: Record<string, string> };
    if (!doc.files || typeof doc.files !== "object") return null;
    return { version: doc.viaduct ?? 1, sources: Array.isArray(doc.sources) ? doc.sources : [], files: doc.files };
  } catch {
    return null;
  }
}

function projectFileRel(xcodeproj: string): string | null {
  const file = readProjectFile(xcodeproj);
  return file ? `${basename(xcodeproj)}/${basename(file.path)}` : null;
}

/**
 * Record what viaduct generated. `generated` is the project's file list from before
 * any developer file came back into it: subtracting them from a later listing misses
 * the ones readdir spells differently, and a developer file on the record is deleted
 * by the next run as viaduct's own.
 */
function writeRecord(projectDir: string, xcodeproj: string, generated: string[], sources: string[]): void {
  const files: Record<string, string> = {};
  for (const rel of generated) {
    if (basename(rel) === HOOKS_FILE) continue;
    const h = hashFile(join(projectDir, rel));
    if (h) files[rel] = h;
  }
  const pf = projectFileRel(xcodeproj);
  const ph = pf && hashFile(join(projectDir, pf));
  if (pf && ph) files[pf] = ph;
  writeFileSync(join(projectDir, RECORD_FILE), JSON.stringify({ viaduct: 2, sources, files }, null, 2) + "\n", "utf-8");
}

// What a run leaves in its output directory, besides the project.
const OUTPUT_MARKERS = new Set(["staged_extension", "CONVERSION_REPORT.md", "SAFARI_LOAD_INSTRUCTIONS.md", BACKUP_DIR]);

const ASIDE_RE = /^\..+\.previous$/;

/** A directory an Xcode project lives in, or the .xcodeproj itself: a developer may have written files there. */
function holdsProject(dir: string): boolean {
  if (dir.endsWith(".xcodeproj") || existsSync(join(dir, RECORD_FILE))) return true;
  try {
    return readdirSync(dir).some((n) => n.endsWith(".xcodeproj"));
  } catch {
    return false;
  }
}

/**
 * `--clean` empties the output directory but leaves the project, which the packager
 * replaces anyway and whose developer files the run carries over, plus the backups.
 * Names are compared in NFC: the packager writes the project dir decomposed (NFD),
 * and an NFC-only compare deleted it, developer files and all. A project under any
 * other name stays too: after a rename it is the one holding the developer's files.
 *
 * Returns why it refused, or null once done. A blank or mistyped -o resolves to the
 * current directory or somewhere like the home folder, so it never cleans the home
 * folder or a parent of the home folder or the current directory, and never a
 * directory with nothing a run leaves in it. The current directory itself is fine
 * when it is a previous run's output (`cd App_Safari && viaduct ../ext -o . --clean`).
 */
export function cleanOutputDir(outputDir: string, appName: string): string | null {
  const app = nfc(appName);
  const names = readdirSync(outputDir);
  const others = names.filter((name) => nfc(name) !== app && name !== BACKUP_DIR && (ASIDE_RE.test(name) || holdsProject(join(outputDir, name))));
  const doomed = names.filter((name) => nfc(name) !== app && name !== BACKUP_DIR && !others.includes(name));
  if (doomed.length === 0) return null;

  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const dir = real(outputDir);
  const home = real(homedir());
  const cwd = real(process.cwd());
  const contains = (p: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  const refuse = (why: string) => `Refusing to --clean ${outputDir}: ${why} Pass -o with the conversion's own output directory.`;
  if (contains(home)) return refuse(dir === home ? "it is your home folder." : "it holds your home folder.");
  if (dir !== cwd && contains(cwd)) return refuse("it holds the current directory.");

  const isOutput = names.some((name) => {
    if (OUTPUT_MARKERS.has(name) || nfc(name) === nfc(asideName(appName)) || existsSync(join(outputDir, name, RECORD_FILE))) return true;
    return nfc(name) === app && existsSync(join(outputDir, name, `${appName}.xcodeproj`));
  });
  if (!isOutput) {
    return refuse(`nothing in it comes from a viaduct run (no staged_extension/, CONVERSION_REPORT.md or ${appName}/ Xcode project), so --clean would delete files that aren't viaduct's.`);
  }
  for (const name of doomed) rmSync(join(outputDir, name), { recursive: true, force: true });
  if (others.length > 0) info(`--clean kept ${others.map((name) => `${name}/`).join(", ")}: an Xcode project may hold files of yours. Delete it yourself if you don't need it.`);
  return null;
}

/**
 * The project this extension had under another name, when a finished run made it: its
 * record names a source this run shares. Two extensions converted into one directory
 * share none, and each keeps its own project.
 */
function renamedProject(outputDir: string, sources: string[], accept: (name: string) => boolean): string | null {
  const same = readdirSync(outputDir).filter((name) => {
    if (!accept(name) || (!ASIDE_RE.test(name) && existsSync(join(outputDir, asideName(name))))) return false;
    return readRecord(join(outputDir, name))?.sources.some((s) => sources.includes(s)) ?? false;
  });
  return same.length === 1 ? same[0] : null;
}

/**
 * Move the project an earlier run left out of the packager's way: the one in
 * `<outputDir>/<appName>`, or the one this extension had before its name changed.
 * Returns null when there is none.
 */
export function setAsidePreviousProject(outputDir: string, appName: string, sources: string[] = []): PreviousProject | null {
  if (!existsSync(outputDir)) return null;
  const projectDir = join(outputDir, appName);
  let current = onDisk(outputDir, appName);
  let aside = onDisk(outputDir, asideName(appName));
  if (!aside && !current) {
    const renamed = renamedProject(outputDir, sources, () => true);
    if (!renamed) {
      const others = readdirSync(outputDir).filter((name) => name !== BACKUP_DIR && holdsProject(join(outputDir, name)));
      if (others.length > 0) {
        warn(`${outputDir} also holds ${others.map((name) => `${name}/`).join(", ")}, not known to be this extension's project; nothing in it goes into ${appName}/. If the extension was renamed, move your files over yourself.`);
      }
      return null;
    }
    if (ASIDE_RE.test(renamed)) aside = renamed;
    else current = renamed;
  } else if (!aside && !existsSync(join(projectDir, RECORD_FILE))) {
    // No record: either the project is older than records, or a run stopped before it
    // finished. When that run was renaming the app, the project it had set aside is
    // still here under the old name and holds the developer's files.
    aside = renamedProject(outputDir, sources, (name) => ASIDE_RE.test(name));
  }
  if (!aside && !current) return null;
  const oldName = nfc(aside ? aside.slice(1, -".previous".length) : current!);
  const asideDir = join(outputDir, aside ?? asideName(oldName));
  if (oldName !== nfc(appName)) info(`This extension's project was ${oldName}/; your files in it move to ${appName}/`);
  if (!aside) {
    renameSync(join(outputDir, current!), asideDir);
  } else if (current) {
    // A run stopped between the packager and carrying files over: the set-aside
    // project still holds the developer's files, and what sits in projectDir was
    // generated by that run. Keep both, the latter as a backup.
    const saved = join(outputDir, BACKUP_DIR, stamp(), current);
    moveInto(join(outputDir, current), saved);
    warn(`An earlier run stopped before it finished; the project it left is saved in ${saved}`);
  }
  return { outputDir, projectDir, asideDir, appName: oldName, record: readRecord(asideDir), sources, settled: false };
}

/** True when the previous project had a hooks file, so the new one must call it. */
export function hadNativeHooks(prev: PreviousProject | null): boolean {
  return !!prev && listFiles(prev.asideDir).some((rel) => basename(rel) === HOOKS_FILE);
}

// The packager's --copy-resources copy of the extension: regenerated from the
// staged extension, never the developer's. Only consulted without a record.
const COPIED_RESOURCES = /^[^/]*Extension\)?\/Resources\//;

/**
 * Maps a folder or target name of the previous project to its name in the new one.
 * The packager names both after the app ("MyExt", "MyExt Extension", "MyExt (iOS)"), so
 * a renamed app has its counterparts under the new name. `present` is what the new
 * project has; a name without a counterpart there is returned as it is.
 */
function renamer(from: string, to: string, present: Iterable<string>): (name: string) => string {
  if (from === to) return (name) => name;
  const byName = new Map([...present].map((n) => [nfc(n), n]));
  return (name) => {
    const n = nfc(name);
    if (n !== from && !n.startsWith(`${from} `)) return name;
    return byName.get(to + n.slice(from.length)) ?? name;
  };
}

export interface CarryOver {
  kept: { rel: string; memberships: Membership[] | null; lostTargets: boolean }[];
  backedUp: { rel: string; to: string }[];
}

/**
 * Bring the developer's files from the previous project into the new one, after
 * viaduct has written everything it writes. Records what viaduct generated, so the
 * next run can tell the two apart, and prints what was kept and what was saved.
 */
export function finishProject(prev: PreviousProject | null, xcodeproj: string, sources: string[] = prev?.sources ?? []): CarryOver {
  const projectDir = dirname(xcodeproj);
  const result: CarryOver = { kept: [], backedUp: [] };
  const newFiles = listFiles(projectDir, basename(xcodeproj));
  if (!prev) {
    writeRecord(projectDir, xcodeproj, newFiles, sources);
    announceHooks(projectDir, false);
    return result;
  }
  const old = prev.asideDir;
  const newSet = new Set(newFiles);
  const newDirs = new Set<string>();
  for (const rel of newFiles) for (let d = dirname(rel); d !== "."; d = dirname(d)) newDirs.add(d);
  const bundle = `${prev.appName}.xcodeproj`;
  const oldFiles = listFiles(old, bundle);
  const record = prev.record?.files;
  const appName = nfc(basename(projectDir));
  const renameTop = renamer(prev.appName, appName, new Set(newFiles.map((rel) => rel.split("/", 1)[0])));
  // Where a file of the previous project belongs in the new one.
  const inNew = (rel: string) => {
    const slash = rel.indexOf("/");
    return slash < 0 ? rel : renameTop(rel.slice(0, slash)) + rel.slice(slash);
  };
  const generated = (rel: string) => basename(rel) !== HOOKS_FILE && (record ? rel in record : newSet.has(inNew(rel)) || COPIED_RESOURCES.test(rel));
  const developer = oldFiles.filter((rel) => !generated(rel));
  const developerSet = new Set(developer);
  // Read before any backup moves the old project file away.
  const oldProj = join(old, bundle);
  const oldModel = existsSync(oldProj) ? readProjectModel(oldProj) : null;

  let backupRoot: string | null = null;
  const backup = (rel: string) => {
    backupRoot ??= join(prev.outputDir, BACKUP_DIR, stamp());
    const to = join(backupRoot, rel);
    moveInto(join(old, rel), to);
    result.backedUp.push({ rel, to });
  };

  // A generated file the developer edited is regenerated all the same; save the edit.
  const pf = existsSync(oldProj) ? projectFileRel(oldProj) : null;
  if (record) {
    // A version 1 record could list the developer's own Swift after a run that only
    // changed the case of the app's name. The files the packager writes keep their
    // names between runs, so one with no namesake in the new project is saved.
    const names = prev.record!.version < 2 ? new Set(newFiles.map((rel) => basename(rel))) : null;
    for (const [rel, hash] of Object.entries(record)) {
      const was = hashFile(join(old, rel));
      if (was === null) continue;
      if (was === hash && !(names && rel.endsWith(".swift") && !names.has(basename(rel)))) continue;
      if (rel !== pf && newSet.has(inNew(rel)) && hashFile(join(projectDir, inNew(rel))) === was) continue;
      backup(rel);
    }
  } else {
    // No record: the project predates it. Edits to its Swift (the old docs said to
    // put native code in SafariWebExtensionHandler.swift) are the ones worth saving.
    for (const rel of oldFiles) {
      if (!rel.endsWith(".swift") || !newSet.has(inNew(rel)) || developerSet.has(rel)) continue;
      if (hashFile(join(old, rel)) !== hashFile(join(projectDir, inNew(rel)))) backup(rel);
    }
  }
  // Schemes, breakpoints and the rest of Xcode's state in the old .xcodeproj point
  // at target ids the new project doesn't share: saved, not carried over.
  for (const inner of listFiles(join(old, bundle))) {
    const rel = `${bundle}/${inner}`;
    if (rel === pf && inner === basename(projectFileRel(xcodeproj) ?? "")) continue;
    const was = hashFile(join(old, rel));
    if (was !== null && was !== hashFile(join(xcodeproj, inner))) backup(rel);
  }

  // The hooks file follows the generated handler, which may have moved (a run for
  // other platforms puts it in "Shared (Extension)"): the developer's copy replaces
  // the default this run just wrote.
  const oldHooks = developer.filter((rel) => basename(rel) === HOOKS_FILE);
  const newHooks = newFiles.filter((rel) => basename(rel) === HOOKS_FILE);
  const placed = new Set<string>();
  if (oldHooks.length === 1 && newHooks.length > 0) {
    const src = join(old, oldHooks[0]);
    for (const rel of newHooks) {
      const dest = join(projectDir, rel);
      if (readFileSync(dest, "utf-8") !== DEFAULT_HOOKS_SWIFT) continue;
      writeFileSync(dest, readFileSync(src));
      placed.add(rel);
    }
    if (placed.size > 0) {
      developerSet.delete(oldHooks[0]);
      for (const rel of placed) result.kept.push({ rel, memberships: null, lostTargets: false });
    }
  }

  // Old path → path in the new project.
  const moved = new Map<string, string>();
  for (const rel of developer) {
    if (!developerSet.has(rel)) continue;
    const dest = join(projectDir, inNew(rel));
    const there = hashFile(dest);
    if (there !== null || existsSync(dest)) {
      // viaduct now generates a file by this name. Its copy wins; the developer's is saved.
      if (there !== hashFile(join(old, rel))) backup(rel);
      continue;
    }
    moveInto(join(old, rel), dest);
    moved.set(rel, inNew(rel));
  }

  // Re-add the developer's files to the targets they were in.
  const newModel = readProjectModel(xcodeproj);
  const newRefs = new Set(newModel?.refs.map((r) => r.rel) ?? []);
  const owned = (rel: string) => moved.has(rel) || ([...moved.keys()].some((m) => m.startsWith(rel + "/")) && !oldFiles.some((f) => f.startsWith(rel + "/") && !developerSet.has(f)));
  const renameTarget = renamer(prev.appName, appName, newModel?.targets.keys() ?? []);
  const wanted = (oldModel?.refs ?? [])
    .filter((r) => !newRefs.has(inNew(r.rel)) && owned(r.rel))
    .map((r) => ({ ...r, rel: inNew(r.rel), memberships: r.memberships.map((m) => ({ ...m, target: renameTarget(m.target) })) }));
  const registered = registerFiles(xcodeproj, wanted);
  const covered = new Set<string>();
  for (const r of wanted) {
    const got = registered.get(r.rel);
    const lostTargets = r.unsupported > 0 || got === undefined || got.length < r.memberships.length;
    result.kept.push({ rel: r.rel, memberships: got ?? null, lostTargets });
    covered.add(r.rel);
  }
  // Files no reference covers, reported by the outermost folder the new project lacks.
  const reported = new Set<string>();
  for (const rel of moved.values()) {
    if ([...covered].some((c) => rel === c || rel.startsWith(c + "/"))) continue;
    let top = rel;
    for (let d = dirname(rel); d !== "." && !newDirs.has(d); d = dirname(d)) top = d + "/";
    if (reported.has(top)) continue;
    reported.add(top);
    result.kept.push({ rel: top, memberships: null, lostTargets: false });
  }

  writeRecord(projectDir, xcodeproj, newFiles, sources);
  rmSync(old, { recursive: true, force: true });
  prev.settled = true;
  report(result, projectDir);
  announceHooks(projectDir, placed.size > 0);
  return result;
}

function report(r: CarryOver, projectDir: string): void {
  if (r.kept.length > 0) {
    ok(`Kept ${r.kept.length} of your file(s) from the previous project in ${projectDir}:`);
    for (const k of r.kept) {
      const where = k.memberships === null
        ? (basename(k.rel) === HOOKS_FILE ? "" : " (not in any target)")
        : k.memberships.length > 0 ? ` (${[...new Set(k.memberships.map((m) => m.target))].join(", ")})` : " (not in any target)";
      info(`  ${k.rel}${where}`);
      if (k.lostTargets) warn(`  ${k.rel} was in a target or build phase the new project doesn't have; add it back in Xcode.`);
    }
  }
  // Adding a file in Xcode changes the project file too, and that much is carried
  // over above; anything else changed in the .xcodeproj (build settings, schemes) is not.
  const xcode = r.backedUp.filter((b) => b.rel.includes(".xcodeproj/"));
  const edited = r.backedUp.filter((b) => !xcode.includes(b));
  if (xcode.length > 0) {
    const b = xcode[0];
    const saved = b.to.slice(0, b.to.length - b.rel.length) + b.rel.slice(0, b.rel.indexOf("/"));
    info(`The previous project's Xcode settings are saved in ${saved}; your files' target membership is carried over, other changes made in Xcode (build settings, schemes) are not.`);
  }
  if (edited.length > 0) {
    warn(`viaduct regenerates these files and your edits to them were not carried over; your copies are saved:`);
    for (const b of edited) warn(`  ${b.rel} → ${b.to}`);
    warn(`Put native code in ${HOOKS_FILE} or in files of your own, which re-runs keep.`);
  }
}

function announceHooks(projectDir: string, carried: boolean): void {
  if (carried) return;
  for (const rel of listFiles(projectDir)) {
    if (basename(rel) !== HOOKS_FILE) continue;
    const path = join(projectDir, rel);
    if (readFileSync(path, "utf-8") === DEFAULT_HOOKS_SWIFT) info(`Your native code goes in ${path} (re-runs keep it)`);
  }
}

/**
 * For a run that stops after the project was set aside (packager failure, an
 * exception, a cancel): finish carrying files over when the new project exists,
 * otherwise put the previous project back.
 */
export function settlePreviousProject(prev: PreviousProject | null): void {
  if (!prev || prev.settled || !existsSync(prev.asideDir)) return;
  const proj = existsSync(prev.projectDir) ? readdirSync(prev.projectDir).find((name) => name.endsWith(".xcodeproj")) : undefined;
  if (proj) {
    try {
      finishProject(prev, join(prev.projectDir, proj));
    } catch {
      warn(`Your previous project is in ${prev.asideDir}; the next run into this directory carries its files over.`);
    }
    return;
  }
  rmSync(prev.projectDir, { recursive: true, force: true });
  renameSync(prev.asideDir, join(prev.outputDir, prev.appName));
  prev.settled = true;
}
