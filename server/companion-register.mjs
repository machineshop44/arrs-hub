import crypto from "node:crypto";
import {
  DEFAULT_WINDOWS_SERVICES,
  loadWatchdogSettings,
  saveWatchdogSettings,
} from "./watchdog-store.mjs";
import { normalizeMac } from "./wol.mjs";
import { validateLaunch, validateServiceName } from "./launch-policy.mjs";
import {
  isLikelyVirtualIp,
  isLikelyVirtualMac,
  isLikelyVirtualPc,
} from "./lan-utils.mjs";
import {
  loadIntegrationsSettings,
  updateIntegrationsSettings,
} from "./integrations.mjs";
import { restartWatchLoop } from "./watchdog.mjs";
import { isLocalAppId } from "./local-app-health.mjs";

const COMPANION_SERVICE_IDS = [
  "qbittorrent",
  "sabnzbd",
  "fileflows",
  "fileflows-node",
  "surfshark",
];

const DEFAULT_SERVICE_PORTS = {
  qbittorrent: 8080,
  sabnzbd: 8085,
  fileflows: 19200,
  "fileflows-node": 19200,
};

/** Integrations only track download clients — not FileFlows. */
const INTEGRATION_SERVICE_IDS = ["qbittorrent", "sabnzbd"];

/** Only overwrite dashboard URL hints for these (FileFlows server UI stays on Plex). */
const URL_HINT_SERVICE_IDS = ["qbittorrent", "sabnzbd", "fileflows"];

function isLocalServiceUrl(url) {
  try {
    const withProto = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)
      ? url
      : `http://${url}`;
    const hostname = new URL(withProto).hostname.toLowerCase();
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1"
    );
  } catch {
    return true;
  }
}

function serviceHomeUrl(host, port) {
  return `http://${host}:${port}`;
}

function companionUrlHost(companionUrl) {
  try {
    const withProto = companionUrl.includes("://")
      ? companionUrl
      : `http://${companionUrl}`;
    return new URL(withProto).hostname;
  } catch {
    return "";
  }
}

function keysMatch(a, b) {
  const left = String(a || "").trim();
  const right = String(b || "").trim();
  if (!left || !right) return false;
  const ha = crypto.createHash("sha256").update(left, "utf8").digest();
  const hb = crypto.createHash("sha256").update(right, "utf8").digest();
  try {
    return crypto.timingSafeEqual(ha, hb);
  } catch {
    return false;
  }
}

