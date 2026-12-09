export type PaneType = "player" | "lyrics" | "queue" | "visualizer" | "browse" | "profile";

export type Density = "compact" | "default" | "spacious";

export type Surface = "solid" | "glass";

export type Corners = "rounded" | "sharp";

export type OverlayColor = string;

export const OVERLAY_COLOR_KEY = "snapify-overlay-color";

export const THEME_DEFAULT_SURFACE: Record<string, string> = {
  dark: "#17171a",
  light: "#ffffff",
  sparkles: "#0b1330",
  pastel: "#fff9ef",
};

export function parseOverlayColor(v: unknown): OverlayColor {
  if (typeof v !== "string") return "";
  const t = v.trim().toLowerCase();
  if (t === "") return "";
  const hex = t.startsWith("#") ? t.slice(1) : t;
  if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`;
  if (/^[0-9a-f]{3}$/.test(hex)) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return "";
}

export function overlayColorToRgba(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/.exec(hex);
  if (!m) return "";
  const n = m[1];
  const r = parseInt(n.slice(0, 2), 16);
  const g = parseInt(n.slice(2, 4), 16);
  const b = parseInt(n.slice(4, 6), 16);
  const a = Math.min(1, Math.max(0, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export interface PaneState {
  id: string;
  type: PaneType;
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
  visible: boolean;
  collapsed?: boolean;
  z: number;
}

export interface LayoutState {
  version: 3;
  preset: string;
  panes: PaneState[];
}

export interface LayoutUndoEntry {
  panes: PaneState[];
  preset: string;
}

export type SceneName = "game" | "focus" | "stream";

export interface SceneSlot {
  preset: string;
  panes: PaneState[];
}

export interface SceneLayout {
  version: 4;
  activeScene: SceneName;
  scenes: Record<SceneName, SceneSlot>;
}

export interface TrackInfo {
  id: string;
  name: string;
  artists: string;
  album: string;
  image: string | null;
  durationMs: number;
  uri: string;
  explicit: boolean;
}

export interface PlayerSnapshot {
  empty: boolean;
  isPlaying: boolean;
  progressMs: number;
  fetchedAt: number;
  track: TrackInfo | null;
  deviceId: string | null;
  deviceName: string | null;
  volume: number | null;
  shuffle: boolean;
  repeat: string;
}

export interface LyricWord {
  t: number;
  text: string;
}

export interface LyricCue {
  t: number;
  text: string;
  words?: LyricWord[];
}

export interface LyricsData {
  trackId: string;
  synced: boolean;
  instrumental: boolean;
  cues: LyricCue[];
  plain: string | null;
  cached: boolean;
}

export type LyricsState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; data: LyricsData }
  | { kind: "error"; message: string };

export interface QueueItem {
  name: string;
  artists: string;
  durationMs: number;
  uri: string;
}

export type QueueContextKind = "playlist" | "album" | "artist" | "show";

export interface QueueContext {
  kind: QueueContextKind;
  id: string;
  uri: string;
  name: string | null;
}

export interface DeviceInfo {
  id: string;
  name: string;
  kind: string;
  isActive: boolean;
  volume: number | null;
}

export type BrowseView = "library" | "search" | "profile";

export type BrowseEntry =
  | { kind: "playlist"; id: string; name?: string }
  | { kind: "album"; id: string; name?: string }
  | { kind: "artist"; id: string; name?: string }
  | { kind: "show"; id: string; name?: string }
  | { kind: "episode"; id: string; name?: string }
  | { kind: "audiobook"; id: string; name?: string }
  | { kind: "chapter"; id: string; name?: string }
  | { kind: "track"; id: string; name?: string };

export interface BrowseState {
  view: BrowseView;
  stack: BrowseEntry[];
  query: string;
}

export interface LibraryItem {
  id: string;
  name: string;
  subtitle: string;
  image: string | null;
  uri: string;
}

export type DetailData =
  | { kind: "playlist"; name: string; image: string | null; owner: string; tracks: QueueItem[]; tracksTotal: number; uri: string; walled: boolean }
  | { kind: "album"; name: string; image: string | null; artists: string; tracks: QueueItem[]; uri: string; explicit: boolean }
  | { kind: "artist"; name: string; image: string | null; genres: string[]; topTracks: QueueItem[]; albums: LibraryItem[]; uri: string }
  | { kind: "show"; name: string; image: string | null; publisher: string; episodes: QueueItem[]; uri: string; explicit: boolean }
  | { kind: "episode"; name: string; image: string | null; show: string; durationMs: number; uri: string; explicit: boolean; uriType: "episode" }
  | { kind: "audiobook"; name: string; image: string | null; authors: string; chapters: QueueItem[]; uri: string; explicit: boolean }
  | { kind: "chapter"; name: string; image: string | null; book: string; durationMs: number; uri: string; explicit: boolean; uriType: "chapter" }
  | { kind: "track"; name: string; image: string | null; artists: string; album: string; durationMs: number; uri: string; explicit: boolean; uriType: "track" };

export interface SearchResults {
  tracks: QueueItem[];
  artists: LibraryItem[];
  playlists: LibraryItem[];
  albums: LibraryItem[];
  shows: LibraryItem[];
  episodes: QueueItem[];
  audiobooks: LibraryItem[];
}

export interface UserProfile {
  id: string;
  name: string;
  image: string | null;
  accountId: string;
}

export type ProfileRange =
  | "today"
  | "week"
  | "fourWeeks"
  | "sixMonths"
  | "year2026"
  | "lifetime";

export type ApiTimeRange = "short_term" | "medium_term" | "long_term";

export interface RecentPlay {
  trackId: string;
  trackName: string;
  artists: string;
  playedAt: number;
  image: string | null;
  uri: string;
  durationMs: number;
}

export interface ProfileStats {
  plays: number;
  minutes: number;
  hours: number;
  uniqueTracks: number;
  uniqueArtists: number;
  uniqueAlbums: number;
}

export interface TopGenre {
  genre: string;
  count: number;
}

export interface ClockBucket {
  hour: number;
  plays: number;
  minutes: number;
}
