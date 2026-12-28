/**
 * Background app updates on the Companion PC.
 * Prefer winget; if the app was not installed via winget or needs admin, fall back
 * to an elevated winget install, then to a silent GitHub/SourceForge installer.
 *
 * Important: website installs are often invisible to `winget upgrade`, and winget may
 * report "already up to date" while the Hub still sees a newer GitHub/SourceForge
 * release. We always re-check the local EXE version against targetVersion.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { getLocalAppVersions } from "./local-app-versions.mjs";
import {
  discardDownload,
  firstSha256,
  githubAssetSha256,
  parseWingetInstallerSha256,
  verifyFileSha256,
} from "../server/installer-hash.mjs";

const WINGET_IDS = {
  qbittorrent: "qBittorrent.qBittorrent",
  // Community repo id (the old SABnzbd.SABnzbd id no longer matches).
  sabnzbd: "SABnzbdTeam.SABnzbd",
};

const WINGET_ID_FALLBACKS = {
  sabnzbd: ["SABnzbdTeam.SABnzbd", "SABnzbd.SABnzbd"],
};

const GITHUB_REPOS = {
  qbittorrent: "qbittorrent/qBittorrent",
  sabnzbd: "sabnzbd/sabnzbd",
};

const LABELS = {
  qbittorrent: "qBittorrent",
  sabnzbd: "SABnzbd",
};

/** @param {string} raw */
function shortVer(raw) {
  const text = String(raw || "").trim().replace(/^v/i, "");
  if (!text) return "";
  const match = text.match(/(\d+\.\d+(?:\.\d+)?(?:\.\d+)?)/);
  return match ? match[1] : text.slice(0, 16);
}

/** Exported for tests. */
export function compareSemver(a, b) {
  const pa = String(a || "")
    .split(/[.+-]/)
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || "")
    .split(/[.+-]/)
    .map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

async function readLocalVersion(appId) {
  try {
    const data = await getLocalAppVersions();
    const row = (data?.apps || []).find((a) => a.id === appId);
    return shortVer(row?.version) || null;
  } catch {
    return null;
  }
}

/** qBit WebUI on this PC (localhost bypass auth is common). */
async function readQbitVersionViaWebUi() {
  const bases = ["http://127.0.0.1:8080", "http://localhost:8080"];
  for (const base of bases) {
    try {
      const res = await fetch(`${base}/api/v2/app/version`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) continue;
      const ver = shortVer(await res.text());
      if (ver) return ver;
    } catch {
      /* try next */
    }
  }
  return null;
}

async function readInstalledVersion(appId) {
  const local = await readLocalVersion(appId);
  if (local) return local;
  if (appId === "qbittorrent") return readQbitVersionViaWebUi();
  return null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** After an installer exits, the EXE can be briefly missing/locked while qBit restarts. */
async function readInstalledVersionWithRetry(appId, { attempts = 6, delayMs = 2500 } = {}) {
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    last = await readInstalledVersion(appId);
    if (last) return last;
    if (i < attempts - 1) await sleep(delayMs);
  }
  return last;
}

/** @type {Map<string, object>} */
const jobsById = new Map();
/** @type {object | null} */
let lastJob = null;
let jobSeq = 0;

export function supportedCompanionUpdateIds() {
  return Object.keys(WINGET_IDS);
}

function idleJob(appId = null) {
  return {
    id: null,
    appId: appId || null,
    label: appId ? LABELS[appId] || appId : null,
    phase: "idle",
    message: "No update job running.",
    error: null,
    startedAt: null,
    finishedAt: null,
  };
}

export function getCompanionAppUpdateJob(appId) {
  const id = String(appId || "").trim();
  if (id && jobsById.has(id)) return { ...jobsById.get(id) };
  if (lastJob && (!id || lastJob.appId === id)) return { ...lastJob };
  return idleJob(id || null);
}

/** Exported for tests — find a real winget.exe (not a dead App Execution Alias). */
export function resolveWingetPath() {
  const localApps = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
    "Microsoft",
    "WindowsApps",
    "winget.exe",
  );
  const candidates = [localApps];
  try {
    const root = path.join(process.env.ProgramFiles || "C:\\Program Files", "WindowsApps");
    if (fs.existsSync(root)) {
      for (const name of fs.readdirSync(root)) {
        if (!/^Microsoft\.DesktopAppInstaller_/i.test(name)) continue;
        candidates.push(path.join(root, name, "winget.exe"));
      }
    }
  } catch {
    /* ignore */
  }
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).size > 0) {
        return candidate;
      }
    } catch {
      /* ignore */
    }
  }
  return "winget.exe";
}

