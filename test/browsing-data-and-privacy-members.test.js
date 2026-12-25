import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The inert browsingData and privacy namespaces covered part of Chrome's: calling
// browsingData.removeCache() or reading privacy.websites.topicsEnabled threw.

test("every browsingData remover and privacy.websites setting answers", async () => {
  const sandbox = { console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, chrome: { runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p } } };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  const { browsingData, privacy } = sandbox.chrome;
  await browsingData.removeCache({ since: 0 });
  await new Promise((done) => browsingData.removeCookies({ since: 0 }, done));
  for (const name of ["topicsEnabled", "fledgeEnabled", "adMeasurementEnabled", "protectedContentEnabled"]) {
    assert.equal((await privacy.websites[name].get({})).levelOfControl, "not_controllable", name);
  }
});
