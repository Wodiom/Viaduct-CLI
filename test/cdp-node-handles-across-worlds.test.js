import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// The chrome.debugger emulation runs Runtime.* in the page's world and DOM.* in the
// isolated one, each with a registry of its own, and both handed out "obj-1", "obj-2"….
// The objectId from DOM.resolveNode therefore named an unrelated page object (or none) in
// Runtime.callFunctionOn, and no DOM command took the objectId of an evaluated element or
// a backendDOMNodeId from the accessibility tree.

class El {
  constructor(tag, children = []) { Object.assign(this, { nodeType: 1, nodeName: tag, tagName: tag, localName: tag.toLowerCase(), children, childNodes: [], attrs: new Map() }); }
  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
  setAttribute(k, v) { this.attrs.set(k, v); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  getBoundingClientRect() { return { left: 10, top: 20, width: this.tagName === "BUTTON" ? 30 : 500, height: 40 }; }
  *all() { yield this; for (const c of this.children) yield* c.all(); }
  querySelector(sel) {
    const attr = /^\[(.+)\]$/.exec(sel)?.[1];
    for (const e of this.all()) if (e !== this && (attr ? e.attrs.has(attr) : e.localName === sel)) return e;
    return null;
  }
}

function boot({ evalBlockedInMain = false } = {}) {
  const button = new El("BUTTON");
  const link = new El("A");
  const root = new El("HTML", [new El("BODY", [link, button])]);
  const document = { nodeType: 9, documentElement: root, querySelector: (s) => (s === "html" ? root : root.querySelector(s)) };
  const world = () => { const w = { document, console }; w.window = w; return vm.createContext(w); };
  const worlds = { MAIN: world(), ISOLATED: world() };
  if (evalBlockedInMain) vm.runInContext("eval = function () { throw new EvalError('unsafe-eval') }", worlds.MAIN);
  const chrome = {
    runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p, onMessage: { addListener() {}, removeListener() {} }, sendMessage() {} },
    tabs: { onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
    scripting: {
      async executeScript({ func, args, world = "ISOLATED" }) {
        worlds[world].__args = structuredClone(args);
        return [{ result: await vm.runInContext(`(${func})(...__args)`, worlds[world]) }];
      },
    },
  };
  const sandbox = { chrome, console, setTimeout, clearTimeout };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  return { button, link, root, cdp: (method, params) => chrome.debugger.sendCommand({ tabId: 1 }, method, params) };
}

const tagOf = (cdp, objectId) => cdp("Runtime.callFunctionOn", { objectId, functionDeclaration: "function(){ return this.tagName }", returnByValue: true }).then((r) => r.result.value);

async function buttonId(cdp) {
  const { root } = await cdp("DOM.getDocument", { depth: -1 });
  return (await cdp("DOM.querySelector", { nodeId: root.nodeId, selector: "button" })).nodeId;
}

test("a resolved node is the same element to Runtime.callFunctionOn", async () => {
  const { cdp, root } = boot();
  await cdp("Runtime.evaluate", { expression: "({ iam: 'an unrelated page object' })" });
  const { object } = await cdp("DOM.resolveNode", { nodeId: await buttonId(cdp) });
  assert.equal(object.subtype, "node");
  assert.equal(await tagOf(cdp, object.objectId), "BUTTON");
  assert.equal((await cdp("DOM.getBoxModel", { objectId: object.objectId })).model.width, 30);
  for (const e of root.all()) assert.deepEqual(e.attributes, [], "nothing may stay behind in the page's DOM");
});

test("ids from the accessibility tree work in DOM commands and survive a getDocument", async () => {
  const { cdp } = boot();
  const { nodes } = await cdp("Accessibility.getFullAXTree", {});
  const { backendDOMNodeId: backendNodeId } = nodes.find((n) => n.role.value === "button");
  await cdp("DOM.getDocument", { depth: -1 });
  assert.equal((await cdp("DOM.getBoxModel", { backendNodeId })).model.width, 30);
  assert.equal((await cdp("DOM.describeNode", { backendNodeId })).node.nodeName, "BUTTON");
  const { object } = await cdp("DOM.resolveNode", { backendNodeId });
  assert.equal(await tagOf(cdp, object.objectId), "BUTTON");
});

test("DOM commands take the objectId of an element the page evaluated", async () => {
  const { cdp, root } = boot();
  const { result } = await cdp("Runtime.evaluate", { expression: "document.querySelector('button')" });
  assert.equal((await cdp("DOM.getBoxModel", { objectId: result.objectId })).model.width, 30);
  const { node } = await cdp("DOM.describeNode", { objectId: result.objectId });
  assert.equal(node.nodeName, "BUTTON");
  assert.equal(node.backendNodeId, await buttonId(cdp));
  for (const e of root.all()) assert.deepEqual(e.attributes, []);
});

test("handles still resolve on a page whose CSP forbids eval", async () => {
  const { cdp } = boot({ evalBlockedInMain: true });
  const { object } = await cdp("DOM.resolveNode", { nodeId: await buttonId(cdp) });
  assert.equal(await tagOf(cdp, object.objectId), "BUTTON");
  const { result } = await cdp("Runtime.evaluate", { expression: "document.querySelector('a')" });
  assert.equal(await tagOf(cdp, result.objectId), "A");
  assert.equal((await cdp("DOM.describeNode", { objectId: result.objectId })).node.nodeName, "A");
});

test("a released handle fails instead of running on something else", async () => {
  const { cdp } = boot();
  const { object } = await cdp("DOM.resolveNode", { nodeId: await buttonId(cdp) });
  await cdp("Runtime.releaseObject", { objectId: object.objectId });
  const r = await cdp("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){ return 1 }", returnByValue: true });
  assert.ok(r.exceptionDetails);
});
