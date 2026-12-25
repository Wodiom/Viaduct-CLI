import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Every context shares one group registry, but its events fired only in the context that
// made the change: a group created in the popup raised no tabGroups.onCreated in the
// background. Chrome raises them in every context that listens.

// The shim arms keepalive intervals once storage.local exists; unref them so the
// runner exits when the assertions are done.
const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

// One storage.local shared by every context, with onChanged fan-out, like Safari's.
// Each context gets its own namespace OBJECTS (Safari does too): the shim installs
// per-context wrappers on them, and a shared object would wrap another's wrapper.
function makeStorage() {
  const store = {};
  const sess = {};
  const listeners = [];
  return () => ({
    local: {
      // Callbacks fire asynchronously, as Safari's do.
      get: (k, cb) => { const r = store[k] === undefined ? {} : { [k]: store[k] }; if (cb) queueMicrotask(() => cb(r)); return Promise.resolve(r); },
      set: (o, cb) => {
        const changes = {};
        for (const [k, v] of Object.entries(o)) { changes[k] = { oldValue: store[k], newValue: JSON.parse(JSON.stringify(v)) }; store[k] = changes[k].newValue; }
        for (const l of listeners) l(changes, "local");
        if (cb) cb();
        return Promise.resolve();
      },
    },
    session: {
      get: (k) => Promise.resolve(k == null ? { ...sess } : (sess[k] === undefined ? {} : { [k]: sess[k] })),
      set: (o) => { Object.assign(sess, o); return Promise.resolve(); },
      remove: (k) => { for (const x of [].concat(k)) delete sess[x]; return Promise.resolve(); },
      clear: () => { for (const x of Object.keys(sess)) delete sess[x]; return Promise.resolve(); },
    },
    onChanged: { addListener(l) { listeners.push(l); } },
  });
}

function boot(storageFor, pathname = "/background.html") {
  const tabs = [
    { id: 1, windowId: 5, url: "https://a.example/", active: true },
    { id: 2, windowId: 5, url: "safari-web-extension://TEST/sidepanel.html", active: false },
    { id: 3, windowId: 5, url: "https://b.example/", active: false },
  ];
  const sandbox = {
    console,
    setTimeout: unrefd(setTimeout), clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    location: { href: "safari-web-extension://TEST" + pathname, protocol: "safari-web-extension:", pathname },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
      },
      storage: storageFor(),
      tabs: {
        query(q, cb) {
          // Safari: unknown filter keys are ignored.
          const r = tabs.filter((t) => (q.windowId == null || t.windowId === q.windowId)).map((t) => ({ ...t }));
          if (cb) cb(r);
          return Promise.resolve(r);
        },
        get(id) { return Promise.resolve({ ...tabs.find((t) => t.id === id) }); },
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox;
}

const settle = () => new Promise((r) => setTimeout(r, 10));
const record = (chrome, log) => {
  for (const name of ["onCreated", "onUpdated", "onRemoved"]) chrome.tabGroups[name].addListener((g) => log.push([name, g.id, g.title]));
};

test("another context's group changes raise the events here, and once each where they are made", async () => {
  const storage = makeStorage();
  const popup = boot(storage, "/popup.html").chrome;
  const bg = boot(storage).chrome;
  await Promise.all([popup.tabGroups.query({}), bg.tabGroups.query({})]);
  const there = [], here = [];
  record(bg, there);
  record(popup, here);

  const id = await popup.tabs.group({ tabIds: [1] });
  await popup.tabGroups.update(id, { title: "Work" });
  await popup.tabs.ungroup(1);
  await settle();
  const expected = [["onCreated", id, ""], ["onUpdated", id, "Work"], ["onRemoved", id, "Work"]];
  assert.deepEqual(there, expected);
  assert.deepEqual(here, expected);
});

test("groups that already exist raise nothing in a context that starts later", async () => {
  const storage = makeStorage();
  await boot(storage).chrome.tabs.group({ tabIds: [1] });
  const late = boot(storage, "/popup.html").chrome;
  const log = [];
  record(late, log);
  assert.equal((await late.tabGroups.query({})).length, 1);
  await settle();
  assert.deepEqual(log, []);
});
