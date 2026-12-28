/**
 * Published-hash checks for installers the Hub / Companion download and run.
 *
 * winget install/upgrade verifies InstallerSha256 itself before it runs a package.
 * Any path where *we* download an EXE/ZIP and execute or extract it must match a
 * published SHA-256 (or, for Plex, the SHA-1 checksum plex.tv publishes) or the
 * file is deleted and not run.
 */
import crypto from "node:crypto";
import fs from "node:fs";

const HEX = {
  sha256: /^[0-9a-f]{64}$/,
  sha1: /^[0-9a-f]{40}$/,
};

/**
 * @param {string} raw
 * @param {"sha256"|"sha1"} algo
 * @returns {string} lowercase hex, or "" if not a hash of that algorithm
 */
export function normalizeHexHash(raw, algo = "sha256") {
  const text = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^sha256:/, "")
    .replace(/^sha1:/, "");
  return HEX[algo]?.test(text) ? text : "";
}

/** GitHub release assets expose `digest: "sha256:<hex>"`. */
export function githubAssetSha256(asset) {
  return normalizeHexHash(asset?.digest, "sha256");
}

/**
 * Parse `Installer SHA256: <hex>` from `winget show` output.
 * @param {string} text
 */
export function parseWingetInstallerSha256(text) {
  const match = String(text || "").match(/Installer SHA256:\s*([0-9a-fA-F]{64})\b/);
  return match ? match[1].toLowerCase() : "";
}

/**
 * First usable SHA-256 from the given candidates (already hex or sha256:hex).
 * @param {...unknown} candidates
 */
export function firstSha256(...candidates) {
  for (const candidate of candidates) {
    const hash = normalizeHexHash(candidate, "sha256");
    if (hash) return hash;
  }
  return "";
}

/**
 * @param {string} filePath
 * @param {"sha256"|"sha1"} algo
 */
export function hashFile(filePath, algo = "sha256") {
  const hash = crypto.createHash(algo);
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function hashesEqual(actual, expected) {
  if (!actual || !expected || actual.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
  } catch {
    return false;
  }
}

/**
 * @param {string} filePath
 * @param {string} expectedSha256
 * @returns {{ ok: true, sha256: string } | { ok: false, reason: string }}
 */
export function verifyFileSha256(filePath, expectedSha256) {
  const expected = normalizeHexHash(expectedSha256, "sha256");
  if (!expected) {
    return {
      ok: false,
      reason: "no published SHA-256 was available for this download",
    };
  }
  let actual;
  try {
    actual = hashFile(filePath, "sha256");
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (!hashesEqual(actual, expected)) {
    return {
      ok: false,
      reason: `SHA-256 mismatch (got ${actual}, expected ${expected})`,
    };
  }
  return { ok: true, sha256: actual };
}

/**
 * plex.tv publishes a 40-hex checksum (SHA-1), not SHA-256.
 * @param {string} filePath
 * @param {string} expectedSha1
 */
export function verifyFileSha1(filePath, expectedSha1) {
  const expected = normalizeHexHash(expectedSha1, "sha1");
  if (!expected) {
    return {
      ok: false,
      reason: "plex.tv did not publish a SHA-1 checksum for this installer",
    };
  }
  let actual;
  try {
    actual = hashFile(filePath, "sha1");
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (!hashesEqual(actual, expected)) {
    return {
      ok: false,
      reason: `SHA-1 mismatch (got ${actual}, expected ${expected})`,
    };
  }
  return { ok: true, sha1: actual };
}

/** Delete a refused download. Best-effort. */
export function discardDownload(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}
