import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildRecyclarrYaml,
  loadSyncSettings,
  saveSyncSettings,
} from "./config.mjs";
import { SYNC_PRESETS } from "./presets.mjs";
import {
  ensureRecyclarrInstalled,
  getInstalledVersion,
  isRecyclarrInstalled,
  runSync,
} from "./recyclarr.mjs";
import {
  getWatchStatus,
  setWatchTargets,
  startWatchdog,
  updateWatchdogSettings,
  runWatchCycle,
  testDiscordWebhook,
  wakeByMacNow,
  wakePcNow,
} from "./watchdog.mjs";
import {
  clearCompanionPairing,
  getCompanionUrlHints,
  registerCompanionPeer,
} from "./companion-register.mjs";
import {
  discoverWorkoutDays,
  getPlexAuthStatus,
  getWorkoutConfig,
  listClients,
  listLibraries,
  logoutPlex,
  playWorkoutDay,
  pollPlexLogin,
  publicWorkoutSettings,
  startPlexLogin,
  streamWorkoutMedia,
  testPlexConnection,
  updateWorkoutConfig,
} from "./plex.mjs";
import {
  getTautulliActivity,
  proxyTautulliImage,
  publicTautulliSettings,
  terminateTautulliSession,
  updateTautulliSettings,
} from "./tautulli.mjs";
import {
  publicIntegrationsSettings,
  updateIntegrationsSettings,
} from "./integrations.mjs";
import {
  approveOmbiRequest,
  denyOmbiRequest,
  getHubStatusSummary,
  getOmbiPendingRequests,
  listOmbiRootFolders,
  searchOmbiRequests,
  submitOmbiRequest,
} from "./activity.mjs";
import { requestBookarr, searchBookarr } from "./bookarr.mjs";
import { getChipAppVersions } from "./app-versions.mjs";
import { collectProblems } from "./problems.mjs";
import {
  applyDismissals,
  dismissProblems,
  getProblemsMonitorStatus,
  restoreDismissedProblems,
  runProblemsScan,
  startProblemsMonitor,
} from "./problems-monitor.mjs";
import {
  getAppUpdateMonitorStatus,
  startAppUpdateMonitor,
} from "./app-update-monitor.mjs";
import {
  isBackupRunning,
  resolveBackupDir,
  runArrBackups,
  startBackupScheduler,
} from "./arr-backup.mjs";
import { removeArrQueueItem } from "./queue-actions.mjs";
import {
  loadMonitorSettings,
  updateMonitorSettings,
} from "./monitor-settings.mjs";
import {
  requestHostname,
  serviceUrlResolverForRequest,
} from "./url-policy.mjs";
import {
  getAppUpdateJob,
  startAppUpdate,
  supportedAppUpdateIds,
} from "./app-update.mjs";
import {
  createPhotoDumpFolder,
  encodePhotoDumpPairPayload,
  findPhotoDumpBySha,
  listPhotoDumpFolders,
  loadPhotoDumpSettings,
  photoDumpDuplicateResult,
  photoDumpPairHostHint,
  publicPhotoDumpSettings,
  publicPhotoDumpStatus,
  savePhotoDumpUploadStream,
  updatePhotoDumpSettings,
  verifyPhotoDumpApiKey,
} from "./photo-dump.mjs";
import {
  loadHubAuthSettings,
  publicHubAuthSettings,
  requireHubAuth,
  updateHubAuthSettings,
  isLocalHubRequest,
} from "./hub-auth.mjs";
import { localRequestGuard, securityHeaders } from "./request-guard.mjs";
import {
  maskedArrCredentialsForDisplay,
  updateArrCredentials,
} from "./arr-api-keys.mjs";
import {
  getPlexUpdateJob,
  getPlexUpdateStatus,
  startPlexUpdateJob,
} from "./plex-update.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.ARRS_HUB_ROOT
  ? path.resolve(process.env.ARRS_HUB_ROOT)
  : path.resolve(__dirname, "..");
const DIST = process.env.ARRS_HUB_DIST
  ? path.resolve(process.env.ARRS_HUB_DIST)
  : path.join(ROOT, "dist");
const desktopMode = process.env.ARRS_HUB_DESKTOP === "1";
const PORT = Number(
  process.env.ARRS_HUB_PORT ||
    process.env.PORT ||
    process.env.ARRS_HUB_SYNC_PORT ||
    (desktopMode ? 3000 : 3847),
);
/**
 * Bind address. Default 0.0.0.0 so phones/tablets on LAN (and port-forwarded
 * remote clients) can reach Workouts + watchdog status APIs. Opt into
 * localhost-only with ARRS_HUB_BIND=127.0.0.1 (ARRS_HUB_HOST also accepted).
 */
const HOST =
  String(
    process.env.ARRS_HUB_BIND || process.env.ARRS_HUB_HOST || "0.0.0.0",
  ).trim() || "0.0.0.0";

/**
 * Packaged Electron unpacks server/ outside the asar, so `../package.json`
 * next to server may be missing. Prefer env from desktop main, then file
 * candidates, then a safe fallback — never crash the hub on missing pkg.
 */
