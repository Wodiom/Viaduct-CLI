import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractEdgeId,
  extractOperaSlug,
  extractStoreId,
  EDGE_UPDATE_ENDPOINT,
  edgeUpdateRequest,
  edgeCodebase,
  operaDownloadEndpoint,
  downloadExtension,
} from "../dist/input/download.js";

const EDGE_ID = "ifoakfbpdcdoeenechcleahebpibofpc";

test("Edge Add-ons detail URLs resolve to the extension id", () => {
  assert.equal(extractEdgeId(`https://microsoftedge.microsoft.com/addons/detail/dark-reader/${EDGE_ID}`), EDGE_ID);
  assert.equal(extractEdgeId(`https://microsoftedge.microsoft.com/addons/detail/${EDGE_ID}?hl=en-US`), EDGE_ID);
  assert.equal(extractEdgeId("https://microsoftedge.microsoft.com/addons/detail/dark-reader"), undefined);
  assert.equal(extractEdgeId(`https://chromewebstore.google.com/detail/x/${EDGE_ID}`), undefined);
  // Edge URLs must not be taken for Chrome Web Store URLs.
  assert.equal(extractStoreId(`https://microsoftedge.microsoft.com/addons/detail/x/${EDGE_ID}`), undefined);
});

test("Edge update check asks for the id and reads the https codebase", () => {
  assert.equal(new URL(EDGE_UPDATE_ENDPOINT).protocol, "https:");
  const req = JSON.parse(edgeUpdateRequest(EDGE_ID)).request;
  assert.equal(req.protocol, "3.1");
  assert.deepEqual(req.app, [{ appid: EDGE_ID, updatecheck: {} }]);
  const reply = ")]}'\n" + JSON.stringify({ response: { app: [{ appid: EDGE_ID, updatecheck: { status: "ok", urls: { url: [
    { codebase: "http://plain.example/x.crx" },
    { codebase: "https://secure.example/x.crx" },
  ] } } }] } });
  assert.equal(edgeCodebase(reply), "https://secure.example/x.crx");
  // An unknown id comes back without urls.
  assert.equal(edgeCodebase(")]}'\n" + JSON.stringify({ response: { app: [{ appid: EDGE_ID, updatecheck: { status: "noupdate" } }] } })), undefined);
  assert.equal(edgeCodebase("<html>"), undefined);
});

test("Opera detail URLs resolve to the slug, with or without a language", () => {
  assert.equal(extractOperaSlug("https://addons.opera.com/en/extensions/details/reader-view-2/"), "reader-view-2");
  assert.equal(extractOperaSlug("https://addons.opera.com/extensions/details/jiffy-reader"), "jiffy-reader");
  assert.equal(extractOperaSlug("https://addons.opera.com/en/extensions/details/"), undefined);
  assert.equal(extractOperaSlug("https://addons.opera.com/en/themes/details/some-theme/"), undefined);
  assert.equal(extractOperaSlug("https://example.com/en/extensions/details/x/"), undefined);
});

test("Opera endpoint is the per-slug download path", () => {
  assert.equal(operaDownloadEndpoint("reader-view-2"), "https://addons.opera.com/extensions/download/reader-view-2/");
});

test("malformed Edge and Opera store URLs fail with an example URL, before any fetch", async () => {
  await assert.rejects(
    downloadExtension("https://microsoftedge.microsoft.com/addons/detail/dark-reader", "/nonexistent"),
    /Edge Add-ons URL[\s\S]*addons\/detail\/<name>\/<id>/,
  );
  await assert.rejects(
    downloadExtension("https://addons.opera.com/en/extensions/details/", "/nonexistent"),
    /Opera add-ons URL[\s\S]*extensions\/details\/<name>\//,
  );
});
