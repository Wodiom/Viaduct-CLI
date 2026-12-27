import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { convertServiceWorkerToBackgroundPage } from "../dist/runtime/shim.js";

// A worker's imports load as script tags ahead of the worker, so a file that reads what the
// worker sets up before it calls importScripts found nothing there. Urban VPN's worker does
// `globalThis.getDataForAntiMalware = new Promise(…), importScripts("anti-malware.js")`,
// and anti-malware.js died on the missing global.

const OWN = "viaduct-sw-lifecycle.js";

/** Convert a worker, load background.html's scripts as the page would, and report `ran`. */
async function run(files, { sw = "sw.js", declaredModule = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-isorder-"));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    const manifest = { manifest_version: 3, name: "T", background: { service_worker: sw } };
    convertServiceWorkerToBackgroundPage(dir, manifest, undefined, declaredModule);
    const html = readFileSync(join(dir, manifest.background.page), "utf-8");
    const tags = [...html.matchAll(/<script([^>]*) src="\/?([^"]+)"/g)].map(([, attrs, src]) => ({ src, later: /defer|module/.test(attrs) })).filter((t) => t.src !== OWN);
    const errors = [];
    const ctx = vm.createContext({ ran: [], setTimeout: (f, ms) => setTimeout(() => { try { f(); } catch (e) { errors.push(e.message); } }, ms) });
    vm.runInContext("var self = globalThis;", ctx);
    for (const { src } of [...tags.filter((t) => !t.later), ...tags.filter((t) => t.later)]) {
      try { vm.runInContext(readFileSync(join(dir, src), "utf-8"), ctx, { filename: src }); } catch (e) { errors.push(e.message); }
    }
    await new Promise((r) => setTimeout(r, 60)); // the chunk loader looks again every 25 ms
    return { ran: [...ctx.ran], errors, scripts: tags.map((t) => t.src) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a file imported from inside a bundle's wrapper sees what the bundle set first", async () => {
  const { ran, errors } = await run({
    "bg/index.js": `(() => { "use strict"; (() => {
      let ht; importScripts("../lib/first.js");
      globalThis.getData = new Promise(e => { ht = e }), importScripts("late.js"), (async () => { ht({ mario: 1 }) })();
      ran.push("worker");
    })() })();`,
    "lib/first.js": `(() => { ran.push("first") })();`,
    "bg/late.js": `(()=>{"use strict";(async()=>{const e=await globalThis.getData;ran.push("mario "+e.mario)})()})();`,
  }, { sw: "bg/index.js" });
  assert.deepEqual(errors, []);
  assert.deepEqual(ran, ["first", "worker", "mario 1"]);
});

test("an unbundled worker's constants reach the library, and the library's reach the worker", async () => {
  const { ran, errors } = await run({
    "sw.js": `"use strict";\nconst SETTINGS = { url: "u" }, LEVEL = 2;\nimportScripts("lib.js");\nran.push(typeof (function () { return this; })(), helper(), VERSION);\n`,
    "lib.js": `const VERSION = SETTINGS.url + LEVEL;\nfunction helper() { return "helped " + SETTINGS.url; }\n`,
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(ran, ["undefined", "helped u", "u2"], "and the second half stays strict");
});

test("the import the OAuth bridge adds to a worker doesn't stand in the way", async () => {
  const { ran, errors } = await run({
    "sw.js": `import "./identity-polyfill.js";\nconst SETTINGS = "s";\nimportScripts("lib.js");\nran.push(LIB);`,
    "identity-polyfill.js": "",
    "lib.js": `const LIB = "lib " + SETTINGS;`,
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(ran, ["lib s"]);
});

test("several calls keep their places, whichever way each file can load", async () => {
  const { ran, errors } = await run({
    "sw.js": [
      `importScripts("zero.js");`,
      `self.CONF = "conf"`,
      `// the libraries`,
      `importScripts("decl.js", "iife.js")`,
      `ran.push("between " + fromDecl)`,
      `self.NEXT = fromDecl + "!";`,
      `importScripts("last.js");`,
      `ran.push("end");`,
    ].join("\n"),
    "zero.js": `ran.push("zero");`,
    "decl.js": `var fromDecl = CONF + "1";`,
    "iife.js": `(function () { ran.push("iife " + fromDecl); })();`,
    "last.js": `(function () { ran.push("last " + NEXT); })();`,
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(ran, ["zero", "iife conf1", "between conf1", "last conf1!", "end"]);
});

test("a function the worker declares further down is there for the import", async () => {
  const { ran, errors } = await run({
    "sw.js": `importScripts("lib.js");\nran.push("worker");\nfunction announce(x) { ran.push("announced " + x); }`,
    "lib.js": `(function () { announce("lib"); })();`,
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(ran, ["announced lib", "worker"]);
});

test("a file imported by an imported file sees what that one set first", async () => {
  const { ran } = await run({
    "sw.js": `importScripts("bg.js"); ran.push("worker");`,
    "bg.js": `self.ROOT = "r"; importScripts("dep.js"); ran.push("bg");`,
    "dep.js": `(() => { ran.push("dep " + ROOT); })();`,
  });
  assert.deepEqual(ran, ["dep r", "bg", "worker"]);
});

test("an import that throws doesn't take the worker down with it", async () => {
  const { ran, errors } = await run({
    "sw.js": `self.CONF = 1; importScripts("lib.js"); ran.push("worker");`,
    "lib.js": `(() => { ran.push("lib " + CONF); null.x; })();`,
  });
  assert.deepEqual(ran, ["lib 1", "worker"]);
  assert.equal(errors.length, 1, "the error is still reported");
});

test("webpack's runtime in a file that waits for the worker's setup still gets its chunks", async () => {
  const { ran, errors } = await run({
    "sw.js": `self.CONF = "c"; importScripts("bg.js");`,
    "bg.js": `(()=>{var r=function(id){return r.m[id].call(null)};r.m={};r.f={};r.p="";r.u=c=>c+".js";
      r.e=c=>Promise.all(Object.keys(r.f).reduce((p,k)=>(r.f[k](c,p),p),[]));
      var e={1:1};r.f.i=(t,n)=>{e[t]||importScripts(r.p+r.u(t))};
      var t=self.webpackChunkapp=self.webpackChunkapp||[],n=t.push.bind(t);
      t.push=x=>{var[i,s]=x;for(var o in s)r.m[o]=s[o];for(;i.length;)e[i.pop()]=1;n(x)};
      r.e(7).then(()=>ran.push(r(70)+CONF))})();`,
    "7.js": `(self.webpackChunkapp=self.webpackChunkapp||[]).push([[7],{70(){return "chunk "}}]);`,
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(ran, ["chunk c"]);
});

// Everything below has to come out as it always did: the library's own tag, then the worker.
const LIB = `(function () { ran.push("lib"); return self.CONF; })();`;
for (const [what, sw, options] of [
  ["sets nothing up first", `ran.push("sw"); importScripts("lib.js");`],
  ["sets up something the import never mentions", `self.OTHER = 1; importScripts("lib.js"); ran.push("sw");`],
  ["mentions it only after the call", `importScripts("lib.js"); self.CONF = 1; ran.push("sw");`],
  // On a page these would never run, and the library with them.
  ["checks for importScripts", `self.CONF = 1; if (typeof importScripts === "function") { importScripts("lib.js"); } ran.push("sw");`],
  ["checks for it with &&", `self.CONF = 1; self.importScripts && importScripts("lib.js"); ran.push("sw");`],
  ["checks for it without braces", `self.CONF = 1; if (self.importScripts) ran.push, importScripts("lib.js"); ran.push("sw");`],
  ["imports from a function", `self.CONF = 1; function load() { importScripts("lib.js"); } ran.push("sw");`],
  ["imports from a listener", `self.CONF = 1; const on = (f) => f; on(() => { importScripts("lib.js"); }); ran.push("sw");`],
  ["imports from an arrow without braces", `self.CONF = 1; var load = () => importScripts("lib.js"); ran.push("sw");`],
  ["is a module", `self.CONF = 1; importScripts("lib.js"); ran.push("sw");`, { declaredModule: true }],
]) {
  test(`a worker that ${what} keeps its import on a tag of its own`, async () => {
    const { ran, errors, scripts } = await run({ "sw.js": sw, "lib.js": LIB }, options);
    assert.deepEqual(errors, []);
    assert.deepEqual(scripts, ["lib.js", "sw.js"]);
    assert.ok(ran.includes("lib") && ran.includes("sw"));
  });
}

test("a worker that can't be cut without losing a name stays in one piece", async () => {
  const { errors, scripts, ran } = await run({
    "sw.js": `self.CONF = 1; start(); importScripts("lib.js"); function start() { ran.push("started"); }`,
    "lib.js": `const seen = typeof CONF; ran.push("lib");`,
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(scripts, ["lib.js", "sw.js"]);
  assert.deepEqual(ran, ["lib", "started"]);
});
