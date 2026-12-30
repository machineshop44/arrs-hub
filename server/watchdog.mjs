import net from "node:net";
import {
  guessBroadcastAddress,
  isHostOnline,
  normalizeMac,
  sendWakeOnLan,
} from "./wol.mjs";
import {
  loadWatchdogSettings,
  saveWatchdogSettings,
} from "./watchdog-store.mjs";
import { DISCORD_COLORS, sendDiscordWebhook } from "./discord.mjs";
import { validateServicesPatch } from "./launch-policy.mjs";
import {
  discordUsesDailyDigest,
  flushDiscordDigest,
  queueDiscordDigest,
} from "./discord-digest.mjs";
import { loadMonitorSettings } from "./monitor-settings.mjs";
import {
  checkCompanionHealth,
  requestCompanionRestart,
  requestCompanionServiceStatus,
} from "./companion-client.mjs";
import {
  checkLocalServiceStatus,
  findProcessesByName,
  restartServiceOrExe,
} from "./restart-windows.mjs";
import { windowsServiceExists } from "./fileflows-launch.mjs";
import { checkLocalAppHealth, isLocalAppId } from "./local-app-health.mjs";

/**
 * @typedef {object} WatchTarget
 * @property {string} id
 * @property {string} name
 * @property {string} url
 * @property {"home"|"remote"} [mode]
 * @property {boolean} [allowRestart]
 * @property {"tcp"|"companion"|"local"} [probe]
 */

const COMPANION_PROBE_URL = "companion://local";

function wantsCompanionProbe(target, serviceCfg) {
  if (target?.probe === "companion") return true;
  const url = String(target?.url || "").trim().toLowerCase();
  if (url.startsWith("companion:")) return true;
  if (String(target?.id || "") === "fileflows-node") return true;
  if (String(target?.id || "") === "surfshark") return true;
  // Media Home / Bookarr listen on their own PC, so ask Companion when assigned there.
  if (isLocalAppId(target?.id) && String(serviceCfg?.restartPcId || "").trim()) {
    return true;
  }
  // No TCP URL but Companion restart PC is set - ask Companion.
  if (!hostPortFromUrl(target?.url) && String(serviceCfg?.restartPcId || "").trim()) {
    return true;
  }
  return false;
}

/** Hub-PC Windows service with no TCP port (StableBit DrivePool / Scanner). */
function wantsLocalProbe(target) {
  if (target?.probe === "local") return true;
  return String(target?.url || "")
    .trim()
    .toLowerCase()
    .startsWith("local:");
}

async function probeLocalService(target, serviceCfg) {
  const serviceName = String(serviceCfg.windowsService || "").trim();
  if (!serviceName) {
    return {
      up: false,
      latencyMs: null,
      message: "No Windows service name set in Port Watch",
    };
  }
  if (!windowsServiceExists(serviceName)) {
    // Service name differs on this install — the process list still tells us if it runs.
    if (Array.isArray(serviceCfg.processNames) && serviceCfg.processNames.length) {
      const found = await findProcessesByName(serviceCfg.processNames);
      if (found.ok && found.running.length) {
        const hit = found.running[0];
        return {
          up: true,
          latencyMs: null,
          message: `Process running (${hit.name}.exe pid=${hit.pid}); service "${serviceName}" not found`,
        };
      }
    }
    // Not installed on this PC — stay grey instead of alerting / restarting.
    return {
      up: null,
      latencyMs: null,
      message: `Service "${serviceName}" not installed on the Hub PC`,
    };
  }
  const status = await checkLocalServiceStatus({
    id: target.id,
    windowsService: serviceName,
  });
  if (!status.ok) {
    return { up: null, latencyMs: status.latencyMs, message: status.message };
  }
  return {
    up: Boolean(status.running),
    latencyMs: status.latencyMs,
    message: status.message,
  };
}

/** @type {WatchTarget[]} */
let targets = [];

/** @type {Map<string, { up: boolean|null, latencyMs: number|null, lastChecked: string|null, consecutiveFails: number, lastRestartAt: string|null, lastRestartResult: string|null, message: string, downAlertSent: boolean }>} */
const state = new Map();

/** @type {Map<string, { online: boolean|null, lastChecked: string|null, consecutiveFails: number, lastWakeAt: string|null, lastWakeResult: string|null, message: string, method: string|null, downAlertSent: boolean }>} */
const pcState = new Map();

/** Last successful Companion health per PC id — lets app probes skip a redundant health call. */
const companionHealthOk = new Map();
const COMPANION_HEALTH_FRESH_MS = 120_000;

async function companionReachable(pc) {
  const last = companionHealthOk.get(pc.id);
  if (last && Date.now() - last < COMPANION_HEALTH_FRESH_MS) {
    return { online: true, latencyMs: null, message: "Companion online (recent)" };
  }
  // Busy check cycle: give Companion a second, longer chance before calling it unreachable.
  let health = await checkCompanionHealth(pc.companionUrl, pc.companionApiKey);
  if (!health.online && !/401|403|api key/i.test(String(health.message || ""))) {
    health = await checkCompanionHealth(pc.companionUrl, pc.companionApiKey, 10_000);
  }
  if (health.online) companionHealthOk.set(pc.id, Date.now());
  return health;
}

function companionPcFor(serviceCfg, settings) {
  const pcId = String(serviceCfg?.restartPcId || "").trim();
  if (!pcId) return null;
  const pc = (settings.pcs || []).find((item) => item.id === pcId);
  return pc && String(pc.companionUrl || "").trim() && String(pc.companionApiKey || "").trim() ? pc : null;
}

/** Per PC: apps that went silent together with Companion this cycle, and whether we already alerted. */
/** @type {Map<string, { pc: object, apps: Set<string>, alerted: boolean }>} */
const pcOutages = new Map();
/** @type {Set<string>} */
let pcUnreachableThisCycle = new Set();

