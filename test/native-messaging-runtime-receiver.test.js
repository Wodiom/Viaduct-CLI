import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rewriteNativeMessagingCalls } from "../dist/input/stage.js";

// Regression: Bitwarden and Grammarly wrap native messaging in their own objects
// with methods named connectNative / sendNativeMessage. Only runtime carries the
// shim's __viaductConnectNative / __viaductSendNativeMessage members, so renaming
// the wrapper's call site (`WD.connectNative(…)`) made it throw
// "WD.__viaductConnectNative is not a function". Only calls on a runtime receiver
// may be rewritten.

function rewrite(src) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-nm-recv-"));
  try {
    writeFileSync(join(dir, "bg.js"), src);
    rewriteNativeMessagingCalls(dir);
    return readFileSync(join(dir, "bg.js"), "utf-8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a bundle's own connectNative wrapper keeps working after the rewrite (Bitwarden shape)", () => {
  const src =
    'class WD{static get isWebExtensionsApi(){return true}' +
    'static connectNative(e){return WD.isWebExtensionsApi?browser.runtime.connectNative(e):chrome.runtime.connectNative(e)}}' +
    'globalThis.port=WD.connectNative("com.8bit.bitwarden");';
  const out = rewrite(src);
  assert.match(out, /static connectNative\(e\)/, "the method definition is untouched");
  assert.match(out, /WD\.connectNative\("com\.8bit\.bitwarden"\)/, "the wrapper's call site is untouched");
  assert.match(out, /browser\.runtime\.__viaductConnectNative\(e\)/);
  assert.match(out, /chrome\.runtime\.__viaductConnectNative\(e\)/);

  const runtime = {
    connectNative() { throw new Error("native slot reached"); },
    __viaductConnectNative(name) { return { name }; },
  };
  const sandbox = { browser: { runtime }, chrome: { runtime } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(out, sandbox);
  assert.equal(sandbox.port.name, "com.8bit.bitwarden");
});

test("a non-runtime receiver is never renamed (Grammarly shape)", () => {
  const src = 'this.connectNative=e=>fZ.createPort(chrome,e);const f=e=>sZ().browserApi.connectNative(e);x.sendNativeMessage("a",{});myruntime.connectNative("b");';
  assert.equal(rewrite(src), src);
});

test("runtime receivers are rewritten in dotted, optional and bracket forms", () => {
  const out = rewrite(
    'e.runtime.connectNative(n);' +
    'S().runtime.sendNativeMessage("com.x",{});' +
    'chrome.runtime?.connectNative("a");' +
    'chrome.runtime.connectNative?.("b");' +
    'browser?.runtime?.sendNativeMessage?.("c");' +
    'chrome["runtime"].connectNative("d");' +
    'e.runtime.connectNative&&1;',
  );
  assert.equal(
    out,
    'e.runtime.__viaductConnectNative(n);' +
    'S().runtime.__viaductSendNativeMessage("com.x",{});' +
    'chrome.runtime?.__viaductConnectNative("a");' +
    'chrome.runtime.__viaductConnectNative?.("b");' +
    'browser?.runtime?.__viaductSendNativeMessage?.("c");' +
    'chrome["runtime"].__viaductConnectNative("d");' +
    'e.runtime.connectNative&&1;',
  );
});
