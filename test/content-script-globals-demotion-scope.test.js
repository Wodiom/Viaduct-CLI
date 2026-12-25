import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { idempotentContentScriptGlobals } from "../dist/input/stage.js";

// Top-level const/let in a content script become var, so a second evaluation into the same
// window doesn't throw. The rewrite took every const/let in column 0 for a top-level one
// and every name for a free one. Line-wrapped minified code has block-scoped declarations
// in column 0, and `var status = false` assigns window.status, which stores "false".

function demote(src) {
  const dir = mkdtempSync(join(tmpdir(), "viaduct-demote-"));
  try {
    writeFileSync(join(dir, "cs.js"), src);
    idempotentContentScriptGlobals(dir, { content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"] }] });
    return readFileSync(join(dir, "cs.js"), "utf-8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a declaration inside a wrapped function keeps its scope", () => {
  const src =
    "(function(){function f(p){let a=p;if(p>1){\nlet a=2;g(a)}return a}\nlet g=()=>{};self.R=f(5)})();\n" +
    "const s = `${[1].map((x) => {\nconst y = `}`;\nreturn y + x;\n})}`, re = /[({]/;\nlet after = s;\n";
  const out = demote(src);
  const ctx = {};
  ctx.self = ctx;
  vm.runInNewContext(out, ctx);
  assert.equal(ctx.R, 5);
  assert.equal(ctx.after, "}1");
  vm.runInNewContext(out, ctx);
  assert.match(out, /\nlet a=2;/);
  assert.match(out, /\nconst y = /);
  assert.match(out, /^var s = /m);
  assert.match(out, /^var after = /m);
});

test("a name window owns stays lexical, wherever it is in the declaration", () => {
  const kept = [
    "let status = false;",
    "const name = { id: 1 };",
    "let history = [];",
    "const open = () => window.open('/');",
    "let onmessage = null;",
    "let ready = f(1, 2), closed, n = 0;",
    "let a = 1,\n    event = { x: 1 };",
  ];
  for (const src of kept) assert.equal(demote(src + "\n"), src + "\n");
  assert.equal(demote("let ready = f(1, status), m = [name, top], onReady;\n"), "var ready = f(1, status), m = [name, top], onReady;\n");
  assert.equal(demote("let status = 1;\nconst own = 2;\n"), "let status = 1;\nvar own = 2;\n");
});

test("text that only looks like a declaration is left alone", () => {
  const src = "/*\nconst a = 1;\n*/\nfoo(`\nlet b = 2;\n`);\n";
  assert.equal(demote(src), src);
});
