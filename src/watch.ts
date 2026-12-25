import { watch as fsWatch, readdirSync, lstatSync, existsSync, realpathSync, type FSWatcher } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { ConvertOptions, ConvertResult } from "./types.js";
import { convert } from "./convert.js";
import { resolveExtensionRoot } from "./input/extract.js";
import { info, ok, fail, FORWARDED_SIGNALS } from "./util.js";

// --watch: convert once, then re-run the cheapest stage that gets a source edit
// into Safari. Staging is always part of it: the staged dir is a transformed copy
// of the source (scheme rewrites, guards, the shim wired into the manifest and the
// pages), never a link to it. A built appex is a copy again: Xcode copies the
// staged files into the bundle at build time, so an app only sees an edit after a
// rebuild, however the project references them.

/** Relative path (forward slashes) → "mtimeMs:size" for every file under the root. */
export type Snapshot = Map<string, string>;

export type ChangeKind = "none" | "content" | "structural";

export interface ChangeSet {
  kind: ChangeKind;
  added: string[];
  removed: string[];
  modified: string[];
}

/** What a set of changes costs: nothing, a restage, or a full conversion. */
export type WatchAction = "none" | "restage" | "reconvert";

export const DEBOUNCE_MS = 300;

/**
 * Paths a change to which never needs a re-run: dotfiles and dot-directories (.git,
 * editor swap files, .DS_Store), node_modules, and the output directory when it
 * lives inside the source tree. `rel` is relative to the watched root, with
 * forward slashes; `outputRel` likewise, or undefined when the output is elsewhere.
 */
export function isIgnored(rel: string, outputRel?: string): boolean {
  if (!rel) return false;
  if (rel.split("/").some((s) => s.startsWith(".") || s === "node_modules")) return true;
  return outputRel !== undefined && (rel === outputRel || rel.startsWith(outputRel + "/"));
}

/** Every file under `root` that isIgnored lets through, with its mtime and size. */
export function snapshotTree(root: string, outputRel?: string): Snapshot {
  const snap: Snapshot = new Map();
  const walk = (dir: string, prefix: string) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (isIgnored(rel, outputRel)) continue;
      const full = join(dir, name);
      // lstat, so a symlinked directory is recorded as an entry and not followed
      // (staging never follows one either). An entry deleted mid-walk is skipped.
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isDirectory()) walk(full, rel);
      else snap.set(rel, `${st.mtimeMs}:${st.size}`);
    }
  };
  walk(root, "");
  return snap;
}

/**
 * Compare two snapshots. An edit to an existing file is a content change; a file
 * added, removed or renamed, or any edit to the manifest, is structural: it can
 * change what gets staged and which files the Xcode project lists. An editor that
 * saves by writing a temp file and renaming it over the original still reads as a
 * content edit, since the path exists on both sides.
 */
export function classifyChanges(before: Snapshot, after: Snapshot): ChangeSet {
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  for (const [path, sig] of after) {
    const prev = before.get(path);
    if (prev === undefined) added.push(path);
    else if (prev !== sig) modified.push(path);
  }
  for (const path of before.keys()) if (!after.has(path)) removed.push(path);
  const kind: ChangeKind =
    added.length > 0 || removed.length > 0 || modified.includes("manifest.json")
      ? "structural"
      : modified.length > 0
        ? "content"
        : "none";
  return { kind, added, removed, modified };
}

/**
 * The cheapest stage that gets a change into Safari for this kind of run.
 * - --temp-load: Safari reads the staged folder itself, so a restage is enough.
 * - --no-build: the generated project references the staged files in place, so a
 *   content edit only needs a restage; a structural one regenerates the project,
 *   which lists the staged top-level entries one by one. So does a content edit that
 *   turns out to change a value the project carries (ConvertResult.projectInputs).
 *   With --ci the project holds its own copies, so every change regenerates it.
 * - a build: the appex carries copies of the staged files, so every change is a
 *   rebuild (and a reinstall with --install). The packager step a content edit
 *   could skip costs a few seconds of a build that takes far longer.
 */
export function planAction(kind: ChangeKind, opts: Pick<ConvertOptions, "tempLoadOnly" | "build" | "copyResources">): WatchAction {
  if (kind === "none") return "none";
  if (opts.tempLoadOnly) return "restage";
  if (!opts.build) return kind === "content" && !opts.copyResources ? "restage" : "reconvert";
  return "reconvert";
}

export interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface Debouncer {
  trigger(): void;
  cancel(): void;
}

/**
 * Collapse a burst of calls into one `fn()` that runs `ms` after the last of them.
 * A save fires several file events (write, chmod, rename), and a branch switch or a
 * bundler rebuild fires hundreds.
 */
export function createDebouncer(fn: () => void, ms: number, timers: Timers = globalThis as unknown as Timers): Debouncer {
  let handle: unknown;
  return {
    trigger(): void {
      if (handle !== undefined) timers.clearTimeout(handle);
      handle = timers.setTimeout(() => { handle = undefined; fn(); }, ms);
    },
    cancel(): void {
      if (handle !== undefined) timers.clearTimeout(handle);
      handle = undefined;
    },
  };
}

function describe(changes: ChangeSet): string {
  const parts: string[] = [];
  const list = (label: string, paths: string[]) => {
    if (paths.length === 0) return;
    const shown = paths.slice(0, 3).join(", ");
    parts.push(`${label} ${shown}${paths.length > 3 ? ` (+${paths.length - 3} more)` : ""}`);
  };
  list("changed", changes.modified);
  list("added", changes.added);
  list("removed", changes.removed);
  return parts.join("; ");
}

function topLevelEntries(dir: string | undefined): string {
  if (!dir || !existsSync(dir)) return "";
  try { return readdirSync(dir).sort().join("\n"); } catch { return ""; }
}

function seconds(since: number): string {
  return `${((Date.now() - since) / 1000).toFixed(1)}s`;
}

/** What to do in Safari after a successful re-run, for the kind of run it was. */
function nextStep(opts: ConvertOptions, result: ConvertResult): string {
  // A --debug build's RPC bridge could ask the running extension to
  // runtime.reload(), but that reloads the context Safari already has, with the
  // resources it already read (WebKit's WebExtensionContext::reload unloads and
  // loads the same WebExtension object). Only Safari's own Reload re-reads a
  // temporary extension's folder, and only reinstalling replaces an app's copy.
  if (opts.tempLoadOnly) return "Reload it in Safari → Settings → Extensions (Reload, next to the temporary extension) to load the change.";
  if (!opts.build) return "Build and run in Xcode to load the change.";
  if (result.installedOnDevice) return `Installed on "${result.installedOnDevice.name}"; open the app there to load the change.`;
  if (result.ipaPath) return `IPA → ${result.ipaPath}`;
  // Replacing the installed app makes Safari reload the extension by itself.
  if (result.installedAppPath) return "Reinstalled; Safari reloads the extension when its app is replaced.";
  return `Rebuilt → ${result.appPath ?? "(no app)"}. Open the app once so Safari registers the new build (--install does this for you).`;
}

/**
 * The source tree as the initial conversion is about to read it. Taken before that
 * conversion, so an edit saved while it runs (a build takes minutes) still differs
 * from the baseline once watching starts.
 */
export function snapshotSource(input: string): Snapshot {
  return snapshotTree(resolveExtensionRoot(resolve(input)));
}

export interface WatchOptions {
  /** The options the initial conversion ran with. */
  convertOptions: ConvertOptions;
  /** The initial conversion's result; undefined when it threw. */
  initial?: ConvertResult;
  /** snapshotSource() from just before the initial conversion. */
  before: Snapshot;
}

/**
 * Watch the extension directory and re-convert on every change until a signal
 * stops it. Resolves with an exit code only when watching itself fails; Ctrl-C and
 * SIGTERM are left to the CLI's handler, which stops a running build and exits 130.
 */
