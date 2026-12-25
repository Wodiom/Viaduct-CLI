import { test } from "node:test";
import assert from "node:assert/strict";
import { popup, sleep, ASLEEP } from "./fixtures/connect-realm.js";

// The port the shim hands out hid that it was dead: onDisconnect listeners got no
// argument (`port => pending.delete(port.name)` threw inside the shim), and postMessage
// returned quietly, so `try { port.postMessage(m) } catch { reconnect() }` lost messages.
// Chrome and WebKit both pass the port and throw.

const cases = {
  "a port that connected at once": [(n, port) => port, 600],
  "a port that had to wake the background": [(n, port) => { if (n === 1) throw new Error(ASLEEP); return port; }, 200],
  "a port swapped after an early death": [(n, port) => { if (n === 1) setTimeout(port.die, 0); return port; }, 300],
};

for (const [name, [connect, settle]] of Object.entries(cases)) {
  test(name, async (t) => {
    const { chrome, ports, dispose } = popup(connect);
    t.after(dispose);
    const port = chrome.runtime.connect({ name: "state" });
    const msgArgs = [], gone = [];
    port.onMessage.addListener((...a) => msgArgs.push(a));
    port.onDisconnect.addListener((...a) => gone.push(a));
    await sleep(settle);
    const live = ports[ports.length - 1];
    live.say({ i: 1 });
    port.postMessage({ ok: 1 });
    assert.equal(msgArgs.length, 1);
    assert.equal(msgArgs[0][1], port, "onMessage's second argument is the port");
    live.die();
    assert.equal(gone.length, 1);
    assert.equal(gone[0][0], port, "onDisconnect gets the port");
    assert.throws(() => port.postMessage({ lost: 1 }), /disconnected port/);
    assert.deepEqual(live.sent, [{ ok: 1 }]);
  });
}

test("posting on a port the caller closed throws, and closing twice does not", (t) => {
  const { chrome, dispose } = popup();
  t.after(dispose);
  const port = chrome.runtime.connect({ name: "state" });
  let gone = 0;
  port.onDisconnect.addListener(() => { gone++; });
  port.disconnect();
  port.disconnect();
  assert.throws(() => port.postMessage(1), /disconnected port/);
  assert.equal(gone, 0, "the side that disconnects gets no event");
});
