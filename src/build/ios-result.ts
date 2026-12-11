import { writeFileSync } from "node:fs";
import type { IosDevice } from "./ios-device.js";
import type { Provision } from "./provision.js";
import { SIGNING_FAILURE } from "./packager.js";

/**
 * Why an iOS install failed, in the terms Viaduct for macOS acts on: `locked` and
 * `unreachable` it retries quietly once the device is back; every other kind needs
 * the user and gets a notification.
 */
export type IosErrorKind = "locked" | "unreachable" | "developerModeOff" | "appLimit" | "signing" | "build" | "other";

/** Where the run stopped: picking the device, xcodebuild, devicectl install, or --verify. */
export type IosStage = "device" | "build" | "install" | "verify";

/** The free team's caps: 3 apps on a device, 10 new App IDs a week. */
const APP_LIMIT = /maximum number of (?:installed )?apps for free development profiles|maximum App ID limit|0xe8008021/i;
const DEVELOPER_MODE = /Developer Mode/i;
/** devicectl can't mount its disk image on a locked device and says only that. */
const LOCKED = /locked|passcode|developer disk image could not be mounted/i;
const UNREACHABLE = /not (?:connected|reachable|available)|timed out|tunnel|lost connection|unable to connect/i;
/** Xcode once left a profile path dangling after ~/Library/Developer was wiped; the next build signed. */
const PROFILE_MISSING = /Build input file cannot be found: .*\.mobileprovision/;

export function classifyIosError(stage: IosStage, text: string, device?: IosDevice | null): IosErrorKind {
  if (stage === "device") {
    if (!device || !device.paired || !device.available) return "unreachable";
    if (device.locked) return "locked";
    if (device.developerMode === false) return "developerModeOff";
    return "other";
  }
  if (APP_LIMIT.test(text)) return "appLimit";
  if (DEVELOPER_MODE.test(text)) return "developerModeOff";
  if (stage === "build") {
    return SIGNING_FAILURE.test(text) || PROFILE_MISSING.test(text) ? "signing" : "build";
  }
  if (LOCKED.test(text)) return "locked";
  if (UNREACHABLE.test(text)) return "unreachable";
  return "other";
}

export type IosResult =
  | {
      ok: true;
      bundleId: string;
      version: string;
      teamId: string | null;
      account: Provision["account"] | null;
      profileExpires: string | null;
      device: { udid: string; name: string };
    }
  | { ok: false; errorKind: IosErrorKind; error: string; device: { udid: string; name: string } | null };

export type ResultInput =
  | { device: { udid: string; name: string }; bundleId: string; version: string; provision: Provision | null }
  | { device?: { udid: string; name: string }; failure: { kind: IosErrorKind; error: string } };

export function buildResult(input: ResultInput): IosResult {
  const device = input.device ? { udid: input.device.udid, name: input.device.name } : null;
  if ("failure" in input) return { ok: false, errorKind: input.failure.kind, error: input.failure.error, device };
  const p = input.provision;
  return {
    ok: true,
    bundleId: input.bundleId,
    version: input.version,
    teamId: p?.teamId ?? null,
    account: p?.account ?? null,
    profileExpires: p?.expires ?? null,
    device: device!,
  };
}

/** Write the --result file. A write failure is reported but never changes the run's outcome. */
export function writeResult(path: string, result: IosResult): string | null {
  try {
    writeFileSync(path, JSON.stringify(result, null, 2) + "\n");
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}
