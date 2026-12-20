/**
 * Dependency audit gate: fails when a production dependency has a high /
 * critical advisory, except for the documented chromecast chain below.
 *
 *   npm run audit:gate
 *
 * Accepted risk (no upstream fix; reviewed 2026-12):
 *   chromecast-api -> castv2-client -> castv2 -> protobufjs 6, node-ssdp -> ip, xml2js
 *   These only parse replies from Chromecast devices on the owner's LAN
 *   (Cast-to-TV feature). `npm audit fix --force` would downgrade chromecast-api
 *   to 0.2.x, which breaks casting. Re-check whenever chromecast-api updates.
 */
import { spawnSync } from "node:child_process";

const ACCEPTED = new Map([
  ["chromecast-api", "LAN Chromecast discovery; no upstream fix"],
  ["castv2-client", "LAN Chromecast control; depends on castv2"],
  ["castv2", "LAN Chromecast protocol; depends on protobufjs 6"],
  ["protobufjs", "only parses Chromecast replies from the LAN (castv2)"],
  ["node-ssdp", "LAN SSDP discovery; depends on ip"],
  ["ip", "no patched release exists; used for LAN address helpers by node-ssdp"],
  ["xml2js", "parses Chromecast device descriptions from the LAN"],
]);

const isWin = process.platform === "win32";
const result = spawnSync(isWin ? "npm.cmd" : "npm", ["audit", "--omit=dev", "--json"], {
  encoding: "utf8",
  shell: isWin,
  maxBuffer: 32 * 1024 * 1024,
});

let report;
try {
  report = JSON.parse(result.stdout || "{}");
} catch {
  console.error("audit-gate: could not parse `npm audit --json` output");
  console.error(result.stderr || result.stdout);
  process.exit(2);
}

const vulns = report.vulnerabilities || {};
const blocking = [];
const accepted = [];
for (const [name, v] of Object.entries(vulns)) {
  if (v.severity !== "high" && v.severity !== "critical") continue;
  if (ACCEPTED.has(name)) accepted.push(`${name} (${v.severity}) — ${ACCEPTED.get(name)}`);
  else blocking.push(`${name} (${v.severity})`);
}

if (accepted.length) {
  console.log("audit-gate: accepted (documented) advisories:");
  for (const line of accepted) console.log(`  - ${line}`);
}
if (blocking.length) {
  console.error("audit-gate: FAILED — unaccepted high/critical advisories:");
  for (const line of blocking) console.error(`  - ${line}`);
  process.exit(1);
}
console.log("audit-gate: OK");
