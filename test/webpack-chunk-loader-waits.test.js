import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import vm from "node:vm";
import { scanExtension } from "../dist/analyze/analyze.js";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// A webpack worker build loads its async chunks with a synchronous importScripts.
// On the background page the chunks are pre-registered as deferred <script> tags that
// run after the worker's own script, so a chunk the worker asks for at top level
// (Bitwarden's WASM SDK: `o.e(719).then(o.bind(o, 719))`) isn't there yet when the
// loader returns. The loader has to wait for the deferred tag, not resolve at once.

const MINIFIED_LOADER =
  'var e={5864:1};r.f.i=(t,n)=>{e[t]||importScripts(r.p+r.u(t))};';

const DEV_LOADER = `var installedChunks = {5864: 1};
__webpack_require__.f.i = (chunkId, promises) => {
	// "1" is the signal for "already loaded"
	if(!installedChunks[chunkId]) {
		if(true) { // all chunks have JS
			importScripts(__webpack_require__.p + __webpack_require__.u(chunkId));
		}
	}
};
var e = installedChunks;
`;

// webpack 5.100 for a recent browser, with the globals a hardened bundle keeps in variables.
const ALIASED_LOADER =
  'var h=globalThis.importScripts,e={5864:1};r.f.i=(t,n)=>{e[t]||h(r.p+r.u(t))};var q=function(h){return h(1)};';

function worker(loader) {
  const dev = loader === DEV_LOADER;
  const req = dev ? "__webpack_require__" : "r";
  return (
    `var ${req}=function(id){return ${req}.m[id].call(null)};${req}.m={};${req}.f={};${req}.p="";${req}.u=c=>c+".js";` +
    `${req}.e=c=>Promise.all(Object.keys(${req}.f).reduce((p,k)=>(${req}.f[k](c,p),p),[]));` +
    loader +
    `var t=self.webpackChunk=self.webpackChunk||[],n=t.push.bind(t);` +
    `t.push=x=>{var[i,s]=x;for(var o in s)${req}.m[o]=s[o];for(;i.length;)e[i.pop()]=1;n(x)};` +
    // Asked for at top level, before any deferred chunk tag has run.
    `self.result=${req}.e(123).then(()=>${req}(1));`
  );
}

const CHUNK = '"use strict";(self.webpackChunk=self.webpackChunk||[]).push([[123],{1(){return "chunk ran"}}]);';

async function runBackground(loader, chunk = CHUNK) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-chunk-wait-"));
  try {
    writeFileSync(join(dir, "sw.js"), worker(loader));
    writeFileSync(join(dir, "123.abc.js"), chunk);
    const manifest = { manifest_version: 3, name: "T", background: { service_worker: "sw.js" } };
    assert.equal(convertServiceWorkerToBackgroundPage(dir, manifest), true);
    assert.match(readFileSync(join(dir, "background.html"), "utf-8"), /<script defer src="123\.abc\.js">/);

    const ctx = vm.createContext({ setTimeout, clearTimeout, Promise, Error });
    ctx.self = ctx;
    vm.runInContext(readFileSync(join(dir, "sw.js"), "utf-8"), ctx);
    // The deferred chunk tag runs as its own task after the worker script.
    setTimeout(() => vm.runInContext(readFileSync(join(dir, "123.abc.js"), "utf-8"), ctx), 0);
    return await ctx.result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a chunk requested at top level waits for its pre-registered tag (minified runtime)", async () => {
  assert.equal(await runBackground(MINIFIED_LOADER), "chunk ran");
});

test("a chunk requested at top level waits for its pre-registered tag (development runtime)", async () => {
  assert.equal(await runBackground(DEV_LOADER), "chunk ran");
});

test("the loader is found through a local name for importScripts, with ||= chunks", async () => {
  const loader = ALIASED_LOADER;
  const chunk = CHUNK.replace("self.webpackChunk=self.webpackChunk||[]", "globalThis.webpackChunk||=[]");
  assert.equal(await runBackground(loader, chunk), "chunk ran");
});

test("the analyzer knows a loader with ||= chunks is handled", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-chunk-scan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "sw.js"), "r.f.i=(t,n)=>{e[t]||importScripts(r.p+r.u(t))};(globalThis.webpackChunk||=[]).push.bind(0);");
  const [issue] = scanExtension(dir, { manifest_version: 3, name: "T", version: "1", background: { service_worker: "sw.js" } }, "macos").filter((i) => /importScripts/.test(i.message));
  assert.equal(issue.severity, "info");
});