function loadPackageInfo() {
  const fromEnvVersion = String(process.env.ARRS_HUB_VERSION || "").trim();
  const fromEnvName = String(process.env.ARRS_HUB_NAME || "").trim();

  const candidates = [
    path.join(ROOT, "package.json"),
    path.join(__dirname, "..", "package.json"),
    // Packaged: package.json may still live inside app.asar
    process.env.ARRS_HUB_APP_PATH
      ? path.join(process.env.ARRS_HUB_APP_PATH, "package.json")
      : null,
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const pkg = require(candidate);
      return {
        name: fromEnvName || pkg.name || "arrs-hub",
        version: fromEnvVersion || pkg.version || "unknown",
      };
    } catch {
      // try next candidate
    }
  }

  return {
    name: fromEnvName || "arrs-hub",
    version: fromEnvVersion || "unknown",
  };
}

const packageJson = loadPackageInfo();

const app = express();
app.disable("x-powered-by");
app.use(securityHeaders);
// Loopback requests are trusted without a token, so reject DNS-rebinding /
// cross-site traffic (bad Host / Origin / Sec-Fetch-Site) before any route.
app.use(localRequestGuard);
app.use(express.json({ limit: "1mb" }));

app.get("/api/health", (req, res) => {
  const lanReachable = HOST !== "127.0.0.1" && HOST !== "::1" && HOST !== "localhost";
  const auth = loadHubAuthSettings();
  const viaHttps =
    req.secure ||
    String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  const warnings = [];
  if (lanReachable && !viaHttps && !isLocalHubRequest(req)) {
    warnings.push(
      "Hub is reachable over plain HTTP. The Hub token is sent in clear text — use a VPN (WireGuard/Tailscale) or an HTTPS reverse proxy for access outside your home network.",
    );
  }
  res.json({
    warnings,
    ok: true,
    version: packageJson.version,
    name: packageJson.name,
    productName: "Arrs Hub",
    bind: HOST,
    port: PORT,
    lanReachable,
    desktop: desktopMode,
    auth: {
      hubTokenRequired: auth.requireTokenForRemote !== false,
      hubTokenSet: Boolean(String(auth.apiToken || "").trim()),
    },
  });
});

app.get("/api/version", (_req, res) => {
  res.json({
    name: "Arrs Hub",
    version: packageJson.version,
    major: "v1",
    bind: HOST,
    port: PORT,
  });
});

/**
 * Public / special-auth API paths (everything else under /api needs Hub token
 * or localhost). Photo-dump uses X-Arrs-Hub-Key; companion-register is locked
 * after first pair inside registerCompanionPeer.
 */
app.use((req, res, next) => {
  if (!req.path.startsWith("/api")) {
    next();
    return;
  }
  if (req.path === "/api/health" || req.path === "/api/version") {
    next();
    return;
  }
  if (req.path.startsWith("/api/photo-dump")) {
    next();
    return;
  }
  if (
    req.path === "/api/watchdog/companion-register" &&
    req.method === "POST"
  ) {
    next();
    return;
  }
  requireHubAuth(req, res, next);
});

