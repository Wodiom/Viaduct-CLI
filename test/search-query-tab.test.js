import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// chrome.search.query({tabId}) shows the results in that tab. The emulation ignored tabId
// and navigated the active tab, over whatever the user had open there.

function boot(extra = {}, chrome = {}) {
  const sandbox = { console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, ...extra,
    chrome: { runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p }, ...chrome } };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

function search(update) {
  const calls = [];
  const chrome = boot({}, { tabs: { update: (...a) => { calls.push(a); return update ? update(...a) : Promise.resolve({}); } } });
  return { chrome, calls };
}

test("the results open in the tab the caller names", async () => {
  const { chrome, calls } = search();
  await chrome.search.query({ text: "a b", tabId: 7 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 7);
  assert.match(calls[0][1].url, /q=a%20b$/);
  await chrome.search.query({ text: "c" });
  assert.match(calls[1][0].url, /q=c$/, "without a tabId it is the current tab");
});

test("a tab that is gone fails the call", async () => {
  const { chrome } = search(() => Promise.reject(new Error("tab not found")));
  await assert.rejects(chrome.search.query({ text: "a", tabId: 7 }), /tab not found/);
});
