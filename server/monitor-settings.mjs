import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, ensureDataDirs } from "./config.mjs";

export const MONITOR_SETTINGS_PATH = path.join(DATA_DIR, "monitor-settings.json");

export function defaultMonitorSettings() {
  return {
    /** Background problem scan (Discord alerts even with the dashboard closed). */
    problemsEnabled: true,
    problemsIntervalMinutes: 5,
    /**
     * How Discord gets Hub alerts:
     * - daily: one summary per day (default — stuck/autofix/watchdog/ombi)
     * - immediate: old per-event spam
     */
    discordNotifyMode: "daily",
    /** Local hour (0–23) for the daily summary. */
    discordDigestHour: 9,
    discordNotifyProblems: true,
    discordNotifyProblemsResolved: false,
    discordNotifyOmbiRequests: true,
    /** Warn when any *arr-reported drive drops below this many GB free. */
    diskFreeWarnGb: 50,
    /** Drives smaller than this are ignored (recovery / boot partitions). */
    diskMinTotalGb: 20,
    /** Only these drive letters are shown/alerted (N: is the StableBit DrivePool). Empty = all. */
    diskDrives: "C:, N:",
    /** Warn when qBittorrent is not bound to a network interface (VPN leak guard). */
    qbRequireInterfaceBind: true,
    /** Background scan fixes known stuck-queue cases (see queue-autofix.mjs). */
    autoFixEnabled: true,
    autoFixDangerous: true,
    autoFixSample: true,
    autoFixNotUpgrade: true,
    autoFixFailed: true,
    /** Accept Sonarr/Radarr manual imports when every file name matches the grabbed series/episodes or movie. */
    autoFixManualImport: true,
    /** Same episode/movie downloading twice → keep highest resolution, then custom format score. */
    autoFixDuplicates: true,
    /** Non-destructive health fixes: nudge imports, re-test clients/indexers/Prowlarr apps, cancel hung refreshes. */
    autoFixHealth: true,
    /** Private trackers with seed-time rules: remove from the *arr only, never from qBittorrent. */
    keepSeedingIndexers: "TorrentDay, TorrentLeech",
    /** Magnet stuck on metadata / torrent stalled with no connections → blocklist + search again. */
    autoFixStalled: true,
    stalledMetadataMinutes: 60,
    stalledNoConnectionsHours: 6,
    /** SABnzbd: resume a paused queue / paused items (skipped during a timed pause). */
    autoFixSabResume: true,
    /** qBittorrent: delete torrents an *arr imported once their tracker's seed time is met. */
    qbCleanupEnabled: true,
    /** "tracker host = days", one per line. Trackers not listed have no minimum. */
    qbSeedRules: "td-peers.com = 3.5\ntorrentday.com = 3.5\ntleechreload.org = 8.5\ntorrentleech.org = 8.5",
    qbCleanupDeleteFiles: true,
    /**
     * For seed-rule trackers only: Force Start finished torrents so qBit's
     * upload queue can't pause them before seed time is met.
     */
    qbForceStartSeeders: true,
    discordNotifyClientCleanup: false,
    autoFixSabRetry: true,
    autoFixQbRecheck: true,
    autoFixQbSlots: true,
    autoFixQbReannounce: true,
    autoFixScanUnimported: true,
    autoFixVanished: true,
    autoFixSearchNeverSearched: true,
    autoFixSeasonPack: true,
    autoFixOmbiAvailable: true,
    /** Every scan: scan just the Plex folder an *arr imported into. */
    autoFixPlexRefresh: true,
    /** SABnzbd / qBittorrent passes run at most this often so the *arrs can work in between. */
    clientAutoFixIntervalHours: 24,
    autoFixMaxPerScan: 10,
    /**
     * Background install of stack app updates (*arr BuiltIn, Tautulli, qBit/SAB via Companion)
     * when the version chips would show yellow — no click required.
     */
    autoAppUpdateEnabled: true,
    autoAppUpdateIntervalHours: 6,
    /**
     * Include queue/health auto-fixes in Discord (timing follows discordNotifyMode).
     * "off" | "daily" | "immediate" — off excludes them; otherwise include.
     */
    discordAutoFixNotify: "daily",
    /** @deprecated Prefer discordDigestHour. */
    discordAutoFixDigestHour: 9,
    /** @deprecated Prefer discordAutoFixNotify; kept for older UI payloads. */
    discordNotifyAutoFix: true,
    /** "Indexer back in rotation" re-tests: Hub list only unless this is on. */
    discordNotifyIndexerFixes: false,
    /** Failing indexers (mostly public trackers coming and going): Hub dashboard only unless this is on. */
    discordNotifyIndexerFailures: false,
    /** A problem that clears and comes back is only announced again after this many hours. */
    problemReannounceHours: 6,
    /** Scheduled *arr config backups copied to backupDir. */
    backupEnabled: false,
    backupDir: "",
    backupIntervalHours: 168,
    backupKeep: 5,
    lastBackupAt: null,
    lastBackupResults: [],
  };
}

