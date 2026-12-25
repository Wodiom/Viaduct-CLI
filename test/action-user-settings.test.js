import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// chrome.action.getUserSettings() (Chrome 91) tells whether the user pinned the toolbar
// button. Safari doesn't have it, and Sider's startup awaited it and threw.

function boot(action) {
  const sandbox = { console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, chrome: { runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p }, ...(action && { action }) } };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

test("getUserSettings reports the button on the toolbar, in both forms", async () => {
  const { action } = boot({ setTitle() {} });
  assert.equal((await action.getUserSettings()).isOnToolbar, true);
  let got;
  action.getUserSettings((s) => { got = s; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(got.isOnToolbar, true);
  action.onUserSettingsChanged.addListener(() => {});
});

test("a native getUserSettings is kept, and no action namespace is invented", () => {
  const getUserSettings = () => "native";
  assert.equal(boot({ getUserSettings }).action.getUserSettings(), "native");
  assert.equal(boot(null).action?.getUserSettings, undefined);
});
