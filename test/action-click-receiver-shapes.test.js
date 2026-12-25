import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { transformManifest } from "../dist/manifest/manifest.js";
import { wireActionHotkey, wireActionClickBridge } from "../dist/runtime/shim.js";

// The toolbar click was recognised only as `<identifier>.onClicked.addListener(` with a
// literal `chrome.action` in the same file. The cross-version idiom WXT documents,
// `(browser.action ?? browser.browserAction).onClicked`, is neither, so the button got no
// hotkey and no click bridge, and a root popup.html was guessed onto it.

/** Convert the action the way the pipeline does; reports which way the button works. */
function button(files, background = { service_worker: "bg.js" }) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-recv-"));
  try {
    for (const [name, body] of Object.entries({ "cs.js": "", "popup.html": "<!doctype html>", ...files })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    const mv = background.service_worker ? 3 : 2;
    const manifest = transformManifest({
      manifest_version: mv, name: "T", version: "1", background,
      [mv === 3 ? "action" : "browser_action"]: { default_title: "x" },
      content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
    }, [], dir, { keepModuleBackground: false });
    if (wireActionHotkey(dir, manifest)) return "hotkey";
    if (wireActionClickBridge(dir, manifest)) return "bridge";
    return (manifest.action ?? manifest.browser_action)?.default_popup ?? "inert";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SEND = "t=>chrome.tabs.sendMessage(t.id,{type:'TOGGLE'})";
const OPEN = "()=>chrome.runtime.openOptionsPage()";
const SHAPES = {
  "plain": (h) => `chrome.action.onClicked.addListener(${h});`,
  "parenthesised ||": (h) => `(chrome.action || chrome.browserAction).onClicked.addListener(${h});`,
  "parenthesised ??": (h) => `(browser.action ?? browser.browser_action).onClicked.addListener(${h});`,
  "ternary": (h) => `(chrome.action ? chrome.action : chrome.browserAction).onClicked.addListener(${h});`,
  "computed name": (h) => `const k = chrome.action ? "action" : "browserAction"; chrome[k].onClicked.addListener(${h});`,
  "bracketed name": (h) => `chrome["action"].onClicked.addListener(${h});`,
  "event taken apart": (h) => `const {onClicked}=chrome.action; onClicked.addListener(${h});`,
  "event taken apart and renamed": (h) => `const {action:{onClicked:ev}}=chrome; ev.addListener(${h});`,
  "event in a variable": (h) => `const ev=chrome.action.onClicked; ev.addListener(${h});`,
  "namespace and api in variables": (h) => `const b=globalThis.browser||globalThis.chrome; const a=b.action||b.browserAction; a.onClicked.addListener(${h});`,
  "renamed namespace": (h) => `const {action: a}=chrome; a.onClicked.addListener(${h});`,
  "getter": (h) => `const getAction=()=>chrome.action||chrome.browserAction; getAction().onClicked.addListener(${h});`,
  "optional chaining": (h) => `chrome.action?.onClicked?.addListener(${h});`,
};
for (const [name, shape] of Object.entries(SHAPES)) {
  test(`toolbar click through: ${name}`, () => {
    assert.equal(button({ "bg.js": shape(SEND) }), "hotkey");
    assert.equal(button({ "bg.js": shape(OPEN) }), "bridge");
  });
}

test("a listener added through a helper gets the bridge", () => {
  assert.equal(button({ "bg.js": `listen(chrome.action.onClicked, ${SEND});` }), "bridge");
});

const NOT_THE_BUTTON = {
  "context menu": "chrome.contextMenus.onClicked.addListener(()=>{});",
  "aliased context menu": "const m=chrome.contextMenus; m.onClicked.addListener(()=>{}); chrome.action.setBadgeText({text:'1'});",
  "context menu next to msg.action": "chrome.menus.onClicked.addListener(()=>{}); chrome.runtime.onMessage.addListener(m=>{if(m.action==='x'){}});",
  "parenthesised menus": "(chrome.contextMenus||chrome.menus).onClicked.addListener(()=>{}); chrome.action.setTitle({title:'x'});",
  "notification": "const {onClicked}=chrome.notifications; onClicked.addListener(()=>{}); chrome.action.setTitle({title:'x'});",
  "someone else's event": "bus.onClicked.addListener(()=>{});",
  "a comment": "// chrome.action.onClicked.addListener(toggle)\n",
  "a listener being removed": "chrome.action.onClicked.removeListener(f);",
};
for (const [name, bg] of Object.entries(NOT_THE_BUTTON)) {
  test(`not a toolbar click: ${name}`, () => {
    assert.equal(button({ "bg.js": bg }), "popup.html");
  });
}

test("a listener in a file the background loads counts", () => {
  const click = SHAPES.plain(OPEN);
  assert.equal(button({ "bg.js": 'import "./assets/x.js";', "assets/x.js": click }), "bridge");
  assert.equal(button({ "bg.js": "importScripts('lib/bg.js');", "lib/bg.js": click }), "bridge");
  assert.equal(button({ "bg.html": '<script src="lib/bg.js"></script>', "lib/bg.js": click.replace("action", "browserAction") }, { page: "bg.html" }), "bridge");
});

test("a click that opens the side panel page the background sets keeps that page as the popup", () => {
  // Claude in Chrome: no side_panel in the manifest, a loader worker, the path at runtime,
  // and two functions between the listener and the call.
  const files = {
    "bg.js": 'import "./assets/x.js";',
    "assets/x.js":
      "chrome.action.onClicked.addListener(z);async function K(e){chrome.sidePanel.setOptions({tabId:e,path:`sidepanel.html?tabId=${encodeURIComponent(e)}`,enabled:!0}),chrome.sidePanel.open({tabId:e})}" +
      "function z(e){const t=e.id;t&&K(t)}",
    "sidepanel.html": "<!doctype html>",
  };
  assert.equal(button(files), "sidepanel.html");
});

test("a panel opened for another reason doesn't take over the button", () => {
  // Language Reactor: the button opens its website, a message from the page the panel.
  assert.equal(button({
    "bg.js":
      "chrome.action.onClicked.addListener(function(t){chrome.tabs.create({url:'https://site.test'})});" +
      "chrome.runtime.onMessage.addListener((m,s)=>{chrome.sidePanel.setOptions({tabId:s.tab.id,path:'side_panel.html'});chrome.sidePanel.open({tabId:s.tab.id})});",
    "side_panel.html": "<!doctype html>",
  }), "bridge");
});

test("a worker holding a megabyte of inlined data is read in linear time", () => {
  const blob = `var d="${"A".repeat(1_000_000)}";`;
  const t0 = Date.now();
  assert.equal(button({ "bg.js": `${blob}importScripts("lib.js");${SHAPES.plain(OPEN)}`, "lib.js": "" }), "bridge");
  assert.ok(Date.now() - t0 < 10_000);
});