function notePcUnreachable(pc, appName) {
  pcUnreachableThisCycle.add(pc.id);
  const entry = pcOutages.get(pc.id) || { pc, apps: new Set(), alerted: false };
  entry.pc = pc;
  entry.apps.add(appName);
  pcOutages.set(pc.id, entry);
}

/** One Discord alert per outage instead of one per app (and no app restarts). */
async function flushPcOutages(settings) {
  for (const [pcId, entry] of pcOutages) {
    const name = entry.pc.name || entry.pc.host || "Companion PC";
    if (!pcUnreachableThisCycle.has(pcId)) {
      const last = companionHealthOk.get(pcId);
      // Only call it recovered once Companion actually answered again (not just a skipped probe).
      if (!last || Date.now() - last > COMPANION_HEALTH_FRESH_MS) continue;
      if (entry.alerted && settings.discordNotifyRecovered !== false) {
        await notifyDiscord(settings, {
          title: `${name} is responding again`,
          description: `Companion and the apps on \`${entry.pc.host || name}\` are answering again.`,
          color: DISCORD_COLORS.recovered,
        });
      }
      pcOutages.delete(pcId);
      continue;
    }
    // Ping also failed → checkPcs already sends "appears offline".
    if (entry.alerted || pcState.get(pcId)?.online === false) continue;
    entry.alerted = true;
    if (settings.discordNotifyDown === false) continue;
    await notifyDiscord(settings, {
      title: `${name} not responding`,
      description: [
        `${[...entry.apps].join(", ")} and the Companion app on \`${entry.pc.host || name}\` all stopped answering at once.`,
        "Reason: the PC or its network looks down (sleep, VPN reconnect, network drop) — not the apps themselves.",
        "Not restarting apps. You'll get a message when it responds again.",
      ].join("\n"),
      color: DISCORD_COLORS.down,
    });
  }
}

/** @type {ReturnType<typeof setInterval> | null} */
let timer = null;

/** @type {ReturnType<typeof setTimeout> | null} */
let firstCycleTimer = null;

/** Wall clock when Hub watchdog first started (process lifetime). */
let watchdogStartedAt = 0;

const FIRST_CYCLE_SETTLE_MS = 10_000;

function startupGraceRemainingMs(settings) {
  const graceSec = Math.max(0, Number(settings?.startupGraceSeconds) || 0);
  if (!watchdogStartedAt || graceSec <= 0) return 0;
  return Math.max(0, graceSec * 1000 - (Date.now() - watchdogStartedAt));
}

const HUNG_UI_MSG = /did not answer within/i;

function failThresholdFor(target, settings, result) {
  const base = Math.max(1, Number(settings?.failThreshold) || 2);
  // FileFlows Node is a flaky process probe (dotnet.dll) — need more misses.
  if (target?.id === "fileflows-node") return Math.max(4, base);
  // Port open but the web UI is slow (SABnzbd unpacking/repairing, *arr busy) — wait ~2 min before restarting.
  if (HUNG_UI_MSG.test(String(result?.message || ""))) {
    return Math.max(Number(settings?.hungFailThreshold) || 4, base);
  }
  return base;
}

/** Web UI answer limit: SABnzbd freezes its UI during big unpack/repair jobs. */
function webUiTimeoutMs(target, inStartupGrace) {
  if (inStartupGrace) return 15000;
  return target?.id === "sabnzbd" ? 20000 : 8000;
}

function maskWebhook(url) {
  if (!url) return "";
  if (url.length <= 24) return "••••••••";
  return `${url.slice(0, 40)}…${url.slice(-6)}`;
}

function pickSecret(incoming, current) {
  if (typeof incoming !== "string") return current;
  const trimmed = incoming.trim();
  if (!trimmed) return current;
  if (trimmed.includes("…") || trimmed.includes("•")) return current;
  return trimmed;
}

function applyWatchTargets(nextTargets, { persist = true } = {}) {
  targets = Array.isArray(nextTargets) ? nextTargets : [];
  for (const target of targets) {
    if (!state.has(target.id)) {
      state.set(target.id, {
        up: null,
        latencyMs: null,
        lastChecked: null,
        consecutiveFails: 0,
        lastRestartAt: null,
        lastRestartResult: null,
        message: "Waiting for first check",
        downAlertSent: false,
        mode: target.mode || "home",
      });
    }
  }
  if (persist) {
    try {
      const settings = loadWatchdogSettings();
      saveWatchdogSettings({
        ...settings,
        targets: targets.map((t) => ({
          id: String(t.id || ""),
          name: String(t.name || ""),
          url: String(t.url || ""),
          mode: t.mode === "remote" ? "remote" : "home",
          allowRestart: Boolean(t.allowRestart),
          probe:
            t.probe === "companion" || t.probe === "local" ? t.probe : "tcp",
        })),
      });
    } catch (err) {
      console.error("Failed to persist Port Watch targets:", err?.message || err);
    }
  }
}

export function setWatchTargets(nextTargets) {
  applyWatchTargets(nextTargets, { persist: true });
}

export function getWatchStatus() {
  const settings = loadWatchdogSettings();
  return {
    settings: {
      enabled: settings.enabled,
      intervalSeconds: settings.intervalSeconds,
      failThreshold: settings.failThreshold,
      startupGraceSeconds: Math.max(0, Number(settings.startupGraceSeconds) || 0),
      startupGraceRemainingSeconds: Math.ceil(
        startupGraceRemainingMs(settings) / 1000,
      ),
      restartCooldownSeconds: settings.restartCooldownSeconds,
      autoRestart: settings.autoRestart,
      wolEnabled: settings.wolEnabled !== false,
      wolCooldownSeconds: settings.wolCooldownSeconds || 300,
      pcs: (settings.pcs || []).map((pc) => ({
        id: pc.id,
        name: pc.name,
        host: pc.host,
        mac: pc.mac,
        monitor: pc.monitor,
        wakeOnLan: pc.wakeOnLan,
        companionUrl: pc.companionUrl || "",
        companionApiKeySet: Boolean(pc.companionApiKey),
        companionId: pc.companionId || "",
        lastRegisterAt: pc.lastRegisterAt || null,
        companionVersion: pc.companionVersion || "",
      })),
      discordWebhookUrl: settings.discordWebhookUrl
        ? maskWebhook(settings.discordWebhookUrl)
        : "",
      discordWebhookSet: Boolean(settings.discordWebhookUrl),
      discordNotifyDown: settings.discordNotifyDown !== false,
      discordNotifyRestart: settings.discordNotifyRestart !== false,
      discordNotifyRecovered: settings.discordNotifyRecovered !== false,
      services: settings.services,
    },
    targets,
    services: Object.fromEntries(
      [...state.entries()].map(([id, value]) => [id, value]),
    ),
    pcs: Object.fromEntries([...pcState.entries()].map(([id, value]) => [id, value])),
  };
}

