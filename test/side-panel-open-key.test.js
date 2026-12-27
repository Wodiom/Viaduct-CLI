import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openPanelKey, shimSource } from "../dist/runtime/shim.js";

// ChatGPT lists the windows its side panel is open in under a storage.session key of its
// own, and the panel page fills it in, since Safari never fires sidePanel.onOpened. It
// did so in every extension with a side panel, which then found a key it never wrote.

const KEY = "codexSidePanelOpenWindowIds";
const BASE = "safari-web-extension://TEST/";
const unref = (fn) => (...a) => { const t = fn(...a); t?.unref?.(); return t; };

async function panelWrites(config) {
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const session = {};
  const area = (data) => ({ get: () => Promise.resolve({ ...data }), set: (o) => { Object.assign(data, o); return Promise.resolve(); }, remove: () => Promise.resolve() });
  const sandbox = {
    console, URL, URLSearchParams, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval,
    navigator: { userAgent: "test" }, addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {} },
    location: { href: BASE + "panel.html", protocol: "safari-web-extension:", pathname: "/panel.html", search: "" },
    chrome: {
      runtime: {
        id: "x", getURL: (p) => BASE + p, onMessage: event(), onConnect: event(), sendMessage: () => Promise.resolve(),
        // With background.scripts the page writes its own session store, not the background's.
        getManifest: () => ({ side_panel: { default_path: "panel.html" }, background: { scripts: ["bg.js"] } }),
      },
      windows: { getCurrent: (o, cb) => cb({ id: 7 }) },
      storage: { local: area({}), session: area(session), onChanged: event() },
      tabs: { query: () => Promise.resolve([]), onRemoved: event(), onUpdated: event() },
    },
  };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(config), sandbox);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(session.__c2sPanelOpenWid, 7, "the shim's own marker is there either way");
  return session[KEY] && Array.from(session[KEY]);
}

test("the panel page fills in the key only for an extension that has one", async () => {
  assert.equal(await panelWrites({}), undefined);
  assert.deepEqual(await panelWrites({ openPanelKey: KEY }), [7]);
});

test("the key is read off the bundle", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-opk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "bg.js"), "chrome.sidePanel.onOpened.addListener(() => {});");
  assert.equal(openPanelKey(dir), "");
  writeFileSync(join(dir, "sw.js"), `const k="${KEY}";chrome.storage.session.get(k);`);
  assert.equal(openPanelKey(dir), KEY);
});
