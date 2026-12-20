import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-auth-guard-"));
process.env.ARRS_HUB_DATA_DIR = dataDir;

const auth = await import("./hub-auth.mjs");
const guard = await import("./request-guard.mjs");
const { createAuthThrottle, THROTTLE_MAX_FAILS, THROTTLE_LOCK_MS } = await import(
  "./auth-throttle.mjs"
);

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const rand = () => crypto.randomBytes(16).toString("hex");

function fakeReq({ ip = "192.168.1.50", headers = {}, path: p = "/api/x", query = {}, method = "GET" } = {}) {
  return {
    method,
    path: p,
    query,
    headers,
    socket: { remoteAddress: ip },
  };
}

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    set(k, v) {
      this.headers[k.toLowerCase()] = v;
      return this;
    },
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  return res;
}

function run(mw, req) {
  const res = fakeRes();
  let nexted = false;
  mw(req, res, () => {
    nexted = true;
  });
  return { res, nexted };
}

describe("local request detection", () => {
  it("treats a direct loopback peer as local", () => {
    assert.equal(auth.isLocalHubRequest(fakeReq({ ip: "127.0.0.1" })), true);
    assert.equal(auth.isLocalHubRequest(fakeReq({ ip: "::ffff:127.0.0.1" })), true);
    assert.equal(auth.isLocalHubRequest(fakeReq({ ip: "::1" })), true);
  });

  it("does not trust a loopback peer that carries proxy headers (reverse proxy)", () => {
    for (const h of ["x-forwarded-for", "x-real-ip", "x-forwarded-host", "forwarded"]) {
      assert.equal(
        auth.isLocalHubRequest(fakeReq({ ip: "127.0.0.1", headers: { [h]: "203.0.113.9" } })),
        false,
        h,
      );
    }
  });

  it("never treats LAN or empty peers as local", () => {
    assert.equal(auth.isLocalHubRequest(fakeReq({ ip: "192.168.1.5" })), false);
    assert.equal(auth.isLocalHubRequest(fakeReq({ ip: "" })), false);
  });

  it("keys throttling on the proxy-appended hop behind a same-PC proxy", () => {
    const req = fakeReq({
      ip: "127.0.0.1",
      headers: { "x-forwarded-for": "10.0.0.9, 203.0.113.7" },
    });
    assert.equal(auth.throttleKeyForRequest(req), "203.0.113.7");
    assert.equal(auth.throttleKeyForRequest(fakeReq({ ip: "192.168.1.8" })), "192.168.1.8");
  });
});

