/**
 * Hub API token for non-localhost callers (Mobile / LAN / WAN on :3000).
 * Photo-dump keeps its own key (X-Arrs-Hub-Key). This token uses X-Arrs-Hub-Token.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, ensureDataDirs } from "./config.mjs";
import { getAuthThrottle } from "./auth-throttle.mjs";

export const HUB_AUTH_SETTINGS_PATH = path.join(DATA_DIR, "hub-auth-settings.json");

function randomToken() {
  return crypto.randomBytes(24).toString("hex");
}

function maskToken(token) {
  if (!token) return "";
  if (token.length <= 8) return "••••••••";
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

export function defaultHubAuthSettings() {
  return {
    /** Empty until generated — remote callers blocked until set (except public routes). */
    apiToken: "",
    /** When true, require token for non-local. When false, legacy open LAN (not recommended). */
    requireTokenForRemote: true,
  };
}

function atomicWriteJson(filePath, value) {
  ensureDataDirs();
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

export function loadHubAuthSettings() {
  ensureDataDirs();
  if (!fs.existsSync(HUB_AUTH_SETTINGS_PATH)) {
    const defaults = defaultHubAuthSettings();
    // First run: mint a token so remote is locked once Settings is opened / health reports set.
    defaults.apiToken = randomToken();
    atomicWriteJson(HUB_AUTH_SETTINGS_PATH, defaults);
    return defaults;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(HUB_AUTH_SETTINGS_PATH, "utf8"));
    const defaults = defaultHubAuthSettings();
    return {
      ...defaults,
      ...raw,
      apiToken: typeof raw.apiToken === "string" ? raw.apiToken : "",
      requireTokenForRemote: raw.requireTokenForRemote !== false,
    };
  } catch {
    return defaultHubAuthSettings();
  }
}

export function saveHubAuthSettings(settings) {
  atomicWriteJson(HUB_AUTH_SETTINGS_PATH, settings);
  return settings;
}

export function publicHubAuthSettings(settings = loadHubAuthSettings()) {
  return {
    apiToken: settings.apiToken ? maskToken(settings.apiToken) : "",
    apiTokenSet: Boolean(String(settings.apiToken || "").trim()),
    requireTokenForRemote: settings.requireTokenForRemote !== false,
  };
}

/**
 * @param {Record<string, unknown>} patch
 * @param {{ rotateToken?: boolean }} [opts]
 */
export function updateHubAuthSettings(patch = {}, opts = {}) {
  const current = loadHubAuthSettings();
  let apiToken = current.apiToken;
  if (opts.rotateToken || patch.rotateToken === true) {
    apiToken = randomToken();
  } else if (typeof patch.apiToken === "string") {
    const trimmed = patch.apiToken.trim();
    if (trimmed && !trimmed.includes("…") && !trimmed.includes("•")) {
      apiToken = trimmed;
    }
  }
  const next = {
    apiToken,
    requireTokenForRemote:
      patch.requireTokenForRemote !== undefined
        ? Boolean(patch.requireTokenForRemote)
        : current.requireTokenForRemote !== false,
  };
  return saveHubAuthSettings(next);
}

