import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// setOptions({tabId, …}) changed the panel of every tab, and `enabled` was ignored. Chrome
// keeps a tab's options over the default ones until the tab closes, opens that tab's page
// in it, and refuses to open a panel that is disabled there.

const BASE = "safari-web-extension://TEST/";
const unref = (fn) => (...a) => { const t = fn(...a); t?.unref?.(); return t; };
const settled = () => new Promise((r) => setTimeout(r, 10));

// Safari's toolbar button as WebKit has it: a popup set for one tab hides the one set for
// all, null takes it away again, and it goes when the tab loads another page.
function safari(popup) {
  const s = { popup, tabPopup: {}, activeTab: 1, view: null, session: {}, removed: [], updated: [] };
  s.popupIn = (tabId) => s.tabPopup[tabId] ?? s.popup;
  s.present = () => {
    if (s.view) return Promise.reject(new Error("Another popup is already open."));
    const view = { location: { href: BASE + s.popupIn(s.activeTab), replace(u) { this.href = u; } }, close() { if (s.view === view) s.view = null; } };
    s.view = view;
    return Promise.resolve();
  };
  s.shown = () => s.view && s.view.location.href.slice(BASE.length);
  s.close = (tabId) => { for (const fn of s.removed) fn(tabId, {}); return settled(); };
  s.navigate = (tabId) => { delete s.tabPopup[tabId]; for (const fn of s.updated) fn(tabId, { url: "https://site.test/" }, {}); return settled(); };
  return s;
}

function boot(s, manifest, page = "background.html", config) {
  const event = (list) => ({ addListener(fn) { list?.push(fn); }, removeListener() {}, hasListener: () => false });
  const sandbox = {
    console, URL, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval,
    navigator: { userAgent: "test" },
    location: { href: BASE + page, protocol: "safari-web-extension:", pathname: "/" + page },
    chrome: {
      runtime: { id: "x", getURL: (p) => BASE + p, getManifest: () => manifest, onMessage: event(), onConnect: event(), sendMessage: () => Promise.resolve() },
      action: {
        openPopup: () => s.present(),
        getPopup: ({ tabId }) => { const p = tabId == null ? s.popup : s.popupIn(tabId); return Promise.resolve(p && BASE + p); },
        setPopup: ({ popup, tabId }) => {
          const p = popup?.replace(BASE, "") ?? null;
          if (tabId == null) s.popup = p; else if (p === null) delete s.tabPopup[tabId]; else s.tabPopup[tabId] = p;
          return Promise.resolve();
        },
      },
      extension: { getViews: () => (s.view ? [s.view] : []) },
      storage: {
        session: {
          get: (k, cb) => { const r = k in s.session ? { [k]: structuredClone(s.session[k]) } : {}; if (cb) cb(r); return Promise.resolve(r); },
          set: (o) => { Object.assign(s.session, JSON.parse(JSON.stringify(o))); return Promise.resolve(); },
          remove: () => Promise.resolve(),
        },
      },
      tabs: { query: () => Promise.resolve([{ id: s.activeTab }]), create: () => assert.fail("no tab while there is a popover"), onRemoved: event(s.removed), onUpdated: event(s.updated) },
    },
  };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(config), sandbox);
  return sandbox.chrome;
}

const own = (o) => JSON.parse(JSON.stringify(o));
const manifest = { side_panel: { default_path: "panel.html" }, action: { default_popup: "popup.html" } };

test("a tab's options stay its own, in every context, until the tab closes", async () => {
  const s = safari("popup.html");
  const bg = boot(s, manifest).sidePanel;
  await bg.setOptions({ tabId: 1, path: "one.html" });
  await bg.setOptions({ tabId: 2, enabled: false });
  const popup = boot(s, manifest, "popup.html").sidePanel;
  assert.deepEqual(own(await popup.getOptions({ tabId: 1 })), { tabId: 1, enabled: true, path: "one.html" });
  assert.deepEqual(own(await popup.getOptions({ tabId: 2 })), { tabId: 2, enabled: false });
  assert.deepEqual(own(await popup.getOptions({ tabId: 3 })), { enabled: true, path: "panel.html" });
  await popup.setOptions({ path: "other.html" });
  assert.equal((await bg.getOptions({})).path, "other.html");
  assert.equal((await bg.getOptions({ tabId: 1 })).path, "one.html");
  await bg.setOptions({ tabId: 1, enabled: false });
  assert.deepEqual(own(await bg.getOptions({ tabId: 1 })), { tabId: 1, enabled: false, path: "one.html" }, "what isn't given is kept");
  await s.close(1);
  assert.equal((await bg.getOptions({ tabId: 1 })).path, "other.html");
});

