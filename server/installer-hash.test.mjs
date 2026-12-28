import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  firstSha256,
  githubAssetSha256,
  hashFile,
  normalizeHexHash,
  parseWingetInstallerSha256,
  verifyFileSha1,
  verifyFileSha256,
} from "./installer-hash.mjs";

const SAMPLE = Buffer.from("arrs-hub-installer-hash-sample");
const SHA256 = crypto.createHash("sha256").update(SAMPLE).digest("hex");
const SHA1 = crypto.createHash("sha1").update(SAMPLE).digest("hex");

function writeSample() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "installer-hash-"));
  const file = path.join(dir, "setup.exe");
  fs.writeFileSync(file, SAMPLE);
  return { dir, file };
}

describe("published installer hashes", () => {
  it("normalizes sha256: digests and rejects other lengths", () => {
    assert.equal(normalizeHexHash(`sha256:${SHA256}`), SHA256);
    assert.equal(normalizeHexHash(SHA256.toUpperCase()), SHA256);
    assert.equal(normalizeHexHash(SHA1), "");
    assert.equal(normalizeHexHash(""), "");
    assert.equal(githubAssetSha256({ digest: `sha256:${SHA256}` }), SHA256);
    assert.equal(githubAssetSha256({ digest: "md5:abcd" }), "");
    assert.equal(firstSha256("", "nope", `sha256:${SHA256}`), SHA256);
  });

  it("parses winget show Installer SHA256", () => {
    const text = [
      "Found qBittorrent [qBittorrent.qBittorrent]",
      "Installer:",
      "  Installer Type: nullsoft",
      `  Installer SHA256: ${SHA256}`,
    ].join("\n");
    assert.equal(parseWingetInstallerSha256(text), SHA256);
    assert.equal(parseWingetInstallerSha256("Installer SHA256: not-a-hash"), "");
  });

  it("accepts a matching SHA-256 and refuses a mismatch or missing hash", () => {
    const { dir, file } = writeSample();
    try {
      assert.equal(hashFile(file, "sha256"), SHA256);
      assert.equal(verifyFileSha256(file, SHA256).ok, true);
      assert.equal(verifyFileSha256(file, `sha256:${SHA256}`).ok, true);
      const bad = verifyFileSha256(file, "0".repeat(64));
      assert.equal(bad.ok, false);
      assert.match(bad.reason, /mismatch/);
      const missing = verifyFileSha256(file, "");
      assert.equal(missing.ok, false);
      assert.match(missing.reason, /no published SHA-256/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts the plex.tv SHA-1 checksum and refuses a missing one", () => {
    const { dir, file } = writeSample();
    try {
      assert.equal(verifyFileSha1(file, SHA1).ok, true);
      assert.equal(verifyFileSha1(file, "").ok, false);
      assert.equal(verifyFileSha1(file, SHA256).ok, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