function spawnCapture(command, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      windowsHide: true,
      shell: false,
      ...opts,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      resolve({
        ok: false,
        code: null,
        message: err.message || String(err),
        stdout,
        stderr,
      });
    });
    child.on("close", (code) => {
      resolve({
        ok: code === 0,
        code,
        message: `${stdout}\n${stderr}`.trim(),
        stdout,
        stderr,
      });
    });
  });
}

/** Exported for tests. */
export function interpretWingetOutput(result) {
  const combined = String(result?.message || "");
  const lower = combined.toLowerCase();
  if (result?.ok || result?.code === 0) {
    const already =
      lower.includes("already installed") ||
      lower.includes("no applicable update") ||
      lower.includes("no newer package versions");
    return {
      ok: true,
      alreadyCurrent: already,
      message: already ? "Already up to date" : combined.slice(0, 400) || "Upgrade finished",
    };
  }
  // APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE / already current
  if (
    result?.code === -1978335189 ||
    lower.includes("no applicable update") ||
    lower.includes("no newer package versions") ||
    lower.includes("no available upgrade") ||
    lower.includes("already installed")
  ) {
    return { ok: true, alreadyCurrent: true, message: "Already up to date" };
  }
  if (
    lower.includes("no installed package found") ||
    lower.includes("no package found matching")
  ) {
    return {
      ok: false,
      retryInstall: true,
      message: combined.slice(0, 400) || "Package not tracked by winget",
    };
  }
  if (
    lower.includes("administrator") ||
    lower.includes("elevation") ||
    lower.includes("access is denied") ||
    lower.includes("requires interactive") ||
    lower.includes("uac cancelled") ||
    result?.code === -1978335215
  ) {
    return {
      ok: false,
      needsElevation: true,
      message: combined.slice(0, 400) || "Needs administrator approval",
    };
  }
  return {
    ok: false,
    message:
      combined.slice(0, 400) ||
      `winget exited with code ${result?.code}. Is App Installer / winget installed?`,
  };
}

function wingetArgs(mode, packageId, { version = null, interactiveOk = false } = {}) {
  const ver = shortVer(version);
  return [
    mode,
    "--id",
    packageId,
    "-e",
    "--silent",
    "--accept-package-agreements",
    "--accept-source-agreements",
    // Elevated installs need a real UAC prompt; --disable-interactivity blocks that.
    ...(interactiveOk ? [] : ["--disable-interactivity"]),
    ...(ver ? ["--version", ver] : []),
    ...(mode === "upgrade" ? ["--include-unknown"] : ["--force"]),
  ];
}

async function refreshWingetSource() {
  const winget = resolveWingetPath();
  await spawnCapture(winget, ["source", "update", "--disable-interactivity"]);
}

function wingetIdsFor(appId) {
  return WINGET_ID_FALLBACKS[appId] || [WINGET_IDS[appId]].filter(Boolean);
}

async function wingetShowSha256(packageId, version) {
  const winget = resolveWingetPath();
  const ver = shortVer(version);
  const raw = await spawnCapture(winget, [
    "show",
    "--id",
    packageId,
    "-e",
    "--accept-source-agreements",
    "--disable-interactivity",
    ...(ver ? ["--version", ver] : []),
  ]);
  return parseWingetInstallerSha256(`${raw.stdout || ""}\n${raw.message || ""}`);
}

/**
 * Published SHA-256 for the official Windows installer.
 * SourceForge RSS only publishes MD5, so a SourceForge download is checked
 * against the GitHub / winget SHA-256 of the same file.
 */
async function publishedSha256ForApp(appId, version, extra = "") {
  const fromExtra = firstSha256(extra);
  if (fromExtra) return fromExtra;
  for (const id of wingetIdsFor(appId)) {
    const hash = await wingetShowSha256(id, version);
    if (hash) return hash;
  }
  const repo = GITHUB_REPOS[appId];
  if (!repo) return "";
  try {
    const asset = await githubSetup(repo, version);
    return firstSha256(asset.sha256, githubAssetSha256(asset));
  } catch {
    return "";
  }
}

function assertVerifiedInstaller(filePath, expected, label) {
  const verdict = verifyFileSha256(filePath, expected);
  if (!verdict.ok) {
    discardDownload(filePath);
    throw new Error(`${label} was deleted and NOT run: ${verdict.reason}`);
  }
}