test("open() shows the tab's page there and the default one elsewhere", async () => {
  const s = safari("popup.html");
  const { sidePanel } = boot(s, manifest);
  sidePanel.setOptions({ tabId: 1, path: "one.html", enabled: true });
  await sidePanel.open({ tabId: 1 });
  assert.equal(s.shown(), "one.html", "without waiting for setOptions()");
  s.view.close();
  s.activeTab = 2;
  await sidePanel.open({ tabId: 2 });
  assert.equal(s.shown(), "panel.html");
  assert.equal(s.popupIn(1) + s.popupIn(2), "popup.htmlpopup.html", "the popup stays wired");
});

test("a popup the extension set for the tab makes way and comes back", async () => {
  const s = safari("popup.html");
  const chrome = boot(s, manifest);
  await chrome.action.setPopup({ tabId: 1, popup: "login.html" });
  for (const where of [{ tabId: 1 }, { windowId: 1 }]) {
    await chrome.sidePanel.open(where);
    assert.equal(s.shown(), "panel.html");
    s.view.close();
  }
  assert.equal(s.popupIn(1), "login.html");
  assert.equal(s.popupIn(2), "popup.html");
});

test("tabs that share a page each get their own query, unless the panel must open bare", async () => {
  const shared = { side_panel: { default_path: "panel.html" }, action: { default_popup: "panel.html" } };
  for (const [config, shown] of [[undefined, "panel.html?view=a"], [{ panelQuery: "mode=window" }, "panel.html"]]) {
    const s = safari("panel.html");
    const { sidePanel } = boot(s, shared, "background.html", config);
    await sidePanel.setOptions({ tabId: 1, path: "panel.html?view=a" });
    await sidePanel.open({ tabId: 1 });
    assert.equal(s.shown(), shown);
  }
});

test("a disabled panel doesn't open, and the error says where", async () => {
  const s = safari("popup.html");
  const { sidePanel } = boot(s, manifest);
  await sidePanel.setOptions({ tabId: 1, enabled: false });
  await assert.rejects(sidePanel.open({ tabId: 1 }), /No active side panel for tabId: 1/);
  assert.equal(s.shown(), null);
  await sidePanel.setOptions({ enabled: false });
  await assert.rejects(sidePanel.open({ windowId: 7 }), /No active side panel for windowId: 7/);
  await sidePanel.setOptions({ tabId: 1, path: "one.html", enabled: true });
  await sidePanel.open({ tabId: 1 });
  assert.equal(s.shown(), "one.html");
});

test("a click opens each tab's panel, and none where it is disabled", async () => {
  // Chrome's site-specific sample: the panel is the button's popup by conversion, and the
  // background enables it on one site only.
  const s = safari("panel.html");
  const chrome = boot(s, { side_panel: { default_path: "panel.html" }, action: { default_popup: "panel.html" } });
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await chrome.sidePanel.setOptions({ tabId: 1, enabled: false });
  await chrome.sidePanel.setOptions({ tabId: 2, path: "two.html" });
  await settled();
  assert.deepEqual([1, 2, 3].map(s.popupIn), ["", "two.html", "panel.html"]);
  s.activeTab = 2;
  for (const time of ["first", "second"]) {
    await chrome.sidePanel.open({ tabId: 2 });
    assert.equal(s.shown(), "two.html", `the ${time} time`);
    s.view.close();
  }
  await s.navigate(1);
  assert.equal(s.popupIn(1), "", "Safari drops the tab's popup on a new page, the panel's options stay");
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  assert.deepEqual([1, 2, 3].map(s.popupIn), ["panel.html", "panel.html", "panel.html"]);
});

test("a popup of the extension's own comes before the panel, on one tab or on all", async () => {
  const s = safari("");
  const chrome = boot(s, { side_panel: { default_path: "panel.html" }, action: {} });
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await chrome.action.setPopup({ tabId: 1, popup: "login.html" });
  await chrome.sidePanel.setOptions({ tabId: 1, path: "one.html" });
  await chrome.sidePanel.setOptions({ tabId: 2, path: "two.html" });
  await settled();
  assert.deepEqual([1, 2, 3].map(s.popupIn), ["login.html", "two.html", "panel.html"]);
  await chrome.action.setPopup({ popup: "own.html" });
  await settled();
  assert.deepEqual([1, 2, 3].map(s.popupIn), ["login.html", "own.html", "own.html"]);
});
