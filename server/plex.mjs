import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DATA_DIR, ensureDataDirs } from "./config.mjs";
import { signMediaPath } from "./hub-auth.mjs";
import {
  loadWorkoutSettings,
  normalizePlexBaseUrl,
  saveWorkoutSettings,
} from "./workout-store.mjs";

const PLEX_PRODUCT = "Arrs Hub";
const CLIENT_ID_PATH = path.join(DATA_DIR, "plex-client-id");
/** Stable id for media proxy / transcode (OAuth client id can 503 part downloads). */
const PLEX_MEDIA_CLIENT_ID = "arrs-hub-media";

/** EBML / Matroska file magic (`1A 45 DF A3`). */
const MATROSKA_EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/** Cached `ffmpeg` path (null = missing, undefined = not probed). */
let cachedFfmpegPath;


/** @type {Map<string, { code: string, expiresAt: number }>} */
const pendingPins = new Map();

/**
 * Stable client id for plex.tv OAuth + local PMS calls (persisted in data/).
 */
export function getPlexClientId() {
  ensureDataDirs();
  if (fs.existsSync(CLIENT_ID_PATH)) {
    const existing = fs.readFileSync(CLIENT_ID_PATH, "utf8").trim();
    if (existing) return existing;
  }
  const id = crypto.randomUUID();
  fs.writeFileSync(CLIENT_ID_PATH, `${id}\n`, "utf8");
  return id;
}

function plexHeaders(extra = {}) {
  return {
    Accept: "application/json",
    "X-Plex-Product": PLEX_PRODUCT,
    "X-Plex-Client-Identifier": getPlexClientId(),
    "X-Plex-Device-Name": PLEX_PRODUCT,
    "X-Plex-Platform": "Windows",
    "X-Plex-Device": "PC",
    ...extra,
  };
}

/**
 * @param {string} baseUrl
 * @param {string} token
 * @param {string} apiPath
 * @param {{ method?: string, query?: Record<string, string|number|boolean|undefined|null>, headers?: Record<string,string> }} [options]
 */
