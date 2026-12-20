/**
 * Request guards that run before any route:
 *
 *  - localRequestGuard: DNS-rebinding / cross-site protection for requests that
 *    arrive on loopback (those are trusted without a token, so a malicious web
 *    page rebinding its hostname to 127.0.0.1 must not be able to use them).
 *  - securityHeaders: baseline response headers.
 */
import { isLocalHubRequest } from "./hub-auth.mjs";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function extraAllowedHosts() {
  return String(process.env.ARRS_HUB_ALLOWED_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** Split `Host` into hostname (lowercase, no port / brackets). */
export function hostnameOf(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end > 0 ? raw.slice(1, end) : "";
  }
  return raw.replace(/:\d+$/, "");
}

export function isLoopbackHostname(name) {
  if (!name) return false;
  return (
    name === "localhost" ||
    name === "127.0.0.1" ||
    name === "::1" ||
    name.endsWith(".localhost") ||
    extraAllowedHosts().includes(name)
  );
}

/**
 * @param {{ method?: string, headers: Record<string, string|string[]|undefined> }} req
 * @returns {{ ok: true } | { ok: false, status: number, error: string }}
 */
export function checkLoopbackRequestOrigin(req) {
  const host = String(req.headers.host || "");
  if (!isLoopbackHostname(hostnameOf(host))) {
    return {
      ok: false,
      status: 421,
      error: "Rejected: unexpected Host header for a local request (DNS rebinding protection).",
    };
  }

  const origin = req.headers.origin;
  if (typeof origin === "string" && origin) {
    let originHost = "";
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      originHost = "";
    }
    if (origin === "null" || !originHost || originHost !== host.toLowerCase()) {
      return { ok: false, status: 403, error: "Rejected: cross-origin request to the local Hub." };
    }
  }

  const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (site === "cross-site") {
    return { ok: false, status: 403, error: "Rejected: cross-site request to the local Hub." };
  }
  if (site === "same-site" && !SAFE_METHODS.has(String(req.method || "GET").toUpperCase())) {
    return { ok: false, status: 403, error: "Rejected: cross-origin write to the local Hub." };
  }
  return { ok: true };
}

export function localRequestGuard(req, res, next) {
  if (!isLocalHubRequest(req)) {
    next();
    return;
  }
  const verdict = checkLoopbackRequestOrigin(req);
  if (!verdict.ok) {
    res.status(verdict.status).json({ error: verdict.error });
    return;
  }
  next();
}

export function securityHeaders(req, res, next) {
  // API responses can carry tokens/settings; routes that want caching (image
  // proxies) override this with their own Cache-Control.
  if (String(req.path || "").startsWith("/api")) {
    res.setHeader("Cache-Control", "no-store");
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      // Posters/covers come from the user's own services and Plex/Tautulli proxies.
      "img-src 'self' data: blob: http: https:",
      "media-src 'self' blob: http: https:",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "script-src 'self'",
      "font-src 'self' data: https://fonts.gstatic.com",
      "connect-src 'self' http: https: ws: wss:",
    ].join("; "),
  );
  next();
}
