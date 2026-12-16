import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runKillable, removeOnExit, info, ok, fail, type RunResult } from "../util.js";

/** A physical iPhone or iPad CoreDevice knows about. */
export interface IosDevice {
  name: string;
  udid: string;
  /** CoreDevice's own id for the device; devicectl accepts it as well as the UDID. */
  identifier: string;
  /** "iPhone" or "iPad". */
  deviceType: string;
  /** Marketing name, e.g. "iPhone 15 Pro". */
  model: string;
  osVersion: string;
  /** "wired" (USB) or "localNetwork" (Wi-Fi), when the device was last seen. */
  transport: string;
  paired: boolean;
  /** Reachable right now, by cable or over the network. */
  available: boolean;
  /** Passcode-locked right now. null when unknown (not reachable, or the query failed). */
  locked: boolean | null;
  /** Developer Mode, which a team-signed app needs to launch. null when devicectl doesn't say. */
  developerMode: boolean | null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * The physical iOS and iPadOS devices in `devicectl list devices --json-output`.
 * Simulators, Macs, watches and TVs are left out. Reads the `properties` dictionary
 * and falls back to the per-area fields devicectl deprecated in its favour
 * (hardwareProperties, deviceProperties, connectionProperties), which are the only
 * ones older Xcodes write.
 */
export function parseDeviceList(json: unknown): IosDevice[] {
  const list = obj(obj(json).result).devices;
  if (!Array.isArray(list)) return [];
  const devices: IosDevice[] = [];
  for (const raw of list) {
    const d = obj(raw);
    const props = obj(d.properties);
    const hw = { ...obj(d.hardwareProperties), ...obj(props.hardware) };
    const conn = { ...obj(d.connectionProperties), ...obj(props.connection) };
    const legacy = obj(d.deviceProperties);
    const state = obj(props.state);
    // An iPad reports its platform as "iOS"; accept "iPadOS" in case that changes.
    if (hw.reality !== "physical") continue;
    if (hw.platform !== "iOS" && hw.platform !== "iPadOS") continue;
    const identifier = str(d.identifier) ?? "";
    const udid = str(hw.udid) ?? identifier;
    if (!udid) continue;
    // `state` in the new dictionary, `tunnelState` in the old one: "unavailable" when
    // the device can't be reached, "disconnected" when it can but no tunnel is up yet.
    const connection = str(conn.state) ?? str(conn.tunnelState);
    const paired = conn.pairingState === "paired";
    devices.push({
      name: str(state.name) ?? str(legacy.name) ?? str(hw.marketingName) ?? udid,
      udid,
      identifier,
      deviceType: str(hw.deviceType) ?? "",
      model: str(hw.marketingName) ?? str(hw.productType) ?? "",
      osVersion: str(obj(obj(props.software).osVersionNumber).stringValue) ?? str(legacy.osVersionNumber) ?? "",
      transport: str(conn.transportType) ?? "",
      paired,
      available: paired && connection !== undefined && connection !== "unavailable",
      locked: null,
      developerMode: developerModeOf(state.developerModeStatus) ?? developerModeOf(legacy.developerModeStatus),
    });
  }
  return devices;
}

/**
 * devicectl writes Developer Mode as a one-key dictionary (`{ "enabled": {…} }`) in
 * the state dictionary and as a plain string in the deprecated deviceProperties.
 */
function developerModeOf(v: unknown): boolean | null {
  const key = str(v) ?? Object.keys(obj(v))[0];
  return key === "enabled" ? true : key === "disabled" ? false : null;
}

/** `devicectl device info lockState`: true while the device needs its passcode. */
export function parseLockState(json: unknown): boolean | null {
  const v = obj(obj(json).result).passcodeRequired;
  return typeof v === "boolean" ? v : null;
}

/**
 * One sentence out of a devicectl failure: each description down the
 * NSUnderlyingError chain (the outermost says what failed, the innermost why), then
 * the innermost recovery suggestion. Falls back to the first ERROR line of the
 * human-readable output when the JSON carries no error.
 */
export function devicectlError(json: unknown, output = ""): string {
  const parts: string[] = [];
  let err = obj(obj(json).error);
  let suggestion: string | undefined;
  for (let depth = 0; depth < 10 && Object.keys(err).length; depth++) {
    const ui = obj(err.userInfo);
    const desc = str(obj(ui.NSLocalizedDescription).string);
    if (desc && !parts.includes(desc)) parts.push(desc);
    suggestion = str(obj(ui.NSLocalizedRecoverySuggestion).string) ?? suggestion;
    err = obj(obj(ui.NSUnderlyingError).error);
  }
  if (suggestion && !parts.includes(suggestion)) parts.push(suggestion);
  if (parts.length) return parts.join(" ");
  const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => l.startsWith("ERROR:")) ?? lines[lines.length - 1];
  return line ? line.replace(/^ERROR:\s*/, "") : "devicectl failed with no output.";
}