async function plexFetch(baseUrl, token, apiPath, options = {}) {
  const url = new URL(apiPath, `${normalizePlexBaseUrl(baseUrl)}/`);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  if (token) url.searchParams.set("X-Plex-Token", token);

  const res = await fetch(url, {
    method: options.method || "GET",
    headers: {
      ...plexHeaders({
        "X-Plex-Token": token,
        ...(options.headers ?? {}),
      }),
    },
    signal: AbortSignal.timeout(20000),
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const detail =
      json?.error ||
      json?.message ||
      text.slice(0, 240) ||
      `HTTP ${res.status}`;
    throw new Error(`Plex ${apiPath} failed: ${detail}`);
  }

  return json;
}

function mediaContainer(json) {
  return json?.MediaContainer ?? json ?? {};
}

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

export function getWorkoutConfig() {
  const settings = loadWorkoutSettings();
  return {
    ...settings,
    plexBaseUrl: normalizePlexBaseUrl(settings.plexBaseUrl),
  };
}

/** Public workout settings shape (token masked). */
export function publicWorkoutSettings(settings = getWorkoutConfig()) {
  const token = settings.plexToken?.trim() || "";
  return {
    ...settings,
    plexToken: token ? maskSecret(token) : "",
    plexTokenSet: Boolean(token),
    plexUsername: settings.plexUsername || "",
  };
}

function maskSecret(key) {
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

export function updateWorkoutConfig(patch = {}) {
  const current = loadWorkoutSettings();
  const next = {
    ...current,
    ...patch,
    plexBaseUrl: normalizePlexBaseUrl(
      patch.plexBaseUrl ?? current.plexBaseUrl,
    ),
  };
  if (
    typeof patch.plexToken === "string" &&
    (patch.plexToken.includes("…") || patch.plexToken.includes("•"))
  ) {
    next.plexToken = current.plexToken;
  }
  saveWorkoutSettings(next);
  return next;
}

/**
 * Start Plex PIN / OAuth login. Returns auth URL for the user to open.
 */
export async function startPlexLogin() {
  const clientId = getPlexClientId();
  const url = new URL("https://plex.tv/api/v2/pins");
  url.searchParams.set("strong", "true");

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: plexHeaders(),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    const detail = err?.cause?.message || err?.message || String(err);
    throw new Error(`Could not reach plex.tv to start login (${detail}).`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    throw new Error(
      json?.error || json?.message || text.slice(0, 240) || `HTTP ${res.status}`,
    );
  }

  const pinId = String(json?.id ?? "");
  const code = String(json?.code ?? "");
  if (!pinId || !code) {
    throw new Error("Plex did not return a login PIN.");
  }

  const expiresIn = Number(json?.expiresIn) || 1800;
  pendingPins.set(pinId, {
    code,
    expiresAt: Date.now() + expiresIn * 1000,
  });

  const params = new URLSearchParams({
    clientID: clientId,
    code,
    "context[device][product]": PLEX_PRODUCT,
  });
  const authUrl = `https://app.plex.tv/auth#?${params.toString()}`;

  return {
    pinId,
    authUrl,
    expiresIn,
  };
}

/**
 * Poll a pending PIN. When authorized, persist the token server-side.
 */
export async function pollPlexLogin(pinId) {
  const id = String(pinId || "").trim();
  if (!id) throw new Error("Missing login PIN id.");

  const pending = pendingPins.get(id);
  if (!pending) {
    throw new Error("Login session expired. Click Sign in with Plex again.");
  }
  if (Date.now() > pending.expiresAt) {
    pendingPins.delete(id);
    throw new Error("Login PIN expired. Click Sign in with Plex again.");
  }

  const url = new URL(`https://plex.tv/api/v2/pins/${encodeURIComponent(id)}`);
  url.searchParams.set("code", pending.code);

  const res = await fetch(url, {
    method: "GET",
    headers: plexHeaders(),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    throw new Error(
      json?.error || json?.message || text.slice(0, 240) || `HTTP ${res.status}`,
    );
  }

  const authToken = json?.authToken;
  if (!authToken) {
    return {
      ok: false,
      pending: true,
      authenticated: false,
    };
  }

  pendingPins.delete(id);
  const user = await fetchPlexAccount(authToken).catch(() => null);
  updateWorkoutConfig({
    plexToken: authToken,
    plexUsername: user?.username || user?.title || "",
  });

  return {
    ok: true,
    pending: false,
    authenticated: true,
    username: user?.username || user?.title || "",
    settings: publicWorkoutSettings(),
  };
}

export async function logoutPlex() {
  pendingPins.clear();
  updateWorkoutConfig({ plexToken: "", plexUsername: "" });
  return { ok: true, settings: publicWorkoutSettings() };
}

export async function getPlexAuthStatus() {
  const settings = getWorkoutConfig();
  const token = settings.plexToken?.trim() || "";
  if (!token) {
    return {
      authenticated: false,
      plexTokenSet: false,
      username: "",
      plexToken: "",
    };
  }

  let username = settings.plexUsername || "";
  try {
    const user = await fetchPlexAccount(token);
    username = user?.username || user?.title || username;
    if (username && username !== settings.plexUsername) {
      updateWorkoutConfig({ plexUsername: username });
    }
  } catch {
    // Token may still work against local PMS even if plex.tv is unreachable
  }

  return {
    authenticated: true,
    plexTokenSet: true,
    username,
    plexToken: maskSecret(token),
  };
}

async function fetchPlexAccount(token) {
  const res = await fetch("https://plex.tv/api/v2/user", {
    headers: plexHeaders({ "X-Plex-Token": token }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    throw new Error(
      json?.error || json?.message || text.slice(0, 240) || `HTTP ${res.status}`,
    );
  }
  return json;
}

export async function testPlexConnection(settings = getWorkoutConfig()) {
  if (!settings.plexToken?.trim()) {
    throw new Error("Sign in with Plex first.");
  }
  const json = await plexFetch(
    settings.plexBaseUrl,
    settings.plexToken.trim(),
    "/identity",
  );
  const container = mediaContainer(json);
  return {
    ok: true,
    machineIdentifier: container.machineIdentifier,
    version: container.version,
  };
}

export async function listLibraries(settings = getWorkoutConfig()) {
  requireToken(settings);
  const json = await plexFetch(
    settings.plexBaseUrl,
    settings.plexToken.trim(),
    "/library/sections",
  );
  const container = mediaContainer(json);
  return asArray(container.Directory).map((dir) => ({
    id: String(dir.key),
    title: dir.title,
    type: dir.type,
    agent: dir.agent,
  }));
}

/** Libraries with their folders, last scan time (epoch s) and whether a scan is running. */
export async function listLibraryLocations(settings = getWorkoutConfig()) {
  requireToken(settings);
  const json = await plexFetch(settings.plexBaseUrl, settings.plexToken.trim(), "/library/sections");
  return asArray(mediaContainer(json).Directory).map((dir) => ({
    id: String(dir.key),
    title: String(dir.title || ""),
    scannedAt: Number(dir.scannedAt) || 0,
    refreshing: dir.refreshing === true || dir.refreshing === "1" || dir.refreshing === 1,
    locations: asArray(dir.Location).map((l) => String(l.path || "")).filter(Boolean),
  }));
}

/** Scan one folder of a library (not the whole library). */
export async function refreshLibraryPath(sectionId, folder, settings = getWorkoutConfig()) {
  requireToken(settings);
  await plexFetch(settings.plexBaseUrl, settings.plexToken.trim(), `/library/sections/${encodeURIComponent(sectionId)}/refresh`, {
    query: { path: folder },
  });
}

export const LOCAL_CLIENT_ID = "arrs-hub-local";

/**
 * Classify a playback target for UI badges / remote filtering.
 * @param {{ name?: string, product?: string, deviceClass?: string, platform?: string, provides?: string, castType?: string }} client
 * @returns {"local"|"tv"|"speaker"|"phone"|"app"}
 */
export function classifyClientKind(client) {
  if (!client || client.castType === "local") return "local";
  const blob = [
    client.name,
    client.product,
    client.deviceClass,
    client.platform,
    client.provides,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (
    /\b(speaker|soundbar|nest mini|nest audio|home mini|homepod|plexamp|audio only|google home)\b/.test(
      blob,
    )
  ) {
    return "speaker";
  }
  if (
    /\b(tv|roku|shield|fire tv|apple tv|android tv|smart tv|chromecast|bravia|webos|tizen)\b/.test(
      blob,
    ) ||
    client.deviceClass === "tv" ||
    client.deviceClass === "stb"
  ) {
    return "tv";
  }
  if (
    /\b(phone|mobile|iphone|ipad|tablet|android|ios)\b/.test(blob) ||
    client.deviceClass === "phone" ||
    client.deviceClass === "mobile" ||
    client.deviceClass === "tablet"
  ) {
    return "phone";
  }
  if (client.castType === "chromecast") {
    // Cast without a clear TV/speaker hint — treat as TV (safer label than speaker).
    return /speaker|audio/.test(blob) ? "speaker" : "tv";
  }
  return "app";
}

function withClientKind(client) {
  const kind = classifyClientKind(client);
  return {
    ...client,
    kind,
    kindLabel:
      kind === "local"
        ? "This device"
        : kind === "tv"
          ? "TV"
          : kind === "speaker"
            ? "Speaker"
            : kind === "phone"
              ? "Phone"
              : "App",
  };
}

function isIpv4Address(value) {
  return Boolean(parseIpv4Parts(String(value || "").trim()));
}

function parseIpv4Parts(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return parts;
}

/**
 * Prefer IPv4 cast targets over .local mDNS duplicates of the same name.
 * @param {Map<string, any>} byId
 * @param {any} player
 */
function upsertPlayer(byId, player) {
  if (!player?.machineIdentifier) return;
  const existing = [...byId.values()].find(
    (c) =>
      c.castType === player.castType &&
      c.castType === "chromecast" &&
      String(c.name || "").toLowerCase() ===
        String(player.name || "").toLowerCase() &&
      c.machineIdentifier !== player.machineIdentifier,
  );
  if (existing) {
    const existingIp = isIpv4Address(existing.address || existing.host);
    const nextIp = isIpv4Address(player.address || player.host);
    if (nextIp && !existingIp) {
      byId.delete(existing.machineIdentifier);
      byId.set(player.machineIdentifier, player);
      return;
    }
    if (existingIp && !nextIp) {
      return;
    }
  }
  byId.set(player.machineIdentifier, player);
}

/**
 * Merge local playback + Plex controllable players + Chromecast devices.
 */
export async function listClients(settings = getWorkoutConfig()) {
  requireToken(settings);
  const local = {
    name: "This device (VLC)",
    host: "local",
    address: "local",
    port: 0,
    machineIdentifier: LOCAL_CLIENT_ID,
    product: "Arrs Hub",
    deviceClass: "local",
    platform: "Arrs Hub",
    provides: "player",
    castType: "local",
    protocolCapabilities: ["playback"],
  };

  const [plexPlayers, castDevices] = await Promise.all([
    listPlexPlayers(settings).catch((err) => {
      console.error("Plex player discovery failed:", err?.message || err);
      return [];
    }),
    import("./cast.mjs")
      .then((mod) => mod.discoverCastDevices(3500))
      .catch((err) => {
        console.error("Cast discovery failed:", err?.message || err);
        return [];
      }),
  ]);

  /** @type {Map<string, any>} */
  const byId = new Map();
  byId.set(local.machineIdentifier, local);
  for (const player of [...plexPlayers, ...castDevices]) {
    upsertPlayer(byId, player);
  }
  const kindRank = { local: 0, tv: 1, phone: 2, app: 3, speaker: 4 };
  return [...byId.values()]
    .map(withClientKind)
    .sort(
      (a, b) =>
        (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9) ||
        String(a.name || "").localeCompare(String(b.name || "")),
    );
}

async function listPlexPlayers(settings) {
  /** @type {Map<string, any>} */
  const players = new Map();

  // 1) Players currently visible to the PMS
  try {
    const json = await plexFetch(
      settings.plexBaseUrl,
      settings.plexToken.trim(),
      "/clients",
    );
    const container = mediaContainer(json);
    for (const client of asArray(container.Server)) {
      if (!client.machineIdentifier) continue;
      const caps = String(client.protocolCapabilities || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      players.set(client.machineIdentifier, {
        name: client.name,
        host: client.host || client.address,
        address: client.address || client.host,
        port: Number(client.port) || 32400,
        machineIdentifier: client.machineIdentifier,
        product: client.product || "Plex",
        deviceClass: client.deviceClass || "plex",
        platform: client.platform || client.product || "Plex",
        provides: caps.join(",") || "player",
        castType: "plex",
        protocolCapabilities: caps.length ? caps : ["playback"],
      });
    }
  } catch {
    // ignore — plex.tv resources may still work
  }

  // 2) Account devices that provide player + are present
  try {
    const url = new URL("https://plex.tv/api/resources");
    url.searchParams.set("includeHttps", "1");
    url.searchParams.set("includeRelay", "1");
    url.searchParams.set("X-Plex-Token", settings.plexToken.trim());
    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        "X-Plex-Token": settings.plexToken.trim(),
        "X-Plex-Client-Identifier": getPlexClientId(),
        "X-Plex-Product": "Arrs Hub",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) {
      const json = await res.json();
      const devices = asArray(json?.MediaContainer?.Device || json?.Device || json);
      for (const device of devices) {
        const provides = String(device.provides || "");
        if (!provides.includes("player")) continue;
        if (device.presence === false || device.presence === "0") continue;
        const id = device.clientIdentifier || device.machineIdentifier;
        if (!id || players.has(id)) continue;

        const connections = asArray(device.Connection || device.connections);
        const localConn =
          connections.find((c) => c.local === true || c.local === 1) ||
          connections[0];
        players.set(id, {
          name: device.name || device.device || "Plex player",
          host: localConn?.address || device.publicAddress || "",
          address: localConn?.address || device.publicAddress || "",
          port: Number(localConn?.port) || 32400,
          machineIdentifier: id,
          product: device.product || "Plex",
          deviceClass: device.deviceClass || device.device || "plex",
          platform: device.platform || device.product || "Plex",
          provides: String(device.provides || "player"),
          castType: "plex",
          protocolCapabilities: ["playback"],
          presence: true,
        });
      }
    }
  } catch (err) {
    console.error("plex.tv resources failed:", err?.message || err);
  }

  return [...players.values()];
}

/**
 * Format day title from pattern. {n}=1, {nn}=01
 * @param {string} pattern
 * @param {number} day
 */
export function formatDayTitle(pattern, day) {
  return String(pattern || "Day {n}")
    .replaceAll("{nn}", String(day).padStart(2, "0"))
    .replaceAll("{n}", String(day));
}

/**
 * @param {number} day
 * @param {string} pattern
 * @param {string} title
 */
function titleMatchesDay(day, pattern, title) {
  const expected = formatDayTitle(pattern, day).toLowerCase();
  const value = String(title || "").toLowerCase();
  if (value === expected) return true;
  if (value.includes(expected)) return true;
  // Loose fallback: "Day 7" / "day07"
  const loose = new RegExp(`\\bday\\s*0*${day}\\b`, "i");
  return loose.test(value);
}

async function listSectionItems(settings) {
  requireToken(settings);
  if (!settings.librarySectionId) {
    throw new Error("Pick a Plex library that holds your workout videos.");
  }
  const json = await plexFetch(
    settings.plexBaseUrl,
    settings.plexToken.trim(),
    `/library/sections/${settings.librarySectionId}/all`,
    { query: { includeGuids: 0 } },
  );
  const container = mediaContainer(json);
  const items = [
    ...asArray(container.Metadata),
    ...asArray(container.Video),
    ...asArray(container.Directory),
  ];
  return items
    .filter((item) => item?.ratingKey && item?.title)
    .map((item) => ({
      ratingKey: String(item.ratingKey),
      key: item.key || `/library/metadata/${item.ratingKey}`,
      title: item.title,
      type: item.type,
      duration: item.duration,
      index: Number(item.index) || null,
      parentIndex: Number(item.parentIndex) || null,
      grandparentTitle: item.grandparentTitle || "",
      parentTitle: item.parentTitle || "",
    }));
}

/**
 * List TV episodes in a library section (type=4).
 */
async function listSectionEpisodes(settings) {
  requireToken(settings);
  if (!settings.librarySectionId) {
    throw new Error("Pick a Plex library that holds your workout videos.");
  }
  const json = await plexFetch(
    settings.plexBaseUrl,
    settings.plexToken.trim(),
    `/library/sections/${settings.librarySectionId}/all`,
    { query: { type: 4, includeGuids: 0 } },
  );
  const container = mediaContainer(json);
  return asArray(container.Metadata)
    .filter((item) => item?.ratingKey && item?.title)
    .map((item) => ({
      ratingKey: String(item.ratingKey),
      key: item.key || `/library/metadata/${item.ratingKey}`,
      title: item.title,
      type: item.type || "episode",
      duration: item.duration,
      index: Number(item.index) || null,
      parentIndex: Number(item.parentIndex) || null,
      grandparentTitle: String(item.grandparentTitle || ""),
      parentTitle: String(item.parentTitle || ""),
    }));
}

function showTitleMatches(needle, episode) {
  const want = String(needle || "")
    .trim()
    .toLowerCase();
  if (!want) return true;
  const hay = `${episode.grandparentTitle} ${episode.parentTitle}`.toLowerCase();
  return hay.includes(want);
}

function discoverByEpisode(settings, episodes) {
  const showTitle = settings.showTitle || "Fit With the Force";
  const seasonNumber = Number(settings.seasonNumber) || 1;
  const warmupEpisode = Number(settings.warmupEpisode) || 2;
  const firstDayEpisode = Number(settings.firstDayEpisode) || warmupEpisode + 1;
  const dayCount = Math.max(1, Number(settings.dayCount) || 30);
  const pattern = settings.dayTitlePattern || "Day {n}";
  const warmupNeedle = String(settings.warmupTitle || "Warm Up")
    .trim()
    .toLowerCase();

  const inShow = episodes
    .filter((ep) => showTitleMatches(showTitle, ep))
    .filter((ep) => ep.parentIndex == null || ep.parentIndex === seasonNumber)
    .sort((a, b) => (a.index || 0) - (b.index || 0));

  if (inShow.length === 0) {
    return {
      warmup: null,
      days: [],
      itemCount: episodes.length,
      matchMode: "episode",
      showTitle,
      seasonNumber,
      hint: `No episodes found for show matching "${showTitle}" in season ${seasonNumber}. Pick the TV library that contains it.`,
    };
  }

  const byIndex = new Map();
  for (const ep of inShow) {
    if (ep.index != null) byIndex.set(ep.index, ep);
  }

  // Prefer titles: "Full Body Warm Up…" and "… | Day 1"
  const warmup =
    inShow.find((ep) => ep.title.toLowerCase().includes(warmupNeedle)) ||
    byIndex.get(warmupEpisode) ||
    null;

  /** @type {{ day: number, title: string, ratingKey: string, episode: number|null }[]} */
  const days = [];
  for (let day = 1; day <= dayCount; day += 1) {
    const byTitle = inShow.find((ep) =>
      titleMatchesDay(day, pattern, ep.title),
    );
    if (byTitle) {
      days.push({
        day,
        title: byTitle.title,
        ratingKey: byTitle.ratingKey,
        episode: byTitle.index,
      });
      continue;
    }

    // Fallback: Day 1 = firstDayEpisode, Day 2 = next, …
    const episodeNum = firstDayEpisode + day - 1;
    const byEp = byIndex.get(episodeNum);
    if (byEp) {
      days.push({
        day,
        title: byEp.title,
        ratingKey: byEp.ratingKey,
        episode: episodeNum,
      });
    }
  }

  return {
    warmup: warmup
      ? {
          title: warmup.title,
          ratingKey: warmup.ratingKey,
          episode: warmup.index,
        }
      : null,
    days,
    itemCount: inShow.length,
    matchMode: "episode",
    showTitle,
    seasonNumber,
    warmupEpisode,
    firstDayEpisode,
  };
}

function discoverByTitle(settings, items) {
  const pattern = settings.dayTitlePattern || "Day {n}";
  const warmupNeedle = String(settings.warmupTitle || "Warm Up")
    .trim()
    .toLowerCase();

  const warmup =
    items.find((item) => item.title.toLowerCase() === warmupNeedle) ||
    items.find((item) => item.title.toLowerCase().includes(warmupNeedle)) ||
    null;

  const maxScan = Math.max(Number(settings.dayCount) || 30, 60);
  /** @type {{ day: number, title: string, ratingKey: string }[]} */
  const days = [];
  for (let day = 1; day <= maxScan; day += 1) {
    const match = items.find((item) =>
      titleMatchesDay(day, pattern, item.title),
    );
    if (match) {
      days.push({
        day,
        title: match.title,
        ratingKey: match.ratingKey,
      });
    }
  }

  return {
    warmup: warmup
      ? {
          title: warmup.title,
          ratingKey: warmup.ratingKey,
        }
      : null,
    days,
    itemCount: items.length,
    matchMode: "title",
  };
}

export async function discoverWorkoutDays(settings = getWorkoutConfig()) {
  const mode = settings.matchMode === "title" ? "title" : "episode";

  if (mode === "episode") {
    const episodes = await listSectionEpisodes(settings);
    const result = discoverByEpisode(settings, episodes);
    // If episode mode found nothing, try title match as a soft fallback
    if (!result.warmup && result.days.length === 0) {
      const items = await listSectionItems(settings);
      const titleResult = discoverByTitle(settings, items);
      if (titleResult.warmup || titleResult.days.length > 0) {
        return {
          ...titleResult,
          hint:
            result.hint ||
            "Episode match found nothing; fell back to title matching.",
        };
      }
    }
    return result;
  }

  const items = await listSectionItems(settings);
  return discoverByTitle(settings, items);
}

/**
 * Create a play queue with warmup (optional) + day video, then tell the client to play.
 * @param {number} day
 * @param {object} [settings]
 * @param {{ clientMachineId?: string, publicBaseUrl?: string, skipWarmup?: boolean }} [options]
 */
export async function playWorkoutDay(
  day,
  settings = getWorkoutConfig(),
  options = {},
) {
  requireToken(settings);
  const clientMachineId =
    options.clientMachineId?.trim() || settings.clientMachineId;
  if (!clientMachineId) {
    throw new Error(
      "Pick where to play (This device, or a Plex TV/phone/tablet).",
    );
  }

  const dayNum = Number(day);
  if (!Number.isFinite(dayNum) || dayNum < 1) {
    throw new Error("Pick a valid day number.");
  }

  const identity = await testPlexConnection(settings);
  const discovery = await discoverWorkoutDays(settings);
  const dayItem = discovery.days.find((item) => item.day === dayNum);
  if (!dayItem) {
    throw new Error(
      settings.matchMode === "title"
        ? `Could not find a video matching "${formatDayTitle(settings.dayTitlePattern, dayNum)}" in that library.`
        : `Could not find Day ${dayNum} (episode ${(Number(settings.firstDayEpisode) || 3) + dayNum - 1}) for "${settings.showTitle || "Fit With the Force"}".`,
    );
  }
  if (!discovery.warmup) {
    throw new Error(
      settings.matchMode === "title"
        ? `Could not find warm-up video titled like "${settings.warmupTitle}".`
        : `Could not find warm-up episode ${settings.warmupEpisode || 2} for "${settings.showTitle || "Fit With the Force"}".`,
    );
  }

  const publicBaseUrl = String(options.publicBaseUrl || "").trim();

  if (clientMachineId === LOCAL_CLIENT_ID) {
    const warmupMedia = await getBrowserPlayable(
      settings,
      discovery.warmup.ratingKey,
      discovery.warmup.title,
      { publicBaseUrl },
    );
    const dayMedia = await getBrowserPlayable(
      settings,
      dayItem.ratingKey,
      dayItem.title,
      { publicBaseUrl },
    );
    return {
      ok: true,
      mode: "local",
      client: "This device",
      warmup: discovery.warmup.title,
      day: dayItem.title,
      playlist: [warmupMedia, dayMedia],
    };
  }

  const clients = await listClients(settings);
  const client = clients.find(
    (item) => item.machineIdentifier === clientMachineId,
  );
  if (!client) {
    throw new Error(
      "Selected device is not available. Hit Refresh, or choose This device.",
    );
  }

  // Chromecast / Cast receivers on the LAN
  if (client.castType === "chromecast") {
    const warmupMedia = await getBrowserPlayable(
      settings,
      discovery.warmup.ratingKey,
      discovery.warmup.title,
      { publicBaseUrl },
    );
    const dayMedia = await getBrowserPlayable(
      settings,
      dayItem.ratingKey,
      dayItem.title,
      { publicBaseUrl },
    );
    const { castPlaylistToDevice } = await import("./cast.mjs");
    const skipWarmup = Boolean(options.skipWarmup);
    if (skipWarmup) {
      await castPlaylistToDevice(client.address || client.host, [dayMedia], {
        waitForFinish: false,
      });
      return {
        ok: true,
        mode: "cast",
        client: client.name,
        kind: client.kind,
        warmup: discovery.warmup.title,
        day: dayItem.title,
        phase: "day",
      };
    }
    // Cast warm-up only; hub UI confirms before starting the day video.
    await castPlaylistToDevice(client.address || client.host, [warmupMedia], {
      waitForFinish: true,
    });
    return {
      ok: true,
      mode: "cast",
      client: client.name,
      kind: client.kind,
      warmup: discovery.warmup.title,
      day: dayItem.title,
      phase: "warmup-done",
      awaitingDayConfirm: true,
    };
  }

  if (client.castType !== "plex" && client.castType !== "chromecast") {
    throw new Error("Choose This device, a Cast device, or a Plex player.");
  }

  if (!client.address || client.address === "local") {
    throw new Error(
      `"${client.name}" can’t be controlled remotely right now. Plex Desktop often doesn’t advertise as a castable player — use This device for this laptop, or cast to a TV/Chromecast.`,
    );
  }

  const serverId = identity.machineIdentifier;
  const warmupUri = libraryUri(serverId, discovery.warmup.ratingKey);
  const dayUri = libraryUri(serverId, dayItem.ratingKey);

  // Create queue with warm-up, then append the day video so they play in order.
  const queueJson = await plexFetch(
    settings.plexBaseUrl,
    settings.plexToken.trim(),
    "/playQueues",
    {
      method: "POST",
      query: {
        type: "video",
        shuffle: 0,
        repeat: 0,
        continuous: 1,
        includeChapters: 1,
        uri: warmupUri,
      },
    },
  );
  const queue = mediaContainer(queueJson);
  const playQueueID = queue.playQueueID;
  if (!playQueueID) {
    throw new Error("Plex did not return a play queue id.");
  }

  await plexFetch(
    settings.plexBaseUrl,
    settings.plexToken.trim(),
    `/playQueues/${playQueueID}`,
    {
      method: "PUT",
      query: {
        uri: dayUri,
        type: "video",
      },
    },
  );

  const serverUrl = new URL(normalizePlexBaseUrl(settings.plexBaseUrl));
  const playUrl = new URL(
    "/player/playback/playMedia",
    `http://${client.address}:${client.port}/`,
  );
  playUrl.searchParams.set("commandID", String(Date.now() % 100000));
  playUrl.searchParams.set("providerIdentifier", "com.plexapp.plugins.library");
  playUrl.searchParams.set("machineIdentifier", serverId);
  playUrl.searchParams.set("protocol", serverUrl.protocol.replace(":", ""));
  playUrl.searchParams.set("address", serverUrl.hostname);
  playUrl.searchParams.set("port", serverUrl.port || "32400");
  playUrl.searchParams.set("offset", "0");
  playUrl.searchParams.set("type", "video");
  playUrl.searchParams.set(
    "key",
    `/library/metadata/${discovery.warmup.ratingKey}`,
  );
  playUrl.searchParams.set(
    "containerKey",
    `/playQueues/${playQueueID}?window=100&own=1`,
  );
  playUrl.searchParams.set("token", settings.plexToken.trim());
  playUrl.searchParams.set("X-Plex-Token", settings.plexToken.trim());
  playUrl.searchParams.set(
    "X-Plex-Target-Client-Identifier",
    client.machineIdentifier,
  );

  const playRes = await fetch(playUrl, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-Plex-Token": settings.plexToken.trim(),
      "X-Plex-Client-Identifier": getPlexClientId(),
      "X-Plex-Target-Client-Identifier": client.machineIdentifier,
      "X-Plex-Product": "Arrs Hub",
      "X-Plex-Device-Name": "Arrs Hub",
    },
    signal: AbortSignal.timeout(15000),
  });

  if (!playRes.ok) {
    const body = await playRes.text();
    throw new Error(
      `Could not start playback on ${client.name}: HTTP ${playRes.status}${
        body ? ` — ${body.slice(0, 180)}` : ""
      }`,
    );
  }

  return {
    ok: true,
    mode: "client",
    client: client.name,
    warmup: discovery.warmup.title,
    day: dayItem.title,
    playQueueID,
  };
}

/**
 * Plex Android has no built-in progressive `protocol=http` conversion profile.
 * Without this extra target, `/video/:/transcode/universal/start.mp4` returns 400
 * ("No conversion profile found for protocol http").
 */
const PLEX_BROWSER_TRANSCODE_PROFILE =
  "add-transcode-target(type=videoProfile&context=streaming&protocol=http&container=mp4&videoCodec=h264&audioCodec=aac&subtitleCodec=srt)+add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac&subtitleCodec=srt)";

/**
 * Stricter MP4-only profile (no HLS target). Used when PMS still emits Matroska.
 */
const PLEX_MP4_ONLY_TRANSCODE_PROFILE =
  "add-transcode-target(type=videoProfile&context=streaming&protocol=http&container=mp4&videoCodec=h264&audioCodec=aac&subtitleCodec=srt&replace=true)";

/**
 * @param {string|string[]|undefined} contentType
 */
function isMatroskaContentType(contentType) {
  const s = String(
    Array.isArray(contentType) ? contentType[0] : contentType || "",
  ).toLowerCase();
  return (
    s.includes("matroska") ||
    s.includes("x-matroska") ||
    /\bmkv\b/.test(s) ||
    s.includes("video/webm")
  );
}

/**
 * @param {Buffer|null|undefined} buf
 */
function isMatroskaMagic(buf) {
  return Boolean(buf && buf.length >= 4 && buf.subarray(0, 4).equals(MATROSKA_EBML_MAGIC));
}

/**
 * ISO BMFF / MP4 typically starts with a box size then `ftyp`.
 * @param {Buffer|null|undefined} buf
 */
function isMp4Magic(buf) {
  return Boolean(buf && buf.length >= 8 && buf.toString("ascii", 4, 8) === "ftyp");
}

/**
 * @param {string|string[]|undefined} contentType
 * @param {Buffer|null|undefined} firstChunk
 */
function mediaLooksLikeMatroska(contentType, firstChunk) {
  return isMatroskaContentType(contentType) || isMatroskaMagic(firstChunk);
}

/**
 * Resolve ffmpeg binary once. Prefer PATH, then common Windows locations /
 * Plex's bundled transcoder (ffmpeg-compatible).
 * @returns {Promise<string|null>}
 */
async function resolveFfmpegPath() {
  if (cachedFfmpegPath !== undefined) return cachedFfmpegPath;

  const fromPath = await new Promise((resolve) => {
    const cmd = process.platform === "win32" ? "where" : "which";
    const child = spawn(cmd, ["ffmpeg"], { windowsHide: true });
    let out = "";
    child.stdout?.on("data", (c) => {
      out += String(c);
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      if (code !== 0) {
        resolve(null);
        return;
      }
      const first = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      resolve(first || null);
    });
  });
  if (fromPath) {
    cachedFfmpegPath = fromPath;
    return cachedFfmpegPath;
  }

  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 =
      process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const candidates = [
      path.join(programFiles, "Plex", "Plex Media Server", "Plex Transcoder.exe"),
      path.join(
        programFilesX86,
        "Plex",
        "Plex Media Server",
        "Plex Transcoder.exe",
      ),
      path.join(
        programFiles,
        "Plex",
        "Plex Media Server",
        "Resources",
        "Plex Transcoder.exe",
      ),
    ];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          cachedFfmpegPath = candidate;
          return cachedFfmpegPath;
        }
      } catch {
        // try next
      }
    }
  }

  cachedFfmpegPath = null;
  return cachedFfmpegPath;
}

