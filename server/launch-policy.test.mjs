import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.ARRS_HUB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "launch-audit-"));

const {
  validateLaunch,
  validateServiceName,
  validateServicesPatch,
  authorizeLaunch,
  checkLocalWindowsPath,
} = await import("./launch-policy.mjs");

describe("launch policy: executables", () => {
  it("allows the standard app launchers", () => {
    for (const [id, exePath] of [
      ["sonarr", "C:\\ProgramData\\Sonarr\\bin\\Sonarr.exe"],
      ["radarr", "C:\\ProgramData\\Radarr\\bin\\Radarr.Console.exe"],
      ["plex", "C:\\Program Files\\Plex\\Plex Media Server\\Plex Media Server.exe"],
      ["bazarr", "C:\\Program Files (x86)\\Bazarr\\bazarr.exe"],
      ["qbittorrent", "D:\\Apps\\qBittorrent\\qbittorrent.exe"],
      ["ytarr", "C:\\Users\\someone\\AppData\\Local\\Programs\\ytarr\\ytarr.exe"],
    ]) {
      assert.equal(validateLaunch({ id, exePath }).ok, true, `${id} ${exePath}`);
    }
    assert.equal(
      validateLaunch({
        id: "bookarr",
        exePath: "C:\\Users\\someone\\AppData\\Local\\Programs\\Bookarr\\Bookarr.exe",
        exeArgs: "--no-browser",
      }).ok,
      true,
    );
    assert.equal(
      validateLaunch({
        id: "media-home",
        exePath: "C:\\Users\\someone\\AppData\\Local\\Programs\\Media Home\\Media Home.exe",
        exeArgs: "--background",
      }).ok,
      true,
    );
  });

  it("rejects arbitrary programs, shells and interpreters", () => {
    for (const exePath of [
      "C:\\Windows\\System32\\cmd.exe",
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "C:\\Tools\\evil.exe",
      "C:\\Program Files\\Sonarr\\payload.bat",
      "C:\\Program Files\\Sonarr\\notsonarr.exe",
    ]) {
      assert.equal(validateLaunch({ id: "sonarr", exePath }).ok, false, exePath);
      assert.equal(validateLaunch({ exePath }).ok, false, exePath);
    }
  });

  it("binds the file name to the service id", () => {
    assert.equal(
      validateLaunch({ id: "sonarr", exePath: "C:\\Program Files\\Radarr\\Radarr.exe" }).ok,
      false,
    );
    assert.equal(
      validateLaunch({ id: "overseerr", exePath: "C:\\x\\sonarr.exe" }).ok,
      false,
    );
  });

  it("rejects UNC / network paths, traversal, Temp/Downloads/Windows, and shell characters", () => {
    for (const exePath of [
      "\\\\attacker\\share\\Sonarr.exe",
      "C:\\ProgramData\\Sonarr\\..\\..\\Temp\\Sonarr.exe",
      "C:\\Users\\x\\Downloads\\Sonarr.exe",
      "C:\\Users\\x\\AppData\\Local\\Temp\\Sonarr.exe",
      "C:\\Windows\\Sonarr.exe",
      "C:\\Program Files\\Sonarr\\Sonarr.exe & calc",
      "C:\\Program Files\\Sonarr\\Sonarr.exe|calc",
      "relative\\Sonarr.exe",
      "",
    ]) {
      assert.equal(validateLaunch({ id: "sonarr", exePath }).ok, false, exePath);
    }
  });

  it("only allows plain flags as arguments", () => {
    const base = { id: "sonarr", exePath: "C:\\ProgramData\\Sonarr\\bin\\Sonarr.exe" };
    assert.equal(validateLaunch({ ...base, exeArgs: "" }).ok, true);
    assert.equal(validateLaunch({ ...base, exeArgs: "-nobrowser" }).ok, true);
    assert.equal(validateLaunch({ ...base, exeArgs: "/nobrowser -data=C:\\ProgramData\\Sonarr" }).ok, true);
    for (const exeArgs of [
      "-nobrowser & calc",
      "; calc",
      "evil.dll",
      "-x=$(calc)",
      "-x=`calc`",
      "-a > out.txt",
      "-x=%TEMP%",
    ]) {
      assert.equal(validateLaunch({ ...base, exeArgs }).ok, false, exeArgs);
    }
  });

  it("allows dotnet.exe only for the FileFlows dll", () => {
    const dotnet = "C:\\Program Files\\dotnet\\dotnet.exe";
    assert.equal(validateLaunch({ id: "fileflows-node", exePath: dotnet, exeArgs: "FileFlows.Node.dll" }).ok, true);
    assert.equal(validateLaunch({ id: "fileflows", exePath: dotnet, exeArgs: "FileFlows.Server.dll" }).ok, true);
    assert.equal(validateLaunch({ id: "fileflows", exePath: dotnet, exeArgs: "evil.dll" }).ok, false);
    assert.equal(validateLaunch({ id: "sonarr", exePath: dotnet, exeArgs: "FileFlows.Node.dll" }).ok, false);
    assert.equal(validateLaunch({ id: "fileflows", exePath: dotnet, exeArgs: "" }).ok, false);
  });

  it("allows python only for Tautulli.py / Bazarr.py", () => {
    const py = "C:\\Python312\\pythonw.exe";
    assert.equal(
      validateLaunch({ id: "tautulli", exePath: py, exeArgs: "C:\\Tautulli\\Tautulli.py" }).ok,
      true,
    );
    assert.equal(
      validateLaunch({ id: "tautulli", exePath: py, exeArgs: "C:\\x\\evil.py" }).ok,
      false,
    );
    assert.equal(validateLaunch({ id: "sonarr", exePath: py, exeArgs: "Tautulli.py" }).ok, false);
  });
});

