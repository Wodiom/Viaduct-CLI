import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freeTeamFromPrefs } from "../dist/build/icloud-sync.js";

// iCloud entitlements only work in a team-signed app with a provisioning profile, so
// --icloud-sync refuses every combination that can't produce one (exit 2, before
// anything is converted) instead of building an app that can't sync. Free personal
// teams can't use iCloud either; Xcode records which teams are free.

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function run(args, config) {
  const cwd = mkdtempSync(join(tmpdir(), "icloud-flags-"));
  try {
    if (config) writeFileSync(join(cwd, "viaduct.config.json"), JSON.stringify(config));
    const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf-8", env: { ...process.env, NO_COLOR: "1" } });
    return { status: r.status, stderr: r.stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const CASES = [
  ["no team (ad-hoc build)", ["x.zip", "--icloud-sync"], /--icloud-sync needs a team-signed build; an ad-hoc one can't carry the iCloud entitlement\. Add --team <TEAMID> or --team auto\./],
  ["--temp-load", ["x.zip", "--icloud-sync", "--temp-load"], /--icloud-sync needs an Xcode build signed with the iCloud entitlement; --temp-load has none\./],
  ["--unsigned", ["x.zip", "--icloud-sync", "--platforms", "ios", "--ipa", "a.ipa", "--unsigned"], /--icloud-sync needs a team-signed app; an unsigned one can't carry the iCloud entitlement\. Remove --unsigned\./],
  ["--no-shim", ["x.zip", "--icloud-sync", "--team", "auto", "--no-shim"], /--icloud-sync routes storage\.sync through the shim; remove --no-shim\./],
  ["set in the config file", ["x.zip"], /--icloud-sync needs a team-signed build/, { "icloud-sync": true }],
];

for (const [name, args, message, config] of CASES) {
  test(`usage error: --icloud-sync with ${name}`, () => {
    const { status, stderr } = run(args, config);
    assert.equal(status, 2, stderr);
    assert.match(stderr, message);
  });
}

test("--icloud-sync is in --help", () => {
  const r = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf-8" });
  assert.match(r.stdout, /--icloud-sync\s+Sync chrome\.storage\.sync across/);
});

test("a free personal team is recognized from Xcode's team list", () => {
  const prefs = `{
    "6061E96A-E2F5-448D-9283-913297E521FD" =     (
                {
            isFreeProvisioningTeam = 1;
            teamID = AAAAAAAAAA;
            teamName = "Someone (Personal Team)";
            teamType = Individual;
        },
                {
            isFreeProvisioningTeam = 0;
            teamID = BBBBBBBBBB;
            teamName = "Someone";
            teamType = Individual;
        }
    );
}`;
  assert.equal(freeTeamFromPrefs(prefs, "AAAAAAAAAA"), true);
  assert.equal(freeTeamFromPrefs(prefs, "BBBBBBBBBB"), false);
  assert.equal(freeTeamFromPrefs(prefs, "CCCCCCCCCC"), null);
});
