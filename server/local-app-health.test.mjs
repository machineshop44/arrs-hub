import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  checkLocalAppHealth,
  healthUrlFromBase,
  isLocalAppId,
  readBookarrVersion,
} from "./local-app-health.mjs";

const seen = [];
const server = http.createServer((req, res) => {
  seen.push({ url: req.url, key: req.headers["x-api-key"] });
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/api/health") return res.end(JSON.stringify({ ok: true }));
  if (req.url === "/api/version" && req.headers["x-api-key"] === "test-key") {
    return res.end(JSON.stringify({ ok: true, version: "1.5.1" }));
  }
  res.statusCode = 401;
  res.end("{}");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

describe("local app health", () => {
  it("knows Media Home and Bookarr", () => {
    assert.equal(isLocalAppId("media-home"), true);
    assert.equal(isLocalAppId("bookarr"), true);
    assert.equal(isLocalAppId("sonarr"), false);
  });

  it("strips paths and query strings from health URLs", () => {
    assert.equal(healthUrlFromBase("http://h:1/x?apikey=y"), "http://h:1/api/health");
    assert.equal(healthUrlFromBase("companion://local"), "");
  });

  it("reports healthy apps and reads Bookarr's version with a header key", async () => {
    assert.equal((await checkLocalAppHealth("bookarr", base)).up, true);
    const v = await readBookarrVersion(base, "test-key");
    assert.equal(v.version, "1.5.1");
    assert.deepEqual(seen.at(-1), { url: "/api/version", key: "test-key" });
    assert.equal((await readBookarrVersion(base, "")).ok, false);
  });
});