/** Reject path injection / relative poison into restart config. */
function isSafeWindowsPath(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > 512) return false;
  if (/[\r\n\0<>"|]/.test(s)) return false;
  if (!/^[a-zA-Z]:[\\/]/.test(s) && !s.startsWith("\\\\")) return false;
  return true;
}

function findExistingPcIndex(pcs, payload, companionUrl) {
  const companionId = String(payload?.companionId || "").trim();
  const host = String(payload?.host || "").trim();
  const port = Number(payload?.port) || 3901;
  const mac = normalizeMac(payload?.mac) || "";

  let idx = pcs.findIndex((item) => item.companionId === companionId);
  if (idx >= 0) return idx;

  idx = pcs.findIndex((item) => {
    const url = String(item.companionUrl || "").trim();
    if (!url) return false;
    try {
      const u = new URL(url.includes("://") ? url : `http://${url}`);
      return u.hostname === host && Number(u.port || 3901) === port;
    } catch {
      return url === companionUrl;
    }
  });
  if (idx >= 0) return idx;

  if (host && !isLikelyVirtualIp(host)) {
    idx = pcs.findIndex(
      (item) =>
        item.host === host &&
        String(item.companionUrl || "").trim() &&
        !isLikelyVirtualPc(item.host, item.mac),
    );
    if (idx >= 0) return idx;
  }

  if (mac && !isLikelyVirtualMac(mac)) {
    idx = pcs.findIndex(
      (item) => normalizeMac(item.mac) === mac && !isLikelyVirtualMac(item.mac),
    );
    if (idx >= 0) return idx;
  }

  return -1;
}

function pruneVirtualDuplicatePcs(pcs, keepPcId) {
  const kept = pcs.find((pc) => pc.id === keepPcId);
  if (!kept || isLikelyVirtualPc(kept.host, kept.mac)) return pcs;

  return pcs.filter((pc) => {
    if (pc.id === keepPcId) return true;
    if (!isLikelyVirtualPc(pc.host, pc.mac)) return true;
    const sameCompanion =
      (kept.companionId && pc.companionId === kept.companionId) ||
      (kept.companionUrl &&
        pc.companionUrl &&
        companionUrlHost(pc.companionUrl) ===
          companionUrlHost(kept.companionUrl));
    return !sameCompanion;
  });
}

function pickPcName(existing, payloadName) {
  const incoming = String(payloadName || "Downloader PC").trim() || "Downloader PC";
  const prev = String(existing?.name || "").trim();
  if (prev && prev !== "Downloader PC" && incoming === "Downloader PC") {
    return prev;
  }
  return incoming;
}

/**
 * Assert this registration is allowed to update an already-paired Companion.
 * Locked after first pair: same companionId + matching API key required.
 */
function assertCompanionPairAllowed(existing, payload) {
  if (!existing) return;

  const companionId = String(payload?.companionId || "").trim();
  const apiKey = String(payload?.apiKey || "").trim();
  const prevId = String(existing.companionId || "").trim();
  const prevKey = String(existing.companionApiKey || "").trim();

  if (prevKey && !keysMatch(apiKey, prevKey)) {
    throw new Error(
      "Companion already paired with a different API key. Clear pairing in Hub Settings (localhost), then re-register.",
    );
  }

  if (prevId && companionId && prevId !== companionId) {
    throw new Error(
      "Companion already paired to a different install. Clear pairing in Hub Settings (localhost) to re-pair.",
    );
  }
}

/**
 * Companion tray app registers itself so Port Watch can restart qBit/SAB remotely.
 * @param {object} payload
 */
export function registerCompanionPeer(payload) {
  const companionId = String(payload?.companionId || "").trim();
  if (!companionId) {
    throw new Error("companionId is required.");
  }

  const host = String(payload?.host || "").trim();
  if (!host) {
    throw new Error("host (LAN IP) is required.");
  }
  if (isLikelyVirtualIp(host)) {
    throw new Error(
      `Refusing virtual adapter IP ${host}. Set Hub URL manually or disable VirtualBox Host-Only.`,
    );
  }

  const port = Number(payload?.port) || 3901;
  const apiKey = String(payload?.apiKey || "").trim();
  if (!apiKey) {
    throw new Error("apiKey is required.");
  }

  const mac = normalizeMac(payload?.mac) || String(payload?.mac || "").trim();
  if (isLikelyVirtualMac(mac)) {
    throw new Error(
      "Refusing virtual NIC MAC from companion registration (VirtualBox/Hyper-V).",
    );
  }

  const settings = loadWatchdogSettings();
  let pcs = Array.isArray(settings.pcs) ? [...settings.pcs] : [];
  const companionUrl = `http://${host}:${port}`;
  const existingIdx = findExistingPcIndex(pcs, payload, companionUrl);
  const existing = existingIdx >= 0 ? pcs[existingIdx] : null;

  assertCompanionPairAllowed(existing, payload);

  const pcId =
    existing?.id ||
    `companion-${companionId.replace(/^companion-/, "").slice(0, 24)}`;

  const nextPc = {
    id: pcId,
    name: pickPcName(existing, payload?.name),
    host,
    mac,
    monitor: existing?.monitor !== false,
    wakeOnLan: existing?.wakeOnLan !== false,
    companionUrl,
    companionApiKey: apiKey,
    companionId,
    lastRegisterAt: new Date().toISOString(),
    companionVersion: /^\d+\.\d+\.\d+[\w.+-]{0,20}$/.test(String(payload?.version || ""))
      ? String(payload.version)
      : existing?.companionVersion || "",
  };

  if (existingIdx >= 0) {
    pcs[existingIdx] = {
      ...existing,
      ...nextPc,
      monitor: existing.monitor !== false,
      wakeOnLan: existing.wakeOnLan !== false,
      companionApiKey: apiKey,
    };
  } else {
    pcs.push(nextPc);
  }

  pcs = pruneVirtualDuplicatePcs(pcs, pcId);

  const services = { ...settings.services };
  const urlHints = { ...(settings.companionUrlHints || {}) };
  const serviceList = Array.isArray(payload?.services) ? payload.services : [];

  for (const svc of serviceList) {
    const id = String(svc?.id || "").trim();
    if (isLocalAppId(id)) {
      // Media Home / Bookarr usually live on the Hub PC. Only take Companion's
      // launch path when the owner assigned the app to this Companion.
      const current = services[id];
      const exePath = String(svc?.exePath || "").trim();
      if (
        current?.restartPcId === pcId &&
        isSafeWindowsPath(exePath) &&
        validateLaunch({ id, exePath, exeArgs: current.exeArgs || "" }).ok
      ) {
        services[id] = { ...current, exePath };
      }
      continue;
    }
    if (!COMPANION_SERVICE_IDS.includes(id)) continue;

    const base = services[id] ?? {
      monitor: true,
      autoRestart: true,
      windowsService: DEFAULT_WINDOWS_SERVICES[id] || "",
      exePath: "",
      exeArgs: "",
      exeCwd: "",
      restartPcId: "",
    };

    const svcPort = Number(svc?.port) || DEFAULT_SERVICE_PORTS[id] || 0;
    const role = String(svc?.role || "").toLowerCase();
    const prevRestartPc = base.restartPcId || "";
    const prevPc = pcs.find((item) => item.id === prevRestartPc);
    const shouldRewire =
      !prevRestartPc ||
      prevRestartPc === pcId ||
      isLikelyVirtualPc(prevPc?.host, prevPc?.mac);

    const rawExe = String(svc?.exePath || "").trim();
    const rawArgs = String(svc?.exeArgs || "").trim();
    const rawCwd = String(svc?.exeCwd || "").trim();
    // Registration is unauthenticated until first pair, so launch fields are
    // only accepted when they pass the launch policy (known app exe, plain
    // flags, local drive path); anything else is dropped.
    const launchOk =
      isSafeWindowsPath(rawExe) &&
      validateLaunch({ id, exePath: rawExe, exeArgs: rawArgs, exeCwd: rawCwd }).ok;
    const rawService = String(svc?.windowsService ?? "").trim();
    const fromCompanion = {
      windowsService: validateServiceName(rawService).ok ? rawService : "",
      exePath: launchOk ? rawExe : "",
      exeArgs: launchOk ? rawArgs : "",
      exeCwd: launchOk ? rawCwd : "",
    };
    const isFileFlows = id.startsWith("fileflows");

    // Preserve user monitor/autoRestart — never force-on every 60s register.
    // FileFlows Node / Surfshark have no TCP probe — keep monitoring on so Hub can ask Companion.
    const keepMonitor =
      id === "fileflows-node" || id === "surfshark"
        ? true
        : base.monitor !== false;
    const forceRestartPc =
      id === "fileflows-node" || id === "surfshark" ? pcId : prevRestartPc;
    services[id] = {
      ...base,
      monitor: keepMonitor,
      // Never auto-restart Surfshark (VPN UI / kill-switch sensitive).
      autoRestart:
        id === "surfshark" ? false : base.autoRestart !== false,
      restartPcId: shouldRewire
        ? pcId
        : prevRestartPc || forceRestartPc,
      windowsService: isFileFlows
        ? fromCompanion.windowsService
        : fromCompanion.windowsService ||
          base.windowsService ||
          DEFAULT_WINDOWS_SERVICES[id] ||
          "",
      exePath:
        fromCompanion.exePath ||
        (isSafeWindowsPath(base.exePath) ? base.exePath : "") ||
        "",
      exeArgs: isFileFlows
        ? fromCompanion.exeArgs
        : fromCompanion.exeArgs || base.exeArgs || "",
      exeCwd: isFileFlows
        ? fromCompanion.exeCwd
        : fromCompanion.exeCwd || base.exeCwd || "",
    };

    // FileFlows Node has no stable public UI — do not steal the FileFlows tile URL.
    // FileFlows Server on companion may update the hint when role=server.
    if (
      URL_HINT_SERVICE_IDS.includes(id) &&
      svcPort > 0 &&
      (id !== "fileflows" || role === "server" || !role)
    ) {
      urlHints[id] = serviceHomeUrl(host, svcPort);
    }
  }

  const integrations = loadIntegrationsSettings();
  const integrationsPatch = {};
  for (const id of INTEGRATION_SERVICE_IDS) {
    const hint = urlHints[id];
    if (!hint) continue;
    const currentUrl = integrations[id]?.baseUrl || "";
    if (isLocalServiceUrl(currentUrl)) {
      integrationsPatch[id] = { baseUrl: hint };
    }
  }

  if (Object.keys(integrationsPatch).length > 0) {
    updateIntegrationsSettings(integrationsPatch);
  }

  const next = {
    ...settings,
    pcs,
    services,
    companionUrlHints: urlHints,
  };
  saveWatchdogSettings(next);
  restartWatchLoop();

  const merged = existingIdx >= 0;
  const hasFileFlows = serviceList.some((s) =>
    String(s?.id || "").startsWith("fileflows"),
  );
  const restartBits = hasFileFlows
    ? "qBit/SAB/FileFlows restarts will use Companion."
    : "qBit/SAB restarts will use Companion.";
  return {
    ok: true,
    pcId,
    companionUrl,
    merged,
    message: merged
      ? `Updated ${nextPc.name} — ${restartBits}`
      : `Registered ${nextPc.name} — ${restartBits}`,
    urlHints,
  };
}

/**
 * Localhost admin: drop Companion pairing so a reinstall can register again.
 * @param {string} [pcId]
 */
export function clearCompanionPairing(pcId) {
  const settings = loadWatchdogSettings();
  const pcs = Array.isArray(settings.pcs) ? [...settings.pcs] : [];
  const targetId = String(pcId || "").trim();
  const nextPcs = targetId
    ? pcs.filter((pc) => pc.id !== targetId)
    : pcs.filter((pc) => !String(pc.companionUrl || "").trim());

  const removed = pcs.length - nextPcs.length;
  if (removed === 0 && targetId) {
    throw new Error(`No paired Companion PC found with id "${targetId}".`);
  }

  const services = { ...settings.services };
  for (const [id, cfg] of Object.entries(services)) {
    if (!cfg) continue;
    const restartPc = String(cfg.restartPcId || "").trim();
    if (!restartPc) continue;
    const stillThere = nextPcs.some((pc) => pc.id === restartPc);
    if (!stillThere) {
      services[id] = { ...cfg, restartPcId: "" };
    }
  }

  saveWatchdogSettings({
    ...settings,
    pcs: nextPcs,
    services,
  });
  restartWatchLoop();
  return {
    ok: true,
    removed,
    message:
      removed > 0
        ? `Cleared ${removed} Companion pairing(s). Companion can register again.`
        : "No Companion pairings to clear.",
  };
}

export function getCompanionUrlHints() {
  const settings = loadWatchdogSettings();
  return settings.companionUrlHints || {};
}
