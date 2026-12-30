import fs from "node:fs";
import {
  loadCompanionSettings,
  saveCompanionSettings,
} from "./companion-store.mjs";
import {
  listPhysicalSubnets,
  pickPrimaryLan,
  subnetHosts,
} from "./network.mjs";
import { detectFileFlowsInstalls } from "./fileflows-detect.mjs";
import { findSurfsharkExe } from "../server/surfshark-status.mjs";
import os from "node:os";
import path from "node:path";

const HUB_PORTS = [3000, 3847];
const COMPANION_SERVICE_IDS = ["qbittorrent", "sabnzbd"];
const SERVICE_PORTS = {
  qbittorrent: 8080,
  sabnzbd: 8085,
};
const DEFAULT_WINDOWS_SERVICES = {
  qbittorrent: "qbittorrent",
  sabnzbd: "SABnzbd",
};
const DEFAULT_EXE_PATHS = {
  qbittorrent: "C:\\Program Files\\qBittorrent\\qbittorrent.exe",
  sabnzbd: "C:\\Program Files\\SABnzbd\\SABnzbd.exe",
};

/** @type {ReturnType<typeof setInterval> | null} */
let registerTimer = null;

function normalizeHubUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.includes("://") ? trimmed : `http://${trimmed}`;
}

async function probeHub(baseUrl, timeoutMs = 1500) {
  const url = normalizeHubUrl(baseUrl);
  if (!url) return "";
  try {
    const res = await fetch(`${url}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return "";
    const data = await res.json();
    if (!data?.ok) return "";
    const product = String(data?.productName || "").toLowerCase();
    const name = String(data?.name || "").toLowerCase();
    if (product.includes("companion")) return "";
    if (product.includes("arrs hub") || name === "arrs-hub") return url;
    return "";
  } catch {
    return "";
  }
}

/** Likely Plex/hub hosts to try before a full subnet sweep. */
function priorityHosts(prefix) {
  const common = [1, 2, 10, 50, 100, 137, 200, 254];
  return common.map((n) => `${prefix}.${n}`);
}

async function scanHostsForHub(hosts) {
  const urls = [];
  for (const host of hosts) {
    for (const port of HUB_PORTS) {
      urls.push(`http://${host}:${port}`);
    }
  }
  for (let i = 0; i < urls.length; i += 128) {
    const batch = urls.slice(i, i + 128);
    const results = await Promise.all(batch.map((url) => probeHub(url)));
    const hit = results.find(Boolean);
    if (hit) return hit;
  }
  return "";
}

/**
 * Scan the LAN for an Arrs Hub instance (once when hubUrl is not configured).
 */
export async function discoverHubUrl() {
  for (const host of ["127.0.0.1", "localhost"]) {
    for (const port of HUB_PORTS) {
      const hit = await probeHub(`http://${host}:${port}`);
      if (hit) return hit;
    }
  }

  const subnets = listPhysicalSubnets();
  if (subnets.length === 0) return "";

  // Quick pass: common IPs on each physical LAN (works when Surfshark adds a VPN route).
  for (const { prefix } of subnets) {
    const hit = await scanHostsForHub(priorityHosts(prefix));
    if (hit) return hit;
  }

  // Full sweep per physical subnet (skip VPN-only routes).
  for (const { prefix, iface } of subnets) {
    const hosts = subnetHosts(iface.address);
    const hit = await scanHostsForHub(hosts);
    if (hit) return hit;
  }

  return "";
}

function buildRegistrationPayload(settings) {
  const primary = pickPrimaryLan();
  const host = primary?.address || "127.0.0.1";
  const mac = primary?.mac || "";
  const exeDefaults = DEFAULT_EXE_PATHS;

  const services = COMPANION_SERVICE_IDS.map((id) => ({
    id,
    windowsService: DEFAULT_WINDOWS_SERVICES[id] || "",
    exePath: exeDefaults[id] || "",
    port: SERVICE_PORTS[id],
  }));

  for (const ff of detectFileFlowsInstalls()) {
    services.push({
      id: ff.id,
      role: ff.role,
      windowsService: ff.windowsService,
      exePath: ff.exePath,
      exeArgs: ff.exeArgs,
      exeCwd: ff.exeCwd,
      port: ff.port,
    });
  }

  const surfExe = findSurfsharkExe();
  services.push({
    id: "surfshark",
    windowsService: "",
    exePath: surfExe || "",
    port: 0,
  });

  const localAppData =
    process.env.LOCALAPPDATA ||
    path.join(process.env.USERPROFILE || os.homedir(), "AppData", "Local");
  services.push({
    id: "media-home",
    windowsService: "MediaHome",
    exePath: path.join(localAppData, "Programs", "Media Home", "Media Home.exe"),
    port: 8789,
  });
  services.push({
    id: "bookarr",
    windowsService: "",
    exePath: path.join(localAppData, "Programs", "Bookarr", "Bookarr.exe"),
    port: 8299,
  });

  return {
    companionId: settings.companionId,
    name: settings.name,
    host,
    mac,
    port: settings.port,
    apiKey: settings.apiKey,
    version: process.env.ARRS_COMPANION_VERSION || "",
    services,
  };
}

