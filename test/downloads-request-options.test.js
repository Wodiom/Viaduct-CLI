import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// downloads.download takes the request's method, headers and body, and Chrome sends the
// site's cookies with it. The emulation sent a bare GET without cookies and saved
// whatever came back, a login page included, as the finished file.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

function boot(net) {
  const fetched = [], saved = [], tabs = [];
  // Enough of FileReader to turn a Blob into the data: URL the shim reads.
  class FileReader {
    readAsDataURL(b) { b.arrayBuffer().then((buf) => { this.result = "data:;base64," + Buffer.from(buf).toString("base64"); this.onloadend(); }); }
  }
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams, FileReader, atob, btoa,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    fetch: (url, init) => { fetched.push({ url, init }); return net(url, init); },
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
        sendNativeMessage: (_app, m) => { saved.push(atob(m.base64)); return Promise.resolve({ ok: true, path: "/d/" + m.filename }); },
      },
      tabs: { create: (o) => { tabs.push(o.url); return Promise.resolve({}); }, query: () => Promise.resolve([]) },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { downloads: sandbox.chrome.downloads, fetched, saved, tabs };
}

const url = "https://a.com/export";
const ok = () => Promise.resolve(new Response("report"));
const outcome = async (downloads, opts) => {
  const seen = new Promise((r) => downloads.onChanged.addListener(r));
  const id = await downloads.download(opts);
  const delta = await seen;
  assert.equal(delta.id, id);
  return delta;
};

test("method, headers, body and cookies go out with the request", async () => {
  const { downloads, fetched, saved } = boot(ok);
  await downloads.download({ url, method: "POST", headers: [{ name: "Authorization", value: "T" }], body: "q=1" });
  assert.equal(fetched.length, 1);
  const { init } = fetched[0];
  assert.equal(init.method, "POST");
  assert.equal(new Headers(init.headers).get("authorization"), "T");
  assert.equal(init.body, "q=1");
  assert.equal(init.credentials, "include");
  assert.deepEqual(saved, ["report"]);
});

test("a server that refuses cookies still gets a plain GET", async () => {
  const { downloads, fetched, saved } = boot((_u, init) => (init.credentials ? Promise.reject(new TypeError("Load failed")) : ok()));
  await downloads.download({ url });
  assert.equal(fetched.length, 2);
  assert.deepEqual(saved, ["report"]);
});

test("a POST that fails is interrupted, not repeated and not replaced by a GET", async () => {
  for (const net of [() => Promise.reject(new TypeError("Load failed")), () => Promise.resolve(new Response("no", { status: 500 }))]) {
    const { downloads, fetched, saved, tabs } = boot(net);
    const delta = await outcome(downloads, { url, method: "POST", body: "q" });
    assert.equal(delta.state.current, "interrupted");
    assert.equal(delta.error.current, "NETWORK_FAILED");
    assert.deepEqual([fetched.length, saved, tabs], [1, [], []]);
  }
});

test("a GET whose bytes can't be read is still handed to the browser", async () => {
  const { downloads, tabs } = boot(() => Promise.reject(new TypeError("Load failed")));
  assert.equal((await outcome(downloads, { url })).state.current, "complete");
  assert.deepEqual(tabs, [url]);
});