app.get("/api/hub-auth/settings", (req, res) => {
  if (!isLocalHubRequest(req)) {
    res.status(403).json({
      error: "Hub API token settings are only available on the Hub PC (localhost).",
    });
    return;
  }
  try {
    const settings = loadHubAuthSettings();
    res.setHeader("Cache-Control", "no-store");
    res.json({
      settings: {
        ...publicHubAuthSettings(settings),
        apiToken: settings.apiToken || "",
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.put("/api/hub-auth/settings", (req, res) => {
  if (!isLocalHubRequest(req)) {
    res.status(403).json({
      error: "Hub API token settings can only be changed from the Hub PC (localhost).",
    });
    return;
  }
  try {
    const body = req.body ?? {};
    const settings = updateHubAuthSettings(body, {
      rotateToken: body.rotateToken === true,
    });
    res.json({
      ok: true,
      settings: {
        ...publicHubAuthSettings(settings),
        apiToken: settings.apiToken || "",
      },
    });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

/** Drain unread upload body without destroying the socket (so we can still reply). */
function drainPhotoDumpBody(req) {
  try {
    req.resume?.();
  } catch {
    // ignore
  }
}

function readPhotoDumpKey(req) {
  const header = req.headers["x-arrs-hub-key"];
  if (typeof header === "string" && header.trim()) return header.trim();
  const alt = req.headers["x-arrs-photo-dump-key"];
  if (typeof alt === "string" && alt.trim()) return alt.trim();
  // Query-string keys are rejected (logs / Referer leakage).
  return "";
}

function requirePhotoDumpAuth(req, res) {
  if (!verifyPhotoDumpApiKey(readPhotoDumpKey(req))) {
    res.status(401).json({ error: "Invalid or missing photo dump API key." });
    drainPhotoDumpBody(req);
    return false;
  }
  return true;
}

function requireLocalPhotoDumpAdmin(req, res) {
  if (!isLocalHubRequest(req)) {
    res.status(403).json({
      error:
        "Photo dump settings can only be changed from the Hub PC (localhost).",
    });
    drainPhotoDumpBody(req);
    return false;
  }
  return true;
}

function decodePhotoDumpHeader(value, label) {
  if (typeof value !== "string" || !value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`Invalid encoded ${label}.`);
  }
}

/**
 * Local Hub UI: full settings. Remote + valid key: full settings.
 * Remote without key: minimal status only (no rootPath / key mask).
 */
app.get("/api/photo-dump/settings", (req, res) => {
  try {
    const settings = loadPhotoDumpSettings();
    if (isLocalHubRequest(req) || verifyPhotoDumpApiKey(readPhotoDumpKey(req))) {
      res.json({ settings: publicPhotoDumpSettings(settings) });
      return;
    }
    res.json({ settings: publicPhotoDumpStatus(settings) });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

/** Local-only: LAN + WAN URL hints for Mobile setup QR. */
app.get("/api/photo-dump/pair-hint", async (req, res) => {
  if (!requireLocalPhotoDumpAdmin(req, res)) return;
  try {
    res.json({ ok: true, ...(await photoDumpPairHostHint(PORT)) });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

/**
 * Local-only: full Mobile setup payload (photo key + Hub token) for QR.
 * Does not rotate secrets — always available once a photo dump key exists.
 */
app.get("/api/photo-dump/setup-qr", async (req, res) => {
  if (!requireLocalPhotoDumpAdmin(req, res)) return;
  try {
    const settings = loadPhotoDumpSettings();
    const photoKey = String(settings.apiKey || "").trim();
    if (!photoKey) {
      res.status(400).json({
        error: "Generate a photo dump API key first, then the setup QR will appear.",
      });
      return;
    }
    const pairHint = await photoDumpPairHostHint(PORT, {
      pairUrl:
        typeof req.query.pairUrl === "string" ? req.query.pairUrl : settings.pairUrl,
    });
    const pairUrlRaw =
      (typeof req.query.pairUrl === "string" && req.query.pairUrl.trim()
        ? String(req.query.pairUrl).trim().replace(/\/+$/, "")
        : "") ||
      String(settings.pairUrl || "").trim() ||
      pairHint.preferredUrl ||
      pairHint.publicUrl ||
      pairHint.lanUrl ||
      "";
    if (!pairUrlRaw) {
      res.status(400).json({
        error: "Set a Hub URL for Mobile QR (WAN preferred) first.",
      });
      return;
    }
    const hubToken = String(loadHubAuthSettings().apiToken || "").trim();
    const pairPayload = encodePhotoDumpPairPayload({
      url: pairUrlRaw,
      key: photoKey,
      token: hubToken,
    });
    res.json({
      ok: true,
      pairUrl: pairUrlRaw,
      pairPayload,
      photoKeySet: true,
      hubTokenSet: Boolean(hubToken),
      pairHint,
    });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.put("/api/photo-dump/settings", async (req, res) => {
  if (!requireLocalPhotoDumpAdmin(req, res)) return;
  try {
    const body = req.body ?? {};
    const pairHint = await photoDumpPairHostHint(PORT, {
      pairUrl: body.pairUrl,
      preferPublicPairUrl: body.preferPublicPairUrl,
    });
    const pairUrlRaw =
      typeof body.pairUrl === "string" && body.pairUrl.trim()
        ? String(body.pairUrl).trim().replace(/\/+$/, "")
        : pairHint.preferredUrl || pairHint.publicUrl || pairHint.lanUrl;
    const willRotate =
      body.rotateKey === true ||
      (typeof body.apiKey === "string" &&
        body.apiKey.trim() &&
        !body.apiKey.includes("…") &&
        !body.apiKey.includes("•"));
    // Validate pair URL before rotating so we never mint a key we cannot return.
    let pairPayload;
    const hubToken = String(loadHubAuthSettings().apiToken || "").trim();
    if (willRotate && pairUrlRaw) {
      pairPayload = encodePhotoDumpPairPayload({
        url: pairUrlRaw,
        key: "pending",
        token: hubToken,
      });
    }

    const settings = updatePhotoDumpSettings(
      {
        ...body,
        pairUrl: pairUrlRaw || body.pairUrl,
      },
      {
        rotateKey: body.rotateKey === true,
      },
    );
    const apiKeyPlain = willRotate ? settings.apiKey : undefined;
    if (apiKeyPlain && pairUrlRaw) {
      pairPayload = encodePhotoDumpPairPayload({
        url: pairUrlRaw,
        key: apiKeyPlain,
        token: hubToken,
      });
    } else {
      pairPayload = undefined;
    }
    res.json({
      ok: true,
      settings: publicPhotoDumpSettings(settings),
      /** Only returned on localhost when a new key was just set/generated. */
      apiKeyPlain,
      pairHint,
      pairPayload,
    });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.get("/api/photo-dump/folders", (req, res) => {
  try {
    if (!requirePhotoDumpAuth(req, res)) return;
    const folder =
      typeof req.query.path === "string" ? req.query.path : "";
    res.json({ ok: true, ...listPhotoDumpFolders(folder) });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.post("/api/photo-dump/folders", (req, res) => {
  try {
    if (!requirePhotoDumpAuth(req, res)) return;
    const pathRel =
      req.body?.path || req.body?.folder || req.body?.name || "";
    const created = createPhotoDumpFolder(String(pathRel));
    res.json({ ok: true, ...created });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

/**
 * Raw octet-stream upload from Mobile.
 * Headers: X-Arrs-Hub-Key, X-File-Name, X-Relative-Folder?, X-Content-SHA256, X-Expected-Size?
 */
app.post("/api/photo-dump/upload", async (req, res) => {
  try {
    if (!requirePhotoDumpAuth(req, res)) return;
    const settings = loadPhotoDumpSettings();
    if (settings.enabled === false) {
      res.status(403).json({ error: "Photo dump is disabled on the Hub." });
      drainPhotoDumpBody(req);
      return;
    }

    const contentType = String(req.headers["content-type"] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (
      contentType &&
      contentType !== "application/octet-stream"
    ) {
      res.status(415).json({
        error: "Upload Content-Type must be application/octet-stream.",
      });
      drainPhotoDumpBody(req);
      return;
    }

    const max = settings.maxFileBytes || 2 * 1024 * 1024 * 1024;
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > max) {
      res.status(413).json({ error: `File exceeds max size (${max} bytes).` });
      drainPhotoDumpBody(req);
      return;
    }

    const originalName =
      decodePhotoDumpHeader(req.headers["x-file-name"], "file name") ||
      "upload.bin";
    const relativeFolder = decodePhotoDumpHeader(
      req.headers["x-relative-folder"],
      "folder path",
    );
    const expectedSha256 =
      typeof req.headers["x-content-sha256"] === "string"
        ? String(req.headers["x-content-sha256"]).trim().toLowerCase()
        : "";
    const expectedSizeRaw =
      req.headers["x-expected-size"] || req.headers["content-length"];
    const expectedSize = expectedSizeRaw ? Number(expectedSizeRaw) : undefined;

    // Skip transfer when this exact content is already under the dump root.
    // Reply first, then drain — never destroy the socket or Mobile sees HTTP 0.
    if (expectedSha256) {
      const hit = findPhotoDumpBySha(settings.rootPath, expectedSha256);
      if (hit) {
        res.json(photoDumpDuplicateResult(hit));
        drainPhotoDumpBody(req);
        return;
      }
    }

    const result = await savePhotoDumpUploadStream(req, {
      relativeFolder,
      originalName,
      expectedSize: Number.isFinite(expectedSize) ? expectedSize : undefined,
      expectedSha256,
      apiKey: readPhotoDumpKey(req),
    });
    res.json(result);
  } catch (err) {
    if (!res.headersSent) {
      res.status(400).json({ error: err.message || String(err) });
    }
    drainPhotoDumpBody(req);
  }
});

app.get("/api/integrations/settings", (_req, res) => {
  res.json({ settings: publicIntegrationsSettings() });
});

app.put("/api/integrations/settings", (req, res) => {
  try {
    const settings = updateIntegrationsSettings(req.body ?? {});
    res.json({ ok: true, settings: publicIntegrationsSettings(settings) });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.get("/api/arr/credentials", (_req, res) => {
  res.json({ credentials: maskedArrCredentialsForDisplay() });
});

app.put("/api/arr/credentials", (req, res) => {
  try {
    const credentials = updateArrCredentials(req.body ?? {});
    res.json({ ok: true, credentials });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.post("/api/status/summary", async (req, res) => {
  try {
    const summary = await getHubStatusSummary({
      resolver: serviceUrlResolverForRequest(req),
    });
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post("/api/status/chip-versions", async (req, res) => {
  try {
    const result = await getChipAppVersions({
      resolver: serviceUrlResolverForRequest(req),
      hubVersion: packageJson.version,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.get("/api/status/app-update", (req, res) => {
  res.json({
    ok: true,
    supported: supportedAppUpdateIds(),
    job: getAppUpdateJob(req.query?.id),
  });
});

app.post("/api/status/app-update", (req, res) => {
  try {
    const job = startAppUpdate(req.body ?? {}, {
      requestHost: requestHostname(req),
    });
    res.json({ ok: true, job });
  } catch (err) {
    const code = err?.code;
    const status =
      code === "JOB_IN_PROGRESS"
        ? 409
        : code === "UNSUPPORTED" || code === "BAD_REQUEST"
          ? 400
          : 500;
    res.status(status).json({
      error: err.message || String(err),
      code: code || undefined,
      job: getAppUpdateJob(req.body?.id),
    });
  }
});

app.get("/api/activity/ombi/pending", async (req, res) => {
  try {
    const result = await getOmbiPendingRequests({
      resolver: serviceUrlResolverForRequest(req),
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post("/api/activity/ombi/pending", async (req, res) => {
  try {
    const result = await getOmbiPendingRequests({
      resolver: serviceUrlResolverForRequest(req),
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post("/api/activity/ombi/approve", async (req, res) => {
  try {
    const result = await approveOmbiRequest({
      type: req.body?.type,
      id: req.body?.id,
      resolver: serviceUrlResolverForRequest(req),
    });
    res.json(result);
  } catch (err) {
    const status = Number(err?.status) || 500;
    res.status(status).json({ error: err.message || String(err) });
  }
});

app.post("/api/activity/ombi/deny", async (req, res) => {
  try {
    const result = await denyOmbiRequest({
      type: req.body?.type,
      id: req.body?.id,
      reason: req.body?.reason,
      resolver: serviceUrlResolverForRequest(req),
    });
    res.json(result);
  } catch (err) {
    const status = Number(err?.status) || 500;
    res.status(status).json({ error: err.message || String(err) });
  }
});

app.post("/api/activity/ombi/search", async (req, res) => {
  try {
    const result = await searchOmbiRequests({
      mode: req.body?.mode,
      query: req.body?.query,
      resolver: serviceUrlResolverForRequest(req),
    });
    res.json(result);
  } catch (err) {
    const status = Number(err?.status) || 500;
    res.status(status).json({ error: err.message || String(err) });
  }
});

app.post("/api/activity/ombi/root-folders", async (req, res) => {
  try {
    const result = await listOmbiRootFolders({
      resolver: serviceUrlResolverForRequest(req),
    });
    res.json(result);
  } catch (err) {
    const status = Number(err?.status) || 500;
    res.status(status).json({ error: err.message || String(err) });
  }
});

app.post("/api/activity/ombi/request", async (req, res) => {
  try {
    const result = await submitOmbiRequest({
      kind: req.body?.kind,
      title: req.body?.title,
      tmdbId: req.body?.tmdbId,
      tvdbId: req.body?.tvdbId,
      foreignAlbumId: req.body?.foreignAlbumId,
      available: req.body?.available,
      requested: req.body?.requested,
      approved: req.body?.approved,
      seasonMode: req.body?.seasonMode,
      rootFolderId: req.body?.rootFolderId,
      rootFolderPath: req.body?.rootFolderPath,
      resolver: serviceUrlResolverForRequest(req),
    });
    res.json(result);
  } catch (err) {
    const status = Number(err?.status) || 500;
    res.status(status).json({ error: err.message || String(err) });
  }
});

function sendBookarrError(res, err) {
  const status = Number(err?.status) || 500;
  res.status(status).json({ error: err.message || String(err), code: err?.code });
}

app.post("/api/activity/bookarr/search", async (req, res) => {
  try {
    res.json(
      await searchBookarr({
        query: req.body?.query,
        resolver: serviceUrlResolverForRequest(req),
      }),
    );
  } catch (err) {
    sendBookarrError(res, err);
  }
});

app.post("/api/activity/bookarr/request", async (req, res) => {
  try {
    res.json(
      await requestBookarr({
        title: req.body?.title,
        authors: req.body?.authors,
        medium: req.body?.medium,
        olid: req.body?.olid,
        downloadNow: req.body?.downloadNow === true,
        resolver: serviceUrlResolverForRequest(req),
      }),
    );
  } catch (err) {
    sendBookarrError(res, err);
  }
});

app.post("/api/status/problems", async (req, res) => {
  try {
    const result = await collectProblems({
      resolver: serviceUrlResolverForRequest(req),
    });
    res.json({
      ...applyDismissals(result, ["health", "disk", "vpn"]),
      monitor: getProblemsMonitorStatus(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post("/api/status/problems/dismiss", (req, res) => {
  const keys = Array.isArray(req.body?.keys) ? req.body.keys.map(String).slice(0, 500) : [];
  if (!keys.length) return res.status(400).json({ error: "keys required" });
  res.json({ ok: true, dismissed: dismissProblems(keys) });
});

app.post("/api/status/problems/restore", (_req, res) => {
  res.json({ ok: true, restored: restoreDismissedProblems() });
});

app.post("/api/activity/queue/remove", async (req, res) => {
  try {
    const result = await removeArrQueueItem(
      {
        app: req.body?.app,
        id: req.body?.id,
        blocklist: req.body?.blocklist,
        removeFromClient: req.body?.removeFromClient,
      },
      serviceUrlResolverForRequest(req),
    );
    res.json(result);
  } catch (err) {
    const status = Number(err?.status) || 500;
    res.status(status).json({ error: err.message || String(err) });
  }
});

app.get("/api/monitor/settings", (_req, res) => {
  const settings = loadMonitorSettings();
  res.json({
    ok: true,
    settings,
    backupDirResolved: resolveBackupDir(settings),
    backupRunning: isBackupRunning(),
    problems: getProblemsMonitorStatus(),
    appUpdates: getAppUpdateMonitorStatus(),
  });
});

app.put("/api/monitor/settings", (req, res) => {
  try {
    const settings = updateMonitorSettings(req.body ?? {});
    res.json({ ok: true, settings, backupDirResolved: resolveBackupDir(settings) });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.post("/api/monitor/backup-now", async (_req, res) => {
  try {
    res.json(await runArrBackups());
  } catch (err) {
    const status = Number(err?.status) || 500;
    res.status(status).json({ error: err.message || String(err) });
  }
});

app.post("/api/monitor/scan-now", async (_req, res) => {
  try {
    const snapshot = await runProblemsScan();
    res.json({ ok: true, snapshot, monitor: getProblemsMonitorStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.get("/api/watchdog/status", (_req, res) => {
  res.json(getWatchStatus());
});

app.put("/api/watchdog/targets", (req, res) => {
  try {
    setWatchTargets(req.body?.targets ?? []);
    res.json({ ok: true, ...getWatchStatus() });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.put("/api/watchdog/settings", (req, res) => {
  try {
    updateWatchdogSettings(req.body ?? {});
    // Same shape as GET /api/watchdog/status so the panel can apply settings + live pcs
    res.json({ ok: true, ...getWatchStatus() });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.post("/api/watchdog/discord-test", async (_req, res) => {
  try {
    const result = await testDiscordWebhook();
    if (!result.ok) {
      res.status(400).json({ error: result.message });
      return;
    }
    res.json({ ok: true, message: result.message });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post("/api/watchdog/check", async (_req, res) => {
  try {
    const status = await runWatchCycle();
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post("/api/watchdog/wol", async (req, res) => {
  try {
    const pcId = String(req.body?.pcId || "").trim();
    const mac = String(req.body?.mac || "").trim();
    const host = String(req.body?.host || "").trim();
    const result = pcId
      ? await wakePcNow(pcId)
      : await wakeByMacNow(mac, host);
    res.json({
      ok: true,
      ...result,
      message: result.message,
      ...getWatchStatus(),
    });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.post("/api/watchdog/companion-register", (req, res) => {
  try {
    const result = registerCompanionPeer(req.body ?? {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

/** Localhost: clear Companion pairing so a reinstall can register again. */
app.post("/api/watchdog/companion-clear", (req, res) => {
  if (!isLocalHubRequest(req)) {
    res.status(403).json({
      error: "Companion pairing can only be cleared from the Hub PC (localhost).",
    });
    return;
  }
  try {
    const result = clearCompanionPairing(req.body?.pcId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.get("/api/watchdog/companion-url-hints", (_req, res) => {
  res.json({ hints: getCompanionUrlHints() });
});

app.get("/api/workouts/settings", (_req, res) => {
  res.json({ settings: publicWorkoutSettings() });
});

app.put("/api/workouts/settings", (req, res) => {
  try {
    const body = req.body ?? {};
    const current = getWorkoutConfig();
    const settings = updateWorkoutConfig({
      plexBaseUrl: body.plexBaseUrl,
      plexToken: pickApiKey(body.plexToken, current.plexToken),
      librarySectionId: body.librarySectionId,
      matchMode: body.matchMode,
      showTitle: body.showTitle,
      seasonNumber:
        body.seasonNumber === undefined || body.seasonNumber === null
          ? current.seasonNumber
          : Number(body.seasonNumber) || 1,
      warmupEpisode:
        body.warmupEpisode === undefined || body.warmupEpisode === null
          ? current.warmupEpisode
          : Number(body.warmupEpisode) || 2,
      firstDayEpisode:
        body.firstDayEpisode === undefined || body.firstDayEpisode === null
          ? current.firstDayEpisode
          : Number(body.firstDayEpisode) || 3,
      warmupTitle: body.warmupTitle,
      dayTitlePattern: body.dayTitlePattern,
      clientMachineId: body.clientMachineId,
      clientName: body.clientName,
      dayCount: Number(body.dayCount) || current.dayCount,
    });
    res.json({
      ok: true,
      settings: publicWorkoutSettings(settings),
    });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.get("/api/workouts/plex/auth", async (_req, res) => {
  try {
    const status = await getPlexAuthStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post("/api/workouts/plex/auth/start", async (_req, res) => {
  try {
    const started = await startPlexLogin();
    res.json({ ok: true, ...started });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.get("/api/workouts/plex/auth/poll", async (req, res) => {
  try {
    const pinId = String(req.query?.pinId || "");
    const result = await pollPlexLogin(pinId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.post("/api/workouts/plex/auth/logout", async (_req, res) => {
  try {
    const result = await logoutPlex();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.get("/api/workouts/libraries", async (_req, res) => {
  try {
    const libraries = await listLibraries();
    res.json({ libraries });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.get("/api/workouts/clients", async (_req, res) => {
  try {
    const clients = await listClients();
    res.json({ clients });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.get("/api/workouts/discover", async (_req, res) => {
  try {
    const identity = await testPlexConnection();
    const discovery = await discoverWorkoutDays();
    res.json({ ok: true, identity, ...discovery });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

/**
 * Absolute base the client used to reach the hub (for proxied media URLs).
 * Prefers X-Forwarded-* when present (port-forward / reverse proxy).
 */
function requestPublicBaseUrl(req) {
  const xfProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim();
  const xfHost = String(req.headers["x-forwarded-host"] || "")
    .split(",")[0]
    .trim();
  const host = xfHost || String(req.headers.host || "").trim();
  if (!host) return "";
  const proto = xfProto || (req.secure ? "https" : "http");
  return `${proto}://${host}`;
}

app.get("/api/workouts/media/:ratingKey", async (req, res) => {
  try {
    await streamWorkoutMedia(req, res, req.params.ratingKey);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || String(err) });
    }
  }
});

app.post("/api/workouts/play", async (req, res) => {
  try {
    const day = Number(req.body?.day);
    const clientMachineId =
      typeof req.body?.clientMachineId === "string"
        ? req.body.clientMachineId
        : undefined;
    const skipWarmup = Boolean(req.body?.skipWarmup);
    const publicBaseUrl = requestPublicBaseUrl(req);
    const result = await playWorkoutDay(day, undefined, {
      clientMachineId,
      skipWarmup,
      publicBaseUrl,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.get("/api/tautulli/settings", (_req, res) => {
  res.json({ settings: publicTautulliSettings() });
});

app.put("/api/tautulli/settings", (req, res) => {
  try {
    const body = req.body ?? {};
    const settings = updateTautulliSettings({
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
    });
    res.json({ ok: true, settings: publicTautulliSettings(settings) });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.get("/api/tautulli/activity", async (_req, res) => {
  try {
    const settings = publicTautulliSettings();
    if (!settings.apiKeySet) {
      res.status(400).json({
        error:
          "Tautulli API key not set. Add it in hub Settings → Tautulli or Streams setup (Tautulli → Settings → Web Interface → API).",
        code: "TAUTULLI_NOT_CONFIGURED",
        settings,
      });
      return;
    }
    const activity = await getTautulliActivity();
    res.json({ ok: true, settings, activity });
  } catch (err) {
    const status = err?.code === "TAUTULLI_NOT_CONFIGURED" ? 400 : 500;
    res.status(status).json({
      error: err.message || String(err),
      code: err?.code || undefined,
      settings: publicTautulliSettings(),
    });
  }
});

app.post("/api/tautulli/terminate", async (req, res) => {
  try {
    const settings = publicTautulliSettings();
    if (!settings.apiKeySet) {
      res.status(400).json({
        error:
          "Tautulli API key not set. Add it in Settings → Apps & monitoring.",
        code: "TAUTULLI_NOT_CONFIGURED",
      });
      return;
    }
    const body = req.body ?? {};
    const result = await terminateTautulliSession({
      sessionKey: body.sessionKey || body.session_key,
      sessionId: body.sessionId || body.session_id,
      message: body.message,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    const status = err?.code === "TAUTULLI_NOT_CONFIGURED" ? 400 : 500;
    res.status(status).json({
      error: err.message || String(err),
      code: err?.code || undefined,
    });
  }
});

app.get("/api/tautulli/image", async (req, res) => {
  try {
    const img = typeof req.query.img === "string" ? req.query.img : "";
    const ratingKey =
      typeof req.query.rating_key === "string"
        ? req.query.rating_key
        : typeof req.query.ratingKey === "string"
          ? req.query.ratingKey
          : "";
    const width = req.query.width;
    const height = req.query.height;
    const fallback =
      typeof req.query.fallback === "string" ? req.query.fallback : "poster";

    const { contentType, buffer } = await proxyTautulliImage({
      img: img || undefined,
      ratingKey: ratingKey || undefined,
      width,
      height,
      fallback,
    });
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(buffer);
  } catch (err) {
    const status = err?.code === "TAUTULLI_NOT_CONFIGURED" ? 400 : 502;
    res.status(status).json({ error: err.message || String(err) });
  }
});

app.get("/api/sync/presets", (_req, res) => {
  res.json({ presets: SYNC_PRESETS });
});

app.get("/api/sync/settings", (_req, res) => {
  const settings = loadSyncSettings();
  res.json({
    settings: {
      ...settings,
      sonarr: {
        ...settings.sonarr,
        apiKey: settings.sonarr.apiKey ? maskKey(settings.sonarr.apiKey) : "",
        apiKeySet: Boolean(settings.sonarr.apiKey),
      },
      radarr: {
        ...settings.radarr,
        apiKey: settings.radarr.apiKey ? maskKey(settings.radarr.apiKey) : "",
        apiKeySet: Boolean(settings.radarr.apiKey),
      },
    },
  });
});

app.put("/api/sync/settings", (req, res) => {
  try {
    const current = loadSyncSettings();
    const body = req.body ?? {};

    const next = {
      selectedPresets: Array.isArray(body.selectedPresets)
        ? body.selectedPresets
        : current.selectedPresets,
      sonarr: {
        enabled: body.sonarr?.enabled ?? current.sonarr.enabled,
        baseUrl: body.sonarr?.baseUrl?.trim() || current.sonarr.baseUrl,
        apiKey: pickApiKey(body.sonarr?.apiKey, current.sonarr.apiKey),
      },
      radarr: {
        enabled: body.radarr?.enabled ?? current.radarr.enabled,
        baseUrl: body.radarr?.baseUrl?.trim() || current.radarr.baseUrl,
        apiKey: pickApiKey(body.radarr?.apiKey, current.radarr.apiKey),
      },
    };

    saveSyncSettings(next);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.get("/api/sync/status", async (_req, res) => {
  try {
    const installed = isRecyclarrInstalled();
    const version = installed ? await getInstalledVersion() : null;
    res.json({
      server: true,
      recyclarrInstalled: installed,
      recyclarrVersion: version,
      gitHint:
        "Recyclarr requires Git for Windows. Install from https://git-scm.com if sync fails.",
    });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

/**
 * Plex Media Server update check / install (hub on PMS PC).
 * Mobile + desktop share these; install uses PMS /updater/apply when possible,
 * else Windows silent installer from plex.tv when hub is local on win32.
 */
app.get("/api/plex/update-status", async (req, res) => {
  try {
    const refresh =
      req.query.refresh === "1" ||
      req.query.refresh === "true" ||
      req.query.refresh === "yes";
    const status = await getPlexUpdateStatus({ refresh });
    res.json(status);
  } catch (err) {
    res.status(500).json({
      ok: false,
      installedVersion: null,
      latestVersion: null,
      updateAvailable: false,
      error: err.message || String(err),
    });
  }
});

app.post("/api/plex/update", async (req, res) => {
  try {
    const job = startPlexUpdateJob({
      download: req.body?.download,
      apply: req.body?.apply,
      tonight: req.body?.tonight,
    });
    res.status(202).json({ ok: true, job });
  } catch (err) {
    const status = err?.code === "JOB_IN_PROGRESS" ? 409 : 500;
    res.status(status).json({ ok: false, error: err.message || String(err) });
  }
});

app.get("/api/plex/update-job", (_req, res) => {
  res.json({ ok: true, job: getPlexUpdateJob() });
});

app.post("/api/sync/install", async (_req, res) => {
  try {
    const result = await ensureRecyclarrInstalled();
    const version = await getInstalledVersion();
    res.json({ ...result, version });
  } catch (err) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post("/api/sync/run", async (req, res) => {
  const preview = Boolean(req.body?.preview);
  const wantsStream = req.body?.stream !== false;
  const includeQualityDefinition =
    req.body?.includeQualityDefinition !== false;
  const includeQualityProfiles = req.body?.includeQualityProfiles !== false;

  try {
    const settings = loadSyncSettings();
    const selected = new Set(settings.selectedPresets ?? []);
    const presets = SYNC_PRESETS.filter((preset) => selected.has(preset.id));
    if (presets.length === 0) {
      res.status(400).json({ error: "Select at least one TRaSH profile preset." });
      return;
    }

    const yaml = buildRecyclarrYaml(settings, presets, {
      includeQualityDefinition: preview ? true : includeQualityDefinition,
      includeQualityProfiles: preview ? true : includeQualityProfiles,
    });

    if (!wantsStream) {
      const result = await runSync(yaml, { preview, settings });
      res.json({
        ok: true,
        preview,
        stdout: result.stdout,
        stderr: result.stderr,
        summary: result.summary || "",
      });
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const send = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send("status", {
      message: preview
        ? "Starting preview…"
        : "Starting sync…",
    });

    try {
      const result = await runSync(yaml, {
        preview,
        settings,
        onStatus: (message) => send("status", { message }),
        onOutput: (chunk) => send("log", { chunk }),
      });
      send("done", {
        ok: true,
        preview,
        stdout: result.stdout,
        stderr: result.stderr,
        summary: result.summary || "",
      });
    } catch (err) {
      send("done", {
        ok: false,
        preview,
        error: err.message || String(err),
        stdout: err.stdout || "",
        stderr: err.stderr || "",
      });
    }
    res.end();
  } catch (err) {
    if (res.headersSent) {
      res.write(
        `event: done\ndata: ${JSON.stringify({
          ok: false,
          error: err.message || String(err),
        })}\n\n`,
      );
      res.end();
      return;
    }
    res.status(500).json({
      error: err.message || String(err),
      stdout: err.stdout || "",
      stderr: err.stderr || "",
    });
  }
});

process.title = "arrs-hub-server";

if (desktopMode && fs.existsSync(DIST)) {
  app.use(express.static(DIST));
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.sendFile(path.join(DIST, "index.html"));
  });
}

// Last-resort error handler: never leak stack traces / file paths to clients.
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const status = Number(err?.status || err?.statusCode) || 500;
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(status >= 400 && status < 600 ? status : 500).json({
    error: status === 400 ? "Invalid request body." : status === 413 ? "Request body too large." : "Request failed.",
  });
});

app.listen(PORT, HOST, () => {
  const localUrl = `http://127.0.0.1:${PORT}`;
  const bindNote =
    HOST === "0.0.0.0" || HOST === "::"
      ? `${localUrl} (LAN-reachable on all interfaces)`
      : `http://${HOST}:${PORT}`;
  console.log(
    desktopMode
      ? `Arrs Hub desktop server listening on ${bindNote}`
      : `Arrs Hub sync server listening on ${bindNote}`,
  );
  try {
    startWatchdog();
  } catch (err) {
    console.error("Watchdog failed to start:", err?.message || err);
  }
  try {
    startProblemsMonitor();
    startAppUpdateMonitor();
    startBackupScheduler();
  } catch (err) {
    console.error("Problems monitor / backups failed to start:", err?.message || err);
  }
}).on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. Close the other Arrs Hub window/process, or set ARRS_HUB_PORT (or PORT) to a free port, then start again.`,
    );
    process.exit(1);
  }
  console.error("Server failed to listen:", err);
  process.exit(1);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
});
process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err);
});

function maskKey(key) {
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function pickApiKey(incoming, current) {
  if (typeof incoming !== "string") return current;
  const trimmed = incoming.trim();
  if (!trimmed) return current;
  if (trimmed.includes("…") || trimmed.includes("•")) return current;
  return trimmed;
}