export function updateWatchdogSettings(partial) {
  const current = loadWatchdogSettings();
  const body = partial ?? {};
  const { discordWebhookUrl: _incomingUrl, services: partialServices, pcs, ...rest } =
    body;

  // Launch-policy gate: exePath / exeArgs / service names that would let a
  // caller run arbitrary programs are refused at write time (changed fields only).
  const launchError = validateServicesPatch(current.services, partialServices);
  if (launchError) {
    throw new Error(`Blocked by launch policy — ${launchError}`);
  }

  const next = {
    ...current,
    ...rest,
    discordWebhookUrl: pickSecret(body.discordWebhookUrl, current.discordWebhookUrl),
    services: {
      ...current.services,
      ...(partialServices ?? {}),
    },
    pcs: Array.isArray(pcs)
      ? pcs
          .map((pc) => {
            const prev = (current.pcs || []).find((item) => item.id === pc.id);
            return {
              id: String(pc.id || cryptoRandomId()),
              name: String(pc.name || "PC").trim() || "PC",
              host: String(pc.host || "").trim(),
              mac: normalizeMac(pc.mac) || String(pc.mac || "").trim(),
              monitor: pc.monitor !== false,
              wakeOnLan: pc.wakeOnLan !== false,
              companionUrl: String(pc.companionUrl || "").trim(),
              companionApiKey: pickSecret(
                pc.companionApiKey,
                prev?.companionApiKey || "",
              ),
              companionId: String(pc.companionId || prev?.companionId || "").trim(),
              lastRegisterAt: prev?.lastRegisterAt || null,
              companionVersion: prev?.companionVersion || "",
            };
          })
          .filter((pc) => pc.host || pc.mac || pc.companionUrl)
      : current.pcs,
  };
  saveWatchdogSettings(next);
  restartWatchLoop();
  return next;
}

function cryptoRandomId() {
  return `pc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function wakeByMacNow(macRaw, hostHint = "") {
  const mac = normalizeMac(macRaw);
  if (!mac) {
    throw new Error("MAC address must look like AA:BB:CC:DD:EE:FF");
  }
  const broadcast =
    guessBroadcastAddress(hostHint) || "255.255.255.255";
  const result = await sendWakeOnLan(mac, { broadcastAddress: broadcast });
  return {
    ok: true,
    mac: result.mac,
    broadcast,
    message: `Wake-on-LAN sent to ${result.mac} via ${broadcast}`,
  };
}

export async function wakePcNow(pcId) {
  const settings = loadWatchdogSettings();
  const pc = (settings.pcs || []).find((item) => item.id === pcId);
  if (!pc) throw new Error("PC not found in Wake-on-LAN list.");
  if (!normalizeMac(pc.mac)) {
    throw new Error(`Add a valid MAC address for ${pc.name}.`);
  }
  const broadcast =
    guessBroadcastAddress(pc.host) || "255.255.255.255";
  const result = await sendWakeOnLan(pc.mac, { broadcastAddress: broadcast });
  const prev = pcState.get(pc.id) ?? {};
  pcState.set(pc.id, {
    ...prev,
    lastWakeAt: new Date().toISOString(),
    lastWakeResult: `WOL sent to ${result.mac}`,
    message: `Manual WOL sent via ${broadcast}`,
  });
  return {
    ok: true,
    pc: pc.name,
    mac: result.mac,
    broadcast,
    message: `Wake-on-LAN sent for ${pc.name}`,
  };
}

export async function testDiscordWebhook() {
  const settings = loadWatchdogSettings();
  if (!settings.discordWebhookUrl) {
    return { ok: false, message: "No Discord webhook URL saved yet." };
  }
  return sendDiscordWebhook(settings.discordWebhookUrl, {
    title: "Arrs Hub test",
    description:
      "Port Watch can reach Discord. You’ll get alerts when a monitored port goes down and when a restart succeeds or fails.",
    color: DISCORD_COLORS.test,
  });
}

function hostPortFromUrl(raw) {
  try {
    const withProtocol = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)
      ? raw
      : `http://${raw}`;
    const url = new URL(withProtocol);
    const host = url.hostname;
    const port =
      url.port ||
      (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");
    if (!host || !port) return null;
    return { host, port: Number(port) };
  } catch {
    return null;
  }
}

function checkPort(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host, port });
    let settled = false;

    const finish = (up, message) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        up,
        latencyMs: up ? Date.now() - started : null,
        message,
      });
    };

    socket.setTimeout(timeoutMs);
    socket.on("connect", () => finish(true, "Port open"));
    socket.on("timeout", () =>
      finish(
        false,
        "Timed out — no TCP response (firewall, hung app, or host busy)",
      ),
    );
    socket.on("error", (err) => finish(false, humanizeSocketError(err)));
  });
}

/**
 * After the TCP port opens, make sure the web UI actually answers. A frozen
 * app can keep its port open while never replying. Any HTTP status counts as
 * alive (401/404 included); only a timeout or dropped connection is a fail.
 */
