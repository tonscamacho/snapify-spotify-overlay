import type { RecentPlay } from "./types";

export const HISTORY_MIN_MS = 30000;

export const HISTORY_STORE_VERSION = 1 as const;

export const HISTORY_IMPORT_MAX_BYTES = 25 * 1024 * 1024;

export const HISTORY_STORE_CAP = 50_000;

export const HISTORY_PAGE_SIZE = 100;

export type HistorySource = "api" | "imported";

export interface HistoryPlay extends RecentPlay {
  msPlayed?: number;
  skipped?: boolean;
  albumName?: string;
  genres?: string[];
  source?: HistorySource;
}

export interface ExtendedRow {
  playedAt: number;
  msPlayed: number;
  trackName: string;
  artistName: string;
  albumName: string;
  genres: string[];
  uri: string;
  skipped: boolean;
  reasonEnd: string | null;
}

export interface ImportCounts {
  total: number;
  kept: number;
  droppedShort: number;
  droppedSkipped: number;
  droppedNoUri: number;
  droppedDuplicate: number;
  droppedInvalid: number;
}

export interface HistoryStore {
  version: 1;
  plays: HistoryPlay[];
  importedRanges: string[];
}

export type SyncAppendReason =
  | "appended"
  | "duplicate"
  | "short"
  | "skipped"
  | "no-uri"
  | "future"
  | "invalid";

export interface SyncAppendEvent {
  reason: SyncAppendReason;
  play: HistoryPlay | null;
}

export interface SyncAppendResult {
  store: HistoryStore;
  event: SyncAppendEvent;
}

export interface ParsedExtendedHistory {
  plays: HistoryPlay[];
  counts: ImportCounts;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function asTrimmedString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function firstNonEmptyString(v: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const s = asTrimmedString(v[key]);
    if (s !== "") return s;
  }
  return "";
}

