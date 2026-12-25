import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// A failed offscreen.createDocument(…, callback) left runtime.lastError set, so the next
// callback of any emulated call read a failure that wasn't its own.

test("a refused second document sets lastError for its callback only", async () => {
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    document: {
      body: { appendChild(f) { setTimeout(() => f._load(), 0); } },
      createElement: () => { const f = { style: {}, setAttribute() {}, addEventListener(t, fn) { if (t === "load") f._load = fn; } }; return f; },
    },
    chrome: { runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p } },
  };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  const { offscreen, runtime } = sandbox.chrome;
  const create = () => new Promise((resolve) => offscreen.createDocument({ url: "o.html" }, () => resolve(runtime.lastError?.message)));

  assert.equal(await create(), undefined);
  assert.match(await create(), /Only a single offscreen document/);
  assert.ok(!runtime.lastError, "it must not outlive the callback");
});
