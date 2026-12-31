# AGENTS.md — notes for coding agents (Cursor etc.)

## PENDING FIX (added 2026-12-30): qBittorrent seeding rules pull torrents early

Andrew got Hit & Run warnings from TorrentLeech (APross44, Power User = 8 days/192h)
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

## Feature request from Andrew (2026-12-30): tracker Hit & Run sync

arrs-hub should read the Hit & Run / seeding-obligation list directly from the tracker sites (TorrentLeech profile HnR page, TorrentDay HnR page) — the sites are the master time keepers, not qBittorrent's local seeding_time. Use the site's per-torrent seeding time remaining to (a) never auto-delete a torrent that is on an HnR list or short of the site's required seed time, (b) show HnR status/countdown in the UI, and (c) optionally re-add missing HnR torrents to qBittorrent for seeding (TorrentLeech offers a "download all Hit & Run torrents" bundle). Auth via the user's existing tracker credentials/session; read-only against the sites, no clearing/paying actions.

## Feature idea from Andrew (2026-12-30): optional AI advisor (Ollama/Gemini/Groq)

Optional, off by default, bring-your-own-key/local endpoint. AI is advisory only — deterministic rules (seed times, HnR sync, cleanup guards) always win; AI never deletes, downloads, or changes settings on its own. Good uses: explain why a torrent is stuck/held, summarize HnR/ratio risk in plain language, suggest which finished torrents are safe to remove, parse tracker notices, recommend quality/profile tweaks, natural-language search ("find the House season with the HnR"). Provider abstraction: Ollama (local, private, free, weaker), Gemini/Groq (cloud, stronger/faster, API key, data leaves machine — send only torrent names/stats, never credentials/passkeys). Cache responses, rate-limit, show AI suggestions as approve/dismiss cards.
