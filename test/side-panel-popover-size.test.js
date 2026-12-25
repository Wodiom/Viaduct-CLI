import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// A side panel's `height: 100%` layout collapses to a sliver in a popover, which takes
// its size from the page. The conversion only sizes the page wired as the toolbar
// popover, so a panel shown next to a popup came up tiny. It must get a size there, and
// must not get one when the same page is open in a tab.

const BASE = "safari-web-extension://TEST/";
const unref = (fn) => (...a) => { const t = fn(...a); t?.unref?.(); return t; };

async function sheetsOn(page, { popover, marker = null }) {
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const document = { adoptedStyleSheets: [], getElementById: () => marker, addEventListener() {}, removeEventListener() {} };
  const sandbox = {
    console, URL, URLSearchParams, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval,
    navigator: { userAgent: "test" }, document, addEventListener() {}, removeEventListener() {},
    CSSStyleSheet: class { replaceSync(css) { this.css = css; } },
    location: { href: BASE + page, protocol: "safari-web-extension:", pathname: "/" + page.split("?")[0], search: "" },
    chrome: {
      runtime: {
        id: "x", getURL: (p) => BASE + p, onMessage: event(), onConnect: event(), sendMessage: () => Promise.resolve(),
        getManifest: () => ({ side_panel: { default_path: "panel.html" }, action: { default_popup: "popup.html" } }),
      },
      extension: { getViews: () => (popover ? [vm.runInContext("window", sandbox)] : []) },
      tabs: { query: () => Promise.resolve([]), onRemoved: event(), onUpdated: event() },
    },
  };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  await new Promise((r) => setTimeout(r, 20));
  return document.adoptedStyleSheets.map((s) => s.css);
}

test("a panel shown in the popover gets a docked panel's size", async () => {
  const [css] = await sheetsOn("panel.html?tabId=3", { popover: true });
  assert.match(css, /height:600px!important/);
});

test("the same page in a tab, the popup, and a page the conversion sized are left alone", async () => {
  assert.deepEqual(await sheetsOn("panel.html", { popover: false }), []);
  assert.deepEqual(await sheetsOn("popup.html", { popover: true }), []);
  assert.deepEqual(await sheetsOn("panel.html", { popover: true, marker: {} }), []);
});
