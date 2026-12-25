import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { wireActionHotkey, wireActionClickBridge } from "../dist/runtime/shim.js";

// The hotkey replays one message and skips the click bridge, which would run the real
// handler. It took the first literal sendMessage in the handler, so a handler that first
// injects its panel lost the injection, and `if (on) START else STOP` always sent START.

/** The message the hotkey replays, or "bridge" when the real handler runs instead. */
function click(handler, extra = "") {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-hk-whole-"));
  try {
    writeFileSync(join(dir, "bg.js"), `${extra}chrome.action.onClicked.addListener(${handler});`);
    writeFileSync(join(dir, "cs.js"), "");
    const manifest = {
      manifest_version: 3, action: {}, background: { service_worker: "bg.js" },
      content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }],
    };
    if (!wireActionHotkey(dir, manifest)) return wireActionClickBridge(dir, manifest) ? "bridge" : "dead";
    return JSON.parse(/list\[i\]\((\{.*?\}), sender/.exec(readFileSync(join(dir, "__viaduct-hotkey.js"), "utf-8"))[1]).type;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const SEND = "chrome.tabs.sendMessage(t.id,{type:'GO'})";

test("a handler that only sends the message uses the hotkey", () => {
  for (const h of [
    `t=>${SEND}`,
    `(t)=>{ ${SEND}; }`,
    `async function onClick(t){ await ${SEND} }`,
    `async (t) => { if (!t?.id) return; try { await ${SEND}; } catch (e) { console.error(e); } }`,
    `t => { if (t.id) { ${SEND}.catch(() => {}); } }`,
    `t => { t.id && ${SEND}; }`,
    `({ id }) => { chrome.tabs.sendMessage(id, {type:'GO'}) }`,
    `t => { /* toggle */ chrome.tabs.sendMessage(t.id, {type:'GO'}, () => { void chrome.runtime.lastError; }); }`,
    `t => { ${SEND}.catch(e => console.log("no receiver", e)); }`,
  ]) assert.equal(click(h), "GO", h);
});

test("a handler that does anything else runs for real", () => {
  for (const h of [
    `async t=>{await chrome.scripting.executeScript({target:{tabId:t.id},files:['panel.js']});${SEND}}`,
    `t=>{if(on)${SEND};else chrome.tabs.sendMessage(t.id,{type:'STOP'});on=!on}`,
    `t=>{on=!on;${SEND}}`,
    `t=>{${SEND};count++;save(count)}`,
    `t=>{${SEND}.catch(()=>chrome.scripting.executeScript({target:{tabId:t.id},files:['cs.js']}))}`,
    `t=>{${SEND}.catch(inject)}`,
    `t=>chrome.tabs.sendMessage(t.id,{type:'GO'},onReply)`,
    `t=>{if(!t.url.startsWith('http')){chrome.tabs.create({url:'help.html'});return}${SEND}}`,
  ]) assert.equal(click(h), "bridge", h);
});

test("two different click listeners run for real, one registered twice doesn't have to", () => {
  assert.equal(click(`t=>${SEND}`, "chrome.action.onClicked.addListener(()=>track('click'));"), "bridge");
  assert.equal(click(`t=>${SEND}`, `chrome.browserAction&&chrome.browserAction.onClicked.addListener(t=>${SEND});`), "GO");
});
