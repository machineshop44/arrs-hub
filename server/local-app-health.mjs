/**
 * Health checks for Media Home and Bookarr.
 *
 * Both apps listen on their own PC by default and reject unknown Host headers
 * (HTTP 421). Hub therefore probes GET /api/health on the configured URL when
 * that URL is reachable, and Companion probes http://127.0.0.1:<port>/api/health
 * on the Downloader PC. Bookarr's optional API key is sent only as X-Api-Key
 * when reading /api/version — never in a URL, log line, or git.
 */

export const LOCAL_APP_IDS = ["media-home", "bookarr"];

export const LOCAL_APP_DEFAULT_PORTS = {
  "media-home": 8789,
  bookarr: 8299,
};

export function isLocalAppId(id) {
  return LOCAL_APP_IDS.includes(String(id || "").trim());
}

export function defaultPortForLocalApp(id) {
  return LOCAL_APP_DEFAULT_PORTS[String(id || "").trim()] || 0;
}

function withProtocol(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
}

/** Origin + /api/health. Drops any path, query, or hash so keys never ride in the URL. */
export function healthUrlFromBase(rawUrl) {
  try {
    const url = new URL(withProtocol(rawUrl));
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.username = "";
    url.password = "";
    url.pathname = "/api/health";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

export function versionUrlFromBase(rawUrl) {
  try {
    const url = new URL(withProtocol(rawUrl));
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.username = "";
    url.password = "";
    url.pathname = "/api/version";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

export function loopbackBaseUrl(id, port) {
  const resolved = Number(port) || defaultPortForLocalApp(id);
  if (!resolved) return "";
  return `http://127.0.0.1:${resolved}`;
}

function redactSecrets(text) {
  return String(text || "")
    .replace(/([?&](?:api[_-]?key|apikey|token|x-api-key)=)[^&\s]+/gi, "$1***")
    .replace(/(X-Api-Key\s*[:=]\s*)\S+/gi, "$1***");
}

async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * GET /api/health. Media Home returns name/version; Bookarr returns { ok: true }.
 * @returns {Promise<{ up: boolean, latencyMs: number|null, message: string, version: string|null, name: string|null }>}
 */
export async function checkLocalAppHealth(id, baseUrl, timeoutMs = 4000) {
  const healthUrl = healthUrlFromBase(baseUrl);
  if (!healthUrl) {
    return {
      up: false,
      latencyMs: null,
      message: "Invalid URL",
      version: null,
      name: null,
    };
  }
  const started = Date.now();
  try {
    const res = await fetch(healthUrl, {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - started;
    if (res.status === 421) {
      return {
        up: false,
        latencyMs,
        message: "HTTP 421 — host header rejected (use localhost / 127.0.0.1, or check via Companion)",
        version: null,
        name: null,
      };
    }
    const data = await readJson(res);
    if (!res.ok || data?.ok !== true) {
      return {
        up: false,
        latencyMs,
        message: `Health HTTP ${res.status}`,
        version: null,
        name: null,
      };
    }
    const version = data?.version ? String(data.version) : null;
    const name = data?.name ? String(data.name) : null;
    const label = data?.version_label ? String(data.version_label) : version;
    return {
      up: true,
      latencyMs,
      message: label ? `Healthy · ${label}` : "Healthy",
      version,
      name,
    };
  } catch (err) {
    return {
      up: false,
      latencyMs: Date.now() - started,
      message: redactSecrets(err instanceof Error ? err.message : String(err)),
      version: null,
      name: null,
    };
  }
}

/**
 * Optional Bookarr version read. Key goes in X-Api-Key only.
 * Never logs or returns the key.
 */
export async function readBookarrVersion(baseUrl, apiKey, timeoutMs = 4000) {
  const key = String(apiKey || "").trim();
  if (!key) {
    return { ok: false, version: null, message: "No Bookarr API key configured" };
  }
  const versionUrl = versionUrlFromBase(baseUrl);
  if (!versionUrl) {
    return { ok: false, version: null, message: "Invalid URL" };
  }
  try {
    const res = await fetch(versionUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/json",
        "X-Api-Key": key,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await readJson(res);
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        version: null,
        message: `Version HTTP ${res.status}`,
      };
    }
    const version = data?.version ? String(data.version) : null;
    return {
      ok: Boolean(version),
      version,
      message: version ? `Bookarr ${version}` : "Version missing",
    };
  } catch (err) {
    return {
      ok: false,
      version: null,
      message: redactSecrets(err instanceof Error ? err.message : String(err)),
    };
  }
}
