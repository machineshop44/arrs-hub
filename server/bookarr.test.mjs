import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.ARRS_HUB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bookarr-"));

const { searchBookarr, requestBookarr, bookarrBaseUrl } = await import("./bookarr.mjs");
const { ARR_API_APP_IDS, getArrApiKey, updateArrCredentials } = await import("./arr-api-keys.mjs");

const { loadIntegrationsSettings, updateIntegrationsSettings } = await import("./integrations.mjs");

function fake(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}`;
    calls.push({ key, url: u, init, body: init.body ? JSON.parse(init.body) : undefined });
    const route = routes[key];
    if (!route) return new Response(JSON.stringify({ detail: "nope" }), { status: 404 });
    const [status, body] = Array.isArray(route) && typeof route[0] === "number" ? route : [200, route];
    return new Response(JSON.stringify(body), { status });
  };
  return { calls, opts: { apiKey: "k", fetchImpl } };
}

const work = { id: 7, title: "Dune", authors: ["Frank Herbert"], ebook: null, audio: null, comic: null, ids: {} };
const want = { id: 3, title: "Dune", authors: ["Frank Herbert"], status: "approved", medium_preference: "audio", work_id: 7 };

describe("bookarr", () => {
  it("stores the Bookarr key without treating it as a Servarr app", () => {
    updateArrCredentials({ bookarr: "secret-bookarr-key" });
    assert.equal(getArrApiKey("bookarr"), "secret-bookarr-key");
    assert.equal(ARR_API_APP_IDS.includes("bookarr"), false);
    assert.equal(loadIntegrationsSettings().bookarr.apiKey, "secret-bookarr-key");
    updateIntegrationsSettings({ ombi: { baseUrl: "http://localhost:3579" } });
    assert.equal(getArrApiKey("bookarr"), "secret-bookarr-key");
  });

  it("falls back to the local Bookarr address", () => {
    assert.equal(bookarrBaseUrl({ resolve: () => "" }), "http://127.0.0.1:8299");
    assert.equal(bookarrBaseUrl({ resolve: () => "http://localhost:9000/" }), "http://localhost:9000");
  });

  it("maps search hits and marks library status", async () => {
    const { calls, opts } = fake({
      "GET /api/metadata/search": [
        { title: "Dune", authors: ["Frank Herbert"], ids: { olid: "OL1W", isbn: "9780441013593" }, raw: { first_publish_year: 1965 } },
      ],
      "GET /api/works": [{ ...work, ebook: { path: "x" }, ids: { olid: "OL1W" } }],
      "GET /api/wants": [want],
    });
    const { results } = await searchBookarr({ query: "dune", ...opts });
    assert.equal(calls[0].init.headers["X-Api-Key"], "k");
    assert.equal(calls[0].init.redirect, "manual");
    assert.equal(calls[0].url.searchParams.get("q"), "dune");
    assert.equal(results[0].year, "1965");
    assert.deepEqual(results[0].available, ["ebook"]);
    assert.deepEqual(results[0].wanted, ["audio"]);
    assert.match(results[0].coverUrl, /9780441013593/);
  });

  it("adds the chosen format and downloads it", async () => {
    const { calls, opts } = fake({
      "POST /api/works": work,
      "GET /api/wants": [want],
      "POST /api/wants/3/auto-search": { client_name: "qBittorrent" },
    });
    const out = await requestBookarr({
      title: "Dune", authors: ["Frank Herbert"], medium: "audio", olid: "OL1W", downloadNow: true, ...opts,
    });
    assert.deepEqual(calls[0].body, { title: "Dune", authors: ["Frank Herbert"], medium: "audio", olid: "OL1W" });
    assert.equal(out.status, "downloading");
    assert.match(out.message, /qBittorrent/);
  });

  it("keeps the book wanted when no release is found", async () => {
    const { opts } = fake({
      "POST /api/works": work,
      "GET /api/wants": [want],
      "POST /api/wants/3/auto-search": [404, { detail: "No suitable release" }],
    });
    const out = await requestBookarr({ title: "Dune", medium: "audio", downloadNow: true, ...opts });
    assert.equal(out.status, "wanted");
    assert.match(out.message, /No suitable release/);
  });

  it("does not download a format already held", async () => {
    const { calls, opts } = fake({ "POST /api/works": { ...work, comic: { path: "x" } } });
    const out = await requestBookarr({ title: "Dune", medium: "comic", downloadNow: true, ...opts });
    assert.equal(out.status, "available");
    assert.equal(calls.length, 1);
  });

  it("rejects bad input and reports key problems", async () => {
    const { opts } = fake({ "GET /api/metadata/search": [401, { detail: "Missing or invalid API key" }] });
    await assert.rejects(requestBookarr({ title: "Dune", medium: "toString", ...opts }), /format/);
    await assert.rejects(searchBookarr({ query: "dune", ...opts, apiKey: "" }), { code: "bookarr_key_missing" });
    await assert.rejects(searchBookarr({ query: "dune", ...opts }), { code: "bookarr_key_invalid", status: 400 });
  });
});
