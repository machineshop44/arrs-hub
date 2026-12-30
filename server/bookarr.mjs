import { getArrApiKey } from "./arr-api-keys.mjs";
import { loadWatchdogSettings } from "./watchdog-store.mjs";

export const DEFAULT_BOOKARR_URL = "http://127.0.0.1:8299";

export const BOOKARR_MEDIA = {
  ebook: "Ebook",
  audio: "Audiobook",
  comic: "Comic",
  any: "Any format",
};

const FORMATS = ["ebook", "audio", "comic"];
const OLID_RE = /^[A-Za-z0-9]{1,64}$/;

function fail(message, status = 502, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function clean(value, max) {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanAuthors(authors) {
  if (!Array.isArray(authors)) return [];
  return authors.map((a) => clean(a, 200)).filter(Boolean).slice(0, 20);
}

function titleKey(title) {
  return String(title || "").toLowerCase().replace(/^(the|a|an) (?=.)/, "");
}

function sameBook(a, b) {
  if (titleKey(a.title) !== titleKey(b.title)) return false;
  const x = a.authors?.[0];
  const y = b.authors?.[0];
  return !x || !y || String(x).toLowerCase() === String(y).toLowerCase();
}

function detailOf(body, status) {
  const detail = body?.detail;
  if (typeof detail === "string" && detail.trim()) return detail.trim().slice(0, 300);
  if (Array.isArray(detail) && detail[0]?.msg) return String(detail[0].msg).slice(0, 300);
  return `Bookarr returned HTTP ${status}`;
}

export function bookarrBaseUrl(resolver) {
  const resolved = String(resolver?.resolve?.("bookarr") || "").trim();
  return (resolved || DEFAULT_BOOKARR_URL).replace(/\/+$/, "");
}

function unreachableMessage(base) {
  let onCompanion = false;
  try {
    onCompanion = Boolean(loadWatchdogSettings().services?.bookarr?.restartPcId);
  } catch {
    onCompanion = false;
  }
  const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(base);
  if (onCompanion && loopback) {
    return "Bookarr runs on the Downloader PC. Set Bookarr’s Home URL to that PC’s LAN address so Hub can reach it.";
  }
  return `Could not reach Bookarr at ${base}. Is Bookarr running?`;
}

function client({ resolver, apiKey = getArrApiKey("bookarr"), fetchImpl = fetch }) {
  const key = String(apiKey || "").trim();
  if (!key) {
    throw fail("Add your Bookarr API key to search books.", 400, "bookarr_key_missing");
  }
  const base = bookarrBaseUrl(resolver);

  return async function call(path, { method = "GET", body, timeoutMs = 20_000 } = {}) {
    let res;
    try {
      res = await fetchImpl(`${base}/api${path}`, {
        method,
        headers: {
          "X-Api-Key": key,
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        // Never carry the API key to a redirect target.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err?.name === "TimeoutError") throw fail("Bookarr took too long to answer.", 504);
      throw fail(unreachableMessage(base), 502);
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (res.status === 401 || res.status === 403) {
      throw fail("Bookarr rejected the saved API key.", 400, "bookarr_key_invalid");
    }
    if (res.status === 421) {
      throw fail("Bookarr does not accept this address. Use http://127.0.0.1:8299 or add the host in Bookarr.", 502);
    }
    if (!res.ok) {
      const status = [400, 404, 409, 422, 429].includes(res.status) ? res.status : 502;
      throw fail(detailOf(json, res.status), status);
    }
    if (json == null) throw fail("Bookarr sent an unexpected response.", 502);
    return json;
  };
}

function heldFormats(work) {
  return FORMATS.filter((f) => work?.[f]);
}

function coverUrl(isbn) {
  const value = String(isbn || "");
  if (!/^[0-9Xx-]{10,17}$/.test(value)) return null;
  return `https://covers.openlibrary.org/b/isbn/${value}-M.jpg?default=false`;
}

export async function searchBookarr({ query, ...opts }) {
  const q = clean(query, 200);
  if (q.length < 2) throw fail("Enter at least 2 characters to search.", 400);
  const call = client(opts);
  const hits = await call(`/metadata/search?q=${encodeURIComponent(q)}`, { timeoutMs: 30_000 });
  if (!Array.isArray(hits)) throw fail("Bookarr sent an unexpected search response.");

  // Library and Wanted status are helpful but optional.
  const [works, wants] = await Promise.all([
    call("/works").catch(() => []),
    call("/wants").catch(() => []),
  ]);
  const workList = Array.isArray(works) ? works : [];
  const wantList = Array.isArray(wants) ? wants : [];
  const byOlid = new Map();
  for (const w of workList) if (w?.ids?.olid) byOlid.set(w.ids.olid, w);

  const results = hits
    .filter((h) => h && clean(h.title, 300))
    .slice(0, 30)
    .map((h, i) => {
      const title = clean(h.title, 300);
      const authors = cleanAuthors(h.authors);
      const olid = OLID_RE.test(String(h.ids?.olid || "")) ? String(h.ids.olid) : null;
      const book = { title, authors };
      const work = (olid && byOlid.get(olid)) || workList.find((w) => sameBook(book, w));
      const wanted = wantList
        .filter((w) => (work && w.work_id === work.id) || (!w.work_id && sameBook(book, w)))
        .map((w) => w.medium_preference)
        .filter((m) => Object.hasOwn(BOOKARR_MEDIA, m));
      const year = Number(h.raw?.first_publish_year);
      return {
        key: olid || `hit-${i}`,
        title,
        authors,
        year: Number.isInteger(year) && year > 0 ? String(year) : "",
        olid,
        coverUrl: coverUrl(h.ids?.isbn),
        available: heldFormats(work),
        wanted: [...new Set(wanted)],
      };
    });
  return { results };
}

export async function requestBookarr({ title, authors, medium, olid, downloadNow, ...opts }) {
  const cleanTitle = clean(title, 300);
  if (!cleanTitle) throw fail("Enter a title.", 400);
  if (typeof medium !== "string" || !Object.hasOwn(BOOKARR_MEDIA, medium)) {
    throw fail("Choose a format.", 400);
  }
  const call = client(opts);
  const body = { title: cleanTitle, authors: cleanAuthors(authors), medium };
  if (typeof olid === "string" && OLID_RE.test(olid)) body.olid = olid;

  const work = await call("/works", { method: "POST", body });
  const label = BOOKARR_MEDIA[medium];
  const name = work.title || cleanTitle;
  const held = heldFormats(work);
  const base = { workId: work.id, medium, available: held };

  if (medium === "any" ? held.length > 0 : held.includes(medium)) {
    return { ...base, status: "available", message: `“${name}” is already in your Bookarr library.` };
  }

  const wants = await call("/wants").catch(() => []);
  const want = (Array.isArray(wants) ? wants : []).find(
    (w) => w.work_id === work.id && (w.medium_preference === medium || w.medium_preference === "any"),
  );
  if (!want) {
    return { ...base, status: "added", message: `Added “${name}” to Bookarr.` };
  }
  const wanted = want.medium_preference;
  if (want.status === "pending") {
    return {
      ...base,
      wanted,
      status: "pending",
      message: `“${name}” is waiting for approval in Bookarr.`,
    };
  }
  const queued = {
    ...base,
    wanted,
    status: "wanted",
    message: `Added “${name}” (${label}) to Bookarr’s Wanted list.`,
  };
  if (downloadNow !== true) return queued;

  try {
    const grab = await call(`/wants/${Number(want.id)}/auto-search`, {
      method: "POST",
      timeoutMs: 120_000,
    });
    const to = grab?.client_name ? ` to ${grab.client_name}` : "";
    return { ...queued, status: "downloading", message: `Bookarr sent “${name}” (${label})${to}.` };
  } catch (err) {
    return { ...queued, message: `${queued.message} Download did not start: ${err.message}` };
  }
}
