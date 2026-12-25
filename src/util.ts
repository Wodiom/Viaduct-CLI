import { spawn, spawnSync, type ChildProcess, type SpawnSyncOptions } from "node:child_process";
import { existsSync, renameSync, rmSync } from "node:fs";

const RESET = "\x1b[0m";
const COLORS = {
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  green: "\x1b[32m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
} as const;

// Diagnostics (info/ok/warn/fail) all write to stderr, so gate color on stderr's
// TTY-ness, not stdout's — otherwise `cmd 2>/dev/null` piping leaves color codes
// on a redirected stdout, or suppresses them when only stderr is a terminal.
// Stderr-only gate; split per-stream if stdout output ever needs color.
const useColor = process.stderr.isTTY && !process.env.NO_COLOR;

export function color(c: keyof typeof COLORS, s: string): string {
  return useColor ? `${COLORS[c]}${s}${RESET}` : s;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

let verbose = false;
/** Enable live echo of every subprocess invocation and its output, on stderr: stdout is the run's own result. */
export function setVerbose(v: boolean): void {
  verbose = v;
}

let quiet = false;
/** Suppress progress chatter (info/ok); warnings and failures still print. */
export function setQuiet(v: boolean): void {
  quiet = v;
}

/** Run a command, capturing output. Never throws on non-zero exit. */
export function run(cmd: string, args: string[], opts: SpawnSyncOptions = {}): RunResult {
  if (verbose) console.error(color("dim", `$ ${cmd} ${args.join(" ")}`));
  const res = spawnSync(cmd, args, {
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
  if (res.error && (res.error as NodeJS.ErrnoException).code === "ENOENT") {
    return { code: 127, stdout: "", stderr: `command not found: ${cmd}` };
  }
  const stdout = (res.stdout as string) ?? "";
  const stderr = (res.stderr as string) ?? "";
  if (verbose) {
    if (stdout.trim()) process.stderr.write(stdout);
    if (stderr.trim()) process.stderr.write(stderr);
  }
  return { code: res.status ?? 1, stdout, stderr };
}

export function commandExists(cmd: string): boolean {
  return run("/usr/bin/which", [cmd]).code === 0;
}

// Children started by runKillable that have not exited yet.
const liveChildren = new Set<ChildProcess>();
// Signals that cancel a run, passed on to them: Ctrl-C in a terminal (SIGINT),
// Process.terminate() from the Viaduct app (SIGTERM), a closed terminal or a dropped
// ssh session (SIGHUP). The run's own cleanup handlers listen for the same list.
export const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
let stopping: Promise<void> | null = null;
let cancelled = false;

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  // The child leads its own process group (detached), so a negative pid reaches
  // everything it started as well: xcodebuild's compilers, devicectl's helpers.
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/**
 * Pass `signal` on to every command runKillable started, and resolve once they have
 * all exited (SIGKILL after 5 s for one that ignores it). Every caller during one
 * cancel shares the same promise, so the handlers waiting on it run in the order
 * they were registered.
 */
export function stopChildren(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  cancelled = true;
  if (stopping) return stopping;
  if (liveChildren.size === 0) return Promise.resolve();
  const children = [...liveChildren];
  // Executor form: Promise.withResolvers is ES2024 and this package still runs on Node 18.
  stopping = new Promise<void>((resolve) => {
    let left = children.length;
    const killTimer = setTimeout(() => { for (const c of children) signalGroup(c, "SIGKILL"); }, 5000);
    const done = () => {
      if (--left > 0) return;
      clearTimeout(killTimer);
      stopping = null;
      resolve();
    };
    for (const c of children) {
      if (c.exitCode !== null || c.signalCode !== null) done();
      else c.once("exit", done);
    }
    for (const c of children) signalGroup(c, signal);
  });
  return stopping;
}

/**
 * Let a signal that arrived during synchronous work reach its handler. Nothing between
 * two awaits does that, and staging or analyzing a large extension takes seconds. Once
 * a cancel is under way this never resolves: its handler ends the process.
 */
export async function checkpoint(): Promise<void> {
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  if (cancelled) await new Promise<never>(() => {});
}

// While a child runs, a cancel has to reach it. With nobody else handling the signal
// (--doctor, the device lookup before a conversion starts), also do what the default
// action would have done and exit; the conversion's own handlers exit by themselves.
function forwardSignal(signal: NodeJS.Signals): void {
  const alone = process.listenerCount(signal) === 1;
  void stopChildren(signal).then(() => { if (alone) process.exit(130); });
}

// Any other way out (a process.exit on an error path) must not strand a build.
process.on("exit", () => { for (const c of liveChildren) signalGroup(c, "SIGTERM"); });

/**
 * Delete `dir` if the process exits before the returned function is called. For the
 * scratch dirs a killable command writes into (DerivedData, devicectl's JSON): a
 * cancel exits while the command's caller is still awaiting it, so the caller's own
 * cleanup never runs. The exit comes after stopChildren, so nothing writes to it then.
 */
export function removeOnExit(dir: string): () => void {
  const drop = () => rmSync(dir, { recursive: true, force: true });
  process.on("exit", drop);
  return () => process.off("exit", drop);
}

/**
 * Run a long command without blocking the event loop, so a cancel can reach it.
 * spawnSync holds a SIGTERM until its child finishes on its own, which for
 * xcodebuild or devicectl means minutes of building or installing after the user
 * cancelled. Same result shape as run(); never rejects.
 */
export function runKillable(cmd: string, args: string[]): Promise<RunResult> {
  if (verbose) console.error(color("dim", `$ ${cmd} ${args.join(" ")}`));
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], detached: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (d: Buffer) => out.push(d));
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    if (liveChildren.size === 0) for (const s of FORWARDED_SIGNALS) process.on(s, forwardSignal);
    liveChildren.add(child);
    let settled = false;
    const forget = () => {
      if (!liveChildren.delete(child)) return;
      if (liveChildren.size === 0) for (const s of FORWARDED_SIGNALS) process.off(s, forwardSignal);
    };
    child.once("exit", forget);
    child.once("error", (e: NodeJS.ErrnoException) => {
      forget();
      if (settled) return;
      settled = true;
      resolve(e.code === "ENOENT"
        ? { code: 127, stdout: "", stderr: `command not found: ${cmd}` }
        : { code: 1, stdout: "", stderr: e.message });
    });
    child.once("close", (code) => {
      forget();
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(out).toString("utf-8");
      const stderr = Buffer.concat(err).toString("utf-8");
      if (verbose) {
        if (stdout.trim()) process.stderr.write(stdout);
        if (stderr.trim()) process.stderr.write(stderr);
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

// Diagnostics go to stderr so stdout carries only real output (e.g. the
// --analyze --json payload). A consumer piping stdout must get clean JSON, not
// interleaved progress lines.
export function info(msg: string): void {
  if (quiet) return;
  console.error(`${color("blue", "›")} ${msg}`);
}
export function ok(msg: string): void {
  if (quiet) return;
  console.error(`${color("green", "✓")} ${msg}`);
}
export function warn(msg: string): void {
  console.error(`${color("yellow", "!")} ${msg}`);
}
export function fail(msg: string): void {
  console.error(`${color("red", "✗")} ${msg}`);
}

/**
 * Move a bundle/dir to `dest`, leaving NO copy behind. A same-volume rename is
 * instant and preserves the code signature untouched; across volumes (EXDEV) we
 * ditto-copy then delete the source, so the end state is still a single moved app.
 */
export function moveBundle(src: string, dest: string): boolean {
  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
  try {
    renameSync(src, dest);
  } catch {
    // Any rename failure (EXDEV, EPERM, ENOTEMPTY, ...) falls back to copy+delete.
    // Rethrowing would bypass the callers' keep-the-built-app fallback and let
    // their finally-cleanup delete the only copy of the built app.
    if (run("/usr/bin/ditto", [src, dest]).code !== 0) return false;
    rmSync(src, { recursive: true, force: true });
  }
  return existsSync(dest);
}
