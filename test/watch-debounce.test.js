import { test } from "node:test";
import assert from "node:assert/strict";
import { createDebouncer } from "../dist/watch.js";

// One save fires several file events and a bundler rebuild fires hundreds; --watch
// must turn each burst into a single re-run, after the burst goes quiet.

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(fn, ms) { const id = nextId++; pending.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now) { pending.delete(id); t.fn(); }
      }
    },
  };
}

test("a burst of events runs once, after the last one goes quiet", () => {
  const timers = fakeTimers();
  let runs = 0;
  const d = createDebouncer(() => runs++, 300, timers);
  for (let i = 0; i < 20; i++) { d.trigger(); timers.advance(100); }
  assert.equal(runs, 0, "never runs while events keep arriving within the window");
  timers.advance(199);
  assert.equal(runs, 0);
  timers.advance(1);
  assert.equal(runs, 1);
  timers.advance(10_000);
  assert.equal(runs, 1);
});

test("two bursts separated by a quiet window run twice", () => {
  const timers = fakeTimers();
  let runs = 0;
  const d = createDebouncer(() => runs++, 300, timers);
  d.trigger(); d.trigger();
  timers.advance(300);
  d.trigger();
  timers.advance(300);
  assert.equal(runs, 2);
});

test("cancel drops a pending run", () => {
  const timers = fakeTimers();
  let runs = 0;
  const d = createDebouncer(() => runs++, 300, timers);
  d.trigger();
  d.cancel();
  timers.advance(1000);
  assert.equal(runs, 0);
});
