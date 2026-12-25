import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// A chrome.debugger.sendCommand the emulation can't carry out called its callback with no
// result and no runtime.lastError, so the caller read the failure as an empty answer.

test("an unsupported command sets lastError for its callback", async () => {
  const chrome = {
    runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p, onMessage: { addListener() {}, removeListener() {} }, sendMessage() {} },
    tabs: { onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
  };
  const sandbox = { chrome, console, setTimeout, clearTimeout };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  const send = (method) => new Promise((resolve) => chrome.debugger.sendCommand({ tabId: 1 }, method, {}, (result) => resolve({ result, error: chrome.runtime.lastError?.message })));

  assert.match((await send("Network.getResponseBody")).error, /unsupported in Safari/);
  const ok = await send("Page.enable");
  assert.equal(ok.error, undefined);
  assert.ok(ok.result);
});