export async function checkHttpAlive(rawUrl, timeoutMs = 8000) {
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`);
  } catch {
    return { up: true, message: "Port open" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { up: true, message: "Port open" };
  }
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    res.body?.cancel().catch(() => {});
    return { up: true, latencyMs: Date.now() - started, message: `Port open · web UI answered (HTTP ${res.status})` };
  } catch (err) {
    const name = err?.name || "";
    if (name === "TimeoutError" || name === "AbortError") {
      return {
        up: false,
        latencyMs: null,
        message: `Port open but the web UI did not answer within ${Math.round(timeoutMs / 1000)}s — app looks hung`,
      };
    }
    const code = String(err?.cause?.code || "");
    // TLS / protocol quirks mean something is serving; only treat resets as hung.
    if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") {
      return { up: false, latencyMs: null, message: "Port open but the connection dropped before the web UI answered — app looks hung" };
    }
    return { up: true, latencyMs: Date.now() - started, message: "Port open" };
  }
}

/** Map Node net errors to plain-language Port Watch detail. */
function humanizeSocketError(err) {
  const code = String(err?.code || "").toUpperCase();
  const raw = String(err?.message || "").trim() || "Connection failed";
  switch (code) {
    case "ECONNREFUSED":
      return "Connection refused — nothing accepting on that port (app closed, crashed, or not listening yet)";
    case "ETIMEDOUT":
      return "Timed out — no TCP response (firewall, hung app, or host busy)";
    case "EHOSTUNREACH":
      return "Host unreachable — PC offline, wrong IP, or no route";
    case "ENETUNREACH":
      return "Network unreachable — VPN/routing issue or PC offline";
    case "ENOTFOUND":
      return "Host name not found — DNS/hostname misconfigured";
    case "ECONNRESET":
      return "Connection reset — app closed the socket during connect";
    case "ECONNABORTED":
      return "Connection aborted";
    default:
      return raw;
  }
}

/**
 * Best-effort "why" for Discord: port probe + process/service state.
 * @returns {Promise<string>}
 */
async function explainDownReason({
  result,
  companionProbe,
  serviceCfg,
  settings,
  serviceId,
}) {
  const probeMsg = String(result?.message || "Check failed").trim();
  if (companionProbe) {
    if (/not running/i.test(probeMsg) || result?.up === false) {
      return `Process/service is not running (closed, crashed, or stopped). ${probeMsg}`;
    }
    return probeMsg;
  }

  const usesCompanion = Boolean(String(serviceCfg?.restartPcId || "").trim());
  const hasLocalTarget =
    Boolean(String(serviceCfg?.windowsService || "").trim()) ||
    Boolean(String(serviceCfg?.exePath || "").trim());

  if (!hasLocalTarget) {
    return probeMsg;
  }

  try {
    let status;
    if (usesCompanion) {
      const pc = (settings.pcs || []).find(
        (item) => item.id === String(serviceCfg.restartPcId || "").trim(),
      );
      if (!pc || !String(pc.companionUrl || "").trim()) {
        return probeMsg;
      }
      if (pcState.get(pc.id)?.online === false) {
        return `${probeMsg}\nReason: Downloader/Companion PC is offline — app likely unreachable rather than confirmed closed.`;
      }
      status = await requestCompanionServiceStatus(
        pc.companionUrl,
        pc.companionApiKey,
        { ...serviceCfg, id: serviceId || serviceCfg.id },
      );
    } else {
      status = await checkLocalServiceStatus({
        ...serviceCfg,
        id: serviceId || serviceCfg.id,
      });
    }

    if (!status?.ok && status?.running !== true && status?.running !== false) {
      return probeMsg;
    }

    if (status.running === false) {
      const svc =
        status.serviceState != null
          ? ` (Windows service: ${status.serviceState})`
          : "";
      if (HUNG_UI_MSG.test(probeMsg)) {
        return `${probeMsg}\nReason: The port is open but the app's process wasn't found${svc} — it may be shutting down or hung.`;
      }
      return `${probeMsg}\nReason: Process/service is not running${svc} — likely closed, crashed, or stopped.`;
    }

    if (status.running === true) {
      if (HUNG_UI_MSG.test(probeMsg)) {
        return `${probeMsg}\nReason: Process is running (${status.message || "running"}) and the port is open, but the web UI isn't answering — hung or very busy.`;
      }
      return `${probeMsg}\nReason: Process is still running (${status.message || "running"}) but the port is not accepting connections — hung, still starting, or wrong port.`;
    }
  } catch {
    // keep probe-only detail
  }

  return probeMsg;
}

async function restartForService(serviceCfg, settings) {
  const pcId = String(serviceCfg.restartPcId || "").trim();
  if (!pcId) {
    return restartServiceOrExe(serviceCfg);
  }

  const pc = (settings.pcs || []).find((item) => item.id === pcId);
  if (!pc) {
    return { ok: false, message: "Companion PC not found in Port Watch settings." };
  }
  if (!String(pc.companionUrl || "").trim()) {
    return {
      ok: false,
      message: `Set Companion URL on "${pc.name || "PC"}" in Port Watch.`,
    };
  }

  const live = pcState.get(pcId);
  if (live?.online !== true) {
    return {
      ok: false,
      message: `Companion PC offline (${pc.name || pc.host}) — Wake-on-LAN may be pending.`,
    };
  }

  const result = await requestCompanionRestart(
    pc.companionUrl,
    pc.companionApiKey,
    serviceCfg,
  );
  if (result.ok) {
    return {
      ok: true,
      message: `Companion restart: ${result.message}`,
    };
  }
  return result;
}

const RESTART_REMINDER_MS = 6 * 60 * 60 * 1000;
const RESTART_BACKOFF_MAX_MS = 60 * 60 * 1000;

/** Cooldown before the next restart attempt: doubles per attempt while still down, capped at 1 h. */
export function restartBackoffMs(settings, attempts) {
  const base = Math.max(30, Number(settings.restartCooldownSeconds) || 120) * 1000;
  const n = Math.max(0, Number(attempts) || 0);
  return Math.min(RESTART_BACKOFF_MAX_MS, base * 2 ** Math.max(0, n - 1));
}

