// Sandboxes for the --icloud-sync shim tests: one Mac's storage.local shared by
// several extension contexts (background page, popup, content script), each running
// the emitted shim in its own vm context, plus an iCloud key-value store the
// background reaches through runtime.sendNativeMessage. Two "devices" share one
// iCloud store. storage.local behaves like Safari's: callback and Promise forms,
// and onChanged delivered asynchronously to every context, the writer included.
import vm from "node:vm";
import { shimSource } from "../../dist/runtime/shim.js";

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const later = (fn) => { const t = setTimeout(fn, 0); t.unref?.(); };

export function makeICloud() {
  const kvs = {};
  const calls = [];
  return {
    kvs,
    calls,
    // Set to make the native side fail: "throw" (sendNativeMessage throws), "reject",
    // or "error" (the handler answers with an error, e.g. no entitlement).
    fail: null,
    handle(env) {
      calls.push(clone(env));
      if (this.fail === "throw") throw new Error("Native messaging is not supported");
      if (this.fail === "reject") return Promise.reject(new Error("native host error"));
      if (this.fail === "error") return Promise.resolve({ error: "iCloud key-value storage is unavailable" });
      if (!env.__c2sSync) return Promise.resolve({ echo: env });
      switch (env.op) {
        case "getAll": return Promise.resolve({ ok: true, account: true, items: { ...kvs } });
        case "set": Object.assign(kvs, env.items); break;
        case "remove": for (const k of env.keys) delete kvs[k]; break;
        case "clear": for (const k of Object.keys(kvs)) delete kvs[k]; break;
        default: return Promise.resolve({ error: "unknown op" });
      }
      return Promise.resolve({ ok: true, account: true });
    },
  };
}

export function makeDevice(icloud) {
  const data = {};
  const contexts = [];
  const fire = (changes) => {
    if (!Object.keys(changes).length) return;
    for (const ctx of contexts) {
      for (const l of [...ctx.listeners]) later(() => l(clone(changes), "local"));
    }
  };
  const pick = (keys) => {
    const out = {};
    if (keys == null) { for (const k of Object.keys(data)) out[k] = clone(data[k]); return out; }
    if (typeof keys === "string") keys = [keys];
    if (Array.isArray(keys)) { for (const k of keys) if (k in data) out[k] = clone(data[k]); return out; }
    for (const k of Object.keys(keys)) out[k] = k in data ? clone(data[k]) : keys[k];
    return out;
  };
  const answer = (value, cb) => {
    if (typeof cb === "function") later(() => cb(value));
    return Promise.resolve(value);
  };
  const local = {
    get(keys, cb) { if (typeof keys === "function") { cb = keys; keys = null; } return answer(pick(keys), cb); },
    set(items, cb) {
      const changes = {};
      for (const k of Object.keys(items)) {
        const c = { newValue: clone(items[k]) };
        if (k in data) c.oldValue = clone(data[k]);
        data[k] = clone(items[k]);
        changes[k] = c;
      }
      fire(changes);
      return answer(undefined, cb);
    },
    remove(keys, cb) {
      const changes = {};
      for (const k of typeof keys === "string" ? [keys] : keys) {
        if (k in data) { changes[k] = { oldValue: clone(data[k]) }; delete data[k]; }
      }
      fire(changes);
      return answer(undefined, cb);
    },
    clear(cb) { return local.remove(Object.keys(data), cb); },
  };

  // kind: "background" | "popup" | "content". `safari: true` models two things
  // measured in Safari: storage.sync is a native area that reads back whatever is
  // assigned over it, and storage.onChanged hands out a fresh wrapper per read whose
  // methods live on a shared prototype. WebKit keeps returning one wrapper while it
  // is alive; `dropEventWrapper()` stands in for it being collected.
  function context(kind, { icloudSync = true, safari = false } = {}) {
    const listeners = [];
    const ctx = { listeners };
    contexts.push(ctx);
    const href = kind === "content" ? "https://example.com/page"
      : kind === "popup" ? "safari-web-extension://TEST/popup.html"
      : "safari-web-extension://TEST/background.html";
    const url = new URL(href);
    const runtime = {
      id: "test-ext",
      lastError: undefined,
      getURL: (p) => "safari-web-extension://TEST/" + String(p || "").replace(/^\//, ""),
      getManifest: () => ({ manifest_version: 3, background: { page: "background.html" } }),
      onMessage: { addListener() {}, removeListener() {}, hasListener() { return false; } },
      onConnect: { addListener() {}, removeListener() {}, hasListener() { return false; } },
      sendMessage() {},
    };
    if (kind === "background" && icloud) runtime.sendNativeMessage = (_app, env) => icloud.handle(env);
    const eventMethods = {
      addListener(fn) { if (!listeners.includes(fn)) listeners.push(fn); },
      removeListener(fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
      hasListener(fn) { return listeners.includes(fn); },
    };
    const storage = {
      // Each context gets its own area object over the shared data, as in Safari.
      local: { ...local },
    };
    if (safari) {
      const EventProto = { ...eventMethods };
      let wrapper = Object.create(EventProto);
      Object.defineProperty(storage, "onChanged", { get: () => wrapper, enumerable: true });
      ctx.dropEventWrapper = () => { wrapper = Object.create(EventProto); };
      const nativeSync = { get: () => Promise.resolve({ native: true }), set: () => Promise.resolve() };
      Object.defineProperty(storage, "sync", { get: () => nativeSync, set() {}, enumerable: true });
    } else {
      storage.onChanged = { ...eventMethods };
    }
    const chrome = { runtime, storage };
    // Short delays run almost at once so a test doesn't wait out the shim's debounce;
    // the long native-call timeout keeps its length. Only the long ones are unref'd:
    // a test awaiting a short sandbox timer needs it to hold the event loop open,
    // or the test runner on Node 18 and 20 cancels it once nothing else is pending.
    const sandbox = {
      console,
      setTimeout: (fn, ms, ...a) => { const t = setTimeout(fn, ms >= 10000 ? ms : Math.min(ms || 0, 5), ...a); if (ms >= 10000) t.unref?.(); return t; },
      setInterval: (fn, ms, ...a) => { const t = setInterval(fn, ms, ...a); t.unref?.(); return t; },
      clearTimeout, clearInterval,
      URL, URLSearchParams,
      location: { href, origin: url.origin, protocol: url.protocol, pathname: url.pathname, host: url.host, hostname: url.hostname, search: "", hash: "" },
      navigator: { userAgent: "test" },
      chrome,
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(shimSource({ icloudSync }), sandbox);
    return {
      sandbox,
      dropEventWrapper: () => ctx.dropEventWrapper && ctx.dropEventWrapper(),
      run: (code) => vm.runInContext(code, sandbox),
      // JSON round trip: values built inside the sandbox come back as plain host objects.
      eval: async (code) => JSON.parse(JSON.stringify((await vm.runInContext(code, sandbox)) ?? null)),
    };
  }
  return { data, context };
}

export const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
