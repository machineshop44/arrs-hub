import test from "node:test";
import assert from "node:assert/strict";
import {
  compareSemver,
  elevatedProcessScript,
  githubReleaseApiUrls,
  interpretWingetOutput,
  pickWindowsSetupAsset,
  qbitSourceForgeSetup,
  resolveWingetPath,
  supportedCompanionUpdateIds,
} from "./app-update.mjs";

test("supportedCompanionUpdateIds covers qBit and SAB", () => {
  assert.deepEqual(supportedCompanionUpdateIds().sort(), ["qbittorrent", "sabnzbd"]);
});

test("resolveWingetPath returns a non-empty path string", () => {
  const p = resolveWingetPath();
  assert.equal(typeof p, "string");
  assert.ok(p.length > 0);
});

test("interpretWingetOutput treats already-current as success with flag", () => {
  const a = interpretWingetOutput({
    ok: false,
    code: -1978335189,
    message: "No applicable update found.",
  });
  assert.equal(a.ok, true);
  assert.equal(a.alreadyCurrent, true);
  const b = interpretWingetOutput({
    ok: false,
    code: 1,
    message: "No newer package versions are available from the configured sources.",
  });
  assert.equal(b.ok, true);
  assert.equal(b.alreadyCurrent, true);
});

test("interpretWingetOutput asks for install or elevation when needed", () => {
  const missing = interpretWingetOutput({
    ok: false,
    code: 1,
    message: "No installed package found matching input criteria.",
  });
  assert.equal(missing.retryInstall, true);

  const admin = interpretWingetOutput({
    ok: false,
    code: -1978335215,
    message: "This operation requires administrator privileges.",
  });
  assert.equal(admin.needsElevation, true);
});

test("pickWindowsSetupAsset prefers x64 setup EXEs", () => {
  const pick = pickWindowsSetupAsset([
    { name: "SABnzbd-4.5.0-src.tar.gz", browser_download_url: "https://x/a" },
    { name: "SABnzbd-4.5.0-win-setup.exe", browser_download_url: "https://x/setup.exe" },
    { name: "SABnzbd-4.5.0-win-portable.zip", browser_download_url: "https://x/p.zip" },
  ]);
  assert.equal(pick?.name, "SABnzbd-4.5.0-win-setup.exe");
  assert.equal(pickWindowsSetupAsset([]), null);
});

test("qbitSourceForgeSetup builds the official x64 download URL", () => {
  const asset = qbitSourceForgeSetup("5.3.0");
  assert.equal(asset?.name, "qbittorrent_5.3.0_x64_setup.exe");
  assert.match(
    asset?.url || "",
    /downloads\.sourceforge\.net\/project\/qbittorrent\/.*qbittorrent_5\.3\.0_x64_setup\.exe$/,
  );
  assert.match(asset?.altUrl || "", /\/download$/);
  assert.equal(qbitSourceForgeSetup(""), null);
});

test("compareSemver orders qBit-style versions", () => {
  assert.equal(compareSemver("5.2.4", "5.3.0"), -1);
  assert.equal(compareSemver("5.3.0", "5.3.0"), 0);
  assert.equal(compareSemver("5.3.1", "5.3.0"), 1);
});

test("elevatedProcessScript passes each winget arg separately", () => {
  const script = elevatedProcessScript("C:\\Program Files\\winget.exe", [
    "install",
    "--id",
    "SABnzbd.SABnzbd",
    "--version",
    "4.5.0",
  ]);
  assert.match(script, /\$argList = @\(/);
  assert.match(script, /'install', '--id', 'SABnzbd\.SABnzbd'/);
  assert.doesNotMatch(script, /-ArgumentList '"/);
});

test("githubReleaseApiUrls pins SAB to a tag and never uses latest", () => {
  const pinned = githubReleaseApiUrls("sabnzbd/sabnzbd", "v4.5.0");
  assert.deepEqual(pinned, [
    "https://api.github.com/repos/sabnzbd/sabnzbd/releases/tags/4.5.0",
    "https://api.github.com/repos/sabnzbd/sabnzbd/releases/tags/v4.5.0",
  ]);
  assert.deepEqual(githubReleaseApiUrls("sabnzbd/sabnzbd", ""), [
    "https://api.github.com/repos/sabnzbd/sabnzbd/releases/latest",
  ]);
});

test("githubReleaseApiUrls tries qBittorrent release- tags first", () => {
  assert.deepEqual(githubReleaseApiUrls("qbittorrent/qBittorrent", "5.3.2"), [
    "https://api.github.com/repos/qbittorrent/qBittorrent/releases/tags/release-5.3.2",
    "https://api.github.com/repos/qbittorrent/qBittorrent/releases/tags/5.3.2",
    "https://api.github.com/repos/qbittorrent/qBittorrent/releases/tags/v5.3.2",
  ]);
});

test("pickWindowsSetupAsset skips qBittorrent lt12 and signature files", () => {
  const pick = pickWindowsSetupAsset([
    {
      name: "qbittorrent_5.3.2_lt12_x64_setup.exe",
      browser_download_url: "https://x/lt12.exe",
    },
    {
      name: "qbittorrent_5.3.2_x64_setup.exe.asc",
      browser_download_url: "https://x/setup.exe.asc",
    },
    {
      name: "qbittorrent_5.3.2_x64_setup.exe",
      browser_download_url: "https://x/setup.exe",
      digest: "sha256:" + "ab".repeat(32),
    },
  ]);
  assert.equal(pick?.name, "qbittorrent_5.3.2_x64_setup.exe");
  assert.equal(pick?.sha256, "ab".repeat(32));
});