/**
 * Last-resort: remux/transcode Plex URL to fragmented progressive MP4 via ffmpeg.
 * @param {string} plexUrl
 * @param {Record<string, string>} headers
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ stdout: import('node:stream').Readable, kill: () => void }|null>}
 */
async function openFfmpegMp4Remux(plexUrl, headers, signal) {
  const ffmpegPath = await resolveFfmpegPath();
  if (!ffmpegPath) return null;

  const headerBlock = Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\r\n");

  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-headers",
    `${headerBlock}\r\n`,
    "-i",
    plexUrl,
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-movflags",
    "frag_keyframe+empty_moov+default_base_moof",
    "-f",
    "mp4",
    "pipe:1",
  ];

  const child = spawn(ffmpegPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderr = "";
  child.stderr?.on("data", (c) => {
    stderr += String(c);
    if (stderr.length > 800) stderr = stderr.slice(-800);
  });

  const kill = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  };

  if (signal) {
    if (signal.aborted) {
      kill();
      return null;
    }
    signal.addEventListener("abort", kill, { once: true });
  }

  // Wait briefly for first stdout byte or early exit (bad input / missing codecs).
  const first = await new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ ok: true, chunk: Buffer.alloc(0) });
      }
    }, 12000);

    child.stdout?.once("data", (chunk) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.pause();
      resolve({
        ok: true,
        chunk: Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
      });
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: err });
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        error: new Error(
          `ffmpeg exited early (code ${code})${stderr ? `: ${stderr.trim()}` : ""}`,
        ),
      });
    });
  });

  if (!first.ok) {
    kill();
    console.warn(
      `[workouts/media] ffmpeg remux failed: ${
        first.error instanceof Error ? first.error.message : String(first.error)
      }`,
    );
    return null;
  }

  const stdout = child.stdout;
  if (!stdout) {
    kill();
    return null;
  }

  if (first.chunk && first.chunk.length > 0) {
    const merged = new PassThrough();
    merged.write(first.chunk);
    stdout.resume();
    stdout.pipe(merged);
    return { stdout: merged, kill };
  }

  stdout.resume();
  return { stdout, kill };
}

