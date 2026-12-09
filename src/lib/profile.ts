import type {
  ApiTimeRange,
  ClockBucket,
  ProfileRange,
  ProfileStats,
  QueueItem,
  RecentPlay,
  TopGenre,
} from "./types";
import type { HistoryPlay } from "./history";
import { HISTORY_MIN_MS } from "./history";

export const PROFILE_RANGE_KEY = "snapify-profile-range";

export const PROFILE_RANGES: readonly ProfileRange[] = [
  "today",
  "week",
  "fourWeeks",
  "sixMonths",
  "year2026",
  "lifetime",
];

export const DEFAULT_PROFILE_RANGE: ProfileRange = "fourWeeks";

export const TOP_GENRE_CAP = 5;

export const STREAM_GENRE_TOP_ARTISTS = 50;

export function parseProfileRange(v: unknown): ProfileRange {
  if (
    v === "today" ||
    v === "week" ||
    v === "fourWeeks" ||
    v === "sixMonths" ||
    v === "year2026" ||
    v === "lifetime"
  ) {
    return v;
  }
  return DEFAULT_PROFILE_RANGE;
}

export function loadProfileRange(): ProfileRange {
  try {
    return parseProfileRange(localStorage.getItem(PROFILE_RANGE_KEY));
  } catch {
    return DEFAULT_PROFILE_RANGE;
  }
}

export function saveProfileRange(r: ProfileRange): void {
  try {
    localStorage.setItem(PROFILE_RANGE_KEY, r);
  } catch {
  }
}

function unreachableRange(r: never): never {
  throw new Error(`unreachable profile range: ${String(r)}`);
}

export function toApiTimeRange(r: ProfileRange): ApiTimeRange {
  switch (r) {
    case "fourWeeks":
      return "short_term";
    case "sixMonths":
      return "medium_term";
    case "lifetime":
    case "year2026":
    case "today":
    case "week":
      return "long_term";
    default:
      return unreachableRange(r);
  }
}

export function isClientSlice(r: ProfileRange): boolean {
  switch (r) {
    case "today":
    case "week":
    case "year2026":
      return true;
    case "fourWeeks":
    case "sixMonths":
    case "lifetime":
      return false;
    default:
      return unreachableRange(r);
  }
}

export function rangeHonestyNote(r: ProfileRange, opts?: { hasImported?: boolean }): string | null {
  const imported = opts?.hasImported === true ? " Includes imported Extended history." : "";
  switch (r) {
    case "today":
    case "week":
      return `Sliced from long-term tops plus recent streams. Not a Spotify range.${imported}`;
    case "year2026":
      return `2026 slice of lifetime tops. Spotify has no year range.${imported}`;
    case "fourWeeks":
    case "sixMonths":
    case "lifetime":
      return imported === "" ? null : imported.trim();
    default:
      return unreachableRange(r);
  }
}

function joinArtists(v: unknown): string {
  if (!Array.isArray(v)) return "";
  const names: string[] = [];
  for (const a of v) {
    if (a && typeof a === "object") {
      const n = (a as Record<string, unknown>)["name"];
      if (typeof n === "string" && n !== "") names.push(n);
    }
  }
  return names.join(", ");
}

function pickImage(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  for (const img of v) {
    if (img && typeof img === "object") {
      const url = (img as Record<string, unknown>)["url"];
      if (typeof url === "string" && url !== "") return url;
    }
  }
  return null;
}

function albumImage(t: Record<string, unknown>): string | null {
  const album = t["album"];
  if (!album || typeof album !== "object") return null;
  return pickImage((album as Record<string, unknown>)["images"]);
}

export function parseRecentPlays(raw: unknown): RecentPlay[] {
  if (!raw || typeof raw !== "object") return [];
  const items = (raw as Record<string, unknown>)["items"];
  if (!Array.isArray(items)) return [];
  const out: RecentPlay[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const track = e["track"];
    if (!track || typeof track !== "object") continue;
    const t = track as Record<string, unknown>;
    if (typeof t["id"] !== "string" || t["id"] === "") continue;
    const playedAt =
      typeof e["played_at"] === "string" ? Date.parse(e["played_at"] as string) : NaN;
    if (!Number.isFinite(playedAt)) continue;
    out.push({
      trackId: t["id"] as string,
      trackName: typeof t["name"] === "string" ? (t["name"] as string) : "Unknown",
      artists: joinArtists(t["artists"]),
      playedAt,
      image: albumImage(t),
      uri: typeof t["uri"] === "string" ? (t["uri"] as string) : "",
      durationMs: typeof t["duration_ms"] === "number" ? (t["duration_ms"] as number) : 0,
    });
  }
  return out;
}

