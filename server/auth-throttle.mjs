/**
 * Failed Hub-token attempt throttle (per client IP), persisted so a Hub
 * restart does not reset an attacker's lockout.
 *
 * 20 wrong tokens inside 5 minutes -> that client is locked for 5 minutes.
 * Local (loopback) callers never reach this.
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.mjs";

export const THROTTLE_MAX_FAILS = 20;
export const THROTTLE_WINDOW_MS = 5 * 60 * 1000;
export const THROTTLE_LOCK_MS = 5 * 60 * 1000;
const MAX_TRACKED = 2000;

/**
 * @param {{ file?: string|null, now?: () => number }} [opts]
 */
export function createAuthThrottle(opts = {}) {
  const file = opts.file === undefined
    ? path.join(DATA_DIR, "hub-auth-throttle.json")
    : opts.file;
  const now = opts.now || (() => Date.now());
  /** @type {Map<string, { fails: number[], lockedUntil: number }>} */
  const entries = new Map();

  try {
    if (file && fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const [ip, e] of Object.entries(raw?.entries || {})) {
        entries.set(ip, {
          fails: Array.isArray(e.fails) ? e.fails.map(Number).filter(Number.isFinite) : [],
          lockedUntil: Number(e.lockedUntil) || 0,
        });
      }
    }
  } catch {
    // start clean
  }

  function prune(t) {
    for (const [ip, e] of entries) {
      e.fails = e.fails.filter((ts) => t - ts < THROTTLE_WINDOW_MS);
      if (!e.fails.length && e.lockedUntil <= t) entries.delete(ip);
    }
    while (entries.size > MAX_TRACKED) {
      entries.delete(entries.keys().next().value);
    }
  }

  function persist() {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ entries: Object.fromEntries(entries) }),
        "utf8",
      );
      fs.renameSync(tmp, file);
    } catch {
      // best effort
    }
  }

  return {
    check(ip) {
      const t = now();
      const e = entries.get(ip);
      if (e && e.lockedUntil > t) {
        return { locked: true, retryAfterSec: Math.max(1, Math.ceil((e.lockedUntil - t) / 1000)) };
      }
      return { locked: false, retryAfterSec: 0 };
    },
    recordFailure(ip) {
      const t = now();
      prune(t);
      const e = entries.get(ip) || { fails: [], lockedUntil: 0 };
      e.fails.push(t);
      if (e.fails.length >= THROTTLE_MAX_FAILS) {
        e.lockedUntil = t + THROTTLE_LOCK_MS;
        e.fails = [];
      }
      entries.set(ip, e);
      persist();
    },
    recordSuccess(ip) {
      if (entries.delete(ip)) persist();
    },
    size: () => entries.size,
  };
}

let singleton = null;
export function getAuthThrottle() {
  if (!singleton) singleton = createAuthThrottle();
  return singleton;
}