export function normalizeGenres(v: unknown): string[] {
  const raw = typeof v === "string" ? [v] : Array.isArray(v) ? v : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const g of raw) {
    if (typeof g !== "string") continue;
    const t = g.trim();
    if (t === "") continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function genreValue(v: Record<string, unknown>): string[] {
  for (const key of ["genres", "genre", "Genre"]) {
    const genres = normalizeGenres(v[key]);
    if (genres.length > 0) return genres;
  }
  return [];
}

function asFiniteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function resolveNow(now: unknown): number {
  return typeof now === "number" && Number.isFinite(now) ? now : Date.now();
}

function parseStamp(v: unknown): number {
  if (typeof v === "string") {
    const t = v.trim();
    if (t !== "" && /^\d+$/.test(t)) {
      const m = Number(t);
      return Number.isFinite(m) ? m : NaN;
    }
    const d = Date.parse(t);
    return Number.isFinite(d) ? d : NaN;
  }
  const n = asFiniteNumber(v);
  return n === null ? NaN : n;
}

function idFromUri(uri: string): string {
  const parts = uri.split(":");
  const last = parts[parts.length - 1] ?? "";
  return last !== "" ? last : uri;
}

function playKey(uri: string, playedAt: number): string {
  return `${uri}@${playedAt}`;
}

export function isTrackUri(uri: string): boolean {
  return uri.startsWith("spotify:track:");
}

export function buildHistoryIndex(plays: HistoryPlay[]): Set<string> {
  const out = new Set<string>();
  for (const p of plays) out.add(playKey(p.uri, p.playedAt));
  return out;
}

function byNewestFirst(a: HistoryPlay, b: HistoryPlay): number {
  if (b.playedAt !== a.playedAt) return b.playedAt - a.playedAt;
  return a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0;
}

function emptyCounts(total: number): ImportCounts {
  return { total, kept: 0, droppedShort: 0, droppedSkipped: 0, droppedNoUri: 0, droppedDuplicate: 0, droppedInvalid: 0 } satisfies ImportCounts;
}

export function emptyStore(): HistoryStore {
  return { version: HISTORY_STORE_VERSION, plays: [], importedRanges: [] } satisfies HistoryStore;
}

function artistsOf(v: Record<string, unknown>): string {
  const numbered: string[] = [];
  for (let i = 1; i <= 10; i += 1) {
    const name = asTrimmedString(v[`master_metadata_artist_name_${i}`]);
    if (name === "") break;
    if (!numbered.includes(name)) numbered.push(name);
  }
  if (numbered.length > 0) return numbered.join(", ");
  const named = (raw: unknown): string[] => {
    const out: string[] = [];
    if (!Array.isArray(raw)) return out;
    for (const a of raw) {
      const n =
        a && typeof a === "object"
          ? asTrimmedString((a as Record<string, unknown>)["name"])
          : asTrimmedString(a);
      if (n !== "" && !out.includes(n)) out.push(n);
    }
    return out;
  };
  const list = named(v["master_metadata_album_artists"]);
  if (list.length > 0) return list.join(", ");
  const flat = named(v["artists"]);
  if (flat.length > 0) return flat.join(", ");
  return firstNonEmptyString(v, [
    "artists",
    "master_metadata_album_artist_name",
    "artistName",
  ]);
}

function parseExtendedRow(v: unknown): ExtendedRow | null {
  if (!isRecord(v)) return null;
  const playedAt = parseStamp(v["ts"] ?? v["playedAt"] ?? v["played_at"]);
  if (!Number.isFinite(playedAt) || playedAt <= 0) return null;
  const ms = asFiniteNumber(v["ms_played"] ?? v["msPlayed"] ?? v["durationMs"]);
  if (ms === null || ms < 0) return null;
  const uri = asTrimmedString(v["spotify_track_uri"] ?? v["uri"]);
  const reasonEnd = asTrimmedString(v["reason_end"] ?? v["reasonEnd"]);
  const skipped = v["skipped"] === true || reasonEnd === "fwdbtn";
  return {
    playedAt,
    msPlayed: ms,
    trackName: asTrimmedString(v["master_metadata_track_name"] ?? v["trackName"] ?? v["name"]) || "Unknown",
    artistName: artistsOf(v),
    albumName: asTrimmedString(v["master_metadata_album_album_name"] ?? v["albumName"]),
    genres: genreValue(v),
    uri,
    skipped,
    reasonEnd: reasonEnd === "" ? null : reasonEnd,
  };
}

function rowToPlay(row: ExtendedRow): HistoryPlay {
  return {
    trackId: idFromUri(row.uri),
    trackName: row.trackName,
    artists: row.artistName,
    playedAt: row.playedAt,
    image: null,
    uri: row.uri,
    durationMs: row.msPlayed,
    msPlayed: row.msPlayed,
    skipped: row.skipped,
    albumName: row.albumName,
    ...(row.genres.length > 0 ? { genres: [...row.genres] } : {}),
    source: "imported" satisfies HistorySource,
  };
}

export function parseExtendedHistory(raw: unknown, now?: number): ParsedExtendedHistory {
  const at = resolveNow(now);
  const rows = Array.isArray(raw) ? raw : [];
  const counts = emptyCounts(rows.length);
  if (!Array.isArray(raw)) return { plays: [], counts };
  const seen = new Set<string>();
  const plays: HistoryPlay[] = [];
  for (const entry of rows) {
    const row = parseExtendedRow(entry);
    if (row === null || row.playedAt > at) {
      counts.droppedInvalid += 1;
      continue;
    }
    if (row.uri === "" || !isTrackUri(row.uri)) {
      counts.droppedNoUri += 1;
      continue;
    }
    if (row.msPlayed < HISTORY_MIN_MS) {
      counts.droppedShort += 1;
      continue;
    }
    const key = playKey(row.uri, row.playedAt);
    if (seen.has(key)) {
      counts.droppedDuplicate += 1;
      continue;
    }
    seen.add(key);
    plays.push(rowToPlay(row));
  }
  plays.sort(byNewestFirst);
  counts.kept = plays.length;
  return { plays, counts };
}

function coercePlay(v: unknown): HistoryPlay | null {
  if (!isRecord(v)) return null;
  const uri = asTrimmedString(v["uri"]);
  if (uri === "") return null;
  const playedRaw = v["playedAt"];
  const playedAt =
    typeof playedRaw === "string" && playedRaw.trim() !== "" && /^\d+$/.test(playedRaw.trim())
      ? Number(playedRaw.trim())
      : asFiniteNumber(playedRaw);
  if (playedAt === null || !Number.isFinite(playedAt) || playedAt <= 0) return null;
  const durationMs = asFiniteNumber(v["durationMs"]) ?? 0;
  const msPlayed = asFiniteNumber(v["msPlayed"]) ?? durationMs;
  const skipped = v["skipped"] === true;
  const albumName = asTrimmedString(v["albumName"] ?? v["album"]);
  const source = v["source"] === "imported" ? ("imported" satisfies HistorySource) : ("api" satisfies HistorySource);
  const genres = genreValue(v);
  return {
    trackId: asTrimmedString(v["trackId"]) || idFromUri(uri),
    trackName: asTrimmedString(v["trackName"]) || "Unknown",
    artists: asTrimmedString(v["artists"]),
    playedAt,
    image: typeof v["image"] === "string" && (v["image"] as string) !== "" ? (v["image"] as string) : null,
    uri,
    durationMs,
    msPlayed,
    skipped,
    albumName: albumName === "" ? undefined : albumName,
    ...(genres.length > 0 ? { genres } : {}),
    source,
  };
}

function toPlayList(v: unknown): HistoryPlay[] {
  const arr = Array.isArray(v) ? v : isRecord(v) && Array.isArray(v["plays"]) ? (v["plays"] as unknown[]) : [];
  const out: HistoryPlay[] = [];
  for (const entry of arr) {
    const p = coercePlay(entry);
    if (p !== null) out.push(p);
  }
  return out;
}

function toRanges(v: unknown): string[] {
  if (!isRecord(v) || !Array.isArray(v["importedRanges"])) return [];
  const out: string[] = [];
  for (const r of v["importedRanges"] as unknown[]) {
    if (typeof r === "string" && r.trim() !== "" && !out.includes(r)) out.push(r);
  }
  return out;
}

export function trimStoreToCap(plays: HistoryPlay[]): HistoryPlay[] {
  return plays;
}

export function mergeHistory(base: unknown, incoming: unknown): HistoryStore {
  const seen = new Map<string, HistoryPlay>();
  for (const p of [...toPlayList(base), ...toPlayList(incoming)]) {
    const key = playKey(p.uri, p.playedAt);
    if (!seen.has(key)) seen.set(key, p);
  }
  const plays = [...seen.values()].sort(byNewestFirst);
  const importedRanges = [...toRanges(base), ...toRanges(incoming).filter((r) => !toRanges(base).includes(r))];
  return { version: HISTORY_STORE_VERSION, plays, importedRanges } satisfies HistoryStore;
}

function effectiveMs(p: HistoryPlay): number {
  if (typeof p.msPlayed === "number" && Number.isFinite(p.msPlayed)) return p.msPlayed;
  if (typeof p.durationMs === "number" && Number.isFinite(p.durationMs)) return p.durationMs;
  return NaN;
}

export function syncAppend(store: unknown, listen: unknown, now?: number): SyncAppendResult {
  const at = resolveNow(now);
  const base = toPlayList(store);
  const ranges = toRanges(store);
  const invalid = {
    store: { version: HISTORY_STORE_VERSION, plays: base.sort(byNewestFirst), importedRanges: ranges } satisfies HistoryStore,
    event: { reason: "invalid" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
  } satisfies SyncAppendResult;
  if (!isRecord(listen)) return invalid;
  const uri = asTrimmedString(listen["uri"]);
  if (uri === "" || !isTrackUri(uri)) {
    return {
      store: invalid.store,
      event: { reason: "no-uri" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
    } satisfies SyncAppendResult;
  }
  const play = coercePlay(listen);
  if (play === null) return invalid;
  if (play.playedAt > at) {
    return {
      store: invalid.store,
      event: { reason: "future" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
    } satisfies SyncAppendResult;
  }
  const ms = effectiveMs(play);
  if (!Number.isFinite(ms)) return invalid;
  if (ms < HISTORY_MIN_MS) {
    return {
      store: invalid.store,
      event: { reason: "short" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
    } satisfies SyncAppendResult;
  }
  const key = playKey(play.uri, play.playedAt);
  const index = buildHistoryIndex(base);
  if (index.has(key)) {
    return {
      store: invalid.store,
      event: { reason: "duplicate" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
    } satisfies SyncAppendResult;
  }
  const sorted = base.sort(byNewestFirst);
  const plays =
    sorted.length === 0 || play.playedAt >= sorted[0].playedAt
      ? [play, ...sorted]
      : [...sorted, play].sort(byNewestFirst);
  return {
    store: { version: HISTORY_STORE_VERSION, plays, importedRanges: ranges } satisfies HistoryStore,
    event: { reason: "appended" satisfies SyncAppendReason, play } satisfies SyncAppendEvent,
  } satisfies SyncAppendResult;
}

export function syncAppendWithIndex(
  store: HistoryStore,
  listen: HistoryPlay,
  index: Set<string>,
  now?: number,
): SyncAppendResult {
  const at = resolveNow(now);
  const base = toPlayList(store);
  const ranges = toRanges(store);
  const invalid = {
    store: { version: HISTORY_STORE_VERSION, plays: base.sort(byNewestFirst), importedRanges: ranges } satisfies HistoryStore,
    event: { reason: "invalid" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
  } satisfies SyncAppendResult;
  const play = coercePlay(listen);
  if (play === null) return invalid;
  if (play.uri === "" || !isTrackUri(play.uri)) {
    return {
      store: invalid.store,
      event: { reason: "no-uri" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
    } satisfies SyncAppendResult;
  }
  if (play.playedAt > at) {
    return {
      store: invalid.store,
      event: { reason: "future" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
    } satisfies SyncAppendResult;
  }
  const ms = effectiveMs(play);
  if (!Number.isFinite(ms)) return invalid;
  if (ms < HISTORY_MIN_MS) {
    return {
      store: invalid.store,
      event: { reason: "short" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
    } satisfies SyncAppendResult;
  }
  const key = playKey(play.uri, play.playedAt);
  if (index.has(key)) {
    return {
      store: invalid.store,
      event: { reason: "duplicate" satisfies SyncAppendReason, play: null } satisfies SyncAppendEvent,
    } satisfies SyncAppendResult;
  }
  const sorted = base.sort(byNewestFirst);
  const plays =
    sorted.length === 0 || play.playedAt >= sorted[0].playedAt
      ? [play, ...sorted]
      : [...sorted, play].sort(byNewestFirst);
  index.add(key);
  return {
    store: { version: HISTORY_STORE_VERSION, plays, importedRanges: ranges } satisfies HistoryStore,
    event: { reason: "appended" satisfies SyncAppendReason, play } satisfies SyncAppendEvent,
  } satisfies SyncAppendResult;
}

export function sliceStoreRange(store: unknown, args: unknown): HistoryPlay[] {
  if (!isRecord(args)) return [];
  const startRaw = args["start"];
  const start = startRaw === null ? null : asFiniteNumber(startRaw);
  if (startRaw !== null && start === null) return [];
  const at = resolveNow(args["now"]);
  return toPlayList(store).filter(
    (p) => (start === null || p.playedAt >= start) && p.playedAt <= at,
  );
}

export function pageHistoryPlays(
  plays: HistoryPlay[],
  opts: { cursor?: string | null; limit?: number } = {},
): { items: HistoryPlay[]; nextCursor: string | null; total: number } {
  const total = plays.length;
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit)
      ? Math.max(1, Math.min(500, Math.floor(opts.limit)))
      : HISTORY_PAGE_SIZE;
  const cursor = opts.cursor ?? null;
  let start = 0;
  if (cursor !== null) {
    const ix = plays.findIndex((p) => playKey(p.uri, p.playedAt) === cursor);
    start = ix === -1 ? 0 : ix + 1;
  }
  const items = plays.slice(start, start + limit);
  const nextCursor =
    start + limit < total && items.length > 0
      ? playKey(items[items.length - 1].uri, items[items.length - 1].playedAt)
      : null;
  return { items, nextCursor, total };
}