/** How a device reads in a candidate list and in --doctor. */
export function deviceState(d: IosDevice): string {
  if (!d.paired) return "not paired";
  if (!d.available) return "not reachable";
  const via = d.transport === "wired" ? "connected by USB" : d.transport === "localNetwork" ? "connected over Wi-Fi" : "connected";
  return d.locked ? `${via}, locked` : via;
}

/** `"iPhone 15 Pro" (00008130-…, locked)`: the name to recognise, the UDID to pass. */
export function describeDevice(d: IosDevice, withState = true): string {
  return `"${d.name}" (${d.udid}${withState ? `, ${deviceState(d)}` : ""})`;
}

/** One line per device for --doctor. */
export function deviceSummary(d: IosDevice): string {
  const osName = d.deviceType === "iPad" ? "iPadOS" : "iOS";
  const os = d.osVersion ? `${osName} ${d.osVersion}` : osName;
  return `${d.name}  ${[d.model, os].filter(Boolean).join(", ")}  ${d.udid}  ${deviceState(d)}`;
}

/** One entry of `--devices --json`, the shape Viaduct for macOS reads. */
export interface DeviceJson {
  udid: string;
  name: string;
  model: string;
  connection: "usb" | "wifi" | "unavailable";
  locked: boolean | null;
  developerMode: boolean | null;
}

export function devicesJson(devices: IosDevice[]): DeviceJson[] {
  return devices.map((d) => ({
    udid: d.udid,
    name: d.name,
    model: d.model,
    connection: !d.available ? "unavailable" : d.transport === "localNetwork" ? "wifi" : "usb",
    locked: d.locked,
    developerMode: d.developerMode,
  }));
}

/**
 * A refusal carries the one device it was about when there is one (`refused`: the
 * device --device named, or the only one paired), so --result can say why that
 * device can't take the install. `several` marks a choice the user has to make.
 */
export type DeviceChoice = { device: IosDevice } | { error: string; refused?: IosDevice; several?: true };

/**
 * Pick the device to install on. `query` (--device) matches a name (any case), a
 * UDID, or a CoreDevice identifier exactly. Without it, the one paired device that
 * is reachable and unlocked is the pick; none or several is an error that lists
 * what is there, so the user can tell which to unlock or name.
 */
export function selectDevice(devices: IosDevice[], query?: string): DeviceChoice {
  const list = (ds: IosDevice[]) => ds.map((d) => describeDevice(d)).join(", ");
  if (query !== undefined) {
    const q = query.trim().toLowerCase();
    const matches = devices.filter(
      (d) => d.name.toLowerCase() === q || d.udid.toLowerCase() === q || d.identifier.toLowerCase() === q,
    );
    if (matches.length === 0) {
      return {
        error:
          `No iPhone or iPad matches --device "${query}". ` +
          (devices.length ? `Paired with this Mac: ${list(devices)}.` : "None is paired with this Mac."),
      };
    }
    if (matches.length > 1) {
      return { error: `--device "${query}" matches more than one device: ${list(matches)}. Pass the UDID instead.`, several: true };
    }
    const d = matches[0];
    if (!d.paired) return { error: `${describeDevice(d, false)} is not paired with this Mac. Pair it in Xcode → Window → Devices and Simulators, then re-run.`, refused: d };
    if (!d.available) return { error: `${describeDevice(d, false)} is paired but not reachable. Connect it by USB or to this Mac's Wi-Fi network, unlock it, and re-run.`, refused: d };
    if (d.locked) return { error: `${describeDevice(d, false)} is locked. Unlock it and re-run.`, refused: d };
    return { device: d };
  }
  const candidates = devices.filter((d) => d.paired && d.available && d.locked !== true);
  if (candidates.length === 1) return { device: candidates[0] };
  if (candidates.length > 1) {
    return { error: `More than one iPhone or iPad is connected: ${list(candidates)}. Pick one with --device <name|UDID>.`, several: true };
  }
  if (devices.length === 0) {
    return { error: "No iPhone or iPad is paired with this Mac. Connect one by USB and pair it in Xcode → Window → Devices and Simulators, then re-run." };
  }
  // The one device in reach is locked, or only one is paired at all: that's the one
  // the user means.
  const reachable = devices.filter((d) => d.paired && d.available);
  const paired = devices.filter((d) => d.paired);
  return {
    error: `No connected, unlocked iPhone or iPad. Paired with this Mac: ${list(devices)}. Connect one by USB or to this Mac's Wi-Fi network, unlock it, and re-run.`,
    refused: reachable.length === 1 ? reachable[0] : paired.length === 1 ? paired[0] : undefined,
  };
}

