/**
 * Authenticode verification for installers the Hub downloads and runs.
 */
import { execFile } from "node:child_process";

/**
 * Pure policy: a signature is accepted only when Windows reports it Valid and
 * the signer subject matches the expected publisher.
 * @param {{ status?: string, subject?: string }} sig
 * @param {RegExp} subjectPattern
 * @returns {{ ok: boolean, reason?: string }}
 */
export function evaluateSignature(sig, subjectPattern) {
  const status = String(sig?.status || "").trim();
  if (status.toLowerCase() !== "valid") {
    return { ok: false, reason: `signature status is "${status || "unknown"}", expected Valid` };
  }
  const subject = String(sig?.subject || "");
  if (!subjectPattern.test(subject)) {
    return { ok: false, reason: "signed by an unexpected publisher" };
  }
  return { ok: true };
}

/** Plex Media Server installers are signed by Plex, Inc. */
export const PLEX_SIGNER_PATTERN = /\bPlex,? Inc\b/i;

/** Only plex.tv-owned HTTPS hosts may serve the Plex installer. */
export function isTrustedPlexDownloadUrl(raw) {
  try {
    const url = new URL(String(raw || ""));
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "plex.tv" || host.endsWith(".plex.tv");
  } catch {
    return false;
  }
}

/**
 * @param {string} filePath
 * @returns {Promise<{ status: string, subject: string }>}
 */
export function readAuthenticodeSignature(filePath) {
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32") {
      reject(new Error("Authenticode verification is only available on Windows."));
      return;
    }
    const literal = String(filePath).replace(/'/g, "''");
    const script =
      `$s = Get-AuthenticodeSignature -LiteralPath '${literal}'; ` +
      `Write-Output ('STATUS=' + $s.Status); ` +
      `Write-Output ('SUBJECT=' + $s.SignerCertificate.Subject)`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: 60_000 },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        const out = String(stdout || "");
        resolve({
          status: out.match(/^STATUS=(.*)$/m)?.[1]?.trim() || "",
          subject: out.match(/^SUBJECT=(.*)$/m)?.[1]?.trim() || "",
        });
      },
    );
  });
}

/**
 * @param {string} filePath
 * @param {RegExp} subjectPattern
 * @returns {Promise<{ ok: boolean, reason?: string, subject?: string }>}
 */
export async function verifyInstallerSignature(filePath, subjectPattern) {
  try {
    const sig = await readAuthenticodeSignature(filePath);
    const verdict = evaluateSignature(sig, subjectPattern);
    return { ...verdict, subject: sig.subject };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