/** 1.3.83–1.3.88 shipped TorrentLeech at 3.5 days. Only TorrentDay is 3.5; TorrentLeech is 8.5. */
export function upgradeTorrentLeechSeedDays(rules) {
  return String(rules || "").replace(/(tleechreload\.org)\s*[=:]\s*3\.5\b/gi, "$1 = 8.5");
}

/**
 * Tracker announce hosts vary (tracker.tleechreload.org vs tracker.torrentleech.org,
 * sync.td-peers.com vs tracker.torrentday.com). Append the alias line when a saved
 * rule set has the original tracker but not its alias, using the same day count as
 * the saved rule so a user's custom value carries over.
 */
const SEED_RULE_ALIASES = [
  { alias: "torrentday.com", family: ["td-peers.com", "torrentday.com"], days: 3.5 },
  { alias: "torrentleech.org", family: ["tleechreload.org", "torrentleech.org"], days: 8.5 },
];

export function appendSeedRuleAliases(rules) {
  let text = String(rules || "");
  if (!text.trim()) return text;
  const entries = text
    .split(/[\n,;]+/)
    .map((line) => /^\s*([^=:\s]+)\s*[=:]\s*([\d.]+)/.exec(line))
    .filter(Boolean)
    .map((m) => ({ match: m[1].toLowerCase(), days: Number(m[2]) }));
  const additions = [];
  for (const { alias, family, days } of SEED_RULE_ALIASES) {
    if (entries.some((e) => e.match.includes(alias))) continue;
    const related = entries.filter((e) => family.some((f) => e.match.includes(f)) && Number.isFinite(e.days));
    if (!related.length) continue;
    additions.push(alias + " = " + Math.max(...related.map((e) => e.days)));
  }
  if (!additions.length) return text;
  return text.replace(/\s+$/, "") + "\n" + additions.join("\n");
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** @param {Record<string, unknown>} s */
export function normalizeAutoFixNotify(s = {}) {
  const raw = String(s.discordAutoFixNotify || "").trim().toLowerCase();
  if (raw === "off" || raw === "daily" || raw === "immediate") return raw;
  // Legacy boolean: false → off; true/missing → daily (quiet default).
  if (s.discordNotifyAutoFix === false) return "off";
  return "daily";
}

/** @param {Record<string, unknown>} s */
export function normalizeDiscordNotifyMode(s = {}) {
  const raw = String(s.discordNotifyMode || "").trim().toLowerCase();
  if (raw === "immediate" || raw === "daily") return raw;
  return "daily";
}

function normalize(raw) {
  const d = defaultMonitorSettings();
  const s = { ...d, ...(raw && typeof raw === "object" ? raw : {}) };
  return {
    ...s,
    problemsEnabled: s.problemsEnabled !== false,
    problemsIntervalMinutes: clampNumber(s.problemsIntervalMinutes, d.problemsIntervalMinutes, 1, 120),
    discordNotifyMode: normalizeDiscordNotifyMode(s),
    discordDigestHour: Math.round(
      clampNumber(
        s.discordDigestHour ?? s.discordAutoFixDigestHour,
        d.discordDigestHour,
        0,
        23,
      ),
    ),
    discordNotifyProblems: s.discordNotifyProblems !== false,
    discordNotifyProblemsResolved: s.discordNotifyProblemsResolved === true,
    discordNotifyOmbiRequests: s.discordNotifyOmbiRequests !== false,
    diskFreeWarnGb: clampNumber(s.diskFreeWarnGb, d.diskFreeWarnGb, 0, 100000),
    diskMinTotalGb: clampNumber(s.diskMinTotalGb, d.diskMinTotalGb, 0, 100000),
    diskDrives:
      typeof s.diskDrives !== "string"
        ? d.diskDrives
        : s.diskDrives.trim() === "C:, D:"
          ? d.diskDrives
          : s.diskDrives.trim(),
    qbRequireInterfaceBind: s.qbRequireInterfaceBind !== false,
    autoFixEnabled: s.autoFixEnabled !== false,
    autoFixDangerous: s.autoFixDangerous !== false,
    autoFixSample: s.autoFixSample !== false,
    autoFixNotUpgrade: s.autoFixNotUpgrade !== false,
    autoFixFailed: s.autoFixFailed !== false,
    autoFixManualImport: s.autoFixManualImport !== false,
    autoFixHealth: s.autoFixHealth !== false,
    autoFixDuplicates: s.autoFixDuplicates !== false,
    keepSeedingIndexers:
      typeof s.keepSeedingIndexers === "string" ? s.keepSeedingIndexers.trim() : d.keepSeedingIndexers,
    autoFixStalled: s.autoFixStalled !== false,
    stalledMetadataMinutes: Math.round(clampNumber(s.stalledMetadataMinutes, d.stalledMetadataMinutes, 15, 24 * 60)),
    stalledNoConnectionsHours: clampNumber(s.stalledNoConnectionsHours, d.stalledNoConnectionsHours, 1, 24 * 14),
    autoFixSabResume: s.autoFixSabResume !== false,
    qbCleanupEnabled: s.qbCleanupEnabled !== false,
    qbSeedRules: appendSeedRuleAliases(
      upgradeTorrentLeechSeedDays(typeof s.qbSeedRules === "string" ? s.qbSeedRules.trim() : d.qbSeedRules),
    ),
    qbCleanupDeleteFiles: s.qbCleanupDeleteFiles !== false,
    qbForceStartSeeders: s.qbForceStartSeeders !== false,
    discordNotifyClientCleanup: s.discordNotifyClientCleanup === true,
    ...Object.fromEntries(
      [
        "autoFixSabRetry",
        "autoFixQbRecheck",
        "autoFixQbSlots",
        "autoFixQbReannounce",
        "autoFixScanUnimported",
        "autoFixVanished",
        "autoFixSearchNeverSearched",
        "autoFixSeasonPack",
        "autoFixOmbiAvailable",
        "autoFixPlexRefresh",
      ].map((k) => [k, s[k] !== false]),
    ),
    clientAutoFixIntervalHours: clampNumber(s.clientAutoFixIntervalHours, d.clientAutoFixIntervalHours, 1, 24 * 7),
    autoFixMaxPerScan: Math.round(clampNumber(s.autoFixMaxPerScan, d.autoFixMaxPerScan, 1, 50)),
    autoAppUpdateEnabled: s.autoAppUpdateEnabled !== false,
    autoAppUpdateIntervalHours: clampNumber(
      s.autoAppUpdateIntervalHours,
      d.autoAppUpdateIntervalHours,
      1,
      24 * 7,
    ),
    discordAutoFixNotify: normalizeAutoFixNotify(s),
    discordAutoFixDigestHour: Math.round(
      clampNumber(
        s.discordDigestHour ?? s.discordAutoFixDigestHour,
        d.discordDigestHour,
        0,
        23,
      ),
    ),
    discordNotifyAutoFix: normalizeAutoFixNotify(s) !== "off",
    discordNotifyIndexerFixes: s.discordNotifyIndexerFixes === true,
    discordNotifyIndexerFailures: s.discordNotifyIndexerFailures === true,
    problemReannounceHours: clampNumber(s.problemReannounceHours, d.problemReannounceHours, 0, 168),
    backupEnabled: s.backupEnabled === true,
    backupDir: String(s.backupDir || "").trim(),
    backupIntervalHours: clampNumber(s.backupIntervalHours, d.backupIntervalHours, 1, 24 * 90),
    backupKeep: Math.round(clampNumber(s.backupKeep, d.backupKeep, 1, 100)),
    lastBackupResults: Array.isArray(s.lastBackupResults) ? s.lastBackupResults : [],
  };
}

export function loadMonitorSettings() {
  ensureDataDirs();
  if (!fs.existsSync(MONITOR_SETTINGS_PATH)) return defaultMonitorSettings();
  try {
    return normalize(JSON.parse(fs.readFileSync(MONITOR_SETTINGS_PATH, "utf8")));
  } catch {
    return defaultMonitorSettings();
  }
}

export function saveMonitorSettings(settings) {
  ensureDataDirs();
  const next = normalize(settings);
  fs.writeFileSync(MONITOR_SETTINGS_PATH, JSON.stringify(next, null, 2), "utf8");
  return next;
}

/** Merge a UI patch; status fields (lastBackup*) are server-owned. */
export function updateMonitorSettings(patch = {}) {
  const { lastBackupAt: _a, lastBackupResults: _b, ...rest } = patch || {};
  return saveMonitorSettings({ ...loadMonitorSettings(), ...rest });
}