/**
 * Build universal-transcode query params shared by decision + start.
 * Prefer audio-only convert (directStream=1): H.264 video copy + AAC audio —
 * workout rips are often H.264+AC3 MP4 where only audio needs convert.
 * Always request progressive MP4 (never Matroska).
 * @param {object} settings
 * @param {string} ratingKey
 * @param {{ offsetMs?: number, session?: string, platform?: string, hasMDE?: string, directStream?: string, profileExtra?: string, mp4Only?: boolean }} [opts]
 */
function buildPlexTranscodeParams(settings, ratingKey, opts = {}) {
  const token = settings.plexToken.trim();
  const session = String(opts.session || crypto.randomUUID());
  const platform = String(opts.platform || "Android");
  const hasMDE = opts.hasMDE === "0" ? "0" : "1";
  // directStream=1 lets PMS copy compatible H.264 and only convert AC3→AAC.
  const directStream = opts.directStream === "0" ? "0" : "1";
  const profileExtra =
    opts.profileExtra ||
    (opts.mp4Only
      ? PLEX_MP4_ONLY_TRANSCODE_PROFILE
      : PLEX_BROWSER_TRANSCODE_PROFILE);
  const params = {
    path: `/library/metadata/${ratingKey}`,
    mediaIndex: "0",
    partIndex: "0",
    protocol: "http",
    // Force progressive MP4 — without this PMS often keeps source Matroska on directStream.
    container: "mp4",
    fastSeek: "1",
    directPlay: "0",
    directStream,
    videoCodecs: "h264",
    audioCodecs: "aac",
    subtitleCodecs: "srt",
    subtitleSize: "100",
    audioBoost: "100",
    location: "lan",
    addDebugOverlay: "0",
    autoAdjustQuality: "0",
    session,
    hasMDE,
    "X-Plex-Platform": platform,
    "X-Plex-Client-Identifier": PLEX_MEDIA_CLIENT_ID,
    "X-Plex-Product": PLEX_PRODUCT,
    "X-Plex-Device-Name": PLEX_PRODUCT,
    "X-Plex-Client-Profile-Extra": profileExtra,
    "X-Plex-Token": token,
  };
  if (opts.mp4Only || platform === "Chrome") {
    params["X-Plex-Client-Profile-Name"] = "Chrome";
  }
  const offsetMs = Math.max(0, Number(opts.offsetMs) || 0);
  if (offsetMs > 0) {
    params.offset = String(Math.floor(offsetMs));
  }
  return params;
}

