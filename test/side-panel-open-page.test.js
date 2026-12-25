import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// sidePanel.open() showed whatever page the toolbar popover was wired to. An extension
// with both a popup and a side panel (MetaMask, Grammarly, Bitwarden) got its popup
// again instead of the panel, and a path set through setOptions() was ignored.

const BASE = "safari-web-extension://TEST/";
const unref = (fn) => (...a) => { const t = fn(...a); t?.unref?.(); return t; };

// Safari's toolbar popover: one at a time, showing the popup path as it was when presented.
function safari(popup) {
  const s = { popup, view: null, session: {}, messages: [] };
  s.present = () => {
    if (s.view) return Promise.reject(new Error("Another popup is already open."));
    const view = { location: { href: BASE + s.popup, replace(u) { this.href = u; } }, close() { if (s.view === view) s.view = null; } };
    s.view = view;
    return Promise.resolve();
  };
  s.shown = () => s.view && s.view.location.href.slice(BASE.length);
  return s;
}

function boot(s, manifest) {
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const sandbox = {
    console, URL, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval,
    navigator: { userAgent: "test" },
    location: { href: BASE + "background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    chrome: {
      runtime: { id: "x", getURL: (p) => BASE + p, getManifest: () => manifest, onMessage: event(), onConnect: event(), sendMessage: (m) => { s.messages.push(m); return Promise.resolve(); } },
      action: {
        openPopup: () => s.present(),
        getPopup: () => Promise.resolve(s.popup),
        setPopup: ({ popup }) => { s.popup = popup; return Promise.resolve(); },
      },
      extension: { getViews: () => (s.view ? [s.view] : []) },
      storage: {
        session: {
          get: (k, cb) => { const r = k in s.session ? { [k]: s.session[k] } : {}; if (cb) cb(r); return Promise.resolve(r); },
          set: (o) => { Object.assign(s.session, o); return Promise.resolve(); },
          remove: () => Promise.resolve(),
        },
      },
      tabs: { query: () => Promise.resolve([]), create: () => assert.fail("no tab while there is a popover"), onRemoved: event(), onUpdated: event() },
    },
  };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome;
}

test("the declared panel opens next to a popup, and the popup stays wired", async () => {
  const s = safari("popup.html");
  const chrome = boot(s, { side_panel: { default_path: "panel.html" }, action: { default_popup: "popup.html" } });
  await chrome.sidePanel.open({ windowId: 1 });
  assert.equal(s.shown(), "panel.html");
  assert.equal(s.popup, "popup.html");
  await chrome.sidePanel.open({ windowId: 1 });
  assert.equal(s.shown(), null, "a second open() toggles the panel away");
});

test("the popup asking for the panel turns into it and survives its own close()", async () => {
  const s = safari("popup.html");
  const chrome = boot(s, { side_panel: { default_path: "panel.html" }, action: { default_popup: "popup.html" } });
  await s.present();
  const popup = s.view;
  await chrome.sidePanel.open({ windowId: 1 });
  popup.close();
  assert.equal(s.shown(), "panel.html");
});

test("a path set in one context is the one another context opens", async () => {
  const s = safari("popup.html");
  const manifest = { action: { default_popup: "popup.html" } };
  await boot(s, manifest).sidePanel.setOptions({ path: "panels/main.html?from=bg" });
  const popup = boot(s, manifest);
  assert.equal((await popup.sidePanel.getOptions({})).path, "panels/main.html?from=bg");
  await popup.sidePanel.open({ windowId: 1 });
  assert.equal(s.shown(), "panels/main.html?from=bg");
});

test("a panel wired as the popover toggles: open, close, open", async () => {
  const s = safari("sidepanel.html");
  const chrome = boot(s, { side_panel: { default_path: "sidepanel.html" }, action: { default_popup: "sidepanel.html" } });
  // A query is the panel's own business; it is still the wired page.
  await chrome.sidePanel.setOptions({ path: "sidepanel.html?tabId=4" });
  await chrome.sidePanel.open({ windowId: 1 });
  assert.equal(s.shown(), "sidepanel.html");
  assert.equal(s.messages.length, 0);
  await chrome.sidePanel.open({ windowId: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(s.messages)), [{ __c2sClosePanel: true }]);
  s.view.close();
  await chrome.sidePanel.open({ windowId: 1 });
  assert.equal(s.shown(), "sidepanel.html");
});

test("an extension that never named a panel page keeps its popup", async () => {
  const s = safari("popup.html");
  await boot(s, { action: { default_popup: "popup.html" } }).sidePanel.open({ windowId: 1 });
  assert.equal(s.shown(), "popup.html");
});

test("a click opens the panel once the extension asks for that and clears its popup", async () => {
  const s = safari("popup.html");
  const chrome = boot(s, { side_panel: { default_path: "panel.html" }, action: { default_popup: "popup.html" } });
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  assert.equal(s.popup, "popup.html", "a popup of its own comes first");
  await chrome.action.setPopup({ popup: "" });
  assert.equal(s.popup, "panel.html");
  assert.equal((await chrome.sidePanel.getPanelBehavior()).openPanelOnActionClick, true);
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  assert.equal(s.popup, "", "the click is the extension's again");
});

test("clearing the popup first works too, and a tab's popup is left alone", async () => {
  const s = safari("");
  const chrome = boot(s, { side_panel: { default_path: "panel.html" }, action: {} });
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  assert.equal(s.popup, "panel.html");
  await chrome.sidePanel.setOptions({ path: "other.html" });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.popup, "other.html");
  await chrome.action.setPopup({ popup: "own.html" });
  assert.equal(s.popup, "own.html");
});