describe("launch policy: service names and write-time patch", () => {
  it("validates Windows service names", () => {
    assert.equal(validateServiceName("Sonarr").ok, true);
    assert.equal(validateServiceName("FileFlows Node").ok, true);
    assert.equal(validateServiceName("").ok, true);
    for (const bad of ["Sonarr'; calc; '", "a&b", "x\ny", "-Force", "`calc`", "a".repeat(100)]) {
      assert.equal(validateServiceName(bad).ok, false, bad);
    }
  });

  it("rejects a malicious services patch but ignores unchanged legacy values", () => {
    const current = {
      sonarr: { exePath: "D:\\legacy\\custom-name.exe", exeArgs: "", windowsService: "Sonarr" },
    };
    // Unchanged legacy value does not block saving something else.
    assert.equal(
      validateServicesPatch(current, { sonarr: { ...current.sonarr, monitor: true } }),
      null,
    );
    assert.match(
      validateServicesPatch(current, {
        sonarr: { ...current.sonarr, exePath: "C:\\Windows\\System32\\cmd.exe" },
      }) || "",
      /sonarr/,
    );
    assert.ok(
      validateServicesPatch(current, { radarr: { exePath: "C:\\x\\Radarr.exe", exeArgs: "& calc" } }),
    );
    assert.ok(validateServicesPatch(current, { radarr: { windowsService: "x'; calc" } }));
    assert.equal(
      validateServicesPatch(current, {
        radarr: { exePath: "C:\\ProgramData\\Radarr\\bin\\Radarr.exe", windowsService: "Radarr" },
      }),
      null,
    );
  });

  it("accepts a bare FileFlows folder at write time (resolved and re-checked at launch)", () => {
    assert.equal(
      validateServicesPatch({}, { "fileflows-node": { exePath: "C:\\Users\\x\\AppData\\Roaming\\FileFlows\\Node" } }),
      null,
    );
    assert.ok(
      validateServicesPatch({}, { "fileflows-node": { exePath: "\\\\evil\\share\\Node" } }),
    );
  });
});

describe("launch policy: authorize + audit", () => {
  it("blocks and logs a refused launch, allows a good one", () => {
    const bad = authorizeLaunch("spawn", { id: "sonarr", exePath: "C:\\Windows\\System32\\cmd.exe" });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /Blocked by launch policy/);
    const good = authorizeLaunch("spawn", {
      id: "sonarr",
      exePath: "C:\\ProgramData\\Sonarr\\bin\\Sonarr.exe",
    });
    assert.equal(good.ok, true);
    const log = fs.readFileSync(path.join(process.env.ARRS_HUB_DATA_DIR, "launch-audit.log"), "utf8");
    const lines = log.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].allowed, false);
    assert.equal(lines[1].allowed, true);
  });

  it("checkLocalWindowsPath normalises a valid path", () => {
    assert.equal(checkLocalWindowsPath("C:/ProgramData/Sonarr/bin/Sonarr.exe").ok, true);
  });
});