/**
 * Headers for universal decision / start.mp4 (must match query platform).
 * @param {string} token
 * @param {string} [platform]
 * @param {string} [profileExtra]
 */
function plexTranscodeHeaders(
  token,
  platform = "Android",
  profileExtra = PLEX_BROWSER_TRANSCODE_PROFILE,
) {
  /** @type {Record<string, string>} */
  const headers = {
    Accept: "*/*",
    "X-Plex-Token": token,
    "X-Plex-Client-Identifier": PLEX_MEDIA_CLIENT_ID,
    "X-Plex-Product": PLEX_PRODUCT,
    "X-Plex-Platform": platform,
    "X-Plex-Device-Name": PLEX_PRODUCT,
    "X-Plex-Client-Profile-Extra": profileExtra,
  };
  if (
    platform === "Chrome" ||
    profileExtra === PLEX_MP4_ONLY_TRANSCODE_PROFILE
  ) {
    headers["X-Plex-Client-Profile-Name"] = "Chrome";
  }
  return headers;
}

/**
 * Node http(s) GET — more reliable than fetch+Readable.fromWeb for long media.
 * @param {string} urlString
 * @param {Record<string, string>} headers
 * @param {AbortSignal} [signal]
 * @returns {Promise<import('node:http').IncomingMessage>}
 */
function plexHttpGet(urlString, headers, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }));
      return;
    }
    const url = new URL(urlString);
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      {
        method: "GET",
        headers,
        // Transcode may take a moment before first byte.
        timeout: 60000,
      },
      (incoming) => resolve(incoming),
    );
    const onAbort = () => {
      req.destroy();
      reject(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    req.on("error", (err) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Plex upstream request timed out"));
    });
    req.end();
  });
}

/**
 * Read the first data chunk (or end) without consuming the rest of the stream.
 * @param {import('node:http').IncomingMessage} incoming
 * @param {number} [waitMs]
 * @returns {Promise<Buffer|null>} null if stream ended with no data
 */
function readFirstChunk(incoming, waitMs = 15000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      cleanup();
      // No bytes yet — leave stream paused; caller may still pipe (slow start).
      resolve(Buffer.alloc(0));
    }, waitMs);

    function cleanup() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      incoming.removeListener("data", onData);
      incoming.removeListener("end", onEnd);
      incoming.removeListener("error", onError);
    }

    function onData(chunk) {
      cleanup();
      incoming.pause();
      resolve(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    function onEnd() {
      cleanup();
      resolve(null);
    }
    function onError(err) {
      cleanup();
      reject(err);
    }

    incoming.once("data", onData);
    incoming.once("end", onEnd);
    incoming.once("error", onError);
    incoming.resume();
  });
}

/**
 * Plex often 400s universal start unless decision runs first for the same session.
 * @param {object} settings
 * @param {Record<string, string>} params
 */
