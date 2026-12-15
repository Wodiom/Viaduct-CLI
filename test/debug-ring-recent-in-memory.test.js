import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Every context flushes the --debug ring with a read-merge-write of one storage key,
// so two contexts flushing at once can drop each other's batch (live: a background's
// top-level throw went missing from the stored log while a content script flushed).
// The ring therefore also keeps its last entries in memory, on a non-enumerable
// global the RPC bridge reads; --test reads it from every context it can reach.

const ring = readFileSync(fileURLToPath(new URL("../dist/runtime/debug-ring.js", import.meta.url)), "utf-8");

function context() {
  // A storage backend whose writes are lost, like a batch another context overwrote.
  const lost = { get: (k, cb) => cb({}), set: () => {} };
  const sandbox = { browser: { storage: { local: lost } }, location: { protocol: "safari-web-extension:" }, setTimeout: () => 1, console };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  return vm.createContext(sandbox);
}

test("entries stay readable in memory when the stored copy loses them", () => {
  const ctx = context();
  vm.runInContext(ring + '\n__C2S_DEBUG_WRITE__(["[uncaught] Error: boom"]);', ctx);
  const recent = vm.runInContext("self.__viaductDebugRecent", ctx);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].msg, "[uncaught] Error: boom");
  assert.equal(recent[0].ctx, "background");
  // Hidden from an extension that enumerates its global.
  assert.equal(vm.runInContext("Object.keys(self).includes('__viaductDebugRecent')", ctx), false);
});

test("every copy of the ring in one realm writes to the same in-memory list, capped at 500", () => {
  const ctx = context();
  // The shim, and the ring with it, is evaluated once per script of a page.
  vm.runInContext(ring + '\n__C2S_DEBUG_WRITE__(["first"]);', ctx);
  vm.runInContext(ring + '\nfor (var i = 0; i < 600; i++) __C2S_DEBUG_WRITE__(["n" + i]);', ctx);
  const recent = vm.runInContext("self.__viaductDebugRecent", ctx);
  assert.equal(recent.length, 500);
  assert.equal(recent[499].msg, "n599");
});
