/**
 * Launch policy for Hub watchdog + Companion restarts.
 *
 * The Hub (and the Companion, which obeys Hub-supplied launch configs) used to
 * start ANY exePath/exeArgs it was given. Anyone who could write watchdog
 * settings could therefore run arbitrary programs on the Plex PC and the
 * downloader PC. This module makes the launch surface a closed set:
 *
 *   - exePath must be a local, drive-letter absolute path (no UNC / SMB, no
 *     "..", no shell metacharacters) outside Windows / Temp / Downloads.
 *   - the file name must be a known app executable (bound to the service id
 *     when the id is known).
 *   - exeArgs must be empty or plain flags; the only non-flag arguments allowed
 *     are the FileFlows dll for dotnet.exe and Tautulli/Bazarr's .py for python.
 *   - Windows service names must be plain names.
 *
 * Every launch attempt (allowed or blocked) is appended to launch-audit.log.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const W = path.win32;

const ARR_EXES = (name) => [`${name}.exe`, `${name}.console.exe`];

/** service id -> allowed executable file names (lowercase). */
export const LAUNCH_EXES_BY_ID = {
  sonarr: ARR_EXES("sonarr"),
  radarr: ARR_EXES("radarr"),
  lidarr: ARR_EXES("lidarr"),
  readarr: ARR_EXES("readarr"),
  prowlarr: ARR_EXES("prowlarr"),
  whisparr: ARR_EXES("whisparr"),
  bazarr: ["bazarr.exe"],
  tautulli: ["tautulli.exe"],
  ombi: ["ombi.exe"],
  overseerr: [],
  plex: ["plex media server.exe"],
  qbittorrent: ["qbittorrent.exe"],
  sabnzbd: ["sabnzbd.exe"],
  fileflows: ["fileflows.exe", "fileflows.server.exe"],
  "fileflows-node": ["fileflows.node.exe"],
  surfshark: ["surfshark.exe"],
  ytarr: ["ytarr.exe"],
  "media-home": ["media home.exe"],
  bookarr: ["bookarr.exe"],
  flaresolverr: ["flaresolverr.exe"],
  calibre: ["calibre.exe", "calibre-server.exe"],
};