async function ensurePlexTranscodeDecision(settings, params) {
  const base = normalizePlexBaseUrl(settings.plexBaseUrl);
  const url = new URL("/video/:/transcode/universal/decision", `${base}/`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const token = settings.plexToken.trim();
  const platform = String(params["X-Plex-Platform"] || "Android");
  const profileExtra =
    params["X-Plex-Client-Profile-Extra"] || PLEX_BROWSER_TRANSCODE_PROFILE;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      ...plexTranscodeHeaders(token, platform, profileExtra),
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Plex transcode decision HTTP ${res.status}${
        body ? `: ${body.slice(0, 160)}` : ""
      }`,
    );
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  const container = mediaContainer(json);
  const code = Number(container.generalDecisionCode) || 0;
  if (code === 2000) {
    throw new Error(
      container.generalDecisionText ||
        container.transcodeDecisionText ||
        "Plex cannot direct play or convert this item.",
    );
  }
}

/**
 * Build start.mp4 URL after decision for the given param set.
 * @param {object} settings
 * @param {string} ratingKey
 * @param {{ offsetMs?: number, platform?: string, hasMDE?: string, directStream?: string, mp4Only?: boolean, profileExtra?: string }} [opts]
 */
async function openTranscodeUpstream(settings, ratingKey, opts = {}) {
  const base = normalizePlexBaseUrl(settings.plexBaseUrl);
  const transcodeParams = buildPlexTranscodeParams(settings, ratingKey, opts);
  await ensurePlexTranscodeDecision(settings, transcodeParams);
  const stream = new URL("/video/:/transcode/universal/start.mp4", `${base}/`);
  for (const [key, value] of Object.entries(transcodeParams)) {
    stream.searchParams.set(key, value);
  }
  return {
    plexUrl: stream.toString(),
    session: transcodeParams.session,
    platform: String(transcodeParams["X-Plex-Platform"] || "Android"),
    profileExtra:
      transcodeParams["X-Plex-Client-Profile-Extra"] ||
      PLEX_BROWSER_TRANSCODE_PROFILE,
    transcodeParams,
  };
}

/**
 * Content-Type for a raw Plex library part (VLC / direct play).
 * @param {string} container
 */
function contentTypeForContainer(container) {
  const c = String(container || "").toLowerCase();
  if (c === "mkv" || c === "matroska") return "video/x-matroska";
  if (c === "webm") return "video/webm";
  if (c === "mp4" || c === "m4v" || c === "mov") return "video/mp4";
  if (c === "ts" || c === "mpegts") return "video/mp2t";
  if (c === "avi") return "video/x-msvideo";
  if (c === "mpeg" || c === "mpg") return "video/mpeg";
  return "application/octet-stream";
}

/**
 * Mobile VLC / external players send mode=direct&player=vlc — do not force MP4.
 * @param {import('express').Request} req
 */
function wantsVlcDirectPlay(req) {
  const mode = String(req.query?.mode || "").trim().toLowerCase();
  const player = String(req.query?.player || "").trim().toLowerCase();
  return (
    mode === "direct" ||
    mode === "raw" ||
    player === "vlc" ||
    player === "libvlc" ||
    player === "external"
  );
}

/**
 * Chromium / Electron <video> cannot decode AC3/DTS — need AAC for in-app play.
 * @param {string} audioCodec
 */
function browserNeedsAudioConvert(audioCodec) {
  const a = String(audioCodec || "").toLowerCase();
  if (!a) return false;
  return !["aac", "mp3", "mp4a", "opus", "vorbis", "flac"].includes(a);
}

/**
 * Absolute Plex library part URL for remux / direct fetch.
 * @param {object} settings
 * @param {string} partKey
 * @param {string} token
 */
function plexPartAbsoluteUrl(settings, partKey, token) {
  const partUrl = new URL(
    partKey,
    `${normalizePlexBaseUrl(settings.plexBaseUrl)}/`,
  );
  partUrl.searchParams.set("X-Plex-Token", token);
  return partUrl.toString();
}

/**
 * Resolve a Plex upstream URL the hub can fetch (localhost PMS is fine here).
 * Prefer browser-direct H.264+AAC MP4; otherwise universal convert with
 * directStream (audio-only when video is already H.264).
 * When forceDirect (VLC): always proxy the raw part — Matroska/AC3 OK.
 * @param {object} settings
 * @param {string} ratingKey
 * @param {{ offsetMs?: number, platform?: string, hasMDE?: string, forceDirect?: boolean }} [opts]
 */
async function resolvePlexUpstreamStream(settings, ratingKey, opts = {}) {
  const base = normalizePlexBaseUrl(settings.plexBaseUrl);
  const token = settings.plexToken.trim();
  const metaJson = await plexFetch(
    settings.plexBaseUrl,
    token,
    `/library/metadata/${ratingKey}`,
  );
  const meta = asArray(mediaContainer(metaJson).Metadata)[0];
  if (!meta) {
    throw new Error(`Could not load media for ratingKey ${ratingKey}.`);
  }

  const media = asArray(meta.Media)[0];
  const part = asArray(media?.Part)[0];
  if (!part?.key && !meta.ratingKey) {
    throw new Error(`No playable part for ratingKey ${ratingKey}.`);
  }

  const container = String(
    part?.container || media?.container || "",
  ).toLowerCase();
  const videoCodec = String(
    media?.videoCodec || part?.videoCodec || "",
  ).toLowerCase();
  const audioCodec = String(
    media?.audioCodec || part?.audioCodec || "",
  ).toLowerCase();
  // Only true progressive MP4-family — never treat Matroska/WebM as direct HTML5.
  const friendlyContainer = ["mp4", "m4v", "mov"].includes(container);
  const friendlyVideo = ["", "h264", "avc", "avc1"].includes(videoCodec);
  // Android WebView / Chromium <video> cannot decode AC3/DTS — only AAC/MP3/etc.
  // Transcode (audio-prefer directStream) when audio is not browser-safe.
  const friendlyAudio = ["", "aac", "mp3", "mp4a", "opus", "vorbis"].includes(
    audioCodec,
  );
  const forceDirect = Boolean(opts.forceDirect);
  const directPlayable =
    Boolean(part?.key) &&
    (forceDirect ||
      (friendlyContainer && friendlyVideo && friendlyAudio));

  const offsetMs = Math.max(0, Number(opts.offsetMs) || 0);
  let plexUrl;
  let seekable = false;
  let mode = "direct";
  let session = "";
  let platform = "Android";
  let profileExtra = PLEX_BROWSER_TRANSCODE_PROFILE;
  /** @type {Record<string, string>|null} */
  let transcodeParams = null;
  let contentType = "video/mp4";

  if (directPlayable) {
    const direct = new URL(part.key, `${base}/`);
    direct.searchParams.set("X-Plex-Token", token);
    plexUrl = direct.toString();
    seekable = true;
    mode = forceDirect ? "direct-vlc" : "direct";
    contentType = forceDirect
      ? contentTypeForContainer(container)
      : "video/mp4";
  } else if (forceDirect) {
    throw new Error(
      `No playable Plex part for direct/VLC play (ratingKey ${ratingKey}).`,
    );
  } else if (browserNeedsAudioConvert(audioCodec) && part?.key) {
    // Chromium can't play AC3/DTS; PMS universal often returns empty for these
    // workout rips. streamWorkoutMedia remuxes the raw part via ffmpeg.
    const direct = new URL(part.key, `${base}/`);
    direct.searchParams.set("X-Plex-Token", token);
    plexUrl = direct.toString();
    seekable = false;
    mode = "needs-aac";
    contentType = "video/mp4";
  } else {
    const opened = await openTranscodeUpstream(settings, ratingKey, {
      offsetMs,
      platform: opts.platform || "Android",
      hasMDE: opts.hasMDE || "1",
      directStream: "1",
    });
    plexUrl = opened.plexUrl;
    session = opened.session;
    platform = opened.platform;
    transcodeParams = opened.transcodeParams;
    seekable = false;
    mode = "transcode";
    profileExtra = opened.profileExtra || PLEX_BROWSER_TRANSCODE_PROFILE;
    contentType = "video/mp4";
  }

  return {
    title: meta.title || String(ratingKey),
    ratingKey: String(ratingKey),
    plexUrl,
    seekable,
    mode,
    session,
    platform,
    profileExtra,
    partKey: part?.key || "",
    container,
    videoCodec,
    audioCodec,
    durationMs: Number(meta.duration) || Number(part?.duration) || null,
    contentType,
    transcodeParams,
  };
}

/**
 * Browser/mobile-playable item. When publicBaseUrl is set (API clients),
 * return a hub-proxied URL so phones never hit plexBaseUrl=localhost.
 * @param {object} settings
 * @param {string} ratingKey
 * @param {string} title
 * @param {{ publicBaseUrl?: string }} [options]
 */
async function getBrowserPlayable(
  settings,
  ratingKey,
  title,
  options = {},
) {
  const upstream = await resolvePlexUpstreamStream(settings, ratingKey);
  const publicBaseUrl = String(options.publicBaseUrl || "").trim();
  // Always proxy via Arrs Hub — plexBaseUrl is often http://localhost:32400,
  // which breaks every in-app play on phones/tablets (and cast devices).
  const mediaPath = `/api/workouts/media/${encodeURIComponent(String(ratingKey))}`;
  let url = publicBaseUrl
    ? new URL(
        mediaPath,
        publicBaseUrl.endsWith("/") ? publicBaseUrl : `${publicBaseUrl}/`,
      ).toString()
    : mediaPath;
  if (publicBaseUrl) {
    // Short-lived HMAC so players (VLC) can open the stream without the
    // long-lived Hub token ever appearing in the URL.
    const signed = signMediaPath(mediaPath);
    if (signed) {
      url += `${url.includes("?") ? "&" : "?"}exp=${signed.exp}&sig=${signed.sig}`;
    }
  }

  return {
    title: title || upstream.title,
    ratingKey: String(ratingKey),
    url,
    seekable: upstream.seekable,
    durationMs: upstream.durationMs,
    streamMode: upstream.mode,
  };
}

/**
 * Proxy Plex media to the mobile/browser player.
 *
 * Query flags (Arrs Hub Mobile / VLC):
 *   mode=direct | player=vlc  → raw Plex library part (Matroska/AC3 OK).
 *   Default (no flag)         → browser-safe progressive MP4 (may transcode).
 *
 * Direct parts support HTTP Range. Universal transcode (start.mp4) often returns
 * empty bodies when Range is forwarded — tablets always send Range — so for
 * transcode we seek via Plex `offset` only and stream a progressive 200.
 * Never pass Content-Length: 0 through as a playable 200.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} ratingKey
 */
export async function streamWorkoutMedia(req, res, ratingKey) {
  const settings = getWorkoutConfig();
  requireToken(settings);
  const key = String(ratingKey || "").trim();
  if (!key) {
    res.status(400).json({ error: "Missing ratingKey." });
    return;
  }

  const offsetMs = Math.max(
    0,
    Number(req.query?.offset) || Number(req.query?.X_Plex_Offset) || 0,
  );
  const vlcDirect = wantsVlcDirectPlay(req);

  let upstream;
  try {
    upstream = await resolvePlexUpstreamStream(settings, key, {
      offsetMs,
      forceDirect: vlcDirect,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const missing = /could not load media|no playable part/i.test(message);
    res.status(missing ? 404 : 502).json({
      error: missing
        ? `Media not found in Plex (${key}).`
        : `Could not resolve Plex stream: ${message}`,
      code: missing ? "MEDIA_MISSING" : "PLEX_UPSTREAM",
    });
    return;
  }

  const token = settings.plexToken.trim();
  const ac = new AbortController();
  const onClientGone = () => {
    try {
      ac.abort();
    } catch {
      // ignore
    }
  };
  req.on("close", onClientGone);
  res.on("close", onClientGone);

  /**
   * @param {string} plexUrl
   * @param {boolean} isTranscode
   * @param {string} platform
   * @param {boolean} allowRange
   * @param {string} [profileExtra]
   */
  async function openUpstreamBody(
    plexUrl,
    isTranscode,
    platform,
    allowRange,
    profileExtra,
  ) {
    /** @type {Record<string, string>} */
    const headers = isTranscode
      ? plexTranscodeHeaders(
          token,
          platform,
          profileExtra ||
            upstream.profileExtra ||
            PLEX_BROWSER_TRANSCODE_PROFILE,
        )
      : { "X-Plex-Token": token, Accept: "*/*" };
    // Progressive MP4 transcoder does not honor byte ranges reliably (empty 200 /
    // Content-Length: 0). Only forward Range for direct file parts.
    if (allowRange && req.headers.range) {
      headers.Range = String(req.headers.range);
    }
    return plexHttpGet(plexUrl, headers, ac.signal);
  }

  /**
   * True when PMS advertised an empty body (never treat as playable success).
   * @param {import('node:http').IncomingMessage} incoming
   * @param {Buffer|null} firstChunk
   */
  function isEmptyUpstream(incoming, firstChunk) {
    const cl = incoming.headers["content-length"];
    if (cl === "0") return true;
    if (firstChunk === null) return true; // ended with no data
    return false;
  }

  /**
   * Destroy an upstream response we are abandoning.
   * @param {import('node:http').IncomingMessage|null|undefined} incoming
   */
  function abandonIncoming(incoming) {
    if (!incoming) return;
    try {
      incoming.resume();
      incoming.destroy();
    } catch {
      // ignore
    }
  }

  /**
   * Apply a successful openTranscodeUpstream result onto `upstream`.
   * @param {{ plexUrl: string, session: string, platform: string, profileExtra?: string, transcodeParams: Record<string, string> }} opened
   * @param {string} label
   */
  function applyTranscodeOpen(opened, label) {
    upstream.plexUrl = opened.plexUrl;
    upstream.session = opened.session;
    upstream.platform = opened.platform;
    upstream.profileExtra = opened.profileExtra;
    upstream.transcodeParams = opened.transcodeParams;
    upstream.mode = "transcode";
    upstream.seekable = false;
    upstream.contentType = "video/mp4";
    attemptLabel = label;
  }

  /**
   * Reject Matroska with clear 502 (HTML5 players need progressive MP4).
   */
  function rejectMatroska(detail) {
    if (!res.headersSent) {
      res.status(502).json({
        error:
          "Plex returned Matroska/MKV instead of progressive MP4. " +
          "Arrs Hub requires H.264+AAC MP4 for in-app players. " +
          "Check PMS transcoder (Universal Transcoder) and that container=mp4 is honored. " +
          (detail ? `(${detail})` : ""),
        code: "PLEX_MATROSKA",
        attempt: attemptLabel,
        videoCodec: upstream.videoCodec,
        audioCodec: upstream.audioCodec,
        container: upstream.container,
      });
    }
  }

  let plexIncoming = null;
  let firstChunk = /** @type {Buffer|null|undefined} */ (undefined);
  let attemptLabel = upstream.mode;
  /** @type {{ stdout: import('node:stream').Readable, kill: () => void }|null} */
  let ffmpegRemux = null;

  try {
    // --- VLC / direct: raw part only — no transcode, Matroska/AC3 OK ---
    if (vlcDirect) {
      const forwardRange = Boolean(req.headers.range);
      console.info(
        `[workouts/media] VLC/direct raw part for ${key} ` +
          `container=${upstream.container || "?"} ` +
          `codecs=${upstream.videoCodec}/${upstream.audioCodec}`,
      );
      plexIncoming = await openUpstreamBody(
        upstream.plexUrl,
        false,
        "Android",
        forwardRange,
      );

      if (
        !plexIncoming ||
        (plexIncoming.statusCode &&
          plexIncoming.statusCode >= 400 &&
          plexIncoming.statusCode !== 206)
      ) {
        const status = plexIncoming?.statusCode || 502;
        abandonIncoming(plexIncoming);
        plexIncoming = null;
        if (!res.headersSent) {
          res.status(status === 404 ? 404 : 502).json({
            error:
              status === 404
                ? `Plex media missing for ${key}.`
                : `Plex part returned HTTP ${status} (direct/VLC).`,
            code: status === 404 ? "MEDIA_MISSING" : "PLEX_HTTP",
            mode: "direct-vlc",
          });
        }
        return;
      }

      if (plexIncoming.headers["content-length"] === "0") {
        abandonIncoming(plexIncoming);
        plexIncoming = null;
        if (!res.headersSent) {
          res.status(502).json({
            error: "Plex returned Content-Length: 0 for direct/VLC part.",
            code: "PLEX_EMPTY",
            mode: "direct-vlc",
          });
        }
        return;
      }

      const upstreamCt = String(
        Array.isArray(plexIncoming.headers["content-type"])
          ? plexIncoming.headers["content-type"][0]
          : plexIncoming.headers["content-type"] || "",
      ).trim();
      const outType =
        upstreamCt && !upstreamCt.includes("text/") && !upstreamCt.includes("json")
          ? upstreamCt
          : upstream.contentType || contentTypeForContainer(upstream.container);

      res.status(plexIncoming.statusCode || 200);
      res.setHeader("Content-Type", outType);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Arrs-Stream-Mode", "direct-vlc");
      res.setHeader(
        "X-Arrs-Stream-Container",
        upstream.container || "unknown",
      );
      const passHeaders = [
        "content-length",
        "content-range",
        "accept-ranges",
        "content-disposition",
      ];
      for (const name of passHeaders) {
        const value = plexIncoming.headers[name];
        if (
          value &&
          !(name === "content-length" && String(value) === "0")
        ) {
          res.setHeader(name, Array.isArray(value) ? value.join(", ") : value);
        }
      }

      const upstreamBody = plexIncoming;
      plexIncoming = null;
      upstreamBody.resume();
      await pipeline(upstreamBody, res);
      return;
    }

    /**
     * Pipe ffmpeg H.264-copy + AAC to the client (browser-safe).
     * @param {string} partUrl
     * @param {string} label
     */
    async function tryFfmpegBrowserRemux(partUrl, label) {
      console.info(
        `[workouts/media] ${label} for ${key} ` +
          `codecs=${upstream.videoCodec}/${upstream.audioCodec} via ffmpeg`,
      );
      const remux = await openFfmpegMp4Remux(
        partUrl,
        { "X-Plex-Token": token, Accept: "*/*" },
        ac.signal,
      );
      if (!remux) return false;
      attemptLabel = label;
      upstream.mode = "ffmpeg-remux";
      res.status(200);
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Arrs-Stream-Mode", "ffmpeg-remux");
      res.setHeader("X-Arrs-Stream-Attempt", label);
      res.setHeader("Accept-Ranges", "none");
      try {
        await pipeline(remux.stdout, res);
      } finally {
        remux.kill();
      }
      return true;
    }

    // Browser/Electron <video>: AC3/DTS in an otherwise fine H.264 MP4 will
    // load duration from playlist metadata but never play. PMS universal
    // transcoder often returns empty for these workout rips — remux with
    // ffmpeg (or Plex Transcoder) from the raw part first.
    if (
      (upstream.mode === "needs-aac" ||
        browserNeedsAudioConvert(upstream.audioCodec)) &&
      upstream.partKey
    ) {
      const partUrl = plexPartAbsoluteUrl(settings, upstream.partKey, token);
      if (await tryFfmpegBrowserRemux(partUrl, "ffmpeg-aac-from-part")) {
        return;
      }
      console.warn(
        `[workouts/media] ffmpeg unavailable/failed for ${key}; falling back to PMS transcoder`,
      );
      try {
        const opened = await openTranscodeUpstream(settings, key, {
          offsetMs,
          platform: "Chrome",
          hasMDE: "0",
          directStream: "1",
          mp4Only: true,
        });
        applyTranscodeOpen(opened, "plex-after-ffmpeg-miss");
      } catch (openErr) {
        const msg =
          openErr instanceof Error ? openErr.message : String(openErr);
        console.warn(
          `[workouts/media] PMS transcoder open failed for ${key}: ${msg}`,
        );
        if (!res.headersSent) {
          res.status(502).json({
            error:
              "Could not convert AC3/DTS audio for in-app playback. " +
              "Install ffmpeg on the Arrs Hub PC (or ensure Plex Transcoder is installed), " +
              "or play from Arrs Hub Mobile with VLC (mode=direct).",
            code: "AAC_CONVERT_FAILED",
            videoCodec: upstream.videoCodec,
            audioCodec: upstream.audioCodec,
            detail: msg,
          });
        }
        return;
      }
    }

    const isTranscode = upstream.mode === "transcode";
    const forwardRange = !isTranscode && Boolean(req.headers.range);

    plexIncoming = await openUpstreamBody(
      upstream.plexUrl,
      isTranscode,
      upstream.platform || "Android",
      forwardRange,
      upstream.profileExtra,
    );

    // Non-OK (except 206 for ranged direct): try raw part fallback once —
    // only when the part itself is already MP4-family (never pipe MKV as success).
    const partIsMp4Family = ["mp4", "m4v", "mov"].includes(
      String(upstream.container || ""),
    );
    if (
      plexIncoming.statusCode &&
      plexIncoming.statusCode >= 400 &&
      isTranscode &&
      upstream.partKey &&
      partIsMp4Family
    ) {
      console.warn(
        `[workouts/media] Plex HTTP ${plexIncoming.statusCode} for ${key} mode=transcode; trying part fallback`,
      );
      abandonIncoming(plexIncoming);
      plexIncoming = null;
      const direct = new URL(
        upstream.partKey,
        `${normalizePlexBaseUrl(settings.plexBaseUrl)}/`,
      );
      direct.searchParams.set("X-Plex-Token", token);
      plexIncoming = await openUpstreamBody(
        direct.toString(),
        false,
        "Android",
        Boolean(req.headers.range),
      );
      if (plexIncoming.statusCode && plexIncoming.statusCode < 400) {
        upstream.mode = "direct-fallback";
        upstream.seekable = true;
        upstream.contentType = "video/mp4";
        attemptLabel = "direct-fallback";
      }
    }

    // Peek first bytes for transcode so CL:0 / empty end never become a 200.
    // Also peek non-ranged responses so we can reject Matroska magic.
    const shouldPeek =
      upstream.mode === "transcode" ||
      !forwardRange ||
      isMatroskaContentType(plexIncoming.headers["content-type"]);

    if (shouldPeek && plexIncoming) {
      const advertisedEmpty =
        plexIncoming.headers["content-length"] === "0";
      if (advertisedEmpty) {
        firstChunk = null;
      } else if (firstChunk === undefined) {
        firstChunk = await readFirstChunk(plexIncoming);
      }
    }

    if (upstream.mode === "transcode") {
      const empty =
        plexIncoming.headers["content-length"] === "0" ||
        firstChunk === null ||
        isEmptyUpstream(plexIncoming, firstChunk);

      if (empty) {
        console.warn(
          `[workouts/media] empty Plex body for ${key} attempt=${attemptLabel} ` +
            `cl=${plexIncoming.headers["content-length"] ?? "none"} ` +
            `status=${plexIncoming.statusCode} platform=${upstream.platform} ` +
            `codecs=${upstream.videoCodec}/${upstream.audioCodec} ` +
            `partKey=${upstream.partKey ? "yes" : "no"} — retrying alternate params`,
        );
        abandonIncoming(plexIncoming);
        plexIncoming = null;
        firstChunk = undefined;

        // Retry once: Chrome progressive identity + hasMDE=0 (fresh session).
        const retry = await openTranscodeUpstream(settings, key, {
          offsetMs,
          platform: "Chrome",
          hasMDE: "0",
          directStream: "1",
          mp4Only: true,
        });
        applyTranscodeOpen(retry, "chrome-mp4-only");

        plexIncoming = await openUpstreamBody(
          upstream.plexUrl,
          true,
          upstream.platform,
          false,
          upstream.profileExtra,
        );
        const retryClEmpty =
          plexIncoming.headers["content-length"] === "0";
        firstChunk = retryClEmpty
          ? null
          : await readFirstChunk(plexIncoming);

        if (
          (plexIncoming.statusCode && plexIncoming.statusCode >= 400) ||
          retryClEmpty ||
          isEmptyUpstream(plexIncoming, firstChunk)
        ) {
          const status = plexIncoming.statusCode || 0;
          abandonIncoming(plexIncoming);
          plexIncoming = null;
          console.warn(
            `[workouts/media] still empty after retry for ${key} status=${status} ` +
              `partKey=${upstream.partKey || "(none)"} — trying ffmpeg remux`,
          );
          if (upstream.partKey) {
            const partUrl = plexPartAbsoluteUrl(
              settings,
              upstream.partKey,
              token,
            );
            if (
              await tryFfmpegBrowserRemux(partUrl, "ffmpeg-after-plex-empty")
            ) {
              return;
            }
          }
          if (!res.headersSent) {
            res.status(502).json({
              error:
                "Plex universal/start.mp4 returned an empty media body " +
                "(after Android + Chrome MP4 retries). " +
                (upstream.partKey
                  ? "ffmpeg/Plex Transcoder remux also failed or is not installed on this PC. " +
                    "Install ffmpeg on the PATH, or play via Arrs Hub Mobile VLC (mode=direct)."
                  : "No Plex part key available for remux."),
              code: "PLEX_EMPTY",
              attempt: attemptLabel,
              videoCodec: upstream.videoCodec,
              audioCodec: upstream.audioCodec,
            });
          }
          return;
        }
      }
    }

    if (
      !plexIncoming ||
      (plexIncoming.statusCode &&
        plexIncoming.statusCode >= 400 &&
        plexIncoming.statusCode !== 206)
    ) {
      const status = plexIncoming?.statusCode || 502;
      let body = "";
      try {
        if (plexIncoming) {
          const chunks = [];
          for await (const c of plexIncoming) chunks.push(c);
          body = Buffer.concat(chunks).toString("utf8").slice(0, 200);
        }
      } catch {
        // ignore
      }
      const safeUrl = String(upstream.plexUrl || "").replaceAll(token, "REDACTED");
      console.warn(
        `[workouts/media] Plex HTTP ${status} for ${key} mode=${upstream.mode} url=${safeUrl} body=${body}`,
      );
      if (!res.headersSent) {
        res.status(status === 404 ? 404 : 502).json({
          error:
            status === 404
              ? `Plex media missing for ${key}.`
              : `Plex returned HTTP ${status}${body ? `: ${body.slice(0, 160)}` : ""}`,
          code: status === 404 ? "MEDIA_MISSING" : "PLEX_HTTP",
        });
      }
      return;
    }

    // Guard: never forward CL:0 as success (direct path too).
    if (plexIncoming.headers["content-length"] === "0") {
      abandonIncoming(plexIncoming);
      plexIncoming = null;
      if (!res.headersSent) {
        res.status(502).json({
          error: "Plex returned Content-Length: 0 (empty media body).",
          code: "PLEX_EMPTY",
        });
      }
      return;
    }

    // Ensure we have magic bytes to validate container (skip for mid-file Range).
    if (
      firstChunk === undefined &&
      !(plexIncoming.statusCode === 206 && req.headers.range)
    ) {
      firstChunk = await readFirstChunk(plexIncoming);
    }

    // If PMS emitted Matroska/MKV/WebM, retry with stricter MP4-only profile.
    if (
      mediaLooksLikeMatroska(
        plexIncoming.headers["content-type"],
        firstChunk,
      )
    ) {
      const upstreamCt = String(
        plexIncoming.headers["content-type"] || "(none)",
      );
      console.warn(
        `[workouts/media] Matroska/non-MP4 from Plex for ${key} ` +
          `ct=${upstreamCt} magic=${
            firstChunk && firstChunk.length >= 4
              ? firstChunk.subarray(0, 4).toString("hex")
              : "n/a"
          } attempt=${attemptLabel} — retrying MP4-only`,
      );
      abandonIncoming(plexIncoming);
      plexIncoming = null;
      firstChunk = undefined;

      const mp4Retries = [
        {
          label: "chrome-mp4-directStream",
          opts: {
            offsetMs,
            platform: "Chrome",
            hasMDE: "0",
            directStream: "1",
            mp4Only: true,
          },
        },
        {
          label: "chrome-mp4-force-transcode",
          opts: {
            offsetMs,
            platform: "Chrome",
            hasMDE: "0",
            directStream: "0",
            mp4Only: true,
          },
        },
      ];

      let recovered = false;
      for (const step of mp4Retries) {
        try {
          const opened = await openTranscodeUpstream(settings, key, step.opts);
          applyTranscodeOpen(opened, step.label);
          plexIncoming = await openUpstreamBody(
            upstream.plexUrl,
            true,
            upstream.platform,
            false,
            upstream.profileExtra,
          );
          if (
            !plexIncoming ||
            (plexIncoming.statusCode && plexIncoming.statusCode >= 400)
          ) {
            abandonIncoming(plexIncoming);
            plexIncoming = null;
            continue;
          }
          if (plexIncoming.headers["content-length"] === "0") {
            abandonIncoming(plexIncoming);
            plexIncoming = null;
            continue;
          }
          firstChunk = await readFirstChunk(plexIncoming);
          if (
            isEmptyUpstream(plexIncoming, firstChunk) ||
            mediaLooksLikeMatroska(
              plexIncoming.headers["content-type"],
              firstChunk,
            )
          ) {
            abandonIncoming(plexIncoming);
            plexIncoming = null;
            firstChunk = undefined;
            continue;
          }
          recovered = true;
          break;
        } catch (retryErr) {
          const msg =
            retryErr instanceof Error ? retryErr.message : String(retryErr);
          console.warn(
            `[workouts/media] MP4 retry ${step.label} failed for ${key}: ${msg}`,
          );
          abandonIncoming(plexIncoming);
          plexIncoming = null;
          firstChunk = undefined;
        }
      }

      // Last resort: ffmpeg remux to fragmented progressive MP4 (if on PATH).
      if (!recovered) {
        console.warn(
          `[workouts/media] Plex still Matroska for ${key}; trying ffmpeg remux`,
        );
        const remuxHeaders = plexTranscodeHeaders(
          token,
          "Chrome",
          PLEX_MP4_ONLY_TRANSCODE_PROFILE,
        );
        // Prefer remuxing the original part (or last start.mp4 URL).
        let remuxUrl = upstream.plexUrl;
        if (upstream.partKey) {
          const partUrl = new URL(
            upstream.partKey,
            `${normalizePlexBaseUrl(settings.plexBaseUrl)}/`,
          );
          partUrl.searchParams.set("X-Plex-Token", token);
          remuxUrl = partUrl.toString();
        }
        ffmpegRemux = await openFfmpegMp4Remux(
          remuxUrl,
          remuxUrl.includes("X-Plex-Token")
            ? { "X-Plex-Token": token, Accept: "*/*" }
            : remuxHeaders,
          ac.signal,
        );
        if (!ffmpegRemux) {
          rejectMatroska("retries exhausted; ffmpeg unavailable or failed");
          return;
        }
        attemptLabel = "ffmpeg-remux";
        upstream.mode = "ffmpeg-remux";
        firstChunk = undefined;
      }
    }

    const streamingTranscode =
      upstream.mode === "transcode" || upstream.mode === "ffmpeg-remux";

    if (ffmpegRemux) {
      res.status(200);
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Arrs-Stream-Mode", upstream.mode);
      res.setHeader("X-Arrs-Stream-Attempt", attemptLabel);
      res.setHeader("Accept-Ranges", "none");
      const remux = ffmpegRemux;
      ffmpegRemux = null;
      try {
        await pipeline(remux.stdout, res);
      } finally {
        remux.kill();
      }
      return;
    }

    // Final container gate — never claim video/mp4 for Matroska.
    if (
      mediaLooksLikeMatroska(
        plexIncoming.headers["content-type"],
        firstChunk,
      )
    ) {
      abandonIncoming(plexIncoming);
      plexIncoming = null;
      rejectMatroska("still Matroska after retries");
      return;
    }

    const looksMp4 =
      isMp4Magic(firstChunk) ||
      (!firstChunk && plexIncoming.statusCode === 206) ||
      String(plexIncoming.headers["content-type"] || "")
        .toLowerCase()
        .includes("mp4");

    if (
      firstChunk &&
      firstChunk.length >= 8 &&
      !isMp4Magic(firstChunk) &&
      !isMatroskaMagic(firstChunk) &&
      upstream.mode === "transcode"
    ) {
      // Slow-start / unknown preamble — still force video/mp4 for our contract
      // when PMS said mp4 / start.mp4 and magic is not EBML.
      console.warn(
        `[workouts/media] non-ftyp preamble for ${key} ` +
          `hex=${firstChunk.subarray(0, 8).toString("hex")} — serving as video/mp4`,
      );
    }

    if (!looksMp4 && firstChunk && firstChunk.length >= 8 && !isMp4Magic(firstChunk)) {
      // Unknown container that is not Matroska — refuse rather than lie to <video>.
      if (!isMatroskaMagic(firstChunk)) {
        abandonIncoming(plexIncoming);
        plexIncoming = null;
        if (!res.headersSent) {
          res.status(502).json({
            error:
              "Upstream media is not progressive MP4 (no ftyp box). " +
              "Check PMS transcoder output.",
            code: "PLEX_NOT_MP4",
            attempt: attemptLabel,
          });
        }
        return;
      }
    }

    res.status(streamingTranscode ? 200 : plexIncoming.statusCode || 200);
    // Only advertise video/mp4 when body is actually MP4 (or ranged mid-file).
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Arrs-Stream-Mode", upstream.mode);
    if (attemptLabel && attemptLabel !== upstream.mode) {
      res.setHeader("X-Arrs-Stream-Attempt", attemptLabel);
    }

    if (streamingTranscode) {
      res.setHeader("Accept-Ranges", "none");
      // Do not set Content-Length from Plex when unknown/zero; chunked is fine.
    } else {
      const passHeaders = [
        "content-length",
        "content-range",
        "accept-ranges",
        "content-disposition",
      ];
      for (const name of passHeaders) {
        const value = plexIncoming.headers[name];
        if (
          value &&
          !(name === "content-length" && String(value) === "0")
        ) {
          res.setHeader(name, Array.isArray(value) ? value.join(", ") : value);
        }
      }
    }

    // Pipe IncomingMessage → Express. Prepend peeked first chunk when present.
    const upstreamBody = plexIncoming;
    plexIncoming = null;
    if (!upstreamBody) {
      if (!res.headersSent) {
        res.status(502).json({
          error: "Plex returned an empty media body.",
          code: "PLEX_EMPTY",
        });
      }
      return;
    }

    if (firstChunk && firstChunk.length > 0) {
      await new Promise((resolve, reject) => {
        res.write(firstChunk, (err) => (err ? reject(err) : resolve(null)));
      });
      upstreamBody.resume();
      await pipeline(upstreamBody, res);
    } else {
      upstreamBody.resume();
      await pipeline(upstreamBody, res);
    }
  } catch (err) {
    if (ffmpegRemux) {
      try {
        ffmpegRemux.kill();
      } catch {
        // ignore
      }
      ffmpegRemux = null;
    }
    if (ac.signal.aborted || req.aborted || res.writableEnded) return;
    const message = err instanceof Error ? err.message : String(err);
    if (/aborted|ABORT_ERR/i.test(message)) return;
    console.warn(`[workouts/media] pipe failed for ${key}:`, message);
    abandonIncoming(plexIncoming);
    if (!res.headersSent) {
      if (/unreachable|ECONNREFUSED|ENOTFOUND|timed out/i.test(message)) {
        res.status(502).json({
          error: `Plex stream unreachable (is PMS running on ${normalizePlexBaseUrl(settings.plexBaseUrl)}?): ${message}`,
          code: "PLEX_UNREACHABLE",
        });
      } else {
        res.status(502).json({
          error: "Failed while streaming media from Plex.",
          code: "PLEX_PIPE",
        });
      }
    } else {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
  } finally {
    req.off("close", onClientGone);
    res.off("close", onClientGone);
  }
}

function libraryUri(serverId, ratingKey) {
  return `server://${serverId}/com.plexapp.plugins.library/library/metadata/${ratingKey}`;
}

function requireToken(settings) {
  if (!settings?.plexToken?.trim()) {
    throw new Error("Sign in with Plex first.");
  }
}
