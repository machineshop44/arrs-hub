# Arr's Hub

A simple, all-in-one dashboard for your Plex and *arr stack. Launch Sonarr, Radarr, Prowlarr, Tautulli, Ombi, qBittorrent, SABnzbd, and more from one place — plus a Windows tray app with port watchdog, live Tautulli streams, TRaSH sync, and workouts.

## Install on Plex PC (recommended)

Like Sonarr/Radarr: download the installer, click Next, run. **No Node.js or Git required.**

1. Open the latest [GitHub Release](https://github.com/machineshop44/arrs-hub/releases/latest)
2. Download **`Arrs Hub-*-x64.exe`** (Inno Setup installer, same style as ytarr / Market Advisor) — or the **portable** build if you prefer no install
3. Optional: verify the download with **`Arrs Hub-*-SHA256.txt`** on Drive (`Get-FileHash -Algorithm SHA256`)
3. Run the installer → Next → Finish
4. Launch **Arrs Hub** from the Start Menu or Desktop shortcut
5. Open **Settings** in the hub and enter Home URLs for each app (e.g. `http://localhost:8989`)
6. Optional: **Watch** → enable Monitor + Auto-restart; confirm Windows service names

The app lives in the system tray (close the window = still running). Tray → **Quit** to fully stop.

Dashboard: [http://localhost:3000](http://localhost:3000) (default). The API binds **`0.0.0.0` by default** (normal exe, `Start Arrs Hub`, and `start-hub.bat`) so phones/tablets on your LAN — and remote clients via a forwarded hub port — can reach Workouts and hub status. Opt into localhost-only with `ARRS_HUB_BIND=127.0.0.1`. If port 3000 is already in use, set `ARRS_HUB_PORT` or `PORT` before launching (e.g. `set ARRS_HUB_PORT=3001` in a Command Prompt, then start Arrs Hub). Match that port in Arrs Hub Mobile → Settings → Network → Arrs Hub port.

Settings, Recyclarr binaries, and API keys are stored under:

`%APPDATA%\Arrs Hub\data\`

(not inside the install folder — safe across updates). Migrating from an old folder install? Copy your old `data\` contents into that AppData path.

Windows may show a SmartScreen warning on first run (unsigned unless built with `ARRS_SIGN_PFX_PATH`). Choose **More info** → **Run anyway** if you trust the build; checksum files on Drive help verify the file was not tampered with.

### Optional: Recyclarr / TRaSH sync

In the hub header, open **Sync**, paste Sonarr/Radarr API keys, pick a profile, **Download Recyclarr**, then **Sync now**. Recyclarr downloads into `%APPDATA%\Arrs Hub\data\recyclarr\`. Git for Windows is only needed if Recyclarr’s guide clone requires it on your machine.

### Optional: Tautulli Streams

In the hub header, open **Streams**. Paste your Tautulli base URL (same as the Tautulli Home URL, e.g. `http://localhost:8181`) and API key from **Tautulli → Settings → Web Interface → API**. The panel shows live sessions with posters, progress, and Direct Play / Transcode details (auto-refreshes). Settings are stored in `%APPDATA%\Arrs Hub\data\tautulli-settings.json` (or `./data/` in dev) — never commit that file.

Get Streams on the Plex PC via the latest [GitHub Release](https://github.com/machineshop44/arrs-hub/releases/latest) installer (or `npm run dev` on `main` for development).

---

## Security & remote access

- **Do not port-forward the Hub (port 3000) to the internet.** It speaks plain HTTP, so the Hub token and everything else travels in clear text. For access away from home use a VPN (WireGuard / Tailscale) or an HTTPS reverse proxy; `/api/health` shows a warning while the Hub is reachable over plain HTTP.
- The Hub PC itself needs no token. Everyone else (phone, LAN, VPN) must send the Hub token (`X-Arrs-Hub-Token`). Rotate it in Settings → Network after any suspected exposure. A reverse proxy on the same PC is **not** treated as localhost (requests carrying `X-Forwarded-For` etc. need the token).
- Localhost requests are checked for DNS-rebinding: the `Host` / `Origin` must be `localhost`, `127.0.0.1` or `[::1]`. A custom local hostname can be allowed with `ARRS_HUB_ALLOWED_HOSTS=name1,name2`.
- Watchdog restarts can only launch known app executables (Sonarr, Radarr, Plex, qBittorrent, …) from local drive paths with plain-flag arguments. Attempts are logged to `launch-audit.log` next to the Hub data. The Companion enforces the same rules.
- Repeated wrong tokens lock that client out for 5 minutes (429).
- Client-supplied service URLs only receive stored API keys when the host is loopback, this PC, or already configured in the Hub. `ARRS_HUB_TRUST_LAN_CLIENT_URLS=1` restores "any LAN IP".
- `npm run audit:gate` fails on high/critical dependency advisories (the Chromecast chain has no upstream fix and is explicitly accepted in `scripts/audit-gate.mjs`).
- Downloaded installers are not run unless they match a published hash. `winget install` / `winget upgrade` let winget check its own Installer SHA256. When Companion downloads an EXE itself (winget download, GitHub, or SourceForge), it requires the GitHub or winget SHA-256 of that official file. SourceForge’s RSS only publishes MD5, so that MD5 is not treated as enough. Recyclarr zips must match the GitHub asset SHA-256. Plex publishes a SHA-1 checksum on plex.tv (not SHA-256); the Hub checks that checksum and still requires a Valid Authenticode signature from Plex, Inc.

## Developers

Local UI + sync helper (needs [Node.js LTS](https://nodejs.org)):

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) → **Settings**.

### Desktop tray (dev machine)

```bash
npm run build
npm run desktop
```

Or double-click **`Start Arrs Hub.bat`** (runs install/build if needed, then Electron). The installed app has its own "Start with Windows" toggle in the tray menu. See **`SETUP-AT-HOME.txt`** for the older folder-based Plex PC path.

### Build the Windows installer

```bash
npm install
npm run dist:win
```

Artifacts land in **`release/`** (gitignored):

- `Arrs Hub-<version>-x64.exe` — NSIS installer
- `Arrs Hub-<version>-portable.exe` — portable

Upload those to a [GitHub Release](https://github.com/machineshop44/arrs-hub/releases). Do not commit `.exe` files to the repo.

If Electron’s download fails TLS on Windows, retry with:

```bash
set NODE_OPTIONS=--use-system-ca
npm run dist:win
```

Alias: `npm run build:win` (same as `dist:win`). Dir-only unpackaged build: `npm run pack:win`.

---

## Example

| App | Home URL | Remote URL |
|-----|----------|------------|
| Sonarr | `http://192.168.1.50:8989` | `https://sonarr.mydomain.com` |
| Radarr | `http://192.168.1.50:7878` | `https://radarr.mydomain.com` |
| Plex | `http://192.168.1.50:32400/web` | `https://app.plex.tv` |

Use **Auto** (default) to pick Home vs Remote from your network. Remote URLs are optional.

## Included services

Sonarr, Radarr, Lidarr, Readarr, Bookarr, Whisparr, Prowlarr, qBittorrent, SABnzbd, Ombi, Overseerr, Tautulli, FileFlows, Bazarr, and Plex — each with the correct default port pre-filled. Toggle unused apps off in Settings.

Media Home (port 8789) is also available and starts turned off; enable it in Settings. If Media Home or Bookarr runs on the Downloader PC, set **Restart on** to that PC in Port Watch and Companion will check and restart it.

### Books & Comics (Bookarr)

The Ombi Search & Request panel has a **Books & Comics** tab that sends ebooks, audiobooks, and comics to Bookarr. Paste Bookarr's API key (Bookarr → Settings → General) the first time you use it, or save it under Bookarr in Settings. For the Remote URL to work, Bookarr must listen beyond `127.0.0.1` and list your remote host in `allowed_hosts`.

## Tips

- **Bookmark it** — set as your browser homepage for one-click access to your whole stack
- **Same network** — Home URLs use your server's local IP (or `localhost` on the Plex PC)
- **Away from home** — switch to Remote and use your domain, VPN address, or port-forwarded public IP

## Tech

React + Vite UI, Express sync/watchdog server, Electron tray shell. Packaged Windows builds bundle Electron’s Node — no system Node install for end users.