export function parseTopTracks(raw: unknown): QueueItem[] {
  if (!raw || typeof raw !== "object") return [];
  const items = (raw as Record<string, unknown>)["items"];
  if (!Array.isArray(items)) return [];
  const out: QueueItem[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue;
    const t = entry as Record<string, unknown>;
    if (typeof t["uri"] !== "string" || t["uri"] === "") continue;
    out.push({
      name: typeof t["name"] === "string" ? (t["name"] as string) : "Unknown",
      artists: joinArtists(t["artists"]),
      durationMs: typeof t["duration_ms"] === "number" ? (t["duration_ms"] as number) : 0,
      uri: t["uri"] as string,
    });
  }
  return out;
}

export interface ProfileArtist {
  id: string;
  name: string;
  genres: string[];
  image: string | null;
  uri: string;
}

export function parseTopArtists(raw: unknown): ProfileArtist[] {
  if (!raw || typeof raw !== "object") return [];
  const items = (raw as Record<string, unknown>)["items"];
  if (!Array.isArray(items)) return [];
  const out: ProfileArtist[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue;
    const a = entry as Record<string, unknown>;
    if (typeof a["id"] !== "string" || a["id"] === "") continue;
    const rawGenres = a["genres"];
    const genres = Array.isArray(rawGenres)
      ? rawGenres.filter(
          (g): g is string => typeof g === "string" && g.trim() !== "",
        )
      : [];
    out.push({
      id: a["id"] as string,
      name: typeof a["name"] === "string" ? (a["name"] as string) : "Unknown",
      genres,
      image: pickImage(a["images"]),
      uri: typeof a["uri"] === "string" ? (a["uri"] as string) : "",
    });
  }
  return out;
}

function listenedMs(p: HistoryPlay): number {
  if (typeof p.msPlayed === "number" && Number.isFinite(p.msPlayed)) return p.msPlayed;
  if (typeof p.durationMs === "number" && Number.isFinite(p.durationMs)) return p.durationMs;
  return NaN;
}

function isCountedPlay(p: HistoryPlay): boolean {
  if (p.uri === "" || !p.uri.startsWith("spotify:track:")) return false;
  const ms = listenedMs(p);
  return Number.isFinite(ms) && (ms as number) >= HISTORY_MIN_MS;
}

export function deriveStats(plays: HistoryPlay[]): ProfileStats {
  const tracks = new Set<string>();
  const artists = new Set<string>();
  const albums = new Set<string>();
  let kept = 0;
  let ms = 0;
  for (const p of plays) {
    if (!isCountedPlay(p)) continue;
    kept += 1;
    tracks.add(p.trackId);
    for (const part of p.artists.split(",")) {
      const name = part.trim();
      if (name !== "") artists.add(name.toLowerCase());
    }
    const album = typeof p.albumName === "string" ? p.albumName.trim() : "";
    if (album !== "") albums.add(album.toLowerCase());
    const heard = listenedMs(p);
    if (Number.isFinite(heard) && (heard as number) > 0) ms += heard as number;
  }
  const minutes = Math.round(ms / 60000);
  return {
    plays: kept,
    minutes,
    hours: Math.round(minutes / 60),
    uniqueTracks: tracks.size,
    uniqueArtists: artists.size,
    uniqueAlbums: albums.size,
  };
}