describe("DNS rebinding / cross-site guard for local requests", () => {
  const ok = (headers, method = "GET") =>
    guard.checkLoopbackRequestOrigin({ method, headers }).ok;

  it("accepts the Electron UI and local tools", () => {
    assert.equal(ok({ host: "127.0.0.1:3000" }), true);
    assert.equal(ok({ host: "localhost:3847" }), true);
    assert.equal(ok({ host: "[::1]:3000" }), true);
    assert.equal(
      ok({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" }, "PUT"),
      true,
    );
  });

  it("rejects a rebound hostname reaching loopback", () => {
    const verdict = guard.checkLoopbackRequestOrigin({
      method: "GET",
      headers: { host: "attacker.example:3000" },
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.status, 421);
  });

  it("rejects cross-origin and cross-site browser requests", () => {
    assert.equal(ok({ host: "127.0.0.1:3000", origin: "https://evil.example" }, "POST"), false);
    assert.equal(ok({ host: "127.0.0.1:3000", origin: "null" }, "POST"), false);
    assert.equal(ok({ host: "127.0.0.1:3000", "sec-fetch-site": "cross-site" }), false);
    assert.equal(ok({ host: "127.0.0.1:3000", "sec-fetch-site": "same-site" }, "POST"), false);
  });

  it("only guards local requests (remote callers use the token)", () => {
    const remote = run(
      guard.localRequestGuard,
      fakeReq({ ip: "192.168.1.9", headers: { host: "hub.example" } }),
    );
    assert.equal(remote.nexted, true);
    const local = run(
      guard.localRequestGuard,
      fakeReq({ ip: "127.0.0.1", headers: { host: "attacker.example" } }),
    );
    assert.equal(local.nexted, false);
    assert.equal(local.res.statusCode, 421);
  });

  it("sets baseline security headers and no-store on API responses", () => {
    const { res, nexted } = run(guard.securityHeaders, fakeReq({ path: "/api/hub-auth/settings" }));
    assert.equal(nexted, true);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["x-frame-options"], "DENY");
    assert.match(res.headers["content-security-policy"], /frame-ancestors 'none'/);
  });
});

describe("Hub token handling", () => {
  const token = rand();
  before(() => {
    auth.updateHubAuthSettings({ apiToken: token, requireTokenForRemote: true });
  });
  it("accepts the token only from headers outside the media route", () => {
    const viaQuery = fakeReq({ path: "/api/arr/credentials", query: { hubToken: token, token } });
    assert.equal(auth.readHubApiToken(viaQuery), "");
    assert.equal(run(auth.requireHubAuth, viaQuery).res.statusCode, 401);

    const viaHeader = fakeReq({ path: "/api/arr/credentials", headers: { "x-arrs-hub-token": token } });
    assert.equal(run(auth.requireHubAuth, viaHeader).nexted, true);
    const viaBearer = fakeReq({ path: "/api/x", headers: { authorization: `Bearer ${token}` } });
    assert.equal(run(auth.requireHubAuth, viaBearer).nexted, true);
  });

  it("still accepts the legacy query token on the media stream route only", () => {
    const media = fakeReq({ path: "/api/workouts/media/123", query: { hubToken: token } });
    assert.equal(run(auth.requireHubAuth, media).nexted, true);
  });

  it("rejects a wrong token", () => {
    const bad = fakeReq({ headers: { "x-arrs-hub-token": rand() } });
    const { res, nexted } = run(auth.requireHubAuth, bad);
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 401);
  });

  it("does not require a token for direct localhost", () => {
    assert.equal(run(auth.requireHubAuth, fakeReq({ ip: "127.0.0.1" })).nexted, true);
  });

  it("requires a token for a proxied (forwarded) loopback request", () => {
    const proxied = fakeReq({ ip: "127.0.0.1", headers: { "x-forwarded-for": "203.0.113.4" } });
    assert.equal(run(auth.requireHubAuth, proxied).nexted, false);
  });

  it("signed media URLs authorise exactly one path until they expire", () => {
    const p = "/api/workouts/media/4242";
    const signed = auth.signMediaPath(p);
    assert.ok(signed);
    const q = { exp: String(signed.exp), sig: signed.sig };
    assert.equal(run(auth.requireHubAuth, fakeReq({ path: p, query: q })).nexted, true);
    // other path
    assert.equal(
      run(auth.requireHubAuth, fakeReq({ path: "/api/workouts/media/4243", query: q })).nexted,
      false,
    );
    // not on non-media routes
    assert.equal(run(auth.requireHubAuth, fakeReq({ path: "/api/arr/credentials", query: q })).nexted, false);
    // expired
    const old = auth.signMediaPath(p, 1000, Date.now() - 5000);
    assert.equal(auth.verifyMediaSignature(p, old.exp, old.sig), false);
    // tampered
    assert.equal(
      auth.verifyMediaSignature(p, signed.exp, `${signed.sig.slice(0, -1)}${signed.sig.endsWith("0") ? "1" : "0"}`),
      false,
    );
  });

  it("signed URLs die when the token rotates", () => {
    const p = "/api/workouts/media/777";
    const signed = auth.signMediaPath(p);
    auth.updateHubAuthSettings({ apiToken: rand() });
    assert.equal(auth.verifyMediaSignature(p, signed.exp, signed.sig), false);
    auth.updateHubAuthSettings({ apiToken: token });
  });
});

describe("failed-token throttle", () => {
  it("locks a client after repeated wrong tokens and expires", () => {
    let t = 1_000_000;
    const th = createAuthThrottle({ file: null, now: () => t });
    for (let i = 0; i < THROTTLE_MAX_FAILS - 1; i++) th.recordFailure("203.0.113.1");
    assert.equal(th.check("203.0.113.1").locked, false);
    th.recordFailure("203.0.113.1");
    const lock = th.check("203.0.113.1");
    assert.equal(lock.locked, true);
    assert.ok(lock.retryAfterSec > 0);
    assert.equal(th.check("203.0.113.2").locked, false);
    t += THROTTLE_LOCK_MS + 1;
    assert.equal(th.check("203.0.113.1").locked, false);
  });

  it("persists lockouts across restarts", () => {
    const file = path.join(dataDir, `throttle-${rand()}.json`);
    let t = 5_000_000;
    const a = createAuthThrottle({ file, now: () => t });
    for (let i = 0; i < THROTTLE_MAX_FAILS; i++) a.recordFailure("198.51.100.7");
    const b = createAuthThrottle({ file, now: () => t });
    assert.equal(b.check("198.51.100.7").locked, true);
  });

  it("returns 429 from requireHubAuth once locked, even for a valid token", () => {
    const token = rand();
    auth.updateHubAuthSettings({ apiToken: token });
    const ip = "198.51.100.200";
    let last;
    for (let i = 0; i < THROTTLE_MAX_FAILS; i++) {
      last = run(auth.requireHubAuth, fakeReq({ ip, headers: { "x-arrs-hub-token": rand() } }));
    }
    assert.equal(last.res.statusCode, 401);
    const locked = run(auth.requireHubAuth, fakeReq({ ip, headers: { "x-arrs-hub-token": token } }));
    assert.equal(locked.nexted, false);
    assert.equal(locked.res.statusCode, 429);
    assert.ok(locked.res.headers["retry-after"]);
  });

  it("does not count requests that carry no token", () => {
    const ip = "198.51.100.201";
    for (let i = 0; i < THROTTLE_MAX_FAILS + 5; i++) {
      run(auth.requireHubAuth, fakeReq({ ip }));
    }
    const { res } = run(auth.requireHubAuth, fakeReq({ ip }));
    assert.equal(res.statusCode, 401);
  });
});
