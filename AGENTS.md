# AGENTS.md — notes for coding agents (Cursor etc.)

## PENDING FIX (added 2026-12-30): qBittorrent seeding rules pull torrents early

Andrew got Hit & Run warnings from TorrentLeech (Power User requirement: 8 days/192h)
and TorrentDay (72h) even though seed rules include a half-day buffer
(`td-peers.com = 3.5`, `tleechreload.org = 8.5` in `server/monitor-settings.mjs`).
Most HnR torrents showed under 3 days seeded. Audit of `server/client-autofix.mjs`
(`pickQbRemovals`) found these holes — please implement, test, bump patch version
(1.4.5 → 1.4.6), and build the exe with `npm install && npm run dist:win`:

1. **No wall-clock fallback.** `pickQbRemovals` falls back to `nowSec - completion_on`
   when qBittorrent `seeding_time` is 0/missing. That counts paused/offline/queued
   time as seeding. For rule-matched torrents, only `seeding_time` (active seeding
   time while complete) may count; missing/0 ⇒ keep seeding, never delete.
   Do not use `time_active` either (it includes download time).
2. **Unmatched private trackers must never auto-delete.** Today a torrent whose
   tracker host matches no seed rule gets `needS = 0` and is deleted right after
   import. If qBittorrent reports `private: true` and no rule matches, keep seeding
   (log the reason). Public torrents with no rule keep current cleanup behavior
   (existing tests cover this — keep them passing).
3. **Tracker aliases.** Add `torrentleech.org = 8.5` and `torrentday.com = 3.5` to
   default `qbSeedRules`, and extend the settings upgrade (see
   `upgradeTorrentLeechSeedDays`) to append missing alias lines to existing saved
   rules so current installs are protected without manual editing. Announce hosts
   vary (`tracker.tleechreload.org` vs `tracker.torrentleech.org`); substring host
   matching already handles subdomains. Keep the half-day buffers.
4. **State check + Force Start cadence.** Rule-matched torrents in
   `pausedUP`/`stoppedUP`/`queuedUP` must not be deleted. Split Force Start out of
   the daily `runQbPass` (`clientAutoFixIntervalHours` default 24) into its own
   hourly pass (separate state key) so seeding time reflects active seeding, not
   time spent queued behind qBittorrent's upload queue.

### Tests to add (`server/client-autofix.test.mjs`)
- `seeding_time` = 0 with old `completion_on` ⇒ keep (no wall-clock fallback)
- Unmatched private tracker ⇒ keep
- Alias host `tracker.torrentleech.org` ⇒ 8.5-day rule applies
- Paused state with met seeding time ⇒ keep
- Met `seeding_time` in active seeding state ⇒ remove
- Settings upgrade appends missing alias lines to saved rules

### Also verify on Andrew's stack (not code)
- Sonarr/Radarr → Download Clients → qBittorrent: Completed Download Handling /
  Remove Completed Downloads OFF (otherwise *arr pulls before seed rules apply).
- qBittorrent share limits (ratio / seeding time / inactive) and Prowlarr indexer
  seed settings must not pause/remove before 3.5d (TorrentDay) / 8.5d (TorrentLeech).
- Note: versions 1.3.83–1.3.88 shipped TorrentLeech at 3.5 days (fixed 1.3.89);
  that explains some historical HnRs but not the under-3-day seed times.

## Code audit + pen test findings (2026-12-30)

_Restored 2026-12-31 from commit bdde8f6 (this section had been dropped by commit 64dd9a0). Status as of the 2026-12-31 safe-fix pass: the qBittorrent seeding-rule fix above is DONE; audit items 1–10 below are still open (not part of this pass). Item 4 (companion first-pair race) needs a pairing-code flow across the hub and the Companion app, so it was left for a dedicated change._