async function notifyDiscord(settings, payload) {
  if (!settings.discordWebhookUrl) return;
  const monitor = loadMonitorSettings();
  if (discordUsesDailyDigest(monitor)) {
    const title = String(payload?.title || "").trim();
    const detail = String(payload?.description || "")
      .split(/\n/)
      .map((s) => s.trim())
      .find(Boolean);
    queueDiscordDigest("watchdog", {
      line: detail ? `**${title}** — ${detail}` : title,
      severity: payload?.color === DISCORD_COLORS.down ? "error" : "info",
    });
    await flushDiscordDigest(settings.discordWebhookUrl, {
      discordDigestHour: monitor.discordDigestHour,
    });
    return;
  }
  const result = await sendDiscordWebhook(settings.discordWebhookUrl, payload);
  if (!result.ok) {
    console.error("Discord webhook failed:", result.message);
  }
}

async function probeViaCompanion(target, serviceCfg, settings) {
  let pcId = String(serviceCfg.restartPcId || "").trim();
  let pc = (settings.pcs || []).find((item) => item.id === pcId);
  // FileFlows Node often needs Companion even if Restart-on was never set.
  if (!pc || !String(pc.companionUrl || "").trim()) {
    pc = (settings.pcs || []).find((item) =>
      String(item.companionUrl || "").trim(),
    );
    pcId = pc?.id || "";
  }
  if (!pcId || !pc) {
    return {
      up: false,
      latencyMs: null,
      message: "Set Restart on → Companion PC in Port Watch for this service.",
    };
  }
  if (!String(pc.companionUrl || "").trim()) {
    return {
      up: false,
      latencyMs: null,
      message: `Companion URL missing on "${pc.name || "PC"}".`,
    };
  }

  // Companion problems mean "can't see the app", not "app is down" — never restart/alert on them.
  const unreachable = (message, latencyMs = null) => ({
    up: null,
    companionUnreachable: true,
    latencyMs,
    message,
  });

  const live = pcState.get(pcId);
  if (live?.online === false) {
    return unreachable(`Status unknown — Companion PC offline (${pc.name || pc.host})`);
  }

  // Host ping can look "online" while Companion API key is wrong — verify API first.
  if (!String(pc.companionApiKey || "").trim()) {
    return unreachable(
      `Status unknown — Companion API key missing on "${pc.name || "PC"}". Re-register Companion.`,
    );
  }
  const health = await companionReachable(pc);
  if (!health.online) {
    const authFail = /401|403|api key/i.test(String(health.message || ""));
    return unreachable(
      authFail
        ? `Status unknown — Companion rejected the API key (${health.message}). Re-register Companion.`
        : `Status unknown — can't reach Companion at ${pc.companionUrl} (${health.message}). Is Companion running? On that PC use tray → "Allow through Windows Firewall".`,
      health.latencyMs,
    );
  }

  const hints = [];
  if (target.id === "fileflows-node") {
    hints.push("FileFlows.Node", "fileflows.node", "fileflows.node.dll");
  }
  if (target.id === "fileflows") {
    hints.push("FileFlows.Server", "fileflows.server", "fileflows.server.dll");
  }
  if (target.id === "surfshark") {
    hints.push("Surfshark", "Surfshark.exe");
  }

  const status = await requestCompanionServiceStatus(
    pc.companionUrl,
    pc.companionApiKey,
    {
      id: target.id,
      windowsService: serviceCfg.windowsService,
      exePath: serviceCfg.exePath,
      exeArgs: serviceCfg.exeArgs,
      exeCwd: serviceCfg.exeCwd,
      processHints: hints,
      port: isLocalAppId(target.id) ? hostPortFromUrl(target.url)?.port : undefined,
    },
  );

  if (!status.ok && status.running !== true) {
    const msg = String(status.message || "Companion status check failed");
    const authFail = /401|api key|unauthorized|invalid companion/i.test(msg);
    return unreachable(
      authFail
        ? `Status unknown — Companion rejected the API key. Re-register Companion. ${msg}`
        : `Status unknown — Companion status check failed (${msg})`,
      status.latencyMs,
    );
  }

  const detailParts = [
    status.message || (status.running ? "Running" : "Not running"),
  ];
  if (status.method) detailParts.push(`via ${status.method}`);
  if (status.serviceState) detailParts.push(`service=${status.serviceState}`);

  return {
    up: Boolean(status.running),
    latencyMs: status.latencyMs,
    message: detailParts.join(" · "),
  };
}

/** Targets with a probe still running — overlapping cycles skip them instead of stacking checks. */
const probesInFlight = new Set();

async function checkOne(target) {
  if (probesInFlight.has(target.id)) return;
  probesInFlight.add(target.id);
  try {
    await checkOneInner(target);
  } finally {
    probesInFlight.delete(target.id);
  }
}

