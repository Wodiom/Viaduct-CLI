import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { shimSource } from "../dist/runtime/shim.js";

// chrome.tts.speak went to the Web Speech API but dropped onEvent, so a read-aloud
// extension that starts the next sentence on "end" stopped after the first. A second
// speak() queued behind the first instead of cutting it off, voiceName was ignored, and
// getVoices() answered with an empty list.

function boot() {
  const synth = {
    queue: [], cancels: 0, paused: false,
    get speaking() { return this.queue.length > 0; },
    getVoices: () => [{ name: "Ada", lang: "en-GB", localService: true }, { name: "Bo", lang: "sv-SE", localService: false }],
    speak(u) { this.queue.push(u); },
    cancel() { this.cancels++; const cut = this.queue; this.queue = []; for (const u of cut) u.onerror({ error: "canceled" }); },
    pause() { this.paused = true; }, resume() { this.paused = false; },
    fire(type, e = {}) { const u = this.queue[0]; if (type === "end") this.queue.shift(); u["on" + type](e); },
  };
  const sandbox = {
    console, setTimeout, clearTimeout, speechSynthesis: synth,
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    chrome: { runtime: { id: "x", getURL: (p) => "safari-web-extension://TEST/" + p } },
  };
  sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(shimSource(), sandbox);
  const log = [];
  const said = (name) => (e) => log.push(name + ":" + e.type + (e.charIndex === undefined ? "" : "@" + e.charIndex));
  return { tts: sandbox.chrome.tts, synth, log, said };
}

test("the utterance's progress reaches onEvent", async () => {
  const { tts, synth, log, said } = boot();
  await tts.speak("hello you", { onEvent: said("a") });
  synth.fire("start");
  synth.fire("boundary", { name: "word", charIndex: 6, charLength: 3 });
  synth.fire("end");
  assert.deepEqual(log, ["a:start@0", "a:word@6", "a:end@9"]);
});

test("speak() interrupts, enqueue waits its turn, stop() clears the queue", async () => {
  const { tts, synth, log, said } = boot();
  await tts.speak("one", { onEvent: said("a") });
  synth.fire("start");
  await tts.speak("two", { onEvent: said("b") });
  assert.equal(synth.cancels, 1);
  await tts.speak("three", { enqueue: true, onEvent: said("c") });
  assert.deepEqual(synth.queue.map((u) => u.text), ["two", "three"]);
  synth.fire("start");
  tts.pause();
  tts.stop();
  assert.deepEqual(log, ["a:start@0", "a:interrupted", "b:start@0", "b:interrupted", "c:cancelled"]);
  assert.equal(synth.paused, false);
});

test("only the desired event types are sent", async () => {
  const { tts, synth, log, said } = boot();
  await tts.speak("x", { desiredEventTypes: ["end"], onEvent: said("a") });
  synth.fire("start");
  synth.fire("end");
  assert.deepEqual(log, ["a:end@1"]);
});

test("voices are listed and chosen by name", async () => {
  const { tts, synth } = boot();
  const voices = await new Promise((r) => tts.getVoices(r));
  assert.deepEqual(Array.from(voices, (v) => [v.voiceName, v.lang, v.remote]), [["Ada", "en-GB", false], ["Bo", "sv-SE", true]]);
  await tts.speak("hej", { voiceName: "Bo" });
  assert.equal(synth.queue[0].voice.name, "Bo");
  assert.equal(synth.queue[0].lang, "sv-SE");
});