export function deriveTopGenres(artists: ProfileArtist[]): TopGenre[] {
  const counts = new Map<string, number>();
  for (const a of artists) {
    for (const g of a.genres) {
      const genre = g.trim().toLowerCase();
      if (genre === "") continue;
      counts.set(genre, (counts.get(genre) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([genre, count]): TopGenre => ({ genre, count }))
    .sort((x, y) => y.count - x.count || (x.genre < y.genre ? -1 : x.genre > y.genre ? 1 : 0))
    .slice(0, TOP_GENRE_CAP);
}

export interface ArtistStreamRank {
  artist: string;
  streams: number;
  minutes: number;
}

export function rankArtistsByStreams(
  plays: HistoryPlay[],
  topN: number = STREAM_GENRE_TOP_ARTISTS,
): ArtistStreamRank[] {
  const cap =
    typeof topN === "number" && Number.isFinite(topN)
      ? Math.max(0, Math.floor(topN))
      : STREAM_GENRE_TOP_ARTISTS;
  const byArtist = new Map<string, { display: string; streams: number; ms: number }>();
  for (const p of plays) {
    if (!isCountedPlay(p)) continue;
    const heard = listenedMs(p);
    const ms = Number.isFinite(heard) && (heard as number) > 0 ? (heard as number) : 0;
    for (const part of p.artists.split(",")) {
      const name = part.trim();
      if (name === "") continue;
      const key = name.toLowerCase();
      const cur = byArtist.get(key);
      if (cur) {
        cur.streams += 1;
        cur.ms += ms;
      } else {
        byArtist.set(key, { display: name, streams: 1, ms });
      }
    }
  }
  return [...byArtist.values()]
    .map(
      (v): ArtistStreamRank => ({
        artist: v.display,
        streams: v.streams,
        minutes: Math.round(v.ms / 60000),
      }),
    )
    .sort((a, b) => {
      if (b.streams !== a.streams) return b.streams - a.streams;
      const al = a.artist.toLowerCase();
      const bl = b.artist.toLowerCase();
      return al < bl ? -1 : al > bl ? 1 : 0;
    })
    .slice(0, cap);
}

export function genreLookup(artists: ProfileArtist[]): Map<string, string[]> {
  const lookup = new Map<string, string[]>();
  for (const a of artists) {
    const key = a.name.trim().toLowerCase();
    if (key === "") continue;
    const prev = lookup.get(key);
    if (prev) {
      for (const g of a.genres) {
        if (typeof g === "string" && g.trim() !== "" && !prev.includes(g)) prev.push(g);
      }
    } else {
      lookup.set(key, [...a.genres]);
    }
  }
  return lookup;
}

export function genresFromRanks(
  ranks: readonly ArtistStreamRank[],
  artists: ProfileArtist[],
  rows: HistoryPlay[] = [],
): TopGenre[] {
  const lookup = genreLookup(artists);
  const counts = new Map<string, number>();
  let joined = false;
  for (const rank of ranks.slice(0, STREAM_GENRE_TOP_ARTISTS)) {
    const genres = lookup.get(rank.artist.trim().toLowerCase());
    if (!genres) continue;
    for (const g of genres) {
      const genre = g.trim().toLowerCase();
      if (genre === "") continue;
      joined = true;
      counts.set(genre, (counts.get(genre) ?? 0) + rank.streams);
    }
  }
  if (!joined) {
    for (const p of rows) {
      if (!isCountedPlay(p)) continue;
      for (const g of p.genres ?? []) {
        const genre = g.trim().toLowerCase();
        if (genre === "") continue;
        counts.set(genre, (counts.get(genre) ?? 0) + 1);
      }
    }
  }
  return [...counts.entries()]
    .map(([genre, count]): TopGenre => ({ genre, count }))
    .sort((x, y) => y.count - x.count || (x.genre < y.genre ? -1 : x.genre > y.genre ? 1 : 0))
    .slice(0, TOP_GENRE_CAP);
}

export function bucketListeningClocks(plays: HistoryPlay[]): ClockBucket[] {
  const buckets: ClockBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    plays: 0,
    minutes: 0,
  }));
  const msPerHour: number[] = new Array<number>(24).fill(0);
  for (const p of plays) {
    if (!isCountedPlay(p)) continue;
    const h = new Date(p.playedAt).getHours();
    if (h < 0 || h >= 24) continue;
    buckets[h].plays += 1;
    const heard = listenedMs(p);
    if (Number.isFinite(heard) && (heard as number) > 0) msPerHour[h] += heard as number;
  }
  for (let h = 0; h < 24; h += 1) {
    buckets[h].minutes = Math.round(msPerHour[h] / 60000);
  }
  return buckets;
}

const DAY_MS = 86400000;

export function rangeStartForRange(r: ProfileRange, now: number): number | null {
  switch (r) {
    case "today": {
      const d = new Date(now);
      return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    }
    case "week":
      return now - 7 * DAY_MS;
    case "fourWeeks":
      return now - 28 * DAY_MS;
    case "sixMonths":
      return now - 182 * DAY_MS;
    case "year2026":
      return new Date(2026, 0, 1).getTime();
    case "lifetime":
      return null;
    default:
      return unreachableRange(r);
  }
}

export function sliceClientRange(args: {
  plays: HistoryPlay[];
  range: ProfileRange;
  now?: number;
}): HistoryPlay[] {
  const { plays, range } = args;
  const now =
    typeof args.now === "number" && Number.isFinite(args.now) ? args.now : Date.now();
  const start = rangeStartForRange(range, now);
  if (start === null) return plays.slice();
  return plays.filter((p) => p.playedAt >= start && p.playedAt <= now);
}