/** The app devicectl lists for `bundleId`, out of `device info apps --json-output`. */
export interface DeviceApp {
  name: string;
  version: string;
  build: string;
}

export function parseInstalledApp(json: unknown, bundleId: string): DeviceApp | null {
  const apps = obj(obj(json).result).apps;
  if (!Array.isArray(apps)) return null;
  for (const raw of apps) {
    const a = obj(raw);
    if (a.bundleIdentifier !== bundleId) continue;
    return { name: str(a.name) ?? bundleId, version: str(a.version) ?? "", build: str(a.bundleVersion) ?? "" };
  }
  return null;
}

/**
 * Run one devicectl command with its JSON written to a scratch file. The JSON is
 * the stable interface; the human-readable output changes between Xcode versions.
 * devicectl writes the file on failure too, with the error in it.
 */
async function devicectl(args: string[]): Promise<{ res: RunResult; json: unknown }> {
  const dir = mkdtempSync(join(tmpdir(), "aq-devicectl-"));
  const out = join(dir, "result.json");
  const keep = removeOnExit(dir);
  try {
    const res = await runKillable("xcrun", ["devicectl", ...args, "--json-output", out]);
    let json: unknown = null;
    try { json = JSON.parse(readFileSync(out, "utf-8")); } catch { /* no file: devicectl missing or crashed */ }
    return { res, json };
  } finally {
    keep();
    rmSync(dir, { recursive: true, force: true });
  }
}

const succeeded = (json: unknown) => obj(obj(json).info).outcome === "success";

/** devicectl ships with Xcode 15 and later. */
export async function devicectlAvailable(): Promise<boolean> {
  return (await runKillable("xcrun", ["devicectl", "--version"])).code === 0;
}

/**
 * Paired iPhones and iPads, with the lock state of every reachable one filled in
 * (one devicectl call each, in parallel; only reachable devices can answer).
 */
export async function listDevices(): Promise<{ devices: IosDevice[] } | { error: string }> {
  const { res, json } = await devicectl(["list", "devices", "--timeout", "30"]);
  if (!succeeded(json)) {
    if (res.code === 127 || /unable to find utility "devicectl"/.test(res.stderr)) {
      return { error: "devicectl was not found. It ships with Xcode 15 and later." };
    }
    return { error: devicectlError(json, res.stderr + res.stdout) };
  }
  const devices = parseDeviceList(json);
  await Promise.all(
    devices
      .filter((d) => d.available)
      .map(async (d) => {
        const lock = await devicectl(["device", "info", "lockState", "--device", d.udid, "--timeout", "20"]);
        d.locked = succeeded(lock.json) ? parseLockState(lock.json) : null;
      }),
  );
  return { devices };
}

/** `devicectl device install app`. Replaces an earlier install of the same bundle id. */
export async function installOnDevice(appPath: string, udid: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const { res, json } = await devicectl(["device", "install", "app", "--device", udid, appPath]);
  if (succeeded(json)) return { ok: true };
  return { ok: false, error: devicectlError(json, res.stderr + res.stdout) };
}

/** `devicectl device info apps --bundle-id`: the installed app, or null when it isn't there. */
export async function appOnDevice(udid: string, bundleId: string): Promise<{ app: DeviceApp | null } | { error: string }> {
  const { res, json } = await devicectl(["device", "info", "apps", "--device", udid, "--bundle-id", bundleId, "--timeout", "30"]);
  if (!succeeded(json)) return { error: devicectlError(json, res.stderr + res.stdout) };
  return { app: parseInstalledApp(json, bundleId) };
}

/** --verify for an iOS install: ask the device whether the app is really on it. */
export async function verifyOnDevice(device: IosDevice, bundleId: string): Promise<boolean> {
  info(`Checking the app is on "${device.name}" …`);
  const r = await appOnDevice(device.udid, bundleId);
  if ("error" in r) {
    fail(`Could not read the apps on "${device.name}": ${r.error}`);
    return false;
  }
  if (!r.app) {
    fail(`${bundleId} is not installed on "${device.name}".`);
    return false;
  }
  const version = r.app.version ? ` ${r.app.version}${r.app.build ? ` (${r.app.build})` : ""}` : "";
  ok(`${r.app.name}${version} is installed on "${device.name}" (${bundleId}).`);
  return true;
}