Scope/method: static review at HEAD (Express hub + React UI + Electron desktop + LAN companion + photo-dump/workouts/watchdog/updaters), pattern scans for secrets/injection/exec/XSS, route-by-route auth check in `server/index.mjs`. No code was run against the live stack and no live service was attacked. The qBittorrent seeding-rule issues in the PENDING FIX section above are not repeated here. No hardcoded secrets found. Counts: **0 Critical / 4 Important / 6 Minor**. Credit first: this codebase has clearly been pen-tested before — hub token with timing-safe compare + persisted lockout, DNS-rebinding/Host/Origin guards, SSRF/url-policy that refuses to attach stored API keys to arbitrary LAN hosts (`server/url-policy.mjs`), launch-policy allowlists, photo-dump path-traversal/symlink/quota guards, hash-verified installer downloads, and an audit gate. Findings are the remaining seams, mostly plaintext-HTTP transport and secrets at rest.

### Important
1. **Companion API is plain HTTP on `0.0.0.0` and its key unlocks restart/update/Wake-on-LAN.** `companion/server.mjs` binds all interfaces by default and every route (`/api/restart`, `/api/app-update`, `/api/wol`, settings) authenticates with a single static key sent in clear text; there's no failed-attempt throttle on the companion (the hub has one). Anyone who sniffs the LAN (or finds the port forwarded) can replay the key and restart services or trigger app updates on that PC. Fix: bind companion to LAN only with a loud warning, add the hub's auth-throttle, rotate keys on re-pair, and put companion traffic behind the same VPN/HTTPS guidance as the hub — or sign requests (HMAC + timestamp) so a captured header can't be replayed.
2. **Hub defaults to `0.0.0.0` over plain HTTP, and token auth can be switched off entirely.** `server/index.mjs:154-159` (default bind), README's own warning that the hub token travels in clear text, and `server/hub-auth.mjs:247-250`: `requireTokenForRemote: false` restores "legacy open LAN" where any LAN device gets full API access (settings, credentials endpoints, queue actions, Plex update, sync run). The setup QR (`/api/photo-dump/setup-qr`, localhost-only — good) also bundles photo key + hub token into one screenshot-able image. Fix: default new installs to loopback until the user opts into LAN, remove or time-box the open-LAN mode with a persistent banner, and treat the QR like a password (confirm-before-show, auto-hide).
3. **Every stored secret is plaintext JSON in one data folder.** Hub token (`server/hub-auth.mjs:32-37`), *arr/qBittorrent/SABnzbd/Ombi/Bookarr keys + qBittorrent password (`server/integrations.mjs:86`, `server/config.mjs:49`), Tautulli key (`server/tautulli.mjs:56`), companion key (`companion/companion-store.mjs:93`), Discord webhook/monitor settings — all plain files with default ACLs. One folder copy (backup, sync, malware running as the user) compromises the whole stack. Fix: restrictive ACL on the data dir at first run (vendor-inventory's `icacls` approach), and/or DPAPI-encrypt secret fields on Windows; at minimum document the folder as credential material and exclude it from casual backups.
4. **Unauthenticated companion registration is a first-pair race.** `POST /api/watchdog/companion-register` is exempt from hub auth (`server/index.mjs:252-275`); `server/companion-register.mjs` locks only *after* a companion is paired. On a fresh hub, any LAN device can register first with its own key/host/exe paths (launch-policy validation limits the damage) and pre-empt or impersonate the real downloader PC. Fix: require a one-time pairing code shown on the hub PC (like the photo-dump QR) for first registration, and log/alert on new pairings.

### Minor
5. **Desktop-companion prompt window runs with Node integration.** `desktop-companion/main.cjs:465-467` (`nodeIntegration: true, contextIsolation: false`) for a `data:` URL dialog whose default value is interpolated into an inline script (`:487-506`, escaping only backslash/quote — not newlines/`</script>`). The main desktop app does this correctly (`desktop/main.cjs:510-513`). Fix: match the main app (contextIsolation + preload bridge), pass the default via IPC/`textContent`, never string-interpolate into script.
6. **Companion health check trusts the Host header for "local."** `companion/server.mjs:52-67`: a remote request with `Host: localhost` is treated as local for `/api/health` (name/bind/port disclosure). The comment says fail-closed; this fallback isn't. Fix: loopback peer address only.
7. **`shell.openExternal` with unvalidated URLs** (`desktop/main.cjs:530-533`): any URL the renderer tries to open is handed to the OS, including non-http schemes. Fix: allowlist `http:`/`https:` (and maybe `mailto:`).
8. **Accepted high-severity dependency chain.** `scripts/audit-gate.mjs` documents chromecast-api → castv2 → protobufjs 6 / node-ssdp / xml2js advisories accepted because they only parse LAN Chromecast replies. That's a reasonable call, but "LAN device" includes anything compromised on the LAN, and the gate only fails on high/critical. Fix: re-check on every release (already the plan), consider isolating Cast parsing, and track moderate advisories too.
9. **Error messages leak internals.** Many routes return `err.message` verbatim (e.g. `server/index.mjs` photo-dump/hub-auth handlers), exposing filesystem paths and upstream details to token holders. Fix: generic client errors + server-side log with a correlation id.
10. **Unsigned-by-default releases + broad CSP.** Signing is opt-in (`ARRS_SIGN_PFX_PATH`); checksums on Drive share fate with the artifacts. CSP (`server/request-guard.mjs:102-118`) allows `connect-src http: https: ws: wss:` and `img-src http:` — necessary for posters/services, but it means any future XSS can exfiltrate freely. Fix: sign in the default publish path, publish hashes on GitHub Releases too, and tighten connect-src to configured service origins if feasible. Photo-dump also accepts any file type up to 2 GB from key holders (`server/index.mjs:536-610`) — by design, but worth an extension allowlist option.

### UI review — grade B- (code-only; not rendered)
Rich, information-dense dashboard with real status semantics, `aria-live` progress regions, and consistent dark theme; settings are organized by subsystem. Problems are accretion: (1) `DashboardStatus.tsx` (~106 KB), `WorkoutsPanel.tsx`, `AppsMonitoringSection.tsx` and a ~2,400-line `index.css` make consistency hard — extract shared card/table/banner components and design tokens before adding panels; (2) only two `window.confirm`-style flows and no toast system — destructive actions (queue remove, terminate stream, clear pairing) need uniform confirm + undo/feedback; (3) mobile: tables/panels rely on a couple of 640px breakpoints — audit tap targets and horizontal scrolling on the phone flows (workouts/photo) that are actually used away from the desk; (4) empty/loading/error states vary per panel — standardize skeletons and "service unreachable vs. empty" messaging, since down-services are the common case here; (5) security state (open-LAN mode, HTTP warning, token set/not) should be a persistent header chip, not buried in Settings/health.

### Keep or abandon? — **Keep-but-narrow**
What it does: Plex/*arr dashboard **plus** watchdog auto-restart, companion PCs, qBittorrent seeding-rule enforcement, Recyclarr sync, photo dump, workouts casting, app updates — an automation layer for Andrew's exact Windows/Plex stack. The dashboard slice alone is a solved problem (**Homepage**: 100+ widgets, YAML; **Homarr**: drag-and-drop, SSO, 80+ integrations; both actively maintained, free) and would be prettier with less upkeep. But none of them restarts his Windows services, enforces tracker seeding rules, pairs a downloader-PC companion, or dumps phone photos into his library — that integration is the product, and migrating would mean keeping arrs-hub for automation while adding a second dashboard to maintain. Verdict: keep; narrow by freezing generic dashboard/widget growth (link out to each app's own UI instead), and spend the effort on the transport/secrets findings above and the pending seeding fix.

## Feature request from Andrew (2026-12-30): tracker Hit & Run sync

arrs-hub should read the Hit & Run / seeding-obligation list directly from the tracker sites (TorrentLeech profile HnR page, TorrentDay HnR page) — the sites are the master time keepers, not qBittorrent's local seeding_time. Use the site's per-torrent seeding time remaining to (a) never auto-delete a torrent that is on an HnR list or short of the site's required seed time, (b) show HnR status/countdown in the UI, and (c) optionally re-add missing HnR torrents to qBittorrent for seeding (TorrentLeech offers a "download all Hit & Run torrents" bundle). Auth via the user's existing tracker credentials/session; read-only against the sites, no clearing/paying actions.

## Feature idea from Andrew (2026-12-30): optional AI advisor (Ollama/Gemini/Groq)

Optional, off by default, bring-your-own-key/local endpoint. AI is advisory only — deterministic rules (seed times, HnR sync, cleanup guards) always win; AI never deletes, downloads, or changes settings on its own. Good uses: explain why a torrent is stuck/held, summarize HnR/ratio risk in plain language, suggest which finished torrents are safe to remove, parse tracker notices, recommend quality/profile tweaks, natural-language search ("find the House season with the HnR"). Provider abstraction: Ollama (local, private, free, weaker), Gemini/Groq (cloud, stronger/faster, API key, data leaves machine — send only torrent names/stats, never credentials/passkeys). Cache responses, rate-limit, show AI suggestions as approve/dismiss cards.

## 2026-12-31 safe-fix pass

Branch `fix/2026-12-31-safe-pass`, version 1.4.6.

1. Seeding auto-delete (Hit & Run) — DONE:
   - `pickQbRemovals` no longer falls back to wall-clock time since completion when seeding_time is 0/missing; only qBittorrent's seeding_time counts, and a rule-matched torrent with no seeding time is kept.
   - Private-tracker torrents that match no seed rule are never auto-deleted (qBittorrent private / is_private; unknown is treated as private). Public torrents with no rule keep the old cleanup behavior.
   - Added torrentday.com = 3.5 and torrentleech.org = 8.5 to the default seed rules; saved rules that list td-peers.com / tleechreload.org get the missing alias appended automatically (keeping a custom day count).
   - Paused/stopped/queued finished torrents (pausedUP, stoppedUP, queuedUP) are never auto-deleted.
   - Force Start moved out of the daily qBittorrent pass into its own hourly pass (state key qbForceStart).
   - Tests added in server/client-autofix.test.mjs for each case.
2. Privacy (public repo) — DONE: removed the hard-coded public IP default remote host from src/services.ts (remote URLs now default to empty; set them in Settings), removed a tracker account name from this file, and removed local Windows user paths from .cursor/rules/push-to-github.mdc and PUSH-TO-GITHUB.bat (now relative to the repo folder). server/launch-policy.mjs and its test only contain generic paths (C:\Users\Public, placeholder user names), so nothing needed changing there. Note: the IP and paths remain in older git history.
3. Restore Dec 30 audit section — DONE: restored above from bdde8f6.
4. Companion pairing race (audit item 4) — STILL NEEDS WORK: a proper fix needs a one-time pairing code shown on the Hub PC and entered by the Companion app, which touches both apps and the pairing UI; not contained enough for this pass.

Still to verify on the real stack (not code): *arr "Remove Completed Downloads" off, qBittorrent share limits and Prowlarr seed settings not removing before 3.5 d / 8.5 d. After installing 1.4.6, open Settings → monitoring and confirm the seed rules list the alias lines.

## Repo layout

main is the default branch and the single source of truth. Do fixes on a short-lived branch, open a pull request into main, and delete the branch once merged.

## 2026-12-31 branch cleanup addendum

- Removed from GitHub on 2026-12-31: `fix/2026-12-31-safe-pass`.
- `main` is the default branch and is now the single source of truth.

## New build needed (2026-12-31)

- STILL NEEDS WORK — The 2026-12-31 safe-fix/second-pass changes are on the default branch only; nothing was installed or released. A new build/install (or update from the default branch, for non-packaged apps) is needed before these fixes take effect on Andrew's devices. Verify on-device after installing.