const PYTHON_EXES = new Set(["python.exe", "pythonw.exe"]);
const PYTHON_APPS = { tautulli: /(^|[\\/])tautulli\.py$/i, bazarr: /(^|[\\/])bazarr\.py$/i };
const FILEFLOWS_DLL = /^"?FileFlows\.(Node|Server)\.dll"?$/i;
const FLAG = /^(?:--?|\/)[A-Za-z][\w-]*(?:=[\w.:\\/ "-]+)?$/;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,79}$/;
const BAD_CHARS = /[\r\n\0<>"|&;^%$`!]/;

function allKnownExes() {
  return new Set(Object.values(LAUNCH_EXES_BY_ID).flat());
}

export function splitLaunchArgs(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  return text.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
}

function deniedDirs() {
  const list = [
    process.env.windir || process.env.SystemRoot || "C:\\Windows",
    process.env.TEMP,
    process.env.TMP,
    os.tmpdir(),
    "C:\\Windows",
    "C:\\Users\\Public",
  ].filter(Boolean);
  return list.map((d) => W.normalize(String(d)).toLowerCase().replace(/[\\/]+$/, ""));
}

function inDeniedLocation(normalizedLower) {
  for (const dir of deniedDirs()) {
    if (normalizedLower === dir || normalizedLower.startsWith(`${dir}\\`)) return true;
  }
  return /\\(downloads|temp|tmp|\$recycle\.bin)(\\|$)/i.test(normalizedLower);
}

/**
 * Local absolute Windows path with no traversal / shell characters.
 * @returns {{ ok: boolean, path?: string, reason?: string }}
 */
export function checkLocalWindowsPath(raw, label = "path") {
  const s = String(raw || "").trim();
  if (!s) return { ok: false, reason: `${label} is empty` };
  if (s.length > 400) return { ok: false, reason: `${label} is too long` };
  if (BAD_CHARS.test(s.replace(/^"|"$/g, ""))) {
    return { ok: false, reason: `${label} contains forbidden characters` };
  }
  if (!/^[A-Za-z]:[\\/]/.test(s)) {
    return { ok: false, reason: `${label} must be a local drive path (UNC/network paths are not allowed)` };
  }
  if (s.split(/[\\/]+/).includes("..")) {
    return { ok: false, reason: `${label} must not contain ".."` };
  }
  const normalized = W.normalize(s);
  if (inDeniedLocation(normalized.toLowerCase())) {
    return { ok: false, reason: `${label} is in a blocked folder (Windows, Temp, Downloads)` };
  }
  return { ok: true, path: normalized };
}

export function validateServiceName(name) {
  const s = String(name ?? "").trim();
  if (!s) return { ok: true, name: "" };
  if (!SERVICE_NAME.test(s)) {
    return { ok: false, reason: "Windows service name may only use letters, digits, space, . _ -" };
  }
  return { ok: true, name: s };
}

/**
 * @param {{ id?: string, exePath?: string, exeArgs?: string, exeCwd?: string }} cfg
 * @returns {{ ok: boolean, reason?: string }}
 */
export function validateLaunch(cfg) {
  const id = String(cfg?.id || "").trim().toLowerCase();
  const exe = checkLocalWindowsPath(cfg?.exePath, "exePath");
  if (!exe.ok) return exe;
  const cwdRaw = String(cfg?.exeCwd || "").trim();
  if (cwdRaw) {
    const cwd = checkLocalWindowsPath(cwdRaw, "exeCwd");
    if (!cwd.ok) return cwd;
  }

  const base = W.basename(exe.path).toLowerCase();
  const args = splitLaunchArgs(cfg?.exeArgs);
  if (args.join(" ").length > 300) return { ok: false, reason: "exeArgs is too long" };
  for (const a of args) {
    if (BAD_CHARS.test(a.replace(/"/g, ""))) {
      return { ok: false, reason: "exeArgs contains forbidden characters" };
    }
  }

  const idKnown = id && Object.prototype.hasOwnProperty.call(LAUNCH_EXES_BY_ID, id);
  const allowedForId = idKnown ? LAUNCH_EXES_BY_ID[id] : null;

  // dotnet.exe <FileFlows dll> (FileFlows NSSM-style installs)
  if (base === "dotnet.exe") {
    const fileflowsId = !id || id === "fileflows" || id === "fileflows-node";
    if (fileflowsId && args.length === 1 && FILEFLOWS_DLL.test(args[0])) return { ok: true };
    return { ok: false, reason: "dotnet.exe may only launch FileFlows.Node/Server.dll" };
  }

  // python(w).exe Tautulli.py / Bazarr.py
  if (PYTHON_EXES.has(base)) {
    const rx = PYTHON_APPS[id];
    if (rx && args.length >= 1 && rx.test(args[0].replace(/"/g, ""))) {
      if (args.slice(1).every((a) => FLAG.test(a))) return { ok: true };
    }
    return { ok: false, reason: "python may only launch Tautulli.py or Bazarr.py for those apps" };
  }

  const allowed = allowedForId && allowedForId.length ? allowedForId : idKnown ? [] : [...allKnownExes()];
  if (!allowed.includes(base)) {
    return {
      ok: false,
      reason: `"${W.basename(exe.path)}" is not a recognised ${idKnown ? id : "app"} executable`,
    };
  }
  for (const a of args) {
    if (!FLAG.test(a)) {
      return { ok: false, reason: `exeArgs "${a.slice(0, 40)}" is not a plain flag` };
    }
  }
  return { ok: true };
}

function auditPath() {
  const dir =
    process.env.ARRS_COMPANION_DATA_DIR ||
    process.env.ARRS_HUB_DATA_DIR ||
    path.join(process.cwd(), "data");
  return path.join(dir, "launch-audit.log");
}

/** Append one JSON line per launch attempt (best-effort; never throws). */
export function auditLaunch(entry) {
  const line = {
    ts: new Date().toISOString(),
    ...entry,
  };
  try {
    const file = auditPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > 1_000_000) fs.renameSync(file, `${file}.1`);
    } catch {
      // no file yet
    }
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`, "utf8");
  } catch {
    // ignore
  }
  if (entry?.allowed === false) {
    console.warn(`[launch-policy] blocked ${entry.action || "launch"}: ${entry.reason || ""}`);
  }
}

/**
 * Validate and audit. Returns { ok:true } or { ok:false, message }.
 * @param {string} action
 * @param {{ id?: string, exePath?: string, exeArgs?: string, exeCwd?: string }} cfg
 * @param {string} [source]
 */
export function authorizeLaunch(action, cfg, source = "hub") {
  const verdict = validateLaunch(cfg);
  auditLaunch({
    source,
    action,
    id: String(cfg?.id || ""),
    exePath: String(cfg?.exePath || "").slice(0, 260),
    exeArgs: String(cfg?.exeArgs || "").slice(0, 200),
    allowed: verdict.ok,
    reason: verdict.ok ? undefined : verdict.reason,
  });
  if (verdict.ok) return { ok: true };
  return { ok: false, message: `Blocked by launch policy: ${verdict.reason}` };
}

/**
 * Write-time validation of watchdog `services` patches. Only fields that
 * differ from what is already stored are checked, so existing installs keep
 * saving unrelated settings even if an old value would not pass today.
 * @returns {string|null} error message or null
 */
export function validateServicesPatch(current = {}, patch = {}) {
  for (const [id, next] of Object.entries(patch || {})) {
    if (!next || typeof next !== "object") continue;
    const prev = current?.[id] || {};
    const changed = (k) => String(next[k] ?? "") !== String(prev[k] ?? "");
    if (changed("windowsService")) {
      const v = validateServiceName(next.windowsService);
      if (!v.ok) return `${id}: ${v.reason}`;
    }
    if (changed("exePath") || changed("exeArgs") || changed("exeCwd")) {
      const exePath = String(next.exePath ?? "").trim();
      if (!exePath) {
        if (String(next.exeArgs ?? "").trim()) return `${id}: exeArgs needs an exePath`;
        continue;
      }
      // A folder (no file extension) is resolved to the real launcher at run
      // time (FileFlows) and re-validated there, so only check the path shape.
      if (!/\.[A-Za-z0-9]{1,5}$/.test(exePath)) {
        const p = checkLocalWindowsPath(exePath, "exePath");
        if (!p.ok) return `${id}: ${p.reason}`;
        continue;
      }
      const v = validateLaunch({
        id,
        exePath,
        exeArgs: next.exeArgs,
        exeCwd: next.exeCwd,
      });
      if (!v.ok) return `${id}: ${v.reason}`;
    }
  }
  return null;
}
