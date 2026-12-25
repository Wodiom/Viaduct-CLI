import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// chrome.downloads.download() returns the id when the download starts, and onChanged
// reports "complete" later. The emulation fired "complete" before it returned the id, so
// code that takes the id and then waits for that download to finish waited forever.

const unrefd = (fn) => (...a) => { const t = fn(...a); if (t && typeof t.unref === "function") t.unref(); return t; };

function boot({ host = (m) => ({ ok: true, path: "/Users/me/Downloads/" + m.filename, filename: m.filename }) } = {}) {
  const opened = [];
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: unrefd(setInterval), clearInterval,
    Headers, Request, Response, URL, URLSearchParams, TextEncoder, atob, btoa,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    fetch: () => Promise.reject(new TypeError("Load failed")),
    open: (u) => opened.push(u),
    chrome: {
      runtime: {
        id: "test-ext",
        getURL: (p) => "safari-web-extension://TEST/" + p,
        onMessage: { addListener() {}, removeListener() {} },
        onConnect: { addListener() {}, removeListener() {} },
        sendMessage() {},
        sendNativeMessage: (_app, m) => Promise.resolve(host(m)),
      },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { downloads: sandbox.chrome.downloads, opened };
}

const completion = (downloads, id) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("onChanged never reported complete")), 1000);
  downloads.onChanged.addListener((d) => { if (d.id === id && d.state.current === "complete") { clearTimeout(t); resolve(); } });
});
const file = { url: "data:text/plain,hello", filename: "a.txt" };

test("a listener added once the id is known sees the download complete", async () => {
  const { downloads } = boot();
  const id = await downloads.download(file);
  const [started] = await downloads.search({ id });
  assert.equal(started.state, "in_progress");
  assert.equal(started.filename, "/Users/me/Downloads/a.txt");
  await new Promise((r) => setTimeout(r, 5)); // a storage write, say
  await completion(downloads, id);
  const [done] = await downloads.search({ id });
  assert.equal(done.state, "complete");
  assert.equal(done.fileSize, 5);
});

test("so does one added in the callback", async () => {
  const { downloads } = boot();
  await new Promise((resolve, reject) => {
    downloads.download(file, (id) => completion(downloads, id).then(resolve, reject));
  });
});

test("the id still waits for a download the browser takes over", async () => {
  const { downloads, opened } = boot({ host: () => ({ error: "no handler" }) });
  const events = [];
  downloads.onChanged.addListener((d) => events.push(d.state.current));
  const id = await downloads.download(file);
  assert.equal(opened.length, 1, "handed to the browser before the caller may close the page");
  assert.deepEqual(events, []);
  await completion(downloads, id);
});

test("a download cancelled once the id is known does not complete", async () => {
  const { downloads } = boot();
  const events = [];
  downloads.onChanged.addListener((d) => events.push(d.state.current));
  await downloads.cancel(await downloads.download(file));
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(events, ["interrupted"]);
});
