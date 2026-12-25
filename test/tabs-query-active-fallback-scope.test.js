import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// In Safari's action popover, tabs.query({active:true, currentWindow:true}) resolves
// "current window" to the popover and comes back empty, so the shim retries that query
// against the last-focused window and then any window. It retried EVERY empty query
// with active:true, filters and all. "Is the current tab on github?" asked as
// {active, currentWindow, url:"https://github.com/*"} is empty by design when it
// isn't, and the retry answered it with another window's active github tab. In the
// popover itself such a query still needs the last-focused window, or it finds nothing
// even when the tab under the popover matches.

const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };

// Two windows: 1 (current) shows example.com, 2 shows github.com.
const TABS = [
  { id: 1, windowId: 1, active: true, url: "https://example.com/" },
  { id: 2, windowId: 2, active: true, url: "https://github.com/x" },
];

function boot({ popover, page = "/popup.html" }) {
  const safariQuery = (q) => TABS.filter((t) => {
    if (q.currentWindow && (popover || t.windowId !== 1)) return false;
    if (q.lastFocusedWindow && t.windowId !== 1) return false;
    if (q.active != null && t.active !== q.active) return false;
    if (q.url != null && ![].concat(q.url).some((u) => new RegExp("^" + u.replace(/[.]/g, "\\.").replace(/\*/g, ".*") + "$").test(t.url))) return false;
    return true;
  }).map((t) => ({ ...t }));
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: "safari-web-extension://T" + page, protocol: "safari-web-extension:", pathname: page, origin: "safari-web-extension://t" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: { id: "x", getManifest: () => ({ manifest_version: 3, action: { default_popup: "popup.html" } }), getURL: (p) => "safari-web-extension://T/" + p, onMessage: { addListener() {} }, onConnect: { addListener() {} }, sendMessage() {} },
      tabs: { query: (q, cb) => { const r = safariQuery(q || {}); if (cb) { cb(r); return; } return Promise.resolve(r); } },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

const ids = (tabs) => Array.from(tabs, (t) => t.id);

test("an active-tab query with a url filter that matches nothing stays empty", async () => {
  const chrome = boot({ popover: false });
  assert.deepEqual(ids(await chrome.tabs.query({ active: true, currentWindow: true, url: "https://github.com/*" })), []);
  assert.deepEqual(ids(await chrome.tabs.query({ active: true, currentWindow: true, url: "https://example.com/*" })), [1]);
});

test("the popover's plain active-tab query still finds the window's tab", async () => {
  const chrome = boot({ popover: true });
  assert.deepEqual(ids(await chrome.tabs.query({ active: true, currentWindow: true })), [1]);
});

test("the popover's filtered active-tab query is answered from the window it is attached to", async () => {
  const chrome = boot({ popover: true });
  const query = (url) => chrome.tabs.query({ active: true, currentWindow: true, url });
  assert.deepEqual(ids(await query("https://example.com/*")), [1]);
  assert.deepEqual(ids(await query("https://github.com/*")), [], "another window's active tab is not the current one");
  assert.deepEqual(ids(await new Promise((r) => chrome.tabs.query({ active: true, currentWindow: true, url: ["https://example.com/*"] }, r))), [1]);
});

test("outside the popover a filtered query that comes back empty stays empty", async () => {
  const chrome = boot({ popover: true, page: "/options.html" });
  assert.deepEqual(ids(await chrome.tabs.query({ active: true, currentWindow: true, url: "https://example.com/*" })), []);
});
