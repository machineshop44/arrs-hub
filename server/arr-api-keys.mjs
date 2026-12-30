import { loadSyncSettings, saveSyncSettings } from "./config.mjs";
import {
  loadIntegrationsSettings,
  saveIntegrationsSettings,
} from "./integrations.mjs";

export const ARR_API_APP_IDS = [
  "sonarr",
  "radarr",
  "lidarr",
  "readarr",
  "prowlarr",
  "bazarr",
  "whisparr",
];

// Bookarr keeps its key here too, but is not a Servarr app, so it stays out of ARR_API_APP_IDS.
const CREDENTIAL_APP_IDS = [...ARR_API_APP_IDS, "bookarr"];

function storedKey(integrations, id) {
  if (id === "bookarr") return integrations.bookarr?.apiKey || "";
  return integrations.arr?.[id]?.apiKey || "";
}

function pickSecret(incoming, current) {
  if (typeof incoming !== "string") return current;
  const trimmed = incoming.trim();
  if (!trimmed) return current;
  if (trimmed.includes("…") || trimmed.includes("•")) return current;
  return trimmed;
}

function maskKey(key) {
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/** @param {string} id */
export function getArrApiKey(id) {
  const appId = String(id || "").trim();
  if (!CREDENTIAL_APP_IDS.includes(appId)) return "";
  if (appId === "sonarr" || appId === "radarr") {
    const sync = loadSyncSettings();
    return String(sync[appId]?.apiKey || "").trim();
  }
  const integrations = loadIntegrationsSettings();
  return String(storedKey(integrations, appId)).trim();
}

export function publicArrCredentials() {
  const sync = loadSyncSettings();
  const integrations = loadIntegrationsSettings();
  /** @type {Record<string, { apiKeySet: boolean }>} */
  const out = {};
  for (const id of CREDENTIAL_APP_IDS) {
    let key = "";
    if (id === "sonarr") key = sync.sonarr?.apiKey || "";
    else if (id === "radarr") key = sync.radarr?.apiKey || "";
    else key = storedKey(integrations, id);
    out[id] = { apiKeySet: Boolean(String(key).trim()) };
  }
  return out;
}

/**
 * @param {Record<string, string|undefined>} patch App id → api key (blank keeps saved)
 */
export function updateArrCredentials(patch = {}) {
  const sync = loadSyncSettings();
  let syncDirty = false;
  if (patch.sonarr !== undefined) {
    const next = pickSecret(patch.sonarr, sync.sonarr.apiKey);
    if (next !== sync.sonarr.apiKey) {
      sync.sonarr.apiKey = next;
      syncDirty = true;
    }
  }
  if (patch.radarr !== undefined) {
    const next = pickSecret(patch.radarr, sync.radarr.apiKey);
    if (next !== sync.radarr.apiKey) {
      sync.radarr.apiKey = next;
      syncDirty = true;
    }
  }
  if (syncDirty) saveSyncSettings(sync);

  const integrations = loadIntegrationsSettings();
  const arr = { ...(integrations.arr || {}) };
  let arrDirty = false;
  for (const id of CREDENTIAL_APP_IDS) {
    if (id === "sonarr" || id === "radarr" || id === "bookarr") continue;
    if (patch[id] === undefined) continue;
    const prev = arr[id]?.apiKey || "";
    const next = pickSecret(patch[id], prev);
    if (next !== prev) {
      arr[id] = { ...(arr[id] || {}), apiKey: next };
      arrDirty = true;
    }
  }
  const prevBookarr = integrations.bookarr?.apiKey || "";
  const nextBookarr = pickSecret(patch.bookarr, prevBookarr);
  if (arrDirty || nextBookarr !== prevBookarr) {
    saveIntegrationsSettings({
      ...integrations,
      arr,
      bookarr: { ...integrations.bookarr, apiKey: nextBookarr },
    });
  }
  return publicArrCredentials();
}

export function maskedArrCredentialsForDisplay() {
  const sync = loadSyncSettings();
  const integrations = loadIntegrationsSettings();
  /** @type {Record<string, { apiKey: string, apiKeySet: boolean }>} */
  const out = {};
  for (const id of CREDENTIAL_APP_IDS) {
    let key = "";
    if (id === "sonarr") key = sync.sonarr?.apiKey || "";
    else if (id === "radarr") key = sync.radarr?.apiKey || "";
    else key = storedKey(integrations, id);
    out[id] = {
      apiKey: key ? maskKey(key) : "",
      apiKeySet: Boolean(String(key).trim()),
    };
  }
  return out;
}