export function watchExtension({ convertOptions, initial, before }: WatchOptions): Promise<number> {
  const root = resolveExtensionRoot(resolve(convertOptions.input));
  const realOrSelf = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const realRoot = realOrSelf(root);

  // Re-runs never wipe the output, reopen Xcode, quit Safari or bring the host app
  // to the front: once per save is too often for any of them.
  const rerun: ConvertOptions = {
    ...convertOptions,
    clean: false,
    openXcode: false,
    safariRestart: false,
    backgroundLaunch: true,
  };

  // The default output dir is named after the extension. Safari and Xcode have the
  // first one open, so a name change must not send later runs somewhere else.
  const pinOutput = (r: ConvertResult | undefined) => {
    if (r?.success && r.stagedPath) rerun.output ??= dirname(r.stagedPath);
  };
  pinOutput(initial);

  let outputRel: string | undefined;
  let stagedPath = initial?.stagedPath;
  let projectInputs = initial?.projectInputs;
  const updateOutputRel = (staged: string | undefined) => {
    if (!staged) return;
    const out = realOrSelf(join(staged, ".."));
    if (out === realRoot || out.startsWith(realRoot + sep)) outputRel = relative(realRoot, out).split(sep).join("/");
  };
  updateOutputRel(stagedPath);

  // The snapshot of the last run that succeeded. Diffing against it (not against
  // the last attempt) means a structural change whose run failed is still owed
  // when the fix arrives as a plain content edit. Undefined: nothing has succeeded
  // yet, so the next change gets a full conversion. The first one is the tree the
  // initial conversion started from, less the output dir if it sits inside.
  let baseline: Snapshot | undefined =
    initial?.success && !initial.installFailed
      ? outputRel === undefined ? before : new Map([...before].filter(([rel]) => !isIgnored(rel, outputRel)))
      : undefined;

  const cycle = async () => {
    const now = snapshotTree(root, outputRel);
    const changes = baseline ? classifyChanges(baseline, now) : undefined;
    if (changes && changes.kind === "none") return;
    let action: WatchAction = changes ? planAction(changes.kind, rerun) : "reconvert";
    const what = changes ? describe(changes) : "source changed after a failed conversion";
    info(`↻ ${what}: ${action === "restage" ? "restaging" : "re-converting"} …`);
    const started = Date.now();
    let result: ConvertResult | undefined;
    try {
      if (action === "restage" && !rerun.tempLoadOnly) {
        // A restage can still add a top-level file of its own (an action page, the
        // polyfill) that the project doesn't list yet; regenerate it then.
        const before = topLevelEntries(stagedPath);
        result = await convert({ ...rerun, stageOnly: true });
        const newEntries = topLevelEntries(result.stagedPath) !== before;
        if (result.success && (newEntries || result.projectInputs !== projectInputs)) {
          info(`${newEntries ? "The staged extension has new top-level entries" : "The app's name or its backend hosts changed"}; regenerating the Xcode project …`);
          action = "reconvert";
          result = await convert(rerun);
        }
      } else {
        result = await convert(rerun);
      }
    } catch (e) {
      fail((e as Error).message);
    }
    if (result?.success && !result.installFailed) {
      baseline = now;
      pinOutput(result);
      stagedPath = result.stagedPath ?? stagedPath;
      projectInputs = result.projectInputs;
      updateOutputRel(stagedPath);
      ok(`${action === "restage" ? "Restaged" : "Re-converted"} in ${seconds(started)}. ${nextStep(rerun, result)}`);
    } else {
      fail("Re-conversion failed; fix the error and save again. Still watching.");
    }
    info(`Watching ${root} (Ctrl-C to stop) …`);
  };

  // One run at a time. Changes that land while one is running are picked up by a
  // single follow-up run once it finishes.
  let running = false;
  let pending = false;
  const flush = async () => {
    if (running) { pending = true; return; }
    running = true;
    try {
      do { pending = false; await cycle(); } while (pending);
    } finally {
      running = false;
    }
  };
  const debouncer = createDebouncer(() => { void flush(); }, DEBOUNCE_MS);

  // Executor form: Promise.withResolvers is ES2024 and this package still runs on Node 18.
  return new Promise<number>((done) => {
    let watcher: FSWatcher;
    try {
      watcher = fsWatch(root, { recursive: true }, (_event, filename) => {
        // A null filename means the OS could not say which entry changed; rescan.
        if (filename && isIgnored(filename.toString().split(sep).join("/"), outputRel)) return;
        debouncer.trigger();
      });
    } catch (e) {
      fail(`Could not watch ${root}: ${(e as Error).message}`);
      done(1);
      return;
    }
    watcher.on("error", (e) => {
      debouncer.cancel();
      watcher.close();
      fail(`Stopped watching ${basename(root)}: ${e.message}`);
      done(1);
    });
    const stop = () => {
      debouncer.cancel();
      watcher.close();
      info("Stopped watching.");
    };
    for (const s of FORWARDED_SIGNALS) process.once(s, stop);
    info(`Watching ${root} (Ctrl-C to stop) …`);
    // Edits saved during the initial conversion fired no event; one check against
    // the baseline picks them up, and does nothing when there were none.
    if (baseline) debouncer.trigger();
  });
}
