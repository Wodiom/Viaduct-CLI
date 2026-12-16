import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { wireActionHotkey, wireActionClickBridge } from "../dist/runtime/shim.js";

// The hotkey script replays the message action.onClicked sends, copied out of the
// background source. A message that reads the handler's own scope (`{type:o.TOGGLE}`,
// `{tabId:e.id}`, the norm in minified code) was pasted in verbatim; in the hotkey
// script those names don't exist, the ReferenceError was swallowed, and the key did
// nothing. Because a hotkey was reported, the click bridge was skipped as well, so the
// action could not be triggered at all.
function stage(bg) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-hk-lit-"));
  writeFileSync(join(dir, "bg.js"), bg);
  writeFileSync(join(dir, "cs.js"), "");
  return dir;
}
const manifestFor = () => ({
  manifest_version: 3,
  action: {},
  background: { service_worker: "bg.js" },
  content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
});

/** Run the generated hotkey script, press the key, return what the listener received. */
function press(js) {
  const received = [];
  let onKey;
  const sandbox = {
    location: { href: "https://example.com/" },
    chrome: { runtime: { id: "x" } },
    addEventListener: (type, fn) => { if (type === "keydown") onKey = fn; },
    __viaductMsgListeners: [(msg) => received.push(JSON.parse(JSON.stringify(msg)))],
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox);
  onKey({ ctrlKey: true, shiftKey: true, metaKey: false, altKey: false, key: "Y", preventDefault() {} });
  return received;
}

test("a message that reads the handler's variables leaves the action to the click bridge", () => {
  const dir = stage('const o={TOGGLE:"toggle-sidebar"};chrome.action.onClicked.addListener(e=>{chrome.tabs.sendMessage(e.id,{type:o.TOGGLE,tabId:e.id})});');
  const manifest = manifestFor();
  try {
    assert.equal(wireActionHotkey(dir, manifest), null);
    assert.equal(existsSync(join(dir, "__viaduct-hotkey.js")), false);
    assert.equal(wireActionClickBridge(dir, manifest), true, "the toolbar button must still work");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fully literal message, minified booleans and nesting included, is replayed intact", () => {
  const dir = stage(
    'chrome.action.onClicked.addListener(function(e){chrome.tabs.sendMessage(e.id,{type:"toggle",open:!0,closed:!1,"n":-2,opts:{list:[1,"a\\u0062",null]}},function(){})});',
  );
  try {
    assert.ok(wireActionHotkey(dir, manifestFor()));
    const got = press(readFileSync(join(dir, "__viaduct-hotkey.js"), "utf-8"));
    assert.deepEqual(got, [{ type: "toggle", open: true, closed: false, n: -2, opts: { list: [1, "ab", null] } }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a template literal with a substitution is not a literal", () => {
  const dir = stage("chrome.action.onClicked.addListener(t=>chrome.tabs.sendMessage(t.id,{type:`toggle-${t.id}`}));");
  try {
    assert.equal(wireActionHotkey(dir, manifestFor()), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
