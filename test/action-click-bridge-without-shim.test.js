import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { wireActionClickBridge, convertServiceWorkerToBackgroundPage, SHIM_FILENAME } from "../dist/runtime/shim.js";

// The bridge popup calls __viaductFireClick on the background page, and only the shim
// defined it. An MV2 background.scripts list deliberately loads no shim, so its toolbar
// button opened the bridge popup and nothing happened.

/** Load the staged background scripts the way Safari does, then click through the bridge. */
async function click(dir, scripts) {
  const native = [];
  const makeEvent = () => ({ addListener: (f) => native.push(f), removeListener: (f) => native.splice(native.indexOf(f), 1) });
  const api = {
    browserAction: { onClicked: makeEvent() },
    action: { onClicked: makeEvent() },
    tabs: { query: async (q) => (q.lastFocusedWindow ? [] : [{ id: 7, url: "https://x.test/" }]) },
  };
  const ctx = vm.createContext({ chrome: api, browser: api, clicks: [], setTimeout });
  ctx.self = ctx;
  for (const f of scripts) vm.runInContext(readFileSync(join(dir, f), "utf-8"), ctx);
  ctx.__viaductFireClick("a");
  ctx.__viaductFireClick("a"); // the popup asks again until it is answered
  await new Promise((r) => setTimeout(r, 10));
  return { clicks: [...ctx.clicks], native: native.length };
}
const stage = (files) => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-noshimclick-"));
  for (const [n, b] of Object.entries(files)) writeFileSync(join(dir, n), b);
  return dir;
};

test("an MV2 background.scripts button runs its own listeners, once per click", async () => {
  const dir = stage({
    [SHIM_FILENAME]: "",
    "bg.js": "const gone=()=>clicks.push('gone');chrome.browserAction.onClicked.addListener(gone);chrome.browserAction.onClicked.removeListener(gone);" +
      "browser.browserAction.onClicked.addListener(t=>clicks.push(t.id));",
  });
  const manifest = { manifest_version: 2, browser_action: {}, background: { scripts: ["bg.js"] } };
  try {
    assert.equal(wireActionClickBridge(dir, manifest), true);
    assert.equal(manifest.background.scripts.at(-1), "bg.js");
    // The listener still reaches the real event too.
    assert.deepEqual(await click(dir, manifest.background.scripts), { clicks: [7], native: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("so does a service worker converted without the shim", async () => {
  const dir = stage({ "sw.js": "chrome.action.onClicked.addListener(t=>clicks.push(t.id));" });
  const manifest = { manifest_version: 3, name: "T", action: {}, background: { service_worker: "sw.js" } };
  try {
    assert.equal(wireActionClickBridge(dir, manifest), true);
    convertServiceWorkerToBackgroundPage(dir, manifest);
    const srcs = [...readFileSync(join(dir, "background.html"), "utf-8").matchAll(/src="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual((await click(dir, srcs.filter((s) => s !== "viaduct-sw-lifecycle.js"))).clicks, [7]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a worker with the shim gets nothing extra", () => {
  const dir = stage({ [SHIM_FILENAME]: "", "sw.js": "chrome.action.onClicked.addListener(()=>{});" });
  const manifest = { manifest_version: 3, name: "T", action: {}, background: { service_worker: "sw.js" } };
  try {
    wireActionClickBridge(dir, manifest);
    convertServiceWorkerToBackgroundPage(dir, manifest);
    assert.doesNotMatch(readFileSync(join(dir, "background.html"), "utf-8"), /action-background/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