async function checkOneInner(target) {
  const settings = loadWatchdogSettings();
  const serviceCfg = settings.services[target.id] ?? {
    monitor: true,
    autoRestart: false,
    windowsService: "",
  };

  if (!settings.enabled || serviceCfg.monitor === false) {
    state.set(target.id, {
      ...(state.get(target.id) ?? {}),
      up: null,
      latencyMs: null,
      lastChecked: new Date().toISOString(),
      message: "Monitoring disabled",
    });
    return;
  }

  const localProbe = wantsLocalProbe(target);
  const companionProbe = !localProbe && wantsCompanionProbe(target, serviceCfg);
  const serviceProbe = localProbe || companionProbe;
  const parsed = serviceProbe ? null : hostPortFromUrl(target.url);
  const graceLeftMs = startupGraceRemainingMs(settings);
  const inStartupGrace = graceLeftMs > 0;

  let result;
  if (localProbe) {
    result = await probeLocalService(target, serviceCfg);
  } else if (companionProbe) {
    result = await probeViaCompanion(target, serviceCfg, settings);
  } else if (!parsed) {
    state.set(target.id, {
      ...(state.get(target.id) ?? {}),
      up: false,
      latencyMs: null,
      lastChecked: new Date().toISOString(),
      message: "Invalid URL",
    });
    return;
  } else {
    // Give LAN / *arr more time to answer while Hub itself is still starting.
    result = await checkPort(
      parsed.host,
      parsed.port,
      inStartupGrace ? 5000 : 2500,
    );
    if (result.up) {
      const timeout = webUiTimeoutMs(target, inStartupGrace);
      const web = isLocalAppId(target.id)
        ? await checkLocalAppHealth(target.id, target.url, timeout)
        : await checkHttpAlive(target.url, timeout);
      result = {
        up: web.up,
        latencyMs: web.up ? (result.latencyMs ?? web.latencyMs ?? null) : null,
        message: web.message,
      };
    }
  }

  // App on a Companion PC failed: only call it "down" if Companion still answers.
  // App port AND Companion both silent = the PC / its network is down, not the app.
  if (result.up === false && !serviceProbe) {
    const pc = companionPcFor(serviceCfg, settings);
    if (pc) {
      const health = await companionReachable(pc);
      if (!health.online) {
        notePcUnreachable(pc, target.name || target.id);
        result = {
          up: null,
          companionUnreachable: true,
          latencyMs: null,
          message: `Status unknown — ${pc.name || "Companion PC"} not responding (${result.message}; Companion also unreachable). Not restarting.`,
        };
      }
    }
  }

  // First minutes after Hub start: treat hard fails as "still verifying"
  // so we don't Discord-down or relaunch ytarr/Radarr (extra Chrome windows).
  if (inStartupGrace && result.up === false) {
    const secs = Math.max(1, Math.ceil(graceLeftMs / 1000));
    const prevSoft = state.get(target.id) ?? {
      consecutiveFails: 0,
      lastRestartAt: null,
      lastRestartResult: null,
      downAlertSent: false,
      up: null,
    };
    state.set(target.id, {
      ...prevSoft,
      // Keep green if we already confirmed up; otherwise stay unknown (not red).
      up: prevSoft.up === true ? true : null,
      latencyMs: null,
      lastChecked: new Date().toISOString(),
      consecutiveFails: 0,
      downAlertSent: false,
      message: `Startup verify (${secs}s left) — not restarting yet`,
    });
    return;
  }

  const prev = state.get(target.id) ?? {
    consecutiveFails: 0,
    lastRestartAt: null,
    lastRestartResult: null,
    downAlertSent: false,
    up: null,
  };

  const threshold = failThresholdFor(target, settings, result);
  const lastRestartAtPrev = prev.lastRestartAt ?? null;
  const recentlyRestarted =
    lastRestartAtPrev &&
    Date.now() - Date.parse(lastRestartAtPrev) < 90_000;
  // After we just launched FileFlows Node, process lookup can miss for a bit.
  if (recentlyRestarted && result.up === false) {
    result = {
      up: null,
      latencyMs: result.latencyMs,
      message: `Settling after restart — ${result.message}`,
    };
  }

  let consecutiveFails =
    result.up === true
      ? 0
      : result.up === false
        ? (prev.consecutiveFails || 0) + 1
        : prev.consecutiveFails || 0;
  let lastRestartAt = prev.lastRestartAt ?? null;
  let lastRestartResult = prev.lastRestartResult ?? null;
  let downAlertSent = Boolean(prev.downAlertSent);

  const confirmedRecovered = result.up === true && downAlertSent;

  let restartAttempts = prev.restartAttempts || 0;
  let lastRestartOk = prev.lastRestartOk ?? null;
  let lastRestartNotifyAt = prev.lastRestartNotifyAt ?? null;
  let lastRestartNotifyMsg = prev.lastRestartNotifyMsg ?? null;

  if (result.up === true) {
    downAlertSent = false;
    restartAttempts = 0;
    lastRestartOk = null;
    lastRestartNotifyAt = null;
    lastRestartNotifyMsg = null;
  }

  // Unknown probe (Companion timeout etc.) — keep last known status message, skip alerts.
  if (result.up === null) {
    state.set(target.id, {
      ...prev,
      up: result.companionUnreachable
        ? null
        : prev.up === true || prev.up === false
          ? prev.up
          : null,
      latencyMs: result.latencyMs,
      lastChecked: new Date().toISOString(),
      consecutiveFails: result.companionUnreachable ? 0 : consecutiveFails,
      lastRestartAt,
      lastRestartResult: result.companionUnreachable ? null : lastRestartResult,
      downAlertSent,
      message: result.message || prev.message || "Status unknown",
    });
    return;
  }

  // Don't flip to down / Discord recovered until misses actually hit the threshold.
  if (result.up === false && consecutiveFails < threshold) {
    state.set(target.id, {
      ...prev,
      up: prev.up === true ? true : prev.up,
      latencyMs: result.latencyMs,
      lastChecked: new Date().toISOString(),
      consecutiveFails,
      lastRestartAt,
      lastRestartResult,
      downAlertSent,
      message: `Unconfirmed miss ${consecutiveFails}/${threshold} — ${result.message}`,
    });
    return;
  }

  const hasRestartTarget =
    Boolean(String(serviceCfg.windowsService || "").trim()) ||
    Boolean(String(serviceCfg.exePath || "").trim());
  const usesCompanion = Boolean(String(serviceCfg.restartPcId || "").trim());
  const canRestart =
    target.allowRestart !== false &&
    (usesCompanion || localProbe || target.mode !== "remote") &&
    settings.autoRestart &&
    serviceCfg.autoRestart &&
    hasRestartTarget;

  const locationLabel = localProbe
    ? "Windows service on Hub PC"
    : companionProbe
      ? "Companion service/process"
      : parsed
        ? `${parsed.host}:${parsed.port}`
        : "unknown";

  if (
    !result.up &&
    !downAlertSent &&
    consecutiveFails >= threshold &&
    settings.discordNotifyDown !== false
  ) {
    downAlertSent = true;
    const detailWithReason = await explainDownReason({
      result,
      companionProbe: serviceProbe,
      serviceCfg,
      settings,
      serviceId: target.id,
    });
    await notifyDiscord(settings, {
      title: `${target.name} is down`,
      description: [
        `Mode: **${target.mode === "remote" ? "Remote" : "Home"}**`,
        serviceProbe
          ? `Check: ${locationLabel}`
          : `Host: \`${locationLabel}\``,
        `Failed checks: **${consecutiveFails}** (threshold ${threshold})`,
        `Detail: ${detailWithReason}`,
        canRestart
          ? usesCompanion
            ? "Arrs Hub will ask the Companion app on that PC to restart."
            : "Arrs Hub will try to restart the Windows service."
          : target.mode === "remote" && !localProbe
            ? "Remote status only - restart is Home/Plex-PC only."
            : "Auto-restart is not enabled for this app.",
      ].join("\n"),
      color: DISCORD_COLORS.down,
    });
  }

  const shouldRestart =
    !result.up &&
    canRestart &&
    consecutiveFails >= threshold;

  if (shouldRestart) {
    const last = lastRestartAt ? Date.parse(lastRestartAt) : 0;
    const cooldownMs = restartBackoffMs(settings, restartAttempts);
    if (Date.now() - last >= cooldownMs) {
      const restart = await restartForService(serviceCfg, settings);
      lastRestartAt = new Date().toISOString();
      lastRestartResult = restart.message;
      consecutiveFails = 0;
      restartAttempts += 1;

      const now = Date.now();
      const notify =
        settings.discordNotifyRestart !== false &&
        (restartAttempts === 1 ||
          restart.ok !== lastRestartOk ||
          restart.message !== lastRestartNotifyMsg ||
          !lastRestartNotifyAt ||
          now - Date.parse(lastRestartNotifyAt) >= RESTART_REMINDER_MS);
      lastRestartOk = restart.ok;

      if (notify) {
        lastRestartNotifyAt = new Date(now).toISOString();
        lastRestartNotifyMsg = restart.message;
        const nextMin = Math.round(restartBackoffMs(settings, restartAttempts) / 60_000);
        await notifyDiscord(settings, {
          title: restart.ok
            ? `${target.name} restart succeeded`
            : `${target.name} restart failed`,
          description: [
            serviceCfg.windowsService
              ? `Service: \`${serviceCfg.windowsService}\``
              : "Service: (none)",
            serviceCfg.exePath
              ? `Exe: \`${serviceCfg.exePath}\``
              : "Exe: (none)",
            restart.message,
            serviceProbe
              ? `Checked: ${locationLabel}`
              : `Checked port: \`${locationLabel}\``,
            restartAttempts > 1
              ? `Attempt ${restartAttempts} while down. Next try in ~${nextMin} min; repeats of this message are muted for 6 h unless the result changes.`
              : "",
          ]
            .filter(Boolean)
            .join("\n"),
          color: restart.ok
            ? DISCORD_COLORS.restartOk
            : DISCORD_COLORS.restartFail,
        });
      }
    }
  }

  if (confirmedRecovered && settings.discordNotifyRecovered !== false) {
    await notifyDiscord(settings, {
      title: `${target.name} is back up`,
      description: serviceProbe
        ? `${result.message}${
            result.latencyMs != null ? ` (${result.latencyMs} ms)` : ""
          }.`
        : `Port \`${locationLabel}\` is responding again${
            result.latencyMs != null ? ` (${result.latencyMs} ms)` : ""
          }.`,
      color: DISCORD_COLORS.recovered,
    });
  }

  state.set(target.id, {
    up: result.up,
    latencyMs: result.latencyMs,
    lastChecked: new Date().toISOString(),
    consecutiveFails,
    lastRestartAt,
    lastRestartResult,
    message:
      localProbe
        ? result.message
        : target.mode === "remote"
        ? result.up
          ? companionProbe
            ? "Remote · running (Companion)"
            : "Remote port open"
          : result.message || "Remote unreachable"
        : result.up
          ? companionProbe
            ? result.message || "Running (Companion)"
            : result.message || "Port open"
          : result.message,
    downAlertSent,
    restartAttempts,
    lastRestartOk,
    lastRestartNotifyAt,
    lastRestartNotifyMsg,
    mode: target.mode || "home",
  });
}

