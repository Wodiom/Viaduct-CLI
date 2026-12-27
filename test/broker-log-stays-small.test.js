import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { writeAppBroker } from "../dist/build/packager.js";

// The broker appended a line to ~/viaduct-broker.log on every poll, several a second, and
// nothing ever trimmed it (50 MB on one Mac). It also logged the full URL of each tunneled
// WebSocket, which can hold an account id or a token. Every converted app that uses native
// messaging writes the same file, so the cap has to hold with several of them running.

const CAP = 1_000_000;
const noSwift = spawnSync("xcrun", ["--find", "swiftc"]).status !== 0 && "needs the Swift compiler";

test("the broker's log stays under its cap and holds no URLs", { skip: noSwift }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-broker-log-"));
  try {
    const home = join(dir, "home");
    mkdirSync(home);
    const delegate = join(dir, "AppDelegate.swift");
    writeFileSync(delegate, "// template\n");
    writeAppBroker(join(dir, "App.xcodeproj"), { brokerPort: 51234, brokerToken: "deadbeef" });
    // The generated file as it ships, with the test's entry point instead of the app's.
    writeFileSync(delegate, readFileSync(delegate, "utf-8").replace("@main\n", ""));
    const main = join(dir, "main.swift");
    writeFileSync(main, `import Foundation
let who = CommandLine.arguments[1]
let b = NMBroker.shared
if who == "ws" {
    _ = b.handleOp(["op": "wsopen", "wsId": "1", "url": "ws://user:pass@127.0.0.1:9/chat/ACCOUNT?token=SECRET&clientId=CLIENT"])
} else {
    for i in 0..<12000 { b.blog("line " + who + " " + String(i) + " " + String(repeating: "x", count: 40) + " end") }
}
b.logQueue.sync {}
`);
    const probe = join(dir, "probe");
    execFileSync("xcrun", ["swiftc", "-swift-version", "5", delegate, main, "-o", probe], { stdio: "pipe" });
    const run = (who) => promisify(execFile)(probe, [who], { env: { ...process.env, CFFIXED_USER_HOME: home } });

    await Promise.all(["a", "b", "c", "d"].map(run));
    const files = readdirSync(home).sort();
    assert.deepEqual(files.filter((f) => f !== "viaduct-broker.log"), ["viaduct-broker.log.1"]);
    for (const f of files) {
      assert.ok(statSync(join(home, f)).size < CAP + 2000, `${f} is over the cap`);
      for (const line of readFileSync(join(home, f), "utf-8").trimEnd().split("\n")) {
        if (line) assert.match(line, /^\d+ line [abcd] \d+ x{40} end$/, "no line is cut or mixed with another");
      }
    }
    assert.ok(statSync(join(home, "viaduct-broker.log.1")).size >= CAP, "the latest lines are kept");

    await run("ws");
    const log = readFileSync(join(home, "viaduct-broker.log"), "utf-8");
    assert.match(log, /wsopen ws:\/\/127\.0\.0\.1:9\n/);
    assert.doesNotMatch(log, /ACCOUNT|SECRET|CLIENT|pass/);

    // A log that can't be written is no reason to fail or wait.
    rmSync(home, { recursive: true });
    await run("a");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
