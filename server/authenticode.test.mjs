import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PLEX_SIGNER_PATTERN,
  evaluateSignature,
  isTrustedPlexDownloadUrl,
} from "./authenticode.mjs";

describe("Plex installer verification", () => {
  it("accepts a Valid signature from Plex, Inc.", () => {
    assert.equal(
      evaluateSignature(
        { status: "Valid", subject: 'CN="Plex, Inc.", O="Plex, Inc.", L=Campbell, S=California, C=US' },
        PLEX_SIGNER_PATTERN,
      ).ok,
      true,
    );
  });

  it("rejects unsigned, tampered, and wrong-publisher installers", () => {
    for (const sig of [
      { status: "NotSigned", subject: "" },
      { status: "HashMismatch", subject: 'CN="Plex, Inc."' },
      { status: "UnknownError", subject: 'CN="Plex, Inc."' },
      { status: "Valid", subject: 'CN="Totally Legit Software LLC"' },
      { status: "", subject: "" },
    ]) {
      assert.equal(evaluateSignature(sig, PLEX_SIGNER_PATTERN).ok, false, JSON.stringify(sig));
    }
  });

  it("only trusts https plex.tv download hosts", () => {
    assert.equal(
      isTrustedPlexDownloadUrl("https://downloads.plex.tv/plex-media-server-new/1.0/windows/x.exe"),
      true,
    );
    for (const url of [
      "http://downloads.plex.tv/x.exe",
      "https://plex.tv.evil.example/x.exe",
      "https://evilplex.tv/x.exe",
      "ftp://downloads.plex.tv/x.exe",
      "",
      "not a url",
    ]) {
      assert.equal(isTrustedPlexDownloadUrl(url), false, url);
    }
  });
});