export async function runWatchCycle() {
  const settings = loadWatchdogSettings();
  const snapshot = [...targets];
  const checked = new Set(snapshot.map((t) => t.id));

  // Also probe companion-only services (e.g. FileFlows Node / Surfshark) if not in UI targets yet.
  for (const [id, cfg] of Object.entries(settings.services || {})) {
    if (checked.has(id)) continue;
    if (!cfg?.monitor || !String(cfg.restartPcId || "").trim()) continue;
    if (id !== "fileflows-node" && id !== "surfshark" && !isLocalAppId(id)) continue;
    snapshot.push({
      id,
      name:
        id === "fileflows-node"
          ? "FileFlows Node"
          : id === "surfshark"
            ? "Surfshark"
            : id === "media-home"
              ? "Media Home"
              : id === "bookarr"
                ? "Bookarr"
                : id,
      url: COMPANION_PROBE_URL,
      mode: "home",
      allowRestart: id !== "surfshark",
      probe: "companion",
    });
    checked.add(id);
  }

  // PCs first so Companion-backed app probes can reuse a fresh Companion health result.
  await checkPcs();
  pcUnreachableThisCycle = new Set();
  await Promise.all(snapshot.map((target) => checkOne(target)));
  await flushPcOutages(loadWatchdogSettings());
  return getWatchStatus();
}

