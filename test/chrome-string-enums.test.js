import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Chrome hangs its string enums on the namespace (chrome.idle.IdleState.ACTIVE). Safari's
// namespaces, and the emulated ones, lacked them, so reading a member threw a TypeError.

function boot(chrome) {
  const sandbox = { console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, chrome: { runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p }, ...chrome } };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

test("enums carry Chrome's keys and values", () => {
  const c = boot({ tabs: {}, storage: {}, scripting: {} });
  assert.equal(c.idle.IdleState.ACTIVE, "active");
  assert.equal(c.notifications.TemplateType.PROGRESS, "progress");
  assert.equal(c.notifications.PermissionLevel.DENIED, "denied");
  assert.equal(c.power.Level.DISPLAY, "display");
  assert.equal(c.tts.EventType.CANCELLED, "cancelled");
  assert.equal(c.downloads.State.IN_PROGRESS, "in_progress");
  assert.equal(c.downloads.DangerType.ALLOWLISTED_BY_POLICY, "allowlistedByPolicy");
  assert.equal(c.downloads.DangerType.FORCE_SAVE_TO_GDRIVE, "forceSaveToGdrive");
  assert.equal(c.storage.AccessLevel.TRUSTED_AND_UNTRUSTED_CONTEXTS, "TRUSTED_AND_UNTRUSTED_CONTEXTS");
  assert.equal(c.scripting.StyleOrigin.USER, "USER");
  assert.equal(c.tabs.TabStatus.COMPLETE, "complete");
  assert.equal(c.tabs.ZoomSettingsScope.PER_ORIGIN, "per-origin");
  assert.equal(c.windows.WindowState.LOCKED_FULLSCREEN, "locked-fullscreen");
  assert.equal(c.extension.ViewType.POPUP, "popup");
  assert.equal(c.privacy.IPHandlingPolicy.DISABLE_NON_PROXIED_UDP, "disable_non_proxied_udp");
});

test("a native enum is kept, and an absent namespace stays absent", () => {
  const TabStatus = { LOADING: "native" };
  assert.equal(boot({ tabs: { TabStatus } }).tabs.TabStatus, TabStatus);
  assert.equal(boot({}).tabs, undefined);
});
