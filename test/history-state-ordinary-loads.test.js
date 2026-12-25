import { test } from "node:test";
import assert from "node:assert/strict";
import { extension } from "./fixtures/relay-realms.js";

// webNavigation.onHistoryStateUpdated is synthesized from the URLs content scripts report.
// One previous URL per tab made an iframe's load, the page's own next report and every
// link click look like pushState. Measured in WebKit: loading a page with one iframe
// fired it twice. A history change is a URL that moves under one document in one frame.

function background() {
  const event = () => { const fns = []; return { fns, addListener: (f) => fns.push(f), removeListener() {}, hasListener: () => false }; };
  const tabs = { query: () => Promise.resolve([]), onUpdated: event(), onRemoved: event() };
  const { open } = extension({ manifest: { permissions: ["webNavigation"], background: { page: "background.html" } } });
  const bg = open("/background.html", { extra: { tabs } }), seen = [];
  bg.chrome.webNavigation.onHistoryStateUpdated.addListener((d) => seen.push([d.tabId, d.frameId, d.url]));
  return {
    seen,
    report(url, doc, frameId = 0) { for (const f of bg.onMessage.fns) f({ __c2sNav: { url, doc } }, { tab: { id: 7 }, frameId, url }, () => {}); },
    updated(changeInfo, tab) { for (const f of tabs.onUpdated.fns) f(7, changeInfo, { id: 7, status: "complete", ...tab }); },
  };
}

test("loading pages and iframes fires nothing", () => {
  const { seen, report } = background();
  report("https://a.test/", 1000);
  report("https://ads.test/frame", 1100, 12);
  report("https://a.test/", 1000);
  report("https://b.test/", 2000);
  report("https://ads.test/other", 2100, 13);
  assert.deepEqual(seen, []);
});

test("a load tabs.onUpdated reports only once finished fires nothing", () => {
  const before = background();
  before.report("https://a.test/", 1000);
  before.updated({ url: "https://b.test/", title: "B", status: "complete" });
  before.report("https://b.test/", 2000);
  const after = background();
  after.report("https://a.test/", 1000);
  after.report("https://b.test/", 2000);
  after.updated({ url: "https://b.test/", status: "complete" });
  const committing = background();
  committing.report("https://a.test/", 1000);
  committing.updated({ url: "https://b.test/" }, { status: "loading" });
  committing.report("https://b.test/", 2000);
  const noScript = background();
  noScript.updated({ url: "https://a.test/", status: "complete" });
  noScript.updated({ url: "https://b.test/", status: "complete" });
  assert.deepEqual([before.seen, after.seen, committing.seen, noScript.seen], [[], [], [], []]);
});

test("pushState still fires, in the page and in a frame", () => {
  const { seen, report, updated } = background();
  report("https://a.test/", 1000);
  report("https://f.test/", 1100, 12);
  report("https://a.test/next", 1000);
  report("https://f.test/next", 1100, 12);
  updated({ url: "https://a.test/third" });
  report("https://a.test/fourth", 1000);
  assert.deepEqual(seen, [[7, 0, "https://a.test/next"], [7, 12, "https://f.test/next"], [7, 0, "https://a.test/third"], [7, 0, "https://a.test/fourth"]]);
});

test("a pushState during the load is not swallowed by the load's own update", () => {
  const { seen, report, updated } = background();
  report("https://a.test/", 1000);
  updated({ url: "https://a.test/home", status: "complete" });
  report("https://a.test/home", 1000);
  assert.deepEqual(seen, [[7, 0, "https://a.test/home"]]);
});