async function runWinget(mode, packageId, { elevated = false, version = null } = {}) {
  const winget = resolveWingetPath();
  const args = wingetArgs(mode, packageId, {
    version,
    interactiveOk: elevated,
  });
  if (!elevated) {
    const raw = await spawnCapture(winget, args);
    return { ...interpretWingetOutput(raw), raw };
  }
  // One UAC prompt on the Companion PC. ArgumentList must be a PowerShell
  // array — a single quoted string is passed as one argument and winget no-ops.
  const ps = elevatedProcessScript(winget, args);
  const raw = await spawnCapture("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    ps,
  ]);
  return { ...interpretWingetOutput(raw), raw };
}

function assertWindowsExe(filePath) {
  const size = fs.statSync(filePath).size;
  if (size < 1_000_000) {
    throw new Error(`Download too small (${size} bytes) — not a real installer`);
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(2);
    fs.readSync(fd, buf, 0, 2, 0);
    if (buf[0] !== 0x4d || buf[1] !== 0x5a) {
      throw new Error(
        `Download was not a Windows EXE (got "${buf.toString("utf8") || "??"}")`,
      );
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function downloadWithCurl(url, dest) {
  const raw = await spawnCapture("curl.exe", [
    "-L",
    "--retry",
    "3",
    "--connect-timeout",
    "30",
    "-A",
    "Mozilla/5.0 Arrs-Hub-Companion",
    "-o",
    dest,
    url,
  ]);
  if (!raw.ok && raw.code !== 0) {
    throw new Error(raw.message.slice(0, 200) || `curl exited ${raw.code}`);
  }
  assertWindowsExe(dest);
  return dest;
}

async function downloadToTemp(url, filename) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arrs-hub-update-"));
  const dest = path.join(dir, filename);
  let fetchErr = null;
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0 Arrs-Hub-Companion" },
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!res.body) throw new Error("empty body");
    await pipeline(res.body, createWriteStream(dest));
    assertWindowsExe(dest);
    return dest;
  } catch (err) {
    fetchErr = err instanceof Error ? err.message : String(err);
    try {
      fs.unlinkSync(dest);
    } catch {
      /* ignore */
    }
  }
  try {
    return await downloadWithCurl(url, dest);
  } catch (err) {
    const curlErr = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Download failed (${fetchErr || "fetch"}); curl also failed (${curlErr})`,
    );
  }
}

/** Prefer winget's own downloader (uses Windows cert store), then run the EXE. */
async function wingetDownloadAndInstall(appId, packageId, version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arrs-hub-winget-dl-"));
  const winget = resolveWingetPath();
  const ver = shortVer(version);
  const args = [
    "download",
    "--id",
    packageId,
    "-e",
    "-d",
    dir,
    "--accept-package-agreements",
    "--accept-source-agreements",
    "--disable-interactivity",
    ...(ver ? ["--version", ver] : []),
  ];
  const raw = await spawnCapture(winget, args);
  if (!raw.ok && raw.code !== 0) {
    return {
      ok: false,
      message: raw.message.slice(0, 300) || `winget download exited ${raw.code}`,
    };
  }
  /** @type {string[]} */
  const exes = [];
  const walk = (p) => {
    let entries = [];
    try {
      entries = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(p, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.exe$/i.test(ent.name)) exes.push(full);
    }
  };
  walk(dir);
  const setup =
    exes.find((f) => /setup|installer|qbittorrent|sabnzbd/i.test(path.basename(f))) ||
    exes[0];
  if (!setup) {
    return { ok: false, message: "winget download produced no .exe installer" };
  }
  try {
    assertWindowsExe(setup);
    const expected = await publishedSha256ForApp(appId, version);
    assertVerifiedInstaller(setup, expected, `${LABELS[appId] || appId} winget download`);
    return await runSilentInstaller(setup);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

async function runSilentInstaller(exePath) {
  // Both qBit and SAB NSIS installers accept /S.
  const raw = await spawnCapture(exePath, ["/S"]);
  if (raw.ok || raw.code === 0) {
    return { ok: true, message: "Installer finished" };
  }
  // Elevate if the existing install is under Program Files.
  const argLine = "/S";
  const ps = `
$p = Start-Process -FilePath ${JSON.stringify(exePath)} -ArgumentList ${JSON.stringify(argLine)} -Verb RunAs -Wait -PassThru
if (-not $p) { Write-Error 'UAC cancelled'; exit 1 }
exit $p.ExitCode
`;
  const elevated = await spawnCapture("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps]);
  if (elevated.ok || elevated.code === 0) {
    return { ok: true, message: "Installer finished (elevated)" };
  }
  return {
    ok: false,
    message: elevated.message.slice(0, 400) || `Installer exited ${elevated.code}`,
  };
}

function psSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Start-Process script that passes each arg separately (required for winget).
 * @param {string} filePath
 * @param {string[]} args
 */
export function elevatedProcessScript(filePath, args = []) {
  const list = args.map(psSingleQuoted).join(", ");
  return [
    `$argList = @(${list})`,
    `$p = Start-Process -FilePath ${psSingleQuoted(filePath)} -ArgumentList $argList -Verb RunAs -Wait -PassThru`,
    `if (-not $p) { Write-Error 'UAC cancelled or Start-Process failed'; exit 1 }`,
    `exit $p.ExitCode`,
  ].join("\n");
}

/**
 * GitHub release API URLs. A pinned version never falls through to /latest.
 * @param {string} repo
 * @param {string|null|undefined} version
 */
export function githubReleaseApiUrls(repo, version) {
  const base = `https://api.github.com/repos/${repo}/`;
  const ver = shortVer(version);
  if (!ver) return [`${base}releases/latest`];
  const urls = [`${base}releases/tags/${ver}`, `${base}releases/tags/v${ver}`];
  // qBittorrent tags Windows builds as release-X.Y.Z
  if (/qBittorrent/i.test(repo)) urls.unshift(`${base}releases/tags/release-${ver}`);
  return urls;
}

/** Pick a Windows x64 setup EXE from GitHub release assets. */
export function pickWindowsSetupAsset(assets = []) {
  const list = Array.isArray(assets) ? assets : [];
  const scored = list
    .map((a) => {
      const name = String(a?.name || "");
      const url = String(a?.browser_download_url || "");
      if (!url || !/\.exe$/i.test(name)) return null;
      if (/\.asc$/i.test(name) || /_lt12_/i.test(name)) return null;
      if (/debug|symbols|pdb|arm|win32|x86(?!_64)/i.test(name) && !/x64|win64|64bit|64-bit/i.test(name)) {
        return null;
      }
      let score = 0;
      if (/setup|installer|win64|x64|64/i.test(name)) score += 5;
      if (/qbittorrent|sabnzbd/i.test(name)) score += 2;
      if (/portable/i.test(name)) score -= 3;
      return { name, url, score, sha256: githubAssetSha256(a), digest: a?.digest || "" };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  return scored[0] || null;
}

async function githubSetup(repo, version) {
  const urls = githubReleaseApiUrls(repo, version);
  let lastStatus = 0;
  for (const url of urls) {
    const res = await fetch(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Arrs-Hub-Companion",
      },
      signal: AbortSignal.timeout(30_000),
    });
    lastStatus = res.status;
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`GitHub releases HTTP ${res.status} for ${repo}`);
    const data = await res.json();
    const asset = pickWindowsSetupAsset(data?.assets);
    if (!asset) {
      throw new Error(
        `No Windows setup .exe on ${repo} ${shortVer(version) || "latest"} (may only publish source).`,
      );
    }
    return asset;
  }
  const pinned = shortVer(version);
  throw new Error(
    pinned
      ? `No GitHub release tag ${pinned} for ${repo} (HTTP ${lastStatus || 404}).`
      : `GitHub releases HTTP ${lastStatus || 404} for ${repo}`,
  );
}

