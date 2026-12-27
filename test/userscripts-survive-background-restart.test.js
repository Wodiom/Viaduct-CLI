import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// Chrome keeps registered user scripts until the extension updates. The emulated
// registry lived in the background page's memory, and Safari tears that page down when
// idle: afterwards getScripts() was empty, update() of a registered script failed, and
// registering one more published it alone, so every earlier script stopped running.

const KEY = "__viaductUserScripts";
const plain = (v) => JSON.parse(JSON.stringify(v));

const answer = (v, cb) => { const p = new Promise((r) => setTimeout(() => r(v), 1)); if (cb) { p.then(cb); return undefined; } return p; };

/** One background page load over the extension's stored data. */
function background(disk, { version = "1.0" } = {}) {
  const sandbox = {
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
    setInterval: (...a) => { const h = setInterval(...a); h.unref(); return h; }, clearInterval,
    fetch: (u) => Promise.resolve({ text: () => Promise.resolve(`/* ${u.split("/").pop()} */`) }),
    location: { href: "safari-web-extension://TEST/background.html", protocol: "safari-web-extension:", pathname: "/background.html" },
    navigator: { userAgent: "test" },
    chrome: {
      runtime: {
        id: "x", getURL: (p) => "safari-web-extension://TEST/" + p, onMessage: { addListener() {}, removeListener() {} }, sendMessage() {},
        getManifest: () => ({ manifest_version: 3, version, content_scripts: [{ matches: ["<all_urls>"], js: ["__viaduct-userscripts.js"] }] }),
      },
      storage: { local: {
        set(o, cb) { Object.assign(disk, plain(o)); return answer(undefined, cb); },
        get(k, cb) { return answer(k in disk ? { [k]: plain(disk[k]) } : {}, cb); },
      } },
    },
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return sandbox.chrome.userScripts;
}
const script = (id, over = {}) => ({ id, matches: ["https://a.com/*"], js: [{ code: `/* ${id} */` }], runAt: "document_start", ...over });
const settle = () => new Promise((r) => setTimeout(r, 30));
const published = (disk) => disk[KEY].map((s) => s.id);

test("a registered script is still there after the background restarts", async () => {
  const disk = {};
  const libs = script("libs", { js: [{ file: "lib.js" }, { code: "MAIN()" }], world: "MAIN" });
  await background(disk).register([script("a"), libs]);
  await settle();

  const second = background(disk);
  assert.deepEqual(plain(await second.getScripts()), [script("a"), libs], "as it was registered");
  await second.update([{ id: "a", js: [{ code: "v2" }] }]);
  await second.register([script("b")]);
  await settle();
  assert.deepEqual(published(disk), ["a", "libs", "b"]);
  assert.equal(disk[KEY][0].code, "v2");
  assert.equal(disk[KEY][1].code, "/* lib.js */\n;MAIN()");

  const third = background(disk);
  const ids = await new Promise((r) => third.getScripts({ ids: ["b"] }, r));
  assert.deepEqual(Array.from(ids, (s) => s.id), ["b"], "callback form");
});

test("registering a script again after a restart replaces it", async () => {
  // Safari re-delivers onInstalled when the containing app is relaunched, and an
  // extension registers its scripts from there.
  const disk = {};
  await background(disk).register([script("a")]);
  await settle();
  const second = background(disk);
  await second.register([script("a", { js: [{ code: "again" }] })]);
  assert.equal(disk[KEY][0].code, "again");
  await assert.rejects(second.register([script("a")]), /Duplicate script id: a/, "within one page it is still a duplicate");
});

test("an extension update clears the scripts, as in Chrome", async () => {
  const disk = {};
  await background(disk).register([script("a")]);
  await settle();
  const updated = background(disk, { version: "2.0" });
  await settle();
  assert.deepEqual(published(disk), [], "no page runs the old version's script, even if the API is never used");
  assert.equal((await updated.getScripts()).length, 0);
});

const from320 = (over = {}) => ({ [KEY]: [{ id: "a", code: "old()", files: [], matches: ["https://a.com/*"] }], ...over });

test("scripts viaduct 3.2.0 stored go when the extension itself was updated since", async () => {
  const disk = from320({ __c2sInstalledVersion: "1.0" });
  background(disk, { version: "2.0" });
  await settle();
  assert.deepEqual(published(disk), []);
});

test("scripts viaduct 3.2.0 stored stay when only viaduct changed, until the extension's next update", async () => {
  const disk = from320({ __c2sInstalledVersion: "1.0" });
  const same = background(disk);
  await settle();
  assert.deepEqual(published(disk), ["a"]);
  assert.equal((await same.getScripts()).length, 1);
  background(disk, { version: "2.0" });
  await settle();
  assert.deepEqual(published(disk), []);
});

test("a registry stored without the version is kept", async () => {
  const disk = { [KEY]: [{ id: "a", code: "old()", files: [], matches: ["https://a.com/*"] }] };
  const [a] = await background(disk).getScripts();
  assert.equal(a.id, "a");
  assert.deepEqual(plain(a.js), [{ code: "old()" }]);
  assert.equal("files" in a, false);
});
