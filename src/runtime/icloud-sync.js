  // ── chrome.storage.sync over iCloud key-value storage (viaduct --icloud-sync) ──
  // Spliced in by shimSource() over its marker only when the conversion asked for
  // it, so a default build carries none of this. It runs inside the shim's IIFE and
  // uses its helpers (api, mutableNamespace, installOverride, setLastErr, dbg,
  // c2sIsBackgroundDoc).
  //
  // Every context keeps the sync area as a replica in storage.local, one entry per
  // key under "__c2sSync:<key>" holding the value's JSON. Reads and writes stay
  // local, so they work the same in a content script, a popup and the background,
  // which matters because only the background page can call sendNativeMessage and
  // Safari's runtime messaging between pages and a sleeping background is not
  // dependable. The background page then reconciles the replica with
  // NSUbiquitousKeyValueStore through the native handler's __c2sSync envelope:
  // when it starts, shortly after a write, and once a minute while it runs. The
  // appex is a short-lived process, so iCloud cannot push a change into the
  // extension; a change made on another device shows up on the next reconcile.
  //
  // The reconcile is a three-way merge against "__c2sSyncBase", the values this
  // device last agreed with iCloud on. A key that changed only here is pushed, one
  // that changed only in iCloud is pulled, and when both changed iCloud wins, as
  // Chrome's own first sync does: a fresh install writing its defaults must not
  // overwrite the settings the user already has on another Mac.
  //
  // If the native side is unreachable (no entitlement, appex error) nothing throws:
  // the replica is still storage.local, so the data persists on this device exactly
  // as it did before the flag, and the next reconcile that gets through catches up.
  (function () {
    try {
      if (!api || !api.storage || !api.storage.local) { dbg("[c2s] iCloud sync: no storage.local here"); return; }
      var stg = mutableNamespace(api, "storage") || api.storage;
      var localArea = mutableNamespace(stg, "local") || stg.local;
      if (!localArea || typeof localArea.get !== "function" || typeof localArea.set !== "function" || typeof localArea.remove !== "function") { dbg("[c2s] iCloud sync: storage.local lacks get/set/remove"); return; }
      var nGet = localArea.get, nSet = localArea.set, nRemove = localArea.remove;
      var ITEM = "__c2sSync:", BASE = "__c2sSyncBase", RESERVED = "__c2sSync";
      var QUOTA_BYTES = 102400, QUOTA_BYTES_PER_ITEM = 8192, MAX_ITEMS = 512;
      var noop = function () {};

      function utf8len(s) {
        var n = 0;
        for (var i = 0; i < s.length; i++) {
          var c = s.charCodeAt(i);
          if (c < 0x80) n += 1;
          else if (c < 0x800) n += 2;
          else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
          else n += 3;
        }
        return n;
      }
      function parse(j) { try { return JSON.parse(j); } catch (e) { return undefined; } }
      function change(oldJson, newJson) {
        // Chrome leaves oldValue out for a new key and newValue out for a removed one.
        var c = {};
        if (oldJson !== undefined) c.oldValue = parse(oldJson);
        if (newJson !== undefined) c.newValue = parse(newJson);
        return c;
      }
      function lastErrorNow() {
        try { var le = api.runtime && api.runtime.lastError; return le ? new Error(le.message || String(le)) : null; } catch (e) { return null; }
      }
      // Call a native storage.local method and get a Promise, whichever form the host
      // answers in: Safari returns a Promise and also calls a callback, a callback-only
      // host never returns one, and a Promise-only wrapper may reject the extra arg.
      function lcall(fn, args) {
        return new Promise(function (resolve, reject) {
          var done = false;
          var ok = function (v) { if (!done) { done = true; resolve(v); } };
          var bad = function (e) { if (!done) { done = true; reject(e); } };
          var r;
          try {
            r = fn.apply(localArea, args.concat([function (v) { var e = lastErrorNow(); if (e) bad(e); else ok(v); }]));
          } catch (e) {
            try { r = fn.apply(localArea, args); } catch (e2) { bad(e2); return; }
          }
          if (r && typeof r.then === "function") r.then(ok, bad);
        });
      }
      // Chrome's dual contract: a trailing callback gets the result (with lastError
      // set for its duration on failure), otherwise the caller gets the Promise.
      function dual(run) {
        return function () {
          var a = [].slice.call(arguments);
          var cb = typeof a[a.length - 1] === "function" ? a.pop() : null;
          var p;
          try { p = Promise.resolve(run.apply(null, a)); } catch (e) { p = Promise.reject(e); }
          if (!cb) return p;
          p.then(function (r) { setLastErr(null); try { cb(r); } catch (e) {} }, function (err) {
            setLastErr({ message: (err && err.message) || String(err) });
            try { cb(); } catch (e) {}
            setLastErr(null);
          });
          return undefined;
        };
      }
      // One operation at a time per context, so set-then-get without awaiting reads
      // what was set and a quota check can't race the write it guards.
      var chain = Promise.resolve();
      function queue(job) {
        var p = chain.then(job);
        chain = p.then(noop, noop);
        return p;
      }
      function readRaw() {
        return lcall(nGet, [null]).then(function (all) { return all || {}; });
      }
      function itemsOf(raw) {
        var out = {};
        for (var k in raw) if (k.indexOf(ITEM) === 0 && typeof raw[k] === "string") out[k.slice(ITEM.length)] = raw[k];
        return out;
      }
      // The replica entries a read needs: named keys are fetched on their own, so a
      // get("theme") doesn't load an extension's whole storage.local.
      function readItems(keys) {
        var names = null;
        if (typeof keys === "string") names = [keys];
        else if (Array.isArray(keys)) names = keys.map(String);
        else if (keys && typeof keys === "object") names = Object.keys(keys);
        if (!names) return readRaw().then(itemsOf);
        if (!names.length) return Promise.resolve({});
        return lcall(nGet, [names.map(function (n) { return ITEM + n; })]).then(function (r) { return itemsOf(r || {}); });
      }

      // Safari reports this context's own replica writes back through storage.onChanged.
      // Those were already announced when the write finished, so the echo is dropped;
      // anything else on a replica key came from another context or from iCloud.
      var pending = {};
      var ECHO_TTL = 15000;
      function expectEcho(key, json) {
        (pending[key] = pending[key] || []).push({ v: json === undefined ? null : json, t: Date.now() });
      }
      function consumeEcho(key, json) {
        var list = pending[key];
        if (!list) return false;
        var now = Date.now(), want = json === undefined ? null : json, hit = false;
        for (var i = 0; i < list.length; i++) {
          if (now - list[i].t > ECHO_TTL) { list.splice(i--, 1); continue; }
          if (!hit && list[i].v === want) { list.splice(i--, 1); hit = true; }
        }
        if (!list.length) delete pending[key];
        return hit;
      }

      var areaSubs = [];
      var globalSubs = []; // [listener, wrapper] pairs registered on storage.onChanged
      function emit(changes) {
        var any = false;
        for (var _k in changes) { any = true; break; }
        if (!any) return;
        var a = areaSubs.slice();
        for (var i = 0; i < a.length; i++) { try { a[i](changes); } catch (e) {} }
        var g = globalSubs.slice();
        for (var j = 0; j < g.length; j++) { try { g[j][0](changes, "sync"); } catch (e) {} }
      }

      // Write the replica: `put` maps key → new JSON, `del` lists keys to drop. `before`
      // is the replica as read under the queue; unchanged values are skipped, so a
      // no-op set fires nothing, as in Chrome.
      function commit(put, del, before) {
        var w = {}, rm = [], changes = {}, any = false;
        for (var k in put) {
          if (before[k] === put[k]) continue;
          w[ITEM + k] = put[k];
          changes[k] = change(before[k], put[k]);
          expectEcho(k, put[k]);
          any = true;
        }
        for (var i = 0; i < del.length; i++) {
          var d = del[i];
          if (!(d in before)) continue;
          rm.push(ITEM + d);
          changes[d] = change(before[d], undefined);
          expectEcho(d, undefined);
          any = true;
        }
        if (!any) return Promise.resolve(false);
        var writes = [];
        for (var _w in w) { writes.push(lcall(nSet, [w])); break; }
        if (rm.length) writes.push(lcall(nRemove, [rm]));
        return Promise.all(writes).then(function () { emit(changes); return true; }, function (e) {
          for (var ck in changes) consumeEcho(ck, put[ck]);
          throw e;
        });
      }

      function pick(items, keys) {
        var out = {}, k;
        if (keys == null) { for (k in items) out[k] = parse(items[k]); return out; }
        if (typeof keys === "string") keys = [keys];
        if (Array.isArray(keys)) {
          for (var i = 0; i < keys.length; i++) if (keys[i] in items) out[keys[i]] = parse(items[keys[i]]);
          return out;
        }
        if (typeof keys === "object") {
          for (k in keys) out[k] = (k in items) ? parse(items[k]) : keys[k];
          return out;
        }
        throw new Error("Invalid call to storage.sync.get(): keys must be a string, an array, an object or null.");
      }
      function keyList(keys) {
        if (typeof keys === "string") return [keys];
        if (Array.isArray(keys)) return keys.map(String);
        throw new Error("Invalid call to storage.sync.remove(): keys must be a string or an array of strings.");
      }
      function bytesOf(items, keys) {
        var n = 0, k;
        var list = keys == null ? Object.keys(items) : (typeof keys === "string" ? [keys] : keys);
        for (var i = 0; i < list.length; i++) { k = list[i]; if (k in items) n += utf8len(k) + utf8len(items[k]); }
        return n;
      }

      var isBg = false;
      try { isBg = c2sIsBackgroundDoc(); } catch (e) {}
      var rt = api.runtime;
      var canNative = isBg && !!rt && typeof rt.sendNativeMessage === "function";
      var repTimer = null;
      function scheduleReconcile(ms) {
        if (!canNative || repTimer) return;
        repTimer = setTimeout(function () { repTimer = null; reconcile(); }, ms == null ? 1500 : ms);
      }

      var area = {
        // Chrome's documented sync quotas, enforced below exactly as Chrome words them.
        QUOTA_BYTES: QUOTA_BYTES,
        QUOTA_BYTES_PER_ITEM: QUOTA_BYTES_PER_ITEM,
        MAX_ITEMS: MAX_ITEMS,
        MAX_WRITE_OPERATIONS_PER_HOUR: 1800,
        MAX_WRITE_OPERATIONS_PER_MINUTE: 120,
        get: dual(function (keys) {
          return queue(function () {
            if (keys != null && typeof keys !== "string" && typeof keys !== "object") pick({}, keys);
            return readItems(keys).then(function (items) { return pick(items, keys); });
          });
        }),
        set: dual(function (items) {
          return queue(function () {
            if (!items || typeof items !== "object" || Array.isArray(items)) {
              throw new Error("Invalid call to storage.sync.set(): items must be an object.");
            }
            var put = {};
            for (var k in items) {
              var j = JSON.stringify(items[k]);
              if (j !== undefined) put[k] = j;
            }
            return readRaw().then(function (raw) {
              var before = itemsOf(raw), next = {}, n;
              for (n in before) next[n] = before[n];
              for (n in put) {
                if (utf8len(n) + utf8len(put[n]) > QUOTA_BYTES_PER_ITEM) throw new Error("QUOTA_BYTES_PER_ITEM quota exceeded");
                next[n] = put[n];
              }
              if (Object.keys(next).length > MAX_ITEMS) throw new Error("MAX_ITEMS quota exceeded");
              if (bytesOf(next, null) > QUOTA_BYTES) throw new Error("QUOTA_BYTES quota exceeded");
              return commit(put, [], before);
            }).then(function (wrote) { if (wrote) scheduleReconcile(); });
          });
        }),
        remove: dual(function (keys) {
          return queue(function () {
            var list = keyList(keys);
            return readRaw().then(function (raw) { return commit({}, list, itemsOf(raw)); })
              .then(function (wrote) { if (wrote) scheduleReconcile(); });
          });
        }),
        clear: dual(function () {
          return queue(function () {
            return readRaw().then(function (raw) { var before = itemsOf(raw); return commit({}, Object.keys(before), before); })
              .then(function (wrote) { if (wrote) scheduleReconcile(); });
          });
        }),
        getBytesInUse: dual(function (keys) {
          return queue(function () { return readItems(keys).then(function (items) { return bytesOf(items, keys); }); });
        }),
        onChanged: {
          addListener: function (fn) { if (typeof fn === "function" && areaSubs.indexOf(fn) < 0) areaSubs.push(fn); },
          removeListener: function (fn) { var i = areaSubs.indexOf(fn); if (i >= 0) areaSubs.splice(i, 1); },
          hasListener: function (fn) { return areaSubs.indexOf(fn) >= 0; },
        },
      };
      // Safari's own storage.sync is a host slot that keeps reading back the native
      // area whatever is assigned or defined over it, and so is storage on the root
      // (both measured in Safari Technology Preview: the assignment reports success
      // and the next read is Safari's local-only sync). A NEW member is accepted, so
      // the area lives at storage.__viaductSync and rewriteStorageSyncAccess
      // (build/icloud-sync.ts) points the bundle's `.storage.sync` at it. Where sync
      // is assignable it is replaced too, so a reference the rewrite missed still
      // lands here.
      var placed = installOverride(stg, "__viaductSync", area);
      if (installOverride(stg, "sync", area)) placed = true;
      if (typeof chrome !== "undefined" && chrome && chrome.storage && chrome.storage !== stg) {
        try {
          var cstg = mutableNamespace(chrome, "storage") || chrome.storage;
          installOverride(cstg, "__viaductSync", area);
          installOverride(cstg, "sync", area);
        } catch (e) {}
      }
      if (!placed) { dbg("[c2s] iCloud sync: could not install the sync area"); return; }

      // The replica lives in storage.local, so keep it out of what the extension sees
      // there: get(null) leaves it out, clear() leaves it in place (Chrome's
      // local.clear() never touches sync data, and here a wiped replica would read as
      // "the user deleted everything" and be pushed to every device), and
      // storage.onChanged reports replica writes as area "sync" with the real keys.
      installOverride(localArea, "get", function () {
        var a = [].slice.call(arguments);
        var cb = typeof a[a.length - 1] === "function" ? a[a.length - 1] : null;
        if ((cb ? a.length - 1 : a.length) > 0 && a[0] != null) return nGet.apply(localArea, a);
        var p = readRaw().then(function (raw) {
          var out = {};
          for (var k in raw) if (k.indexOf(RESERVED) !== 0) out[k] = raw[k];
          return out;
        });
        if (!cb) return p;
        p.then(function (v) { setLastErr(null); try { cb(v); } catch (e) {} }, function (err) {
          setLastErr({ message: (err && err.message) || String(err) });
          try { cb(); } catch (e) {}
          setLastErr(null);
        });
        return undefined;
      });
      installOverride(localArea, "clear", dual(function () {
        return readRaw().then(function (raw) {
          var ks = [];
          for (var k in raw) if (k.indexOf(RESERVED) !== 0) ks.push(k);
          return ks.length ? lcall(nRemove, [ks]) : undefined;
        }).then(noop);
      }));

      function onNative(changes, areaName) {
        if (areaName !== "local" || !changes) return;
        var out = {}, any = false;
        for (var k in changes) {
          if (k.indexOf(ITEM) !== 0) continue;
          var key = k.slice(ITEM.length), c = changes[k] || {};
          var nv = typeof c.newValue === "string" ? c.newValue : undefined;
          var ov = typeof c.oldValue === "string" ? c.oldValue : undefined;
          if (consumeEcho(key, nv)) continue;
          out[key] = change(ov, nv);
          any = true;
        }
        if (!any) return;
        emit(out);
        // Another context wrote; push it without waiting for the next tick.
        scheduleReconcile();
      }
      var ev = stg.onChanged;
      if (ev && typeof ev.addListener === "function") {
        try { ev.addListener(onNative); } catch (e) {}
        var wrapperOf = function (fn) {
          for (var i = 0; i < globalSubs.length; i++) if (globalSubs[i][0] === fn) return globalSubs[i][1];
          return null;
        };
        var wrap = function (fn) {
          return function (changes, areaName) {
            if (areaName === "local" && changes) {
              var rest = null, hidden = false;
              for (var k in changes) {
                if (k.indexOf(RESERVED) === 0) { hidden = true; continue; }
                (rest = rest || {})[k] = changes[k];
              }
              if (hidden) {
                if (!rest) return;
                changes = rest;
              }
            }
            return fn.call(this, changes, areaName);
          };
        };
        var ops = {
          addListener: function (base, self, fn) {
            if (typeof fn !== "function") return base.call(self, fn);
            if (wrapperOf(fn)) return;
            var w = wrap(fn);
            globalSubs.push([fn, w]);
            return base.call(self, w);
          },
          removeListener: function (base, self, fn) {
            for (var i = 0; i < globalSubs.length; i++) {
              if (globalSubs[i][0] !== fn) continue;
              var w = globalSubs[i][1];
              globalSubs.splice(i, 1);
              return base.call(self, w);
            }
            return base.call(self, fn);
          },
          hasListener: function (base, self, fn) {
            return !!wrapperOf(fn) || base.call(self, fn);
          },
        };
        // Patched in place on the event object, which has to stay the one Safari
        // handed out. WebKit holds event wrappers weakly, though, so a later read of
        // storage.onChanged can return a fresh wrapper that only has the shared
        // event prototype (the same reason the onConnect wrap patches it). Patch
        // that as well, acting only when `this` is storage.onChanged and passing
        // every other event straight through.
        Object.keys(ops).forEach(function (name) {
          var base = ev[name];
          if (typeof base !== "function") return;
          installOverride(ev, name, function (fn) { return ops[name](base, ev, fn); });
        });
        try {
          var proto = Object.getPrototypeOf(ev);
          while (proto && !Object.prototype.hasOwnProperty.call(proto, "addListener")) proto = Object.getPrototypeOf(proto);
          if (proto && proto !== Object.prototype) {
            Object.keys(ops).forEach(function (name) {
              var pbase = proto[name];
              if (typeof pbase !== "function") return;
              installOverride(proto, name, function (fn) {
                var live = false;
                try { live = this !== ev && this === stg.onChanged; } catch (e) {}
                return live ? ops[name](pbase, this, fn) : pbase.apply(this, arguments);
              });
            });
          }
        } catch (e) {}
      }

      dbg("[c2s] iCloud sync installed, sync replaced too: " + (api.storage.sync === area) + ", native: " + canNative);
      if (!canNative) return;

      // ── background only: reconcile the replica with iCloud ──
      // iCloud keys are limited to 64 UTF-8 bytes and Chrome's are not, so a longer
      // key is stored under a hash. The value always carries the real key along
      // with the JSON, which is what a pull reads it back from.
      function fnv(s, h) {
        for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
        return ("0000000" + h.toString(16)).slice(-8);
      }
      function kvsKey(k) {
        return utf8len(k) <= 64 && k.charAt(0) !== "#" ? k : "#" + fnv(k, 2166136261) + fnv(k, 0x2f2b3c1d) + ":" + utf8len(k);
      }
      function nativeCall(env) {
        env.__c2sSync = 1;
        var call = new Promise(function (resolve, reject) {
          var p;
          try { p = rt.sendNativeMessage("application.id", env); } catch (e) { reject(e); return; }
          if (p && typeof p.then === "function") { p.then(resolve, reject); return; }
          try {
            rt.sendNativeMessage("application.id", env, function (r) { var e = lastErrorNow(); if (e) reject(e); else resolve(r); });
          } catch (e) { reject(e); }
        });
        var timeout = new Promise(function (resolve, reject) {
          setTimeout(function () { reject(new Error("iCloud sync: native handler timed out")); }, 10000);
        });
        return Promise.race([call, timeout]).then(function (r) {
          if (!r || r.error || r.ok !== true) throw new Error((r && r.error) || "iCloud sync: no reply from the native handler");
          return r;
        });
      }
      function remoteItems(items) {
        var out = {};
        for (var kk in items || {}) {
          var rec = typeof items[kk] === "string" ? parse(items[kk]) : null;
          if (!Array.isArray(rec) || typeof rec[0] !== "string" || typeof rec[1] !== "string") continue;
          if (kvsKey(rec[0]) !== kk) continue;
          out[rec[0]] = rec[1];
        }
        return out;
      }

      var running = false, again = false;
      function reconcile() {
        if (running) { again = true; return Promise.resolve(); }
        running = true;
        var pushSet = {}, pushRemove = [], pushed = {};
        return nativeCall({ op: "getAll" }).then(function (reply) {
          var R = remoteItems(reply.items);
          // Local half under the queue, so no set() in this page lands between the
          // read and the writes it is compared against.
          return queue(function () {
            return readRaw().then(function (raw) {
              var L = itemsOf(raw);
              var B = (raw[BASE] && typeof raw[BASE] === "object") ? raw[BASE] : {};
              var nextBase = {}, k;
              for (k in B) nextBase[k] = B[k];
              var pullPut = {}, pullDel = [], seen = {};
              var keys = [];
              for (k in L) if (!seen[k]) { seen[k] = 1; keys.push(k); }
              for (k in R) if (!seen[k]) { seen[k] = 1; keys.push(k); }
              for (k in B) if (!seen[k]) { seen[k] = 1; keys.push(k); }
              for (var i = 0; i < keys.length; i++) {
                k = keys[i];
                var l = L[k], r = R[k], b = B[k];
                if (l === r) { if (l === undefined) delete nextBase[k]; else nextBase[k] = l; continue; }
                if (r !== b) {
                  // Changed in iCloud (alone, or on both sides: iCloud wins).
                  if (r === undefined) { pullDel.push(k); delete nextBase[k]; }
                  else { pullPut[k] = r; nextBase[k] = r; }
                } else if (l === undefined) {
                  pushRemove.push(kvsKey(k)); pushed[k] = undefined;
                } else {
                  pushSet[kvsKey(k)] = JSON.stringify([k, l]); pushed[k] = l;
                }
              }
              return commit(pullPut, pullDel, L).then(function () {
                if (JSON.stringify(nextBase) === JSON.stringify(B)) return;
                var w = {}; w[BASE] = nextBase;
                return lcall(nSet, [w]);
              });
            });
          });
        }).then(function () {
          var steps = [];
          var anySet = false;
          for (var _s in pushSet) { anySet = true; break; }
          if (anySet) steps.push(nativeCall({ op: "set", items: pushSet }));
          if (pushRemove.length) steps.push(nativeCall({ op: "remove", keys: pushRemove }));
          if (!steps.length) return;
          return Promise.all(steps).then(function () {
            return queue(function () {
              return readRaw().then(function (raw) {
                var base = (raw[BASE] && typeof raw[BASE] === "object") ? raw[BASE] : {};
                for (var pk in pushed) { if (pushed[pk] === undefined) delete base[pk]; else base[pk] = pushed[pk]; }
                var w = {}; w[BASE] = base;
                return lcall(nSet, [w]);
              });
            });
          });
        }).then(function () {
          dbg("[c2s] iCloud sync: reconciled, pushed " + Object.keys(pushed).length);
        }, function (e) {
          dbg("[c2s] iCloud sync: " + ((e && e.message) || e));
        }).then(function () {
          running = false;
          if (again) { again = false; scheduleReconcile(); }
        });
      }
      // Not during page load: a native call made while Safari is still bringing the
      // extension up can go unanswered (measured in Safari Technology Preview), and
      // every later reconcile then waits behind it until the timeout.
      scheduleReconcile(2000);
      try { setInterval(function () { scheduleReconcile(0); }, 60000); } catch (e) {}
    } catch (e) {
      dbg("[c2s] iCloud sync not installed: " + ((e && e.message) || e));
    }
  })();
