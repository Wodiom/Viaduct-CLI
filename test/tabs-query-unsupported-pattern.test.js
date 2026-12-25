import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Safari refuses a whole tabs.query when one url pattern uses a scheme it doesn't
// support, and the shim answers a refused query with []. So ["https://*/*", "ftp://*/*"]
// found no tab at all. In Chrome the other patterns still match.

const unref = (fn) => (...args) => { const h = fn(...args); h?.unref?.(); return h; };
const TABS = [
  { id: 1, windowId: 1, active: false, url: "https://a.com/" },
  { id: 2, windowId: 1, active: true, url: "http://b.com/" },
  { id: 3, windowId: 1, active: false, url: "https://c.com/" },
];

function boot({ refuse }) {
  const queries = [];
  const event = () => ({ addListener() {}, removeListener() {}, hasListener: () => false });
  const sandbox = {
    console, setTimeout: unref(setTimeout), clearTimeout, setInterval: unref(setInterval), clearInterval, URL,
    location: { href: "safari-web-extension://T/background.html", protocol: "safari-web-extension:", pathname: "/background.html", origin: "safari-web-extension://t" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: { id: "x", getURL: (p) => "safari-web-extension://T/" + p, onMessage: event(), onConnect: event(), sendMessage() {} },
      tabs: {
        query(q, cb) {
          const urls = q.url == null ? null : [].concat(q.url);
          queries.push(urls);
          const bad = urls && urls.find((u) => !/^(\*|https?):/.test(u));
          if (bad) {
            const e = new Error(`Invalid call to tabs.query(). '${bad}' is an invalid match pattern.`);
            if (refuse === "throw") throw e;
            return Promise.reject(e);
          }
          const r = TABS.filter((t) => (q.active == null || t.active === q.active)
            && (!urls || urls.some((u) => new RegExp("^" + u.replace(/[.]/g, "\\.").replace(/\*/g, ".*") + "$").test(t.url)))).map((t) => ({ ...t }));
          if (cb) { cb(r); return undefined; }
          return Promise.resolve(r);
        },
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { tabs: sandbox.chrome.tabs, queries };
}
const ids = (tabs) => Array.from(tabs, (t) => t.id);

for (const refuse of ["throw", "reject"]) {
  test(`the supported patterns still find their tabs (Safari's refusal: ${refuse})`, async () => {
    const { tabs, queries } = boot({ refuse });
    const url = ["https://*/*", "ftp://*/*", "chrome://*/*", "http://b.com/*"];
    assert.deepEqual(ids(await tabs.query({ url })), [1, 2, 3]);
    assert.deepEqual(ids(await new Promise((r) => tabs.query({ url, active: true }, r))), [2], "callback form, other filters kept");
    queries.length = 0;
    await tabs.query({ url });
    assert.equal(queries.length, 1, "a pattern found unsupported is not tried again");
  });
}

test("nothing but unsupported patterns finds nothing", async () => {
  const { tabs } = boot({ refuse: "throw" });
  assert.deepEqual(ids(await tabs.query({ url: ["ftp://*/*", "chrome://*/*"] })), []);
  assert.deepEqual(ids(await tabs.query({ url: "ftp://*/*" })), []);
  assert.deepEqual(ids(await tabs.query({ url: ["https://*/*"] })), [1, 3]);
});