/** Exported for tests — official Windows x64 NSIS setup on SourceForge. */
export function qbitSourceForgeSetup(version) {
  const ver = shortVer(version);
  if (!ver) return null;
  const name = `qbittorrent_${ver}_x64_setup.exe`;
  // Prefer the downloads.sourceforge.net CDN path (fewer interstitial HTML pages).
  return {
    name,
    url: `https://downloads.sourceforge.net/project/qbittorrent/qbittorrent-win32/qbittorrent-${ver}/${name}`,
    altUrl: `https://sourceforge.net/projects/qbittorrent/files/qbittorrent-win32/qbittorrent-${ver}/${name}/download`,
  };
}

async function runGithubInstallerFallback(appId, targetVersion) {
  const repos = {
    qbittorrent: "qbittorrent/qBittorrent",
    sabnzbd: "sabnzbd/sabnzbd",
  };
  const repo = repos[appId];
  if (!repo) return { ok: false, message: `No GitHub fallback for ${appId}` };
  try {
    const asset = await githubSetup(repo, targetVersion);
    const expected = await publishedSha256ForApp(appId, targetVersion, asset.sha256);
    const exe = await downloadToTemp(asset.url, asset.name);
    try {
      assertVerifiedInstaller(exe, expected, `${LABELS[appId] || appId} GitHub installer`);
      return await runSilentInstaller(exe);
    } finally {
      try {
        fs.rmSync(path.dirname(exe), { recursive: true, force: true });
      } catch {
        /* temp cleanup best-effort */
      }
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function runSourceForgeQbitFallback(version) {
  const asset = qbitSourceForgeSetup(version);
  if (!asset) {
    return { ok: false, message: "No qBittorrent version for SourceForge download" };
  }
  const expected = await publishedSha256ForApp("qbittorrent", version);
  if (!expected) {
    return {
      ok: false,
      message:
        "SourceForge RSS only publishes MD5; no GitHub/winget SHA-256 was available for this qBittorrent installer, so it was not downloaded.",
    };
  }
  const urls = [asset.url, asset.altUrl].filter(Boolean);
  /** @type {string[]} */
  const errors = [];
  for (const url of urls) {
    try {
      const exe = await downloadToTemp(url, asset.name);
      try {
        assertVerifiedInstaller(exe, expected, "qBittorrent SourceForge installer");
        return await runSilentInstaller(exe);
      } finally {
        try {
          fs.rmSync(path.dirname(exe), { recursive: true, force: true });
        } catch {
          /* temp cleanup best-effort */
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return {
    ok: false,
    message: errors.join(" | ").slice(0, 400) || "SourceForge download failed",
  };
}

function setJobProgress(appId, message) {
  const cur = jobsById.get(appId);
  if (!cur || cur.phase !== "running") return;
  const next = { ...cur, message };
  jobsById.set(appId, next);
  lastJob = next;
}

async function localStillBehind(appId, targetVersion) {
  const target = shortVer(targetVersion);
  if (!target) return false;
  const local = await readInstalledVersion(appId);
  if (!local) return true;
  return compareSemver(local, target) < 0;
}

async function finalizeSuccess(appId, label, targetVersion, result) {
  setJobProgress(appId, `Checking installed ${label} version…`);
  const local = await readInstalledVersionWithRetry(appId);
  const target = shortVer(targetVersion);
  if (target && local && compareSemver(local, target) < 0) {
    return {
      ok: false,
      message: `${label} still reports v${local} after update (want v${target}). Approve UAC on this PC if prompted, then retry.`,
    };
  }
  if (target && !local) {
    // Installer said OK but we couldn't re-read the binary yet (restart race).
    // Don't hard-fail — Hub will re-probe WebUI/EXE on the next chip refresh.
    return {
      ok: true,
      message: `${label} installer finished (v${target} requested). Version not readable yet — refresh the chip in a minute; check Help → About on the downloader PC if it still looks old.`,
    };
  }
  return {
    ok: true,
    message: local
      ? `${label} is now v${local}`
      : `${label}: ${result.message || "Update finished"}`,
  };
}

/**
 * @param {string} appId
 * @param {{ targetVersion?: string|null }} [opts]
 */
async function runWingetForApp(appId, mode, opts = {}) {
  let last = { ok: false, message: "No winget package id configured" };
  for (const packageId of wingetIdsFor(appId)) {
    last = await runWinget(mode, packageId, opts);
    if (last.ok) return { ...last, packageId };
    if (!/no package found/i.test(String(last.message || ""))) {
      return { ...last, packageId };
    }
  }
  return { ...last, packageId: wingetIdsFor(appId)[0] };
}

async function upgradeApp(appId, opts = {}) {
  const label = LABELS[appId] || appId;
  const targetVersion = shortVer(opts.targetVersion) || null;
  const progress = (msg) => setJobProgress(appId, msg);

  progress(`Refreshing winget source for ${label}…`);
  try {
    await refreshWingetSource();
  } catch {
    /* source refresh is best-effort */
  }

  progress(
    targetVersion
      ? `Trying winget upgrade → v${targetVersion}…`
      : `Trying winget upgrade for ${label}…`,
  );
  // Upgrade without pinning version first — winget often rejects --version on upgrade.
  // winget itself checks InstallerSha256 before running the package.
  let result = await runWingetForApp(appId, "upgrade");
  if (result.ok && !(result.alreadyCurrent && (await localStillBehind(appId, targetVersion)))) {
    return finalizeSuccess(appId, label, targetVersion, result);
  }

  const forceVersion = targetVersion || undefined;
  progress(`Trying winget install${forceVersion ? ` v${forceVersion}` : ""}…`);
  result = await runWingetForApp(appId, "install", { version: forceVersion });
  if (result.ok && !(result.alreadyCurrent && (await localStillBehind(appId, targetVersion)))) {
    return finalizeSuccess(appId, label, targetVersion, result);
  }

  progress(
    `Asking for admin (UAC on this PC) to install ${label}${forceVersion ? ` v${forceVersion}` : ""}…`,
  );
  result = await runWingetForApp(appId, "install", {
    elevated: true,
    version: forceVersion,
  });
  if (result.ok && !(result.alreadyCurrent && (await localStillBehind(appId, targetVersion)))) {
    const finalized = await finalizeSuccess(appId, label, targetVersion, result);
    if (finalized.ok) {
      return { ...finalized, message: `${finalized.message} (admin)` };
    }
    result = { ...result, ok: false, message: finalized.message };
  }

  progress(`Downloading ${label} installer via winget…`);
  let fallback = { ok: false, message: "" };
  for (const packageId of wingetIdsFor(appId)) {
    fallback = await wingetDownloadAndInstall(appId, packageId, forceVersion);
    if (fallback.ok) {
      return finalizeSuccess(appId, label, targetVersion, {
        message: `${fallback.message} via winget download`,
      });
    }
    if (!/no package found/i.test(String(fallback.message || ""))) break;
  }

  progress(`Downloading ${label} from GitHub…`);
  const gh = await runGithubInstallerFallback(appId, targetVersion);
  if (gh.ok) {
    return finalizeSuccess(appId, label, targetVersion, {
      message: `${gh.message} via vendor installer`,
    });
  }
  fallback = {
    ok: false,
    message: [fallback.message, gh.message].filter(Boolean).join(" | "),
  };

  if (appId === "qbittorrent") {
    progress(`Downloading qBittorrent from SourceForge…`);
    const sf = await runSourceForgeQbitFallback(targetVersion);
    if (sf.ok) {
      return finalizeSuccess(appId, label, targetVersion, {
        message: `${sf.message} via SourceForge`,
      });
    }
    fallback = {
      ok: false,
      message: [fallback.message, sf.message].filter(Boolean).join(" | "),
    };
  }

  const local = await readLocalVersion(appId);
  return {
    ok: false,
    message: [
      result.message,
      local && targetVersion
        ? `Installed v${local}, Hub wants v${targetVersion}.`
        : "",
      fallback.message && fallback.message !== result.message
        ? `Fallback: ${fallback.message}`
        : "",
      "On the downloader PC: approve the UAC prompt if it appeared (check the taskbar).",
    ]
      .filter(Boolean)
      .join(" — ")
      .slice(0, 500),
  };
}

/**
 * @param {{ id?: string, targetVersion?: string }} body
 */
export function startCompanionAppUpdate(body = {}) {
  const appId = String(body.id || "").trim();
  if (!WINGET_IDS[appId]) {
    const err = new Error(
      `Background update not supported for "${appId}". Supported: ${supportedCompanionUpdateIds().join(", ")}`,
    );
    err.code = "UNSUPPORTED";
    throw err;
  }
  const existing = jobsById.get(appId);
  if (existing?.phase === "running") {
    const err = new Error(`${LABELS[appId] || appId} update already running.`);
    err.code = "JOB_IN_PROGRESS";
    throw err;
  }

  const targetVersion = shortVer(body.targetVersion) || null;
  const job = {
    id: `companion-app-update-${Date.now()}-${++jobSeq}`,
    appId,
    label: LABELS[appId] || appId,
    phase: "running",
    message: targetVersion
      ? `Updating ${LABELS[appId] || appId} toward v${targetVersion}…`
      : `Starting ${LABELS[appId] || appId} update via winget…`,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  jobsById.set(appId, job);
  lastJob = job;

  void (async () => {
    try {
      const result = await upgradeApp(appId, { targetVersion });
      const next = {
        ...job,
        phase: result.ok ? "done" : "error",
        message: result.message || (result.ok ? "Update finished" : "Update failed"),
        error: result.ok ? null : result.message || "Update failed",
        finishedAt: new Date().toISOString(),
      };
      jobsById.set(appId, next);
      lastJob = next;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const next = {
        ...job,
        phase: "error",
        message,
        error: message,
        finishedAt: new Date().toISOString(),
      };
      jobsById.set(appId, next);
      lastJob = next;
    }
  })();

  return { ...job };
}
