import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// A worker that is only `importScripts("bg.bundle.js")` keeps its webpack runtime in the
// imported file. The chunk global was searched for in the worker alone, so no chunk was
// pre-registered and every r.e() failed after its 10 s wait.

const RUNTIME =
  'var r=function(id){return r.m[id].call(null)};r.m={};r.f={};r.p="";r.u=c=>c+".js";' +
  "r.e=c=>Promise.all(Object.keys(r.f).reduce((p,k)=>(r.f[k](c,p),p),[]));" +
  "var e={1:1};r.f.i=(t,n)=>{e[t]||importScripts(r.p+r.u(t))};" +
  "var t=self.webpackChunkapp=self.webpackChunkapp||[],n=t.push.bind(t);" +
  "t.push=x=>{var[i,s]=x;for(var o in s)r.m[o]=s[o];for(;i.length;)e[i.pop()]=1;n(x)};";
const CHUNK = '(self.webpackChunkapp=self.webpackChunkapp||[]).push([[7],{70(){return "chunk ran"}}]);';

async function background(files) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-loaderchunk-"));
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    convertServiceWorkerToBackgroundPage(dir, { manifest_version: 3, name: "T", background: { service_worker: "sw.js" } });
    const tags = [...readFileSync(join(dir, "background.html"), "utf-8").matchAll(/<script([^>]*) src="([^"]+)"/g)]
      .map(([, attrs, src]) => ({ src, defer: /defer|module/.test(attrs), module: /module/.test(attrs) }))
      .filter((t) => t.src !== "viaduct-sw-lifecycle.js");
    const ctx = vm.createContext({ setTimeout, clearTimeout });
    ctx.self = ctx;
    const load = (t) => vm.runInContext(readFileSync(join(dir, t.src), "utf-8"), ctx);
    tags.filter((t) => !t.defer).forEach(load);
    tags.filter((t) => t.defer).forEach(load);
    return { tags, result: await ctx.result };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("chunks of a runtime the worker imports are pre-registered", async () => {
  const { tags, result } = await background({
    "sw.js": "importScripts('bg.bundle.js');",
    "bg.bundle.js": RUNTIME + "self.result=r.e(7).then(()=>r(70));",
    "7.js": CHUNK,
  });
  assert.equal(result, "chunk ran");
  // The worker itself has no runtime and no module syntax: it stays a classic script.
  assert.equal(tags.find((t) => t.src === "sw.js").module, false);
});

test("so are those of a runtime split from its entry", async () => {
  const { result } = await background({
    "sw.js": "importScripts('runtime.js','vendor.js');",
    "runtime.js": RUNTIME,
    "vendor.js": "self.result=r.e(7).then(()=>r(70));",
    "7.js": CHUNK,
  });
  assert.equal(result, "chunk ran");
});