async function checkPcs() {
  const settings = loadWatchdogSettings();
  if (!settings.enabled) return;
  const pcs = Array.isArray(settings.pcs) ? settings.pcs : [];

  for (const pc of pcs) {
    if (!pc.monitor || !pc.host) {
      pcState.set(pc.id, {
        ...(pcState.get(pc.id) ?? {}),
        online: null,
        lastChecked: new Date().toISOString(),
        message: pc.monitor ? "No host/IP set" : "Monitoring disabled",
        method: null,
      });
      continue;
    }

    const prev = pcState.get(pc.id) ?? {
      consecutiveFails: 0,
      lastWakeAt: null,
      lastWakeResult: null,
      downAlertSent: false,
      online: null,
    };

    const probe = await isHostOnline(pc.host);
    let online = probe.online;
    let method = probe.method;
    let message = probe.message;

    if (String(pc.companionUrl || "").trim()) {
      const companion = await checkCompanionHealth(
        pc.companionUrl,
        pc.companionApiKey,
      );
      if (companion.online) {
        companionHealthOk.set(pc.id, Date.now());
        online = true;
        message = `Companion online (${companion.message})`;
        method =
          companion.latencyMs != null
            ? `companion:${companion.latencyMs}ms`
            : "companion";
      } else if (!probe.online) {
        companionHealthOk.delete(pc.id);
        online = false;
        message = companion.message || probe.message || "Offline";
        method = null;
      } else {
        companionHealthOk.delete(pc.id);
        message = `${probe.message}; companion: ${companion.message}`;
      }
    }

    let consecutiveFails = online ? 0 : (prev.consecutiveFails || 0) + 1;
    let lastWakeAt = prev.lastWakeAt ?? null;
    let lastWakeResult = prev.lastWakeResult ?? null;
    let downAlertSent = Boolean(prev.downAlertSent);

    if (online) downAlertSent = false;

    const wasOffline = prev.online === false;
    if (online && wasOffline && settings.discordNotifyRecovered !== false) {
      await notifyDiscord(settings, {
        title: `${pc.name} is back online`,
        description: `Host \`${pc.host}\` responded (${probe.method || "ok"}).`,
        color: DISCORD_COLORS.recovered,
      });
    }

    if (
      !online &&
      !downAlertSent &&
      consecutiveFails >= settings.failThreshold &&
      settings.discordNotifyDown !== false
    ) {
      downAlertSent = true;
      await notifyDiscord(settings, {
        title: `${pc.name} appears offline`,
        description: [
          `Host: \`${pc.host}\``,
          `MAC: \`${pc.mac || "not set"}\``,
          `Failed checks: **${consecutiveFails}**`,
          `Detail: ${message || "Host did not respond to ping/Companion health"}`,
          `Reason: PC looks offline (sleep, power loss, network drop, or VPN).`,
          settings.wolEnabled !== false && pc.wakeOnLan && normalizeMac(pc.mac)
            ? "Sending Wake-on-LAN (LAN only)."
            : "Wake-on-LAN not configured/enabled for this PC.",
        ].join("\n"),
        color: DISCORD_COLORS.down,
      });
    }

    const shouldWake =
      !online &&
      settings.wolEnabled !== false &&
      pc.wakeOnLan &&
      Boolean(normalizeMac(pc.mac)) &&
      consecutiveFails >= settings.failThreshold;

    if (shouldWake) {
      const last = lastWakeAt ? Date.parse(lastWakeAt) : 0;
      const cooled =
        Date.now() - last >= (settings.wolCooldownSeconds || 300) * 1000;
      if (cooled) {
        try {
          const broadcast =
            guessBroadcastAddress(pc.host) || "255.255.255.255";
          const wol = await sendWakeOnLan(pc.mac, {
            broadcastAddress: broadcast,
          });
          lastWakeAt = new Date().toISOString();
          lastWakeResult = `WOL sent to ${wol.mac} via ${broadcast}`;
          message = lastWakeResult;
          consecutiveFails = 0;
          if (settings.discordNotifyRestart !== false) {
            await notifyDiscord(settings, {
              title: `${pc.name} Wake-on-LAN sent`,
              description: lastWakeResult,
              color: DISCORD_COLORS.restartOk,
            });
          }
        } catch (err) {
          lastWakeAt = new Date().toISOString();
          lastWakeResult = err instanceof Error ? err.message : String(err);
          message = `WOL failed: ${lastWakeResult}`;
          if (settings.discordNotifyRestart !== false) {
            await notifyDiscord(settings, {
              title: `${pc.name} Wake-on-LAN failed`,
              description: lastWakeResult,
              color: DISCORD_COLORS.restartFail,
            });
          }
        }
      }
    }

    pcState.set(pc.id, {
      online,
      lastChecked: new Date().toISOString(),
      consecutiveFails,
      lastWakeAt,
      lastWakeResult,
      message,
      method: probe.method,
      downAlertSent,
    });
  }
}

/**
 * @param {{ settleFirstCycle?: boolean, settleMs?: number }} [opts]
 */
export function restartWatchLoop(opts = {}) {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (firstCycleTimer) {
    clearTimeout(firstCycleTimer);
    firstCycleTimer = null;
  }
  const settings = loadWatchdogSettings();
  if (!settings.enabled) return;

  const intervalMs = Math.max(10, settings.intervalSeconds) * 1000;
  const settleMs = opts.settleFirstCycle
    ? Math.max(0, Number(opts.settleMs) || FIRST_CYCLE_SETTLE_MS)
    : 0;

  if (settleMs > 0) {
    firstCycleTimer = setTimeout(() => {
      firstCycleTimer = null;
      void runWatchCycle();
    }, settleMs);
  } else {
    void runWatchCycle();
  }
  timer = setInterval(() => {
    void runWatchCycle();
  }, intervalMs);
}

export function startWatchdog() {
  if (!watchdogStartedAt) watchdogStartedAt = Date.now();
  try {
    const settings = loadWatchdogSettings();
    if (Array.isArray(settings.targets) && settings.targets.length > 0) {
      applyWatchTargets(settings.targets, { persist: false });
    }
  } catch (err) {
    console.error("Failed to restore Port Watch targets:", err?.message || err);
  }
  // Brief settle so *arr / ytarr ports are listening before the first probe.
  restartWatchLoop({ settleFirstCycle: true, settleMs: FIRST_CYCLE_SETTLE_MS });
}