/**
 * @param {string} hubUrl
 * @param {ReturnType<typeof loadCompanionSettings>} settings
 */
export async function registerWithHub(hubUrl, settings) {
  const base = normalizeHubUrl(hubUrl);
  if (!base) {
    return { ok: false, message: "No Arrs Hub URL configured." };
  }

  const payload = buildRegistrationPayload(settings);
  try {
    const res = await fetch(`${base}/api/watchdog/companion-register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        message: data?.error || `Hub registration HTTP ${res.status}`,
      };
    }
    return {
      ok: Boolean(data?.ok),
      message: data?.message || "Registered with Arrs Hub",
      hubUrl: base,
      pcId: data?.pcId,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: `Arrs Hub at ${base} did not answer the registration (${detail}).`,
    };
  }
}

/** @type {Promise<{ ok: boolean, message: string, hubUrl?: string, pcId?: string }> | null} */
let inflight = null;

/** Tray clicks and the 60s loop share one attempt instead of stacking LAN sweeps. */
export function runHubRegistration() {
  if (!inflight) {
    inflight = runHubRegistrationOnce().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

async function runHubRegistrationOnce() {
  const settings = loadCompanionSettings();
  let hubUrl = normalizeHubUrl(settings.hubUrl);

  if (hubUrl && !(await probeHub(hubUrl, 4000))) {
    const saved = hubUrl;
    const discovered =
      settings.autoDiscoverHub !== false ? await discoverHubUrl() : "";
    if (!discovered) {
      const message = `Can't reach Arrs Hub at ${saved}. Check the Hub is running on the Plex PC, the URL/port is right (tray → Set Hub URL), and Windows Firewall on the Plex PC allows that port.`;
      saveCompanionSettings({
        ...loadCompanionSettings(),
        lastRegisterAt: new Date().toISOString(),
        lastRegisterOk: false,
        lastRegisterMessage: message,
      });
      return { ok: false, message };
    }
    hubUrl = discovered;
  }

  if (!hubUrl && settings.autoDiscoverHub !== false) {
    const discovered = await discoverHubUrl();
    if (discovered) {
      hubUrl = discovered;
      saveCompanionSettings({
        ...settings,
        hubUrl: discovered,
        lastDiscoverAt: new Date().toISOString(),
        lastDiscoverOk: true,
      });
    } else {
      saveCompanionSettings({
        ...settings,
        lastDiscoverAt: new Date().toISOString(),
        lastDiscoverOk: false,
      });
      return {
        ok: false,
        message: "Arrs Hub not found on LAN. Set hub URL in tray menu.",
      };
    }
  }

  if (!hubUrl) {
    return { ok: false, message: "Set Arrs Hub URL in tray menu." };
  }

  const current = loadCompanionSettings();
  const result = await registerWithHub(hubUrl, current);
  saveCompanionSettings({
    ...loadCompanionSettings(),
    hubUrl,
    lastRegisterAt: new Date().toISOString(),
    lastRegisterOk: result.ok,
    lastRegisterMessage: result.message,
  });
  return result;
}

export function startHubRegistrationLoop() {
  if (registerTimer) return;
  void runHubRegistration();
  registerTimer = setInterval(() => {
    void runHubRegistration();
  }, 60_000);
}

export function stopHubRegistrationLoop() {
  if (registerTimer) {
    clearInterval(registerTimer);
    registerTimer = null;
  }
}

/** Tray / setup: which downloader apps exist on this PC. */
export function listLocalDownloaderApps() {
  const exeDefaults = DEFAULT_EXE_PATHS;
  const base = COMPANION_SERVICE_IDS.map((id) => ({
    id,
    exePath: exeDefaults[id] || "",
    installed: Boolean(exeDefaults[id] && fs.existsSync(exeDefaults[id])),
    port: SERVICE_PORTS[id],
  }));
  for (const ff of detectFileFlowsInstalls()) {
    base.push({
      id: ff.id,
      exePath: ff.exeCwd || ff.exePath || "",
      installed: true,
      port: ff.port,
      role: ff.role,
      windowsService: ff.windowsService,
    });
  }
  const surfExe = findSurfsharkExe();
  base.push({
    id: "surfshark",
    exePath: surfExe || "",
    installed: Boolean(surfExe),
    port: 0,
  });
  const localAppData =
    process.env.LOCALAPPDATA ||
    path.join(process.env.USERPROFILE || os.homedir(), "AppData", "Local");
  const mediaHomeExe = path.join(
    localAppData,
    "Programs",
    "Media Home",
    "Media Home.exe",
  );
  const bookarrExe = path.join(localAppData, "Programs", "Bookarr", "Bookarr.exe");
  base.push({
    id: "media-home",
    exePath: mediaHomeExe,
    installed: fs.existsSync(mediaHomeExe),
    port: 8789,
  });
  base.push({
    id: "bookarr",
    exePath: bookarrExe,
    installed: fs.existsSync(bookarrExe),
    port: 8299,
  });
  return base;
}