export function verifyHubApiToken(provided) {
  const settings = loadHubAuthSettings();
  const expected = String(settings.apiToken || "").trim();
  if (!expected) return false;
  const got = String(provided || "").trim();
  if (!got) return false;
  const a = crypto.createHash("sha256").update(got, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function clientRemoteIp(req) {
  const raw = req.socket?.remoteAddress || req.connection?.remoteAddress || "";
  return String(raw).replace(/^::ffff:/i, "");
}

const FORWARDED_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "forwarded",
];

/**
 * A loopback peer that carries proxy headers is a reverse proxy (nginx, IIS,
 * Cloudflare tunnel) relaying a REMOTE client — it must not inherit localhost
 * trust.
 */
export function hasForwardedHeaders(req) {
  return FORWARDED_HEADERS.some((name) => {
    const value = req.headers?.[name];
    return typeof value === "string" ? value.trim() !== "" : Boolean(value);
  });
}

export function isLoopbackPeer(req) {
  const ip = clientRemoteIp(req);
  return ip === "127.0.0.1" || ip === "::1";
}

/**
 * Fail-closed: only a direct loopback connection counts as local (never empty
 * IP, never a proxied request).
 */
export function isLocalHubRequest(req) {
  return isLoopbackPeer(req) && !hasForwardedHeaders(req);
}

/**
 * Best-effort client identity for throttling. Behind a same-PC reverse proxy
 * the peer is loopback, so use the proxy-appended (right-most) forwarded hop.
 */
export function throttleKeyForRequest(req) {
  const peer = clientRemoteIp(req) || "unknown";
  if (!isLoopbackPeer(req)) return peer;
  const xff = req.headers?.["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1].replace(/^::ffff:/i, "");
  }
  return peer;
}

const MEDIA_PATH_PREFIX = "/api/workouts/media/";

/** The only route where a query-string credential is honoured (VLC cannot set headers). */
export function isMediaStreamPath(pathname) {
  return String(pathname || "").startsWith(MEDIA_PATH_PREFIX);
}

function mediaSigningKey() {
  const token = String(loadHubAuthSettings().apiToken || "").trim();
  if (!token) return null;
  return crypto.createHash("sha256").update(`media-url-v1:${token}`, "utf8").digest();
}

function mediaSignature(key, pathname, exp) {
  return crypto.createHmac("sha256", key).update(`${pathname}\n${exp}`, "utf8").digest("hex");
}

export const MEDIA_URL_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Short-lived HMAC for a media path. Append as `?exp=<ms>&sig=<hex>`; it
 * authorises only that exact path until `exp`, and dies when the token rotates.
 * @returns {{ exp: number, sig: string } | null}
 */
export function signMediaPath(pathname, ttlMs = MEDIA_URL_TTL_MS, now = Date.now()) {
  const key = mediaSigningKey();
  if (!key) return null;
  const exp = now + ttlMs;
  return { exp, sig: mediaSignature(key, pathname, exp) };
}

export function verifyMediaSignature(pathname, exp, sig, now = Date.now()) {
  const key = mediaSigningKey();
  if (!key) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < now || expNum > now + 7 * 24 * 60 * 60 * 1000) {
    return false;
  }
  const given = String(sig || "");
  if (!/^[0-9a-f]{64}$/i.test(given)) return false;
  const want = mediaSignature(key, pathname, expNum);
  try {
    return crypto.timingSafeEqual(Buffer.from(want, "hex"), Buffer.from(given, "hex"));
  } catch {
    return false;
  }
}

/**
 * Token from headers (X-Arrs-Hub-Token / Bearer). A query-string token
 * (`hubToken` / `token`) is honoured ONLY on the workout media stream route so
 * tokens never land in URLs/logs/Referer for any other API.
 */
export function readHubApiToken(req) {
  const header = req.headers["x-arrs-hub-token"];
  if (typeof header === "string" && header.trim()) return header.trim();
  const auth = req.headers.authorization;
  if (typeof auth === "string" && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, "").trim();
  }
  if (!isMediaStreamPath(req.path)) return "";
  const q = req.query || {};
  const fromQuery =
    (typeof q.hubToken === "string" && q.hubToken.trim()) ||
    (typeof q.token === "string" && q.token.trim()) ||
    "";
  return fromQuery;
}

/**
 * Express middleware: localhost OR valid Hub token (OR signed media URL).
 * Failed token attempts from one client are throttled (persisted lockout).
 * Skip for routes registered before this middleware.
 */
export function requireHubAuth(req, res, next) {
  if (isLocalHubRequest(req)) {
    next();
    return;
  }
  const settings = loadHubAuthSettings();
  if (settings.requireTokenForRemote === false) {
    next();
    return;
  }
  if (!String(settings.apiToken || "").trim()) {
    res.status(503).json({
      error: "Hub API token is not configured. Generate one in Settings (localhost).",
    });
    return;
  }

  const throttle = getAuthThrottle();
  const key = throttleKeyForRequest(req);
  const lock = throttle.check(key);
  if (lock.locked) {
    res.set("Retry-After", String(lock.retryAfterSec));
    res.status(429).json({
      error: `Too many failed Hub token attempts. Try again in ${lock.retryAfterSec}s.`,
    });
    return;
  }

  if (
    isMediaStreamPath(req.path) &&
    req.query?.sig &&
    verifyMediaSignature(req.path, req.query.exp, req.query.sig)
  ) {
    next();
    return;
  }

  const provided = readHubApiToken(req);
  if (!verifyHubApiToken(provided)) {
    // Only guesses (a token was supplied) count; a client with no token yet
    // gets a plain 401 so a misconfigured phone cannot lock itself out.
    if (provided || req.query?.sig) throttle.recordFailure(key);
    res.status(401).json({
      error: "Invalid or missing Hub API token (X-Arrs-Hub-Token).",
    });
    return;
  }
  throttle.recordSuccess(key);
  next();
}
