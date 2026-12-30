import sonarr from "./sonarr.svg";
import radarr from "./radarr.svg";
import lidarr from "./lidarr.svg";
import readarr from "./readarr.svg";
import bookarr from "./bookarr.png";
import mediaHome from "./media-home.png";
import calibre from "./calibre.png";
import prowlarr from "./prowlarr.svg";
import flaresolverr from "./flaresolverr.png";
import ytarr from "./ytarr.svg";
import qbittorrent from "./qbittorrent.svg";
import sabnzbd from "./sabnzbd.svg";
import ombi from "./ombi.png";
import overseerr from "./overseerr.png";
import tautulli from "./tautulli.png";
import fileflows from "./fileflows.svg";
import plex from "./plex.svg";
import trashGuides from "./trash-guides.svg";
import bazarr from "./bazarr.svg";
import whisparr from "./whisparr.svg";
import surfshark from "./surfshark.svg";
import drivepool from "./drivepool.svg";
import stablebitScanner from "./stablebit-scanner.svg";

/** Bundled official / brand icons keyed by service id. */
export const SERVICE_ICONS: Record<string, string> = {
  sonarr,
  radarr,
  lidarr,
  readarr,
  bookarr,
  "media-home": mediaHome,
  calibre,
  prowlarr,
  flaresolverr,
  ytarr,
  qbittorrent,
  sabnzbd,
  ombi,
  overseerr,
  tautulli,
  fileflows,
  surfshark,
  plex,
  "trash-guides": trashGuides,
  bazarr,
  whisparr,
  drivepool,
  "stablebit-scanner": stablebitScanner,
};
