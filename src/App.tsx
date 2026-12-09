import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWindow } from "@tauri-apps/api/window";
import PlayerPane from "./components/PlayerPane";
import { writeDeviceChoice } from "./components/PlayerPane";
const MemoPlayerPane = memo(PlayerPane);
import LyricsPane from "./components/LyricsPane";
const MemoLyricsPane = memo(LyricsPane);
import QueuePane from "./components/QueuePane";
const MemoQueuePane = memo(QueuePane);
import VisualizerPane from "./components/VisualizerPane";
const MemoVisualizerPane = memo(VisualizerPane);
import BrowsePane from "./components/BrowsePane";
const MemoBrowsePane = memo(BrowsePane);
import ProfilePane from "./components/ProfilePane";
const MemoProfilePane = memo(ProfilePane);
import SettingsModal from "./components/SettingsModal";
import {
  CursorIcon,
  EyeIcon,
  EyeOffIcon,
  GearIcon,
  NoteIcon,
  PencilIcon,
  ThroughIcon,
  UndoIcon,
  XIcon,
} from "./components/icons";
import { api, isSessionDead, parsePlayer, toThrottleError } from "./lib/spotify";
import { HISTORY_MIN_MS, buildHistoryIndex, emptyStore, syncAppendWithIndex } from "./lib/history";
import { ActionGate, PendingQueue, flushDelayMs, shiftQueueForNext } from "./lib/pendingQueue";
import { currentOverlayEpoch, reportOverlayMode, reportOverlayRegions, setOverlayDragCover, watchRegionElementSizes } from "./lib/overlay";
import { ensurePlayer, isSdkReady, sdkPause, sdkResume, setSdkVolume } from "./lib/player-sdk";
import { initialBrowse } from "./lib/browse";
import { loadProfileRange, saveProfileRange } from "./lib/profile";
import type { TransLang } from "./lib/translate";
import {
  DEFAULT_KEYBINDS,
  acceleratorMatchesEvent,
  coerceKeybinds,
  type KeybindAction,
  type KeybindMap,
} from "./lib/keybinds";
import { updateError, type UpdateStatus } from "./lib/updater";
import { check, type DownloadEvent, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { getVersion } from "@tauri-apps/api/app";
import {
  CAPTION_SHIELD_H,
  CAPTION_SHIELD_W,
  COMPACT_W,
  PLAYER_FULL_H,
  PRESETS,
  STREAM_HIDE_DELAY_MS,
  clampLayoutToArea,
  clampPaneToArea,
  clampUiScale,
  clonePanes,
  defaultLayoutFor,
  defaultSceneLayout,
  defaultSceneLayoutFor,
  getPaneMin,
  healPanesForDockForWidth,
  isCompactPane,
  loadNotchHover,
  loadSceneLayout,
  loadStreamSettings,
  pushLayoutUndo,
  revealPaneType,
  saveNotchHover,
  saveSceneLayout,
  saveStreamSettings,
  setActiveSlot,
  snapMove,
  snapSize,
  togglePaneCollapsed,
  togglePaneVisibility,
} from "./lib/layout";
import type {
  BrowseEntry,
  BrowseState,
  Corners,
  Density,
  DeviceInfo,
  LayoutUndoEntry,
  LyricsState,
  OverlayColor,
  PaneState,
  PaneType,
  PlayerSnapshot,
  ProfileRange,
  QueueContext,
  QueueItem,
  SceneLayout,
  SceneName,
  Surface,
} from "./lib/types";
import {
  OVERLAY_COLOR_KEY,
  overlayColorToRgba,
  parseOverlayColor,
} from "./lib/types";
import type { StreamSettings } from "./lib/layout";
import "./App.css";

const EMPTY_SNAP: PlayerSnapshot = {
  empty: true,
  isPlaying: false,
  progressMs: 0,
  fetchedAt: Date.now(),
  track: null,
  deviceId: null,
  deviceName: null,
  volume: null,
  shuffle: false,
  repeat: "off",
};

const PRESET_ORDER = ["minimal", "full", "lyrics", "spotlight"];
// Boot credential backoff: the OS keyring can be locked/busy for seconds at
// autostart (--minimized), and the network may be down. get_fresh_token
// failures that are not session-dead retry across ~11 s before giving up;
// a revoked refresh (isSessionDead) still gates on the first failure.
const BOOT_FRESH_TOKEN_BACKOFF_MS = [300, 700, 1500, 3000, 6000];
const PANE_TYPES: PaneType[] = ["player", "lyrics", "queue", "visualizer", "browse", "profile"];
type Handle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
const HANDLES: Handle[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

const PANE_TITLES: Record<PaneType, string> = {
  player: "Player",
  lyrics: "Lyrics",
  queue: "Queue",
  visualizer: "Visualizer",
  browse: "Browse",
  profile: "Profile",
};

const HANDLE_LABELS: Record<Handle, string> = {
  n: "top edge",
  s: "bottom edge",
  e: "right edge",
  w: "left edge",
  ne: "top right corner",
  nw: "top left corner",
  se: "bottom right corner",
  sw: "bottom left corner",
};

/** Arrow-key nudge step for keyboard move/resize, in logical px. */
const KB_STEP = 8;

/** Transport runner options. `transport` selects the per-action
 *  single-flight slot; unslotted writes (volume/shuffle/repeat/browse)
 *  fire at once. `transferMove` marks device moves so a press that lands
 *  mid-transfer parks until the move settles (its target is stale). */
type TransportKind = "play" | "pause" | "next" | "prev" | "seek" | "other";
interface RunOpts {
  after?: () => void;
  transport?: TransportKind;
  optimistic?: () => void;
  needsRefresh?: boolean;
  queueKey?: string;
  queueLabel?: string;
  transferMove?: boolean;
}

/** Targeted fast re-fetch after transport (Track B): one fetch near 400 ms,
 *  one confirm near 1.5 s. The existing slow poll stays as fallback. */
const FAST_REFETCH_MS = 400;
const CONFIRM_REFETCH_MS = 1500;

/** Focused pane for keyboard geometry: the pane holding DOM focus, else
 *  the topmost visible pane so Alt+Arrows always has a target. */
function resolveKeyboardPane(panes: PaneState[]): PaneState | null {
  const vis = panes.filter((p) => p.visible);
  if (vis.length === 0) return null;
  const el = document.activeElement as HTMLElement | null;
  const id = el?.closest?.("section[data-pane-id]")?.getAttribute("data-pane-id");
  const hit = id ? vis.find((p) => p.id === id) : undefined;
  if (hit) return hit;
  return vis.reduce((a, b) => (b.z > a.z ? b : a));
}

/** Display name for a queue context. One lookup per context, silent on
 *  failure so a throttled name never breaks the queue itself. */
async function resolveQueueContextName(
  kind: QueueContext["kind"],
  id: string,
): Promise<string | null> {
  try {
    const raw =
      kind === "playlist"
        ? await api.playlist(id)
        : kind === "album"
          ? await api.album(id)
          : kind === "artist"
            ? await api.artist(id)
            : await api.show(id);
    const o = raw as Record<string, unknown> | null;
    return o && typeof o["name"] === "string" ? (o["name"] as string) : null;
  } catch {
    return null;
  }
}

export default function App() {
  const [loggedIn, setLoggedIn] = useState(false);
  const [awaitingAuth, setAwaitingAuth] = useState(false);
  const [snap, setSnap] = useState<PlayerSnapshot>(EMPTY_SNAP);
  const [now, setNow] = useState(Date.now());
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [queue, setQueue] = useState<{ current: QueueItem | null; upcoming: QueueItem[] }>({
    current: null,
    upcoming: [],
  });
  const [queueLoading, setQueueLoading] = useState(false);
  const [queueContext, setQueueContext] = useState<QueueContext | null>(null);
  const [lyrics, setLyrics] = useState<LyricsState>({ kind: "idle" });
  const [browse, setBrowse] = useState<BrowseState>(initialBrowse);
  // Per-action busy flags (Track B): a slow next disables only next, never
  // play/pause/previous. Play and pause share one flag as two faces of the
  // same toggle. Seek and unslotted writes never gate input.
  const [busyPrev, setBusyPrev] = useState(false);
  const [busyPlayPause, setBusyPlayPause] = useState(false);
  const [busyNext, setBusyNext] = useState(false);
  // Cloud-confirm pending mark (Track B): set on press, cleared on confirm
  // or rollback. Display only; never gates input.
  const [pendingAction, setPendingAction] = useState<"play" | "pause" | "next" | "prev" | null>(null);

  const [layout, setLayout] = useState<PaneState[]>([]);
  const [preset, setPreset] = useState("full");
  // PR8 scenes: the active scene name. The full v4 doc (one slot per
  // scene) lives in docRef so every persist writes the active slot
  // through; layout/preset state always mirror the active scene.
  const [scene, setScene] = useState<SceneName>("game");
  const docRef = useRef<SceneLayout | null>(null);
  const sceneRef = useRef<SceneName>("game");
  // Streaming-safe settings (snapify-stream key, never scene geometry).
  const [stream, setStream] = useState<StreamSettings>(() => loadStreamSettings());
  // True once a pause outlasts STREAM_HIDE_DELAY_MS; resume clears it.
  const [streamHidden, setStreamHidden] = useState(false);
  // Bounded layout-undo stack (cap LAYOUT_UNDO_DEPTH). Snapshots are pushed
  // before geometry-changing ops; Ctrl+Z while editing pops the last.
  const [undoStack, setUndoStack] = useState<LayoutUndoEntry[]>([]);
  // Preset preview: selecting a preset in Settings only repaints. The
  // pre-preview arrangement waits in previewBaseRef until Apply persists it
  // or Revert (or closing Settings) restores it.
  const [previewing, setPreviewing] = useState(false);
  const [coachDismissed, setCoachDismissed] = useState(() => {
    try {
      return localStorage.getItem("snapify-coach-dismissed") === "1";
    } catch {
      return true;
    }
  });
  const [interactive, setInteractive] = useState(() => {
    try {
      return localStorage.getItem("snapify-interact") === "1";
    } catch {
      return false;
    }
  });
  const [editing, setEditing] = useState(() => {
    try {
      return localStorage.getItem("snapify-edit") === "1";
    } catch {
      return false;
    }
  });
  // Notch autohide (snapify-notch-hover key, default on): while editing the
  // full dock hides behind a top-center notch until the cursor reaches the
  // top edge. Off keeps the dock pinned while editing.
  const [notchHover, setNotchHover] = useState(() => loadNotchHover());
  // True while the collapsed notch is expanded to the full dock. Only
  // meaningful while editing with notchHover on; forced false otherwise.
  const [notchRevealed, setNotchRevealed] = useState(false);
  const [visible, setVisible] = useState(true);
  const [toasts, setToasts] = useState<Array<{ id: number; kind: "success" | "info" | "error"; text: string }>>([]);
  const [tier, setTier] = useState<"premium" | "free">("premium");
  const [sdkDeviceId, setSdkDeviceId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsClosing, setSettingsClosing] = useState(false);
  const settingsTimer = useRef(0);
  const [guides, setGuides] = useState<{ v: number[]; h: number[] }>({ v: [], h: [] });
  const [uiScale, setUiScale] = useState(() => {
    try {
      const raw = localStorage.getItem("snapify-ui-scale");
      if (raw === null || raw.trim() === "") return 1;
      const v = Number(raw);
      return clampUiScale(v);
    } catch {
      return 1;
    }
  });
  // Live viewport (CSS px) for the JS stage tiers. Container queries size
  // panes by width, but height tiers and the uiScale-aware narrow/short
  // cutoffs need the window size at render time; the resize listener below
  // keeps this fresh so stage-short/stage-narrow never go stale.
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 1280,
    h: typeof window !== "undefined" ? window.innerHeight : 800,
  }));
  const [clickToSeek, setClickToSeek] = useState(true);
  const [wordKaraoke, setWordKaraoke] = useState(() => {
    try {
      return localStorage.getItem("snapify-karaoke") !== "0";
    } catch {
      return true;
    }
  });
  const [transLang, setTransLang] = useState<TransLang>(() => {
    try {
      const v = localStorage.getItem("snapify-translang");
      return v === "es" || v === "fr" || v === "de" || v === "pt" || v === "ja"
        ? v
        : "off";
    } catch {
      return "off";
    }
  });
  const [lyricScale, setLyricScale] = useState(() => {
    try {
      const raw = localStorage.getItem("snapify-lyric-scale");
      if (raw === null || raw.trim() === "") return 1.0;
      const v = Number(raw);
      return Number.isFinite(v) ? Math.min(1.3, Math.max(0.85, v)) : 1.0;
    } catch {
      return 1.0;
    }
  });
  const [dyslexia, setDyslexia] = useState(() => {
    try {
      return localStorage.getItem("snapify-dyslexia") === "1";
    } catch {
      return false;
    }
  });
  // Profile stats range (snapify-profile-range key, owned by lib/profile):
  // lifted to the shell so the pane stays presentational and the choice
  // persists across restarts like the other display prefs above.
  const [profileRange, setProfileRange] = useState<ProfileRange>(() => loadProfileRange());
  const profileRangeCb = useCallback((r: ProfileRange) => {
    setProfileRange(r);
    saveProfileRange(r);
  }, []);
  const [theme, setTheme] = useState<"dark" | "light" | "sparkles" | "pastel">(() => {
    try {
      const v = localStorage.getItem("snapify-theme");
      if (v === "light" || v === "sparkles" || v === "pastel") return v;
      return localStorage.getItem("nebula-theme") === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  });
  const [density, setDensity] = useState<Density>(() => {
    try {
      const v = localStorage.getItem("snapify-density");
      return v === "compact" || v === "spacious" ? v : "default";
    } catch {
      return "default";
    }
  });
  const [surface, setSurface] = useState<Surface>(() => {
    try {
      return localStorage.getItem("snapify-surface") === "glass" ? "glass" : "solid";
    } catch {
      return "solid";
    }
  });
  const [corners, setCorners] = useState<Corners>(() => {
    try {
      return localStorage.getItem("snapify-corners") === "sharp" ? "sharp" : "rounded";
    } catch {
      return "rounded";
    }
  });
  // Custom overlay background (2.5.4): "" = theme default, otherwise a
  // normalized #rrggbb. Parsed at the boundary so invalid stored values
  // coerce to "" and never reach render/persist.
  const [overlayColor, setOverlayColorState] = useState<OverlayColor>(() => {
    try {
      return parseOverlayColor(localStorage.getItem(OVERLAY_COLOR_KEY));
    } catch {
      return "";
    }
  });
  const setOverlayColor = useCallback((v: string) => {
    const next = parseOverlayColor(v);
    setOverlayColorState(next);
    try {
      if (next === "") localStorage.removeItem(OVERLAY_COLOR_KEY);
      else localStorage.setItem(OVERLAY_COLOR_KEY, next);
    } catch {
    }
  }, []);
  const [autostart, setAutostart] = useState(false);
  const [keybinds, setKeybinds] = useState<KeybindMap>({ ...DEFAULT_KEYBINDS });
  const keybindsRef = useRef<KeybindMap>({ ...DEFAULT_KEYBINDS });
  // Busy/conflicting global registrations from Rust startup, shown per-row
  // in Settings. Empty when every chord grabbed cleanly.
  const [keybindStartup, setKeybindStartup] = useState<string[]>([]);
  const [appVersion, setAppVersion] = useState("");
  const [update, setUpdate] = useState<UpdateStatus>({ kind: "idle" });
  const updateRef = useRef<Update | null>(null);
  // Synchronous re-entry guard: state updates do not propagate before the
  // next click, so rapid double-clicks would otherwise fire twice.
  const updateBusyRef = useRef(false);

  const trackIdRef = useRef<string | null>(null);
  const snapRef = useRef<PlayerSnapshot>(EMPTY_SNAP);
  const uiScaleRef = useRef(uiScale);
  // Local history mirror for the poll sync hook. `syncAppendWithIndex`
  // keeps it idempotent on uri@playedAt via an O(1) index set (no full
  // clone+scan per 5s poll); only appended rows hit append_listen_cmd.
  // The full Rust store stays normalized (tracks + compact plays) and
  // the pane pages (100/page) so no cap evicts lifetime truth.
  const historyStoreRef = useRef(emptyStore());
  const historyIndexRef = useRef<Set<string>>(new Set());
  // Track-start anchor per uri: first-seen wall time plus the quantized
  // start estimate. PlayedAt stays fixed for one play so poll jitter
  // cannot mint duplicates; heard time gates the append.
  const historyAnchorRef = useRef<{ uri: string; firstSeen: number; playedAt: number } | null>(null);

  useEffect(() => {
    snapRef.current = snap;
  }, [snap]);
  // Rollback snapshot for optimistic transport reads the live queue without
  // re-subscribing the hoisted callbacks.
  const queueRef = useRef<{ current: QueueItem | null; upcoming: QueueItem[] }>({
    current: null,
    upcoming: [],
  });
  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);
  useEffect(() => {
    keybindsRef.current = keybinds;
  }, [keybinds]);
  useEffect(() => {
    uiScaleRef.current = uiScale;
  }, [uiScale]);

  // UI scale persists like the other display prefs (density/surface): the
  // zoom wrapper repaints on state, and the uiScale effect below re-clamps
  // geometry into the shrunken effective stage.
  const handleUiScale = useCallback((v: number) => {
    const next = clampUiScale(v);
    setUiScale(next);
    try {
      localStorage.setItem("snapify-ui-scale", String(next));
    } catch {
    }
  }, []);

  useEffect(() => () => {
    if (settingsTimer.current) window.clearTimeout(settingsTimer.current);
  }, []);

  // Opening cancels a pending close so a fast close-reopen keeps the modal.
  useEffect(() => {
    if (settingsOpen) {
      if (settingsTimer.current) window.clearTimeout(settingsTimer.current);
      setSettingsClosing(false);
    }
  }, [settingsOpen]);

  const dragRef = useRef<{
    id: string;
    kind: "move" | Handle;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origW: number;
    origH: number;
  } | null>(null);
  const guidesTimer = useRef(0);
  // Keyboard-burst coalescing: the first Alt+Arrow snapshots for undo,
  // repeats within a second share that step so a held key stays one Ctrl+Z.
  const kbBurstRef = useRef(false);
  const kbBurstTimer = useRef(0);
  // Pre-mute level for the mute toggle; unmute restores it.
  const mutePrevRef = useRef<number | null>(null);
  // Resize-handle keyboard engagement: one undo snapshot per focus visit,
  // like one snapshot per pointer grab.
  const handleUndoElRef = useRef<unknown>(null);

  const persist = useCallback((panes: PaneState[], name: string) => {
    // Scene-aware persist: the active slot follows layout/preset state,
    // the other two scenes ride along untouched in the v4 doc.
    const base = docRef.current ?? defaultSceneLayout();
    const next = setActiveSlot({ ...base, activeScene: sceneRef.current }, panes, name);
    docRef.current = next;
    saveSceneLayout(next);
  }, []);

  // Synchronous mirrors so geometry callbacks and the global key listener
  // read the live arrangement without re-subscribing. Refs update in the
  // same effects block as their state below.
  const layoutRef = useRef<PaneState[]>([]);
  const presetRef = useRef("full");
  const undoRef = useRef<LayoutUndoEntry[]>([]);
  const previewBaseRef = useRef<{ panes: PaneState[]; preset: string } | null>(null);
  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);
  useEffect(() => {
    presetRef.current = preset;
  }, [preset]);
  useEffect(() => {
    undoRef.current = undoStack;
  }, [undoStack]);

  /** Snapshot the current arrangement onto the bounded undo stack. Call
   *  before a geometry-changing op, never after. */
  const pushUndoSnapshot = useCallback(() => {
    const snap: LayoutUndoEntry = {
      panes: clonePanes(layoutRef.current),
      preset: presetRef.current,
    };
    setUndoStack((prev) => pushLayoutUndo(prev, snap));
  }, []);

  /** Restore the last undo entry and persist it. No-op on an empty stack. */
  const undoLayout = useCallback(() => {
    const stack = undoRef.current;
    if (stack.length === 0) return;
    const last = stack[stack.length - 1];
    const rest = stack.slice(0, -1);
    undoRef.current = rest;
    setUndoStack(rest);
    const panes = clampLayoutToArea(
      { version: 3, preset: last.preset, panes: clonePanes(last.panes) },
      window.innerWidth,
      window.innerHeight,
      uiScaleRef.current,
    ).panes;
    setLayout(panes);
    setPreset(last.preset);
    persist(panes, last.preset);
    previewBaseRef.current = null;
    setPreviewing(false);
  }, [persist]);
  const undoLayoutRef = useRef(() => {});
  useEffect(() => {
    undoLayoutRef.current = undoLayout;
  }, [undoLayout]);

  /** Show snap guides briefly for keyboard geometry ops (no pointer-up). */
  const flashGuides = useCallback((v: number[], h: number[]) => {
    setGuides({ v, h });
    if (guidesTimer.current) window.clearTimeout(guidesTimer.current);
    guidesTimer.current = window.setTimeout(() => setGuides({ v: [], h: [] }), 600);
  }, []);

  /** Snapshot once per keyboard burst; repeats within a second coalesce. */
  const pushUndoBurst = useCallback(() => {
    if (!kbBurstRef.current) {
      kbBurstRef.current = true;
      pushUndoSnapshot();
    }
    if (kbBurstTimer.current) window.clearTimeout(kbBurstTimer.current);
    kbBurstTimer.current = window.setTimeout(() => {
      kbBurstRef.current = false;
    }, 1000);
  }, [pushUndoSnapshot]);

  /** Keyboard move/resize of the focused pane. Same snap, clamp, persist,
   *  and undo path as a pointer drag, anchored top-left for resize. */
  const keyboardGeometry = useCallback(
    (kind: "move" | "resize", key: string) => {
      const panes = layoutRef.current.map((x) => ({ ...x }));
      const m = resolveKeyboardPane(panes);
      if (!m) return;
      const k = uiScaleRef.current || 1;
      const areaW = window.innerWidth / k;
      const areaH = window.innerHeight / k;
      const min = getPaneMin(m.type);
      pushUndoBurst();
      if (kind === "move") {
        const dx = key === "ArrowLeft" ? -KB_STEP : key === "ArrowRight" ? KB_STEP : 0;
        const dy = key === "ArrowUp" ? -KB_STEP : key === "ArrowDown" ? KB_STEP : 0;
        const c = clampPaneToArea(
          {
            ...m,
            x: Math.round(m.x + dx),
            y: Math.round(m.y + dy),
          },
          areaW,
          areaH,
        );
        m.x = c.x;
        m.y = c.y;
        m.w = c.w;
        m.h = c.h;
        const s = snapMove(m, panes, areaW, areaH);
        m.x = s.x;
        m.y = s.y;
        // Snap only catches within its threshold; pin fully inside like a drag.
        m.x = Math.min(m.x, Math.max(0, Math.round(areaW - m.w)));
        m.y = Math.min(m.y, Math.max(0, Math.round(areaH - m.h)));
        const pinned = clampPaneToArea(m, areaW, areaH);
        m.x = pinned.x;
        m.y = pinned.y;
        m.w = pinned.w;
        m.h = pinned.h;
        flashGuides(s.v, s.h);
      } else {
        if (key === "ArrowRight") m.w += KB_STEP;
        else if (key === "ArrowLeft") m.w -= KB_STEP;
        else if (key === "ArrowDown") m.h += KB_STEP;
        else if (key === "ArrowUp") m.h -= KB_STEP;
        const c = clampPaneToArea(
          { ...m, w: Math.max(min.w, Math.round(m.w)), h: Math.max(min.h, Math.round(m.h)) },
          areaW,
          areaH,
        );
        m.x = c.x;
        m.y = c.y;
        m.w = c.w;
        m.h = c.h;
        const s = snapSize(
          m,
          panes,
          areaW,
          areaH,
          { east: true, south: true, west: false, north: false },
        );
        m.x = Math.round(s.x);
        m.y = Math.round(s.y);
        m.w = Math.round(s.w);
        m.h = Math.round(s.h);
        const pinned = clampPaneToArea(m, areaW, areaH);
        m.x = pinned.x;
        m.y = pinned.y;
        m.w = pinned.w;
        m.h = pinned.h;
        flashGuides(s.gv, s.gh);
      }
      setLayout(panes);
      persist(panes, presetRef.current);
    },
    [flashGuides, persist, pushUndoBurst],
  );
  const keyboardGeometryRef = useRef<(kind: "move" | "resize", key: string) => void>(() => {});
  useEffect(() => {
    keyboardGeometryRef.current = keyboardGeometry;
  }, [keyboardGeometry]);

  const dismissCoach = useCallback(() => {
    setCoachDismissed(true);
    try {
      localStorage.setItem("snapify-coach-dismissed", "1");
    } catch {
    }
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const pushToast = useCallback((kind: "success" | "info" | "error", text: string) => {
    const id = Date.now() + Math.random();
    // Render shows only the newest note, so replacing keeps an older timer from clearing the fresh one.
    setToasts([{ id, kind, text }]);
    window.setTimeout(() => {
      setToasts((t) => t.filter((x) => x.id !== id));
    }, 6500);
  }, []);

  const closeSettings = useCallback(() => {
    // Closing without Apply abandons the preview: the preview never
    // persisted, so restoring the base snapshot is a pure state switch.
    const base = previewBaseRef.current;
    previewBaseRef.current = null;
    if (base) {
      setLayout(
        clampLayoutToArea(
          { version: 3, preset: base.preset, panes: clonePanes(base.panes) },
          window.innerWidth,
          window.innerHeight,
          uiScaleRef.current,
        ).panes,
      );
      setPreset(base.preset);
      setPreviewing(false);
    }
    if (settingsTimer.current) window.clearTimeout(settingsTimer.current);
    setSettingsOpen(false);
    setSettingsClosing(false);
  }, []);

  // Visibility truth lives in Rust: dock, settings, tray, and the global
  // hotkey all funnel through `toggle_visibility`, which flips the window
  // and emits `overlay-visibility-changed` (handled above). The frontend
  // never calls win.hide()/show() directly, so the paths cannot drift.
  const toggleVisibility = useCallback(() => {
    void invoke("toggle_visibility").catch(() => {
      // Web / mocked runs have no Rust side: stay on the current state and
      // let the visibility event (or a retry) settle the truth.
    });
  }, []);

  const flashErr = useCallback(
    (m: string) => {
      // The toast is the single note, so no mirror state can drift or render twice.
      pushToast("error", m);
    },
    [pushToast],
  );

  // Throttled UX: stale content stays on screen; the live region hears one
  // degrade note and one recovery note per episode, never per retry.
  // All throttle routing goes through the typed helper in lib/spotify
  // (parsed Retry-After + quota vs rate kind); no local string matching.
  const degradedRef = useRef(false);
  // Render mirror of the throttle episode so panes can pin degraded UI
  // (queue keep-10 fallback, capped notice) until recovery.
  const [degradedUi, setDegradedUi] = useState(false);
  const isThrottledMsg = (m: unknown) => toThrottleError(m) !== null;
  const noteDegraded = useCallback(
    (m: string) => {
      if (degradedRef.current) return;
      degradedRef.current = true;
      setDegradedUi(true);
      const quota = toThrottleError(m)?.kind === "quota";
      pushToast(
        "info",
        quota
          ? "Spotify quota hit — cooling down. Showing last updated content."
          : "Spotify throttled — showing last updated content.",
      );
    },
    [pushToast],
  );
  const noteRecovered = useCallback(() => {
    if (!degradedRef.current) return;
    degradedRef.current = false;
    setDegradedUi(false);
    pushToast("info", "Spotify recovered — content is fresh.");
  }, [pushToast]);
  const flashErrThrottledAware = useCallback(
    (m: string) => {
      if (isThrottledMsg(m)) noteDegraded(m);
      else flashErr(m);
    },
    [flashErr, noteDegraded],
  );
  // The login gate shares the main window: while logged out the window
  // drops always-on-top so it never pins itself over the game, and a
  // window hidden before auth comes back once the session lands. Called
  // only from auth resolutions (boot, auth-changed), never from mode
  // toggles, so edit/interact flips cannot re-show a hidden window.
  const syncLoginWindow = useCallback((loggedInNow: boolean) => {
    void invoke("set_login_window", { loggedOut: !loggedInNow }).catch(() => {});
    if (loggedInNow) {
      void invoke("show_window").catch(() => {});
    }
  }, []);

  const refreshAuth = useCallback(async () => {
    try {
      const s = await api.authStatus();
      setLoggedIn(s.logged_in);
      setAwaitingAuth(s.awaiting_callback);
      return s.logged_in;
    } catch {
      return false;
    }
  }, []);

  const fetchPlayer = useCallback(async (expectedSeq?: number) => {
    // Track B: confirm fetches pass the transport id taken at press time.
    // A stale confirm (a newer press already landed) applies nothing, so a
    // slow cloud response never overwrites newer optimistic state.
    const seq = expectedSeq ?? snapSeq.current;
    try {
      const raw = await invoke<unknown>("get_player");
      if (seq !== snapSeq.current) return true;
      const parsed = parsePlayer(raw);
      setSnap(parsed);
      noteRecovered();
      // History sync hook (Batch 2): one poll-observed listen per play.
      // The anchor fixes playedAt at first sight (quantized to the
      // second) so per-poll fetchedAt/progress jitter cannot mint a new
      // row every 5 s. Heard time (max of reported progress and wall
      // elapsed since first sight) must reach ~30 s before anything is
      // appended; msPlayed reports heard time, never the full duration
      // up front. Best-effort only.
      try {
        const t = parsed.track;
        if (!t || t.uri === "" || t.id === "") {
          historyAnchorRef.current = null;
        } else {
          const nowMs = Date.now();
          const fetchedAt = typeof parsed.fetchedAt === "number" ? parsed.fetchedAt : nowMs;
          const progress = typeof parsed.progressMs === "number" ? parsed.progressMs : 0;
          const anchor = historyAnchorRef.current;
          let cur = anchor;
          if (!cur || cur.uri !== t.uri) {
            const startEst = fetchedAt - Math.max(0, progress);
            const playedAt = Math.floor(startEst / 1000) * 1000;
            cur = { uri: t.uri, firstSeen: nowMs, playedAt };
            historyAnchorRef.current = cur;
          }
          const heard = Math.max(Math.max(0, progress), nowMs - cur.firstSeen);
          if (heard >= HISTORY_MIN_MS) {
            const listen = {
              trackId: t.id,
              trackName: t.name,
              artists: t.artists,
              playedAt: cur.playedAt,
              image: t.image,
              uri: t.uri,
              durationMs: t.durationMs,
              msPlayed: Math.round(heard),
              skipped: false,
              source: "api" as const,
            };
            // O(1)-ish poll: probe the index set, prepend without a full
            // scan+sort; the set is seeded lazily on first append.
            if (historyIndexRef.current.size === 0 && historyStoreRef.current.plays.length > 0) {
              historyIndexRef.current = buildHistoryIndex(historyStoreRef.current.plays);
            }
            const res = syncAppendWithIndex(historyStoreRef.current, listen, historyIndexRef.current, nowMs);
            historyStoreRef.current = res.store;
            if (res.event.reason === "appended" && res.event.play) {
              void invoke("append_listen_cmd", { play: res.event.play }).catch(() => {});
            }
          }
        }
      } catch {
        // History never breaks the player poll.
      }
      return true;
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (isSessionDead(m)) {
        setLoggedIn(false);
      } else if (isThrottledMsg(m)) {
        noteDegraded(m);
      }
      return false;
    }
  }, [noteDegraded, noteRecovered]);

  const fetchQueue = useCallback(async () => {
    setQueueLoading(true);
    const seq = ++queueContextSeq.current;
    try {
      const q = await api.queue();
      // Degraded fallback: while throttled, pin to the first 10 instead of
      // swapping in a long list the endpoint may have truncated mid-page.
      const upcoming = degradedRef.current ? q.upcoming.slice(0, 10) : q.upcoming;
      setQueue({ current: q.current, upcoming });
      const c = q.context;
      if (!c) {
        queueContextCache.current = null;
        if (seq === queueContextSeq.current) setQueueContext(null);
        return;
      }
      const hit = queueContextCache.current;
      if (hit && hit.uri === c.uri) {
        if (seq === queueContextSeq.current) setQueueContext({ ...c, name: hit.name });
        return;
      }
      if (seq === queueContextSeq.current) setQueueContext({ ...c, name: null });
      const name = await resolveQueueContextName(c.kind, c.id);
      if (seq !== queueContextSeq.current) return;
      if (name) {
        queueContextCache.current = { uri: c.uri, name };
        setQueueContext({ ...c, name });
      } else {
        setQueueContext({ ...c, name: null });
      }
    } catch (e) {
      // A throttled queue read degrades instead of dropping: one note per
      // episode, and the visible list pins to the first 10.
      const m = e instanceof Error ? e.message : String(e);
      if (toThrottleError(m)) {
        noteDegraded(m);
        setQueue((prev) => ({ current: prev.current, upcoming: prev.upcoming.slice(0, 10) }));
      }
      // Otherwise leave the previous queue in place.
    } finally {
      setQueueLoading(false);
    }
  }, [noteDegraded]);

  const fetchDevices = useCallback(async () => {
    try {
      setDevices(await api.devices());
    } catch {
      // Leave previous list in place.
    }
  }, []);

  const restoreSession = useCallback(async () => {
    const ok = await refreshAuth();
    syncLoginWindow(ok);
    if (!ok) {
      setSnap(EMPTY_SNAP);
      setLyrics({ kind: "idle" });
      return;
    }
    for (let attempt = 0; attempt <= BOOT_FRESH_TOKEN_BACKOFF_MS.length; attempt++) {
      try {
        await api.freshToken();
        break;
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        if (isSessionDead(m)) {
          setLoggedIn(false);
          syncLoginWindow(false);
          setSnap(EMPTY_SNAP);
          setLyrics({ kind: "idle" });
          // The backend clears dead credentials (keyring + fallback file);
          // consult the status for the log so a revoked-vs-missing split is
          // visible without ever exposing token material.
          try {
            const cs = await api.credentialStatus();
            console.info(`snapify: boot session dead; credential stored=${cs?.stored ?? false} location=${cs?.location ?? "unknown"}`);
          } catch {
          }
          return;
        }
        if (attempt >= BOOT_FRESH_TOKEN_BACKOFF_MS.length) {
          flashErrThrottledAware(m);
          break;
        }
        await new Promise((r) => setTimeout(r, BOOT_FRESH_TOKEN_BACKOFF_MS[attempt]));
      }
    }
    try {
      const cs = await api.credentialStatus();
      console.info(`snapify: boot credential stored=${cs?.stored ?? false} location=${cs?.location ?? "unknown"}`);
      if (!cs || !cs.stored) {
        pushToast("error", "Session could not be saved — login will not survive a restart.");
      } else if (cs.location === "fallback") {
        pushToast("info", "Keychain unavailable — session saved locally.");
      }
    } catch {
    }
    void fetchPlayer().then((alive) => {
      if (!alive) return;
      void fetchDevices();
      void fetchQueue();
    });
  }, [refreshAuth, syncLoginWindow, fetchPlayer, fetchDevices, fetchQueue, flashErrThrottledAware, pushToast]);

  const fetchLyrics = useCallback(
    async (trackId: string) => {
      const t = snap.track;
      if (!t || t.id !== trackId) return;
      setLyrics({ kind: "loading" });
      try {
        const firstArtist = t.artists.split(",")[0]?.trim() || t.artists;
        const r = await api.lyrics({
          track_id: t.id,
          track_name: t.name,
          artist_name: firstArtist,
          album_name: t.album,
          duration_ms: t.durationMs,
        });
        setLyrics({
          kind: "ready",
          data: {
            trackId: r.trackId,
            synced: r.synced,
            instrumental: r.instrumental,
            cues: r.cues,
            plain: r.plain,
            cached: r.cached,
          },
        });
      } catch (e) {
        setLyrics({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      }
    },
    [snap.track],
  );
  useEffect(() => {
    const w = window.innerWidth || 1280;
    const hgt = window.innerHeight || 800;
    // v4 scene doc, with v3/legacy fallback migrated in place. A stored
    // v3 arrangement loads (seeded into every scene by the migration);
    // a missing/corrupt entry seeds the first-run doc (game opens the
    // historic lyrics + player stage, focus/stream start factory-fresh).
    const doc = loadSceneLayout() ?? defaultSceneLayoutFor(w, hgt);
    docRef.current = doc;
    sceneRef.current = doc.activeScene;
    setScene(doc.activeScene);
    const slot = doc.scenes[doc.activeScene];
    const clamped = clampLayoutToArea(
      { version: 3, preset: slot.preset, panes: slot.panes },
      w,
      hgt,
      uiScaleRef.current,
    );
    // Live-width dock clearance (resolution matrix): the load-time 1920-ref
    // heal leaves probes under the live centered dock on any other width
    // (1500,24 is legal at 1920 but under the dock at 2560/3440/3840, and a
    // clamped 1006,24 is under it at 1366). Clamp-then-heal with the live
    // width moves those to y96; the trailing clamp keeps deoverlap inside.
    const healed = healPanesForDockForWidth(clamped.panes, w, uiScaleRef.current);
    const final = clampLayoutToArea(
      { version: 3, preset: slot.preset, panes: healed },
      w,
      hgt,
      uiScaleRef.current,
    );
    setLayout(final.panes);
    setPreset(slot.preset);
    // Always re-save: clamps stick, and v3-sourced docs upgrade to v4.
    persist(final.panes, slot.preset);
    invoke<boolean>("autostart_state").then(setAutostart).catch(() => {});
    invoke<unknown>("get_keybinds")
      .then((raw) => {
        const next = coerceKeybinds(raw);
        keybindsRef.current = next;
        setKeybinds(next);
      })
      .catch(() => {});
    // Busy/conflicting globals from Rust startup (mock returns null: ignore).
    invoke<unknown>("keybind_startup_errors")
      .then((v) => {
        if (Array.isArray(v)) setKeybindStartup(v.map(String));
      })
      .catch(() => {});
    getVersion().then(setAppVersion).catch(() => {});
    void restoreSession();
    const off1 = listen("auth-changed", () => {
      void restoreSession();
    });
    const off2 = listen("auth-error", (e) => flashErr(String(e.payload)));
    return () => {
      void off1.then((f) => f());
      void off2.then((f) => f());
    };
  }, [restoreSession, flashErr, persist]);

  // Player poll while logged in: 5 s playing, 20 s paused, 30 s with no
  // device. Skipped while hidden; visibilitychange refetches on return.
  // Progress interpolates locally between polls from snap.progressMs.
  const snapSeq = useRef(0);
  // Per-action single-flight gates (Track B): play+pause share "playPause",
  // next/prev/seek each fly alone. Same-slot repeats park as trailing
  // (latest wins); different slots run concurrently.
  const gateRef = useRef<ActionGate | null>(null);
  if (!gateRef.current) gateRef.current = new ActionGate();
  // Live handle for trailing/parked retries: trailing thunks fire through
  // the newest `run` without a callback cycle.
  const runRef = useRef<(fn: () => Promise<unknown>, opts?: RunOpts) => Promise<void>>(() =>
    Promise.resolve(),
  );
  // Rollback snapshot for the latest optimistic press (Track B).
  const rollbackRef = useRef<{
    seq: number;
    snap: PlayerSnapshot;
    queue: { current: QueueItem | null; upcoming: QueueItem[] };
  } | null>(null);
  // Device moves serialize against transport (Track B): a press landing
  // mid-transfer parks until the move settles, with one toast per episode.
  const transferInflightRef = useRef(false);
  const postTransferRef = useRef<(() => void) | null>(null);
  const postTransferToastedRef = useRef(false);
  // Confirm-fetch timers for the fast re-fetch pair (Track B). Cleared on
  // the next transport and on unmount; stale timers no-op via snapSeq.
  const confirmTimers = useRef<number[]>([]);
  // PR3 pending write queue: throttled writes park here, coalesced by key,
  // and flush once on cooldown end. Count drives the queued chip.
  const pendingQueueRef = useRef<PendingQueue | null>(null);
  if (!pendingQueueRef.current) pendingQueueRef.current = new PendingQueue();
  const [pendingCount, setPendingCount] = useState(0);
  const pendingFlushTimer = useRef(0);
  const queueVisibleRef = useRef(false);
  const queueContextSeq = useRef(0);
  const queueContextCache = useRef<{ uri: string; name: string } | null>(null);
  useEffect(() => {
    if (!loggedIn) return;
    const playing = snap.isPlaying && !snap.empty;
    const hasDevice = !!snap.deviceId;
    const delay = !hasDevice && snap.empty ? 30000 : playing ? 5000 : 20000;
    const t = window.setInterval(() => {
      if (!document.hidden) void fetchPlayer();
    }, delay);
    const onVis = () => {
      if (!document.hidden) void fetchPlayer();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [loggedIn, snap.isPlaying, snap.empty, snap.deviceId, fetchPlayer]);
  useEffect(() => {
    if (!loggedIn || !snap.isPlaying) return;
    const t = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 500);
    return () => window.clearInterval(t);
  }, [loggedIn, snap.isPlaying]);

  // Streaming-safe auto-hide (PR8): when enabled and playback is paused,
  // the stage hides (or dims per setting) STREAM_HIDE_DELAY_MS after the
  // pause so a stream's window capture stops showing a stale frame.
  // Resume restores instantly. CSS-only via data-stream on .app; the Rust
  // visibility truth (toggle_visibility) is never touched.
  useEffect(() => {
    if (!stream.hideOnPause || !loggedIn || snap.isPlaying) {
      setStreamHidden(false);
      return;
    }
    const t = window.setTimeout(() => setStreamHidden(true), STREAM_HIDE_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [stream.hideOnPause, loggedIn, snap.isPlaying, snap.track?.id]);

  useEffect(() => {
    queueVisibleRef.current = layout.some((p) => p.type === "queue" && p.visible);
  }, [layout]);

  // Track change drives lyrics always, queue only when the queue pane is
  // live. Lyrics fetch is non-Spotify and stays as-is.
  useEffect(() => {
    const id = snap.track?.id ?? null;
    if (id !== trackIdRef.current) {
      trackIdRef.current = id;
      if (id) {
        void fetchLyrics(id);
        if (queueVisibleRef.current) void fetchQueue();
      } else {
        setLyrics({ kind: "idle" });
      }
    }
  }, [snap.track, fetchLyrics, fetchQueue]);

  // Passive display mode stays visible on top but passes every mouse event
  // to the game or window below. Interactive mode takes input only on real
  // UI (panes, dock, dialog, toasts): the Rust poller keeps every other
  // pixel click-through by comparing the global cursor against reported
  // rects, so the game keeps focus and keeps moving on empty space.
  // Visibility (true hide/show) is a separate global action that hides the
  // window entirely.
  // Hit regions follow the visible UI so empty stage pixels stay
  // click-through even while interactive. Dirty-rect diffing lives in
  // overlay.ts (unchanged rects skip the invoke); this scheduler adds the
  // rate bound: at most one report per 120 ms no matter how fast layout,
  // toasts, or observers churn, so a drag can never exceed ~8/s. The Rust
  // applied-signature dedupe is only a backstop. The ResizeObserver catches
  // element-size changes (toast growth, uiScale zoom reflow) that never
  // touch layout state; window resize is covered the same way. Mode flips
  // bypass this debounce via reportOverlayMode's synchronous flush.
  const regionTimer = useRef(0);
  const scheduleRegionReport = useCallback(() => {
    if (regionTimer.current) window.clearTimeout(regionTimer.current);
    regionTimer.current = window.setTimeout(() => {
      regionTimer.current = 0;
      void reportOverlayRegions();
    }, 120);
  }, []);

  useEffect(() => {
    const passive = loggedIn && !interactive && !editing && !settingsOpen;
    // Sequenced flush: reportOverlayMode bumps the epoch and sends mode
    // first, then regions immediately (no 120 ms gap). Drop any pending
    // debounced churn report — it was scheduled against pre-flip rects and
    // the synchronous flush supersedes it; later churn re-schedules fresh.
    // Reading the epoch keeps the sequencing dependency explicit.
    void currentOverlayEpoch();
    if (regionTimer.current) {
      window.clearTimeout(regionTimer.current);
      regionTimer.current = 0;
    }
    void reportOverlayMode(!passive);
    if (passive) {
      void getCurrentWindow().setIgnoreCursorEvents(true).catch(() => {});
    }
    try {
      localStorage.setItem("snapify-interact", interactive ? "1" : "0");
      localStorage.setItem("snapify-edit", editing ? "1" : "0");
    } catch {
    }
  }, [loggedIn, interactive, settingsOpen, editing]);

  useEffect(() => {
    scheduleRegionReport();
  }, [layout, preset, interactive, editing, settingsOpen, toasts, loggedIn, uiScale, visible, notchHover, notchRevealed, scheduleRegionReport]);

  // Runtime twin of the boot clamp. An OS shrink after boot (game
  // resolution switch, un-maximize/restore, monitor hop — the windowed-game
  // case) otherwise strands panes off-screen where no drag can reach them,
  // so the overlay behaves as if the screen were smaller than it is.
  // Debounced to the resize settle so a live resize pays a single undo
  // step; interior panes are untouched because the clamp is identity inside.
  const resizeClampTimer = useRef(0);
  const queueResizeClamp = useCallback(() => {
    if (resizeClampTimer.current) window.clearTimeout(resizeClampTimer.current);
    resizeClampTimer.current = window.setTimeout(() => {
      resizeClampTimer.current = 0;
      // A live drag owns geometry mid-gesture and already pins to the live
      // area; never fight it.
      if (dragRef.current) return;
      // Previewing never persists: a resize mid-preview must not commit the
      // preview arrangement (the preset tests pin this).
      if (previewBaseRef.current) return;
      const k = uiScaleRef.current || 1;
      const cur = layoutRef.current;
      const next = clampLayoutToArea(
        { version: 3, preset: presetRef.current, panes: cur },
        window.innerWidth,
        window.innerHeight,
        k,
      ).panes;
      if (JSON.stringify(next) === JSON.stringify(cur)) return;
      pushUndoSnapshot();
      setLayout(next);
      persist(next, presetRef.current);
    }, 250);
  }, [persist, pushUndoSnapshot]);

  // uiScale twin of the resize clamp. Raising uiScale shrinks the effective
  // stage (CSS px / k) while layout state stays in logical px, so a pane
  // legal at k=1 strands off-screen at k=1.25 with no resize to trigger the
  // clamp above. Same debounced path (one undo step, identity inside); the
  // region flush rides ahead of it so the zoom reflow never waits out the
  // 250 ms settle plus the 120 ms report debounce. Mount is skipped: the
  // boot clamp already ran with the persisted k.
  const uiScaleClampFirst = useRef(true);
  useEffect(() => {
    if (uiScaleClampFirst.current) {
      uiScaleClampFirst.current = false;
      return;
    }
    if (regionTimer.current) {
      window.clearTimeout(regionTimer.current);
      regionTimer.current = 0;
    }
    void reportOverlayRegions();
    queueResizeClamp();
  }, [uiScale, queueResizeClamp]);

  useEffect(() => {
    const onResize = () => {
      scheduleRegionReport();
      setViewport({ w: window.innerWidth, h: window.innerHeight });
      queueResizeClamp();
    };
    window.addEventListener("resize", onResize);
    const stopWatching = watchRegionElementSizes(scheduleRegionReport);
    return () => {
      window.removeEventListener("resize", onResize);
      stopWatching();
      if (regionTimer.current) window.clearTimeout(regionTimer.current);
      if (resizeClampTimer.current) window.clearTimeout(resizeClampTimer.current);
    };
  }, [scheduleRegionReport, queueResizeClamp]);

  // In-app shortcuts. Global chords (play/pause, next, mute, like, seek,
  // interact, edit, visibility) arrive as Tauri events even while focused, so
  // they are handled only there to avoid double-firing. This listener keeps
  // Esc, Alt+Arrow keyboard move/resize, plus the focused-only chords,
  // matched against the stored keybinds so remaps keep working. Subscribed
  // once; state flows through refs so layout changes and drags never
  // re-subscribe.
  const settingsOpenRef = useRef(settingsOpen);
  const editingRef = useRef(editing);
  const interactiveRef = useRef(interactive);
  const cyclePresetRef = useRef<() => void>(() => {});
  useEffect(() => {
    settingsOpenRef.current = settingsOpen;
  }, [settingsOpen]);
  useEffect(() => {
    editingRef.current = editing;
  }, [editing]);
  useEffect(() => {
    interactiveRef.current = interactive;
  }, [interactive]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Bare Esc exits edit first, then settings: one exit rule.
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (settingsOpenRef.current) closeSettings();
        else if (editingRef.current) setEditing(false);
        else if (interactiveRef.current) setInteractive(false);
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      // Keyboard move/resize: Alt+Arrows nudges the focused pane (snap,
      // guides, persist, undo — same path as a drag); Alt+Shift+Arrows
      // resizes it. Needs an unlocked overlay (edit or interact); a
      // pass-through window never has focus, so game keys are untouched.
      if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        (e.key === "ArrowLeft" ||
          e.key === "ArrowRight" ||
          e.key === "ArrowUp" ||
          e.key === "ArrowDown")
      ) {
        if (settingsOpenRef.current) return;
        if (!editingRef.current && !interactiveRef.current) return;
        e.preventDefault();
        keyboardGeometryRef.current(e.shiftKey ? "resize" : "move", e.key);
        return;
      }
      // Layout undo: Ctrl+Z (or Cmd+Z) while editing restores the last
      // geometry snapshot. Guarded to edit mode so game-time chords pass.
      if (
        editingRef.current &&
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === "z" || e.key === "Z")
      ) {
        e.preventDefault();
        undoLayoutRef.current();
        return;
      }
      const kb = keybindsRef.current;
      if (acceleratorMatchesEvent(kb.cyclePreset, e)) {
        e.preventDefault();
        cyclePresetRef.current();
        return;
      }
      if (acceleratorMatchesEvent(kb.legacyInteract, e)) {
        e.preventDefault();
        setInteractive((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest?.("input, textarea, select, [contenteditable]")) return;
      if (t?.isContentEditable) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  // Serialized transport: one in-flight slot. A second next/prev while one
  // is pending is ignored; a seek queues the latest position only. A
  // trailing fetchPlayer (plus the fast/confirm re-fetch pair) confirms.
  // PR3: throttled writes park in the pending queue (coalesced by key) and
  // flush once on cooldown end. The flush runner lives after `run` and is
  // reached indirectly through this ref to avoid a callback cycle.
  const flushPendingRef = useRef<() => void>(() => {});
  const schedulePendingFlush = useCallback((retryAfterSec: number | null) => {
    if (pendingFlushTimer.current) window.clearTimeout(pendingFlushTimer.current);
    pendingFlushTimer.current = window.setTimeout(() => {
      pendingFlushTimer.current = 0;
      flushPendingRef.current();
    }, flushDelayMs(retryAfterSec));
  }, []);
  useEffect(
    () => () => {
      if (pendingFlushTimer.current) window.clearTimeout(pendingFlushTimer.current);
    },
    [],
  );
  // Shared throttle routing for every write path (Track B): throttled
  // writes park in the pending queue (coalesced by key) and flush once on
  // cooldown end; anything else toasts at once. Retries fire through the
  // live `run` so they re-enter gating, optimistic state, and rollback.
  // Returns true when the write parked (caller keeps optimistic state).
  const parkOrFlash = useCallback(
    (e: unknown, fn: () => Promise<unknown>, opts?: RunOpts) => {
      const msg = e instanceof Error ? e.message : String(e);
      const throttle = toThrottleError(msg);
      if (!throttle) {
        flashErrThrottledAware(msg);
        return false;
      }
      const q = pendingQueueRef.current;
      if (!q) {
        flashErrThrottledAware(msg);
        return false;
      }
      const kind = opts?.transport ?? "other";
      const key = opts?.queueKey ?? kind;
      q.enqueue(key, () => runRef.current(fn, opts), opts?.queueLabel ?? key);
      setPendingCount(q.size());
      noteDegraded(msg);
      schedulePendingFlush(throttle.retryAfterSec);
      return true;
    },
    [flashErrThrottledAware, noteDegraded, schedulePendingFlush],
  );
  // One confirm attempt: skipped when superseded or hidden, clears the
  // pending mark on success. The final attempt clears it regardless so a
  // failed confirm never leaves a stuck mark; the next poll corrects state.
  const confirmFetch = useCallback(
    async (mySeq: number, isFinal: boolean) => {
      if (mySeq !== snapSeq.current) return;
      if (!document.hidden) {
        const ok = await fetchPlayer(mySeq);
        if (mySeq !== snapSeq.current) return;
        if (ok || isFinal) setPendingAction(null);
      } else if (isFinal) {
        // Hidden windows rely on the visible poll (visibilitychange
        // re-polls on return); drop the mark instead of going stale.
        if (mySeq === snapSeq.current) setPendingAction(null);
      }
    },
    [fetchPlayer],
  );
  // Targeted fast re-fetch after transport (Track B): one fetch near
  // 400 ms, one confirm near 1.5 s. Replaces the previous press — only the
  // latest pair matters — and the slow poll stays as fallback.
  const scheduleConfirm = useCallback(
    (mySeq: number) => {
      for (const t of confirmTimers.current) window.clearTimeout(t);
      confirmTimers.current = [
        window.setTimeout(() => {
          void confirmFetch(mySeq, false);
        }, FAST_REFETCH_MS),
        window.setTimeout(() => {
          void confirmFetch(mySeq, true);
        }, CONFIRM_REFETCH_MS),
      ];
    },
    [confirmFetch],
  );
  useEffect(
    () => () => {
      for (const t of confirmTimers.current) window.clearTimeout(t);
    },
    [],
  );
  const run = useCallback(
    async (fn: () => Promise<unknown>, opts?: RunOpts) => {
      const kind = opts?.transport ?? "other";
      const slot =
        kind === "play" || kind === "pause"
          ? "playPause"
          : kind === "next" || kind === "prev" || kind === "seek"
            ? kind
            : null;
      // Unslotted writes (volume/shuffle/repeat/browse/transfer bodies):
      // fire at once, never gated, throttle-aware like before. A transfer
      // move raises the flag so concurrent presses park (stale target)
      // instead of racing the device move.
      if (!slot) {
        if (opts?.transferMove) transferInflightRef.current = true;
        try {
          await fn();
          opts?.after?.();
          if (opts?.needsRefresh) await fetchPlayer();
        } catch (e) {
          parkOrFlash(e, fn, opts);
        } finally {
          if (opts?.transferMove) {
            transferInflightRef.current = false;
            postTransferToastedRef.current = false;
            const parked = postTransferRef.current;
            postTransferRef.current = null;
            if (parked) parked();
          }
        }
        return;
      }
      // A press mid-transfer targets a stale device: keep only the latest
      // and toast once per episode. Everything else coalesces per slot.
      if (transferInflightRef.current) {
        postTransferRef.current = () => {
          void runRef.current(fn, opts);
        };
        if (!postTransferToastedRef.current) {
          postTransferToastedRef.current = true;
          pushToast("info", "Moving playback — your press is queued.");
        }
        return;
      }
      const gate = gateRef.current;
      if (!gate || !gate.enter(slot)) {
        // Same action already in flight: coalesce to the latest press
        // (Track B). Kept, not dropped, so no toast.
        gate?.parkTrailing(slot, () => runRef.current(fn, opts));
        return;
      }
      const setSlot = (v: boolean) => {
        // Seek never shows busy: the bar stays live and no button gates.
        if (slot === "playPause") setBusyPlayPause(v);
        else if (slot === "next") setBusyNext(v);
        else if (slot === "prev") setBusyPrev(v);
      };
      setSlot(true);
      // Monotonic id (Track B): the optimistic state is tagged, and late
      // cloud responses plus stale confirms never overwrite newer presses.
      // Reuses snapSeq so in-flight polls invalidate the same way.
      const mySeq = ++snapSeq.current;
      rollbackRef.current = { seq: mySeq, snap: snapRef.current, queue: queueRef.current };
      // Optimistic visual first: synchronous setStates land in the same
      // frame as the press (under 200 ms); the cloud only confirms later.
      // Next also bumps the visible queue index; previous has no knowable
      // target, so it shows the pending mark only.
      opts?.optimistic?.();
      if (kind === "next") {
        setQueue((q) => shiftQueueForNext(q));
        setSnap((prev) => ({ ...prev, progressMs: 0, fetchedAt: Date.now() }));
        setPendingAction("next");
      } else if (kind === "prev") {
        setSnap((prev) => ({ ...prev, progressMs: 0, fetchedAt: Date.now() }));
        setPendingAction("prev");
      } else if (kind === "play" || kind === "pause") {
        setPendingAction(kind);
      }
      try {
        const res = await fn();
        opts?.after?.();
        if (opts?.needsRefresh) await fetchPlayer(mySeq);
        if ((kind === "next" || kind === "prev") && !snapRef.current.deviceId && !sdkDeviceId) {
          const empty =
            !!res && typeof res === "object" && (res as Record<string, unknown>)["empty"] === true;
          if (empty) {
            void fetchDevices();
            pushToast("info", "No active Spotify device — choose one in Settings.");
          }
        }
        // Fast re-fetch pair (Track B): ~400 ms fast, ~1.5 s confirm.
        scheduleConfirm(mySeq);
      } catch (e) {
        // Throttled writes park (optimistic state stays until the flush
        // confirms); hard failures roll back to the pre-press snapshot.
        const parked = parkOrFlash(e, fn, opts);
        if (!parked && mySeq === snapSeq.current) {
          const rb = rollbackRef.current;
          if (rb && rb.seq === mySeq) {
            setSnap(rb.snap);
            setQueue(rb.queue);
          }
          setPendingAction(null);
        }
      } finally {
        setSlot(false);
        const trailing = gate.release(slot);
        if (trailing) void trailing();
      }
    },
    [
      fetchPlayer,
      fetchDevices,
      pushToast,
      sdkDeviceId,
      scheduleConfirm,
      parkOrFlash,
    ],
  );
  useEffect(() => {
    runRef.current = run;
  }, [run]);

  // Flush parked writes once on cooldown end. The queue snapshot clears
  // before firing, so a timer re-fire cannot double-fire; a still-throttled
  // item re-parks through `run` for the next cooldown.
  const flushPending = useCallback(async () => {
    const q = pendingQueueRef.current;
    if (!q || q.size() === 0) {
      setPendingCount(0);
      return;
    }
    const results = await q.flush((entry) => entry.run());
    setPendingCount(q.size());
    if (results.some((r) => r.ok)) noteRecovered();
  }, [noteRecovered]);
  useEffect(() => {
    flushPendingRef.current = flushPending;
  }, [flushPending]);

  // Hoisted pane callbacks: stable across the 2Hz progress tick so memoized
  // panes skip re-renders. Deps stay on primitives, never the snap object.
  const playCb = useCallback(
    () =>
      void (async () => {
        const seed = (snapRef.current.volume ?? 50) / 100;
        // Warm shortcut (Track B): a known live device plays at once. The
        // full ensurePlayer path (SDK load, up to 8 s waitReady, connect,
        // transfer) runs only when no device is known or the SDK device
        // went stale since it was remembered.
        let target = snapRef.current.deviceId;
        if (!target && sdkDeviceId && isSdkReady()) target = sdkDeviceId;
        if (!target) {
          target = await ensurePlayer(seed);
          if (target) setSdkDeviceId((cur) => cur ?? target);
        }
        setSdkVolume(seed);
        // Local fast lane (Track B probe): when the overlay device is the
        // destination and the SDK is live, resume locally now; the cloud
        // play below still confirms, so a local miss self-corrects.
        if (target && target === sdkDeviceId && isSdkReady()) {
          void sdkResume().catch(() => {});
        }
        await run(() => api.play(target), {
          transport: "play",
          queueKey: "play",
          queueLabel: "Play",
          optimistic: () => setSnap((prev) => ({ ...prev, isPlaying: true })),
        });
      })(),
    [sdkDeviceId, run],
  );
  const pauseCb = useCallback(() => {
    const target = snapRef.current.deviceId ?? sdkDeviceId;
    // Local fast lane (Track B probe): pause the overlay device at once
    // when the SDK is live; the cloud pause below still confirms.
    if (target && target === sdkDeviceId && isSdkReady()) {
      void sdkPause().catch(() => {});
    }
    void run(() => api.pause(target), {
      transport: "pause",
      queueKey: "pause",
      queueLabel: "Pause",
      optimistic: () => setSnap((prev) => ({ ...prev, isPlaying: false })),
    });
  }, [sdkDeviceId, run]);
  const nextCb = useCallback(
    () =>
      void run(() => api.next(snap.deviceId ?? sdkDeviceId), {
        transport: "next",
        queueKey: "next",
        queueLabel: "Next",
      }),
    [snap.deviceId, sdkDeviceId, run],
  );
  const prevCb = useCallback(
    () =>
      void run(() => api.prev(snap.deviceId ?? sdkDeviceId), {
        transport: "prev",
        queueKey: "prev",
        queueLabel: "Previous",
      }),
    [snap.deviceId, sdkDeviceId, run],
  );
  const seekCb = useCallback(
    (ms: number) =>
      void run(() => api.seek(ms, snap.deviceId ?? sdkDeviceId), {
        transport: "seek",
        queueKey: "seek",
        queueLabel: "Seek",
        optimistic: () => setSnap((prev) => ({ ...prev, progressMs: ms, fetchedAt: Date.now() })),
      }),
    [snap.deviceId, sdkDeviceId, run],
  );
  // Remappable ±10 s seek for the global chords. Interpolates the base like
  // the progress tick so rapid presses walk forward instead of re-seeking
  // the last polled position.
  const seekByCb = useCallback(
    (deltaMs: number) => {
      const s = snapRef.current;
      if (!s.track) return;
      const base = s.isPlaying ? s.progressMs + (Date.now() - s.fetchedAt) : s.progressMs;
      const far = Math.round(base + deltaMs);
      const next =
        s.track.durationMs > 0 ? Math.min(Math.max(0, far), s.track.durationMs) : Math.max(0, far);
      seekCb(next);
    },
    [seekCb],
  );
  // Remappable like toggle. App-level library call: the PlayerPane heart
  // owns its own local state per track, so this path toasts instead.
  const toggleLikeCb = useCallback(async () => {
    const track = snapRef.current.track;
    if (!track) return;
    const shelf = track.uri.startsWith("spotify:episode:") ? "New Episodes" : "Liked Songs";
    try {
      const [saved] = await api.libraryContains([track.uri]);
      if (saved) {
        await api.libraryRemove([track.uri]);
        pushToast("success", `Removed from ${shelf}`);
      } else {
        await api.librarySave([track.uri]);
        pushToast("success", `Added to ${shelf}`);
      }
    } catch (e) {
      flashErrThrottledAware(e instanceof Error ? e.message : String(e));
    }
  }, [flashErrThrottledAware, pushToast]);
  const volumeCb = useCallback(
    (v: number) => {
      setSnap((s) => ({ ...s, volume: v }));
      setSdkVolume(v / 100);
      void run(() => api.volume(v, snap.deviceId ?? sdkDeviceId), {
        queueKey: "volume",
        queueLabel: "Volume",
      });
    },
    [snap.deviceId, sdkDeviceId, run],
  );
  // Remappable mute toggle: remembers the pre-mute level so unmute restores
  // it instead of guessing.
  const toggleMuteCb = useCallback(() => {
    const cur = snapRef.current.volume ?? 50;
    if (cur > 0) {
      mutePrevRef.current = cur;
      volumeCb(0);
    } else {
      volumeCb(mutePrevRef.current ?? 50);
    }
  }, [volumeCb]);
  const shuffleCb = useCallback(
    () =>
      void run(() => api.shuffle(!snap.shuffle, snap.deviceId ?? sdkDeviceId), {
        queueKey: "shuffle",
        queueLabel: "Shuffle",
      }),
    [snap.shuffle, snap.deviceId, sdkDeviceId, run],
  );
  const repeatNextCb = useMemo(
    () => (snap.repeat === "off" ? "context" : snap.repeat === "context" ? "track" : "off"),
    [snap.repeat],
  );
  const repeatCb = useCallback(
    () =>
      void run(() => api.repeat(repeatNextCb, snap.deviceId ?? sdkDeviceId), {
        queueKey: "repeat",
        queueLabel: "Repeat",
      }),
    [repeatNextCb, snap.deviceId, sdkDeviceId, run],
  );
  const transferCb = useCallback(
    (id: string) =>
      void run(() => api.transfer(id, false), {
        queueKey: `transfer:${id}`,
        queueLabel: "Transfer",
        transferMove: true,
        after: () => {
          void fetchDevices();
          setSdkVolume((snapRef.current.volume ?? 50) / 100);
        },
        needsRefresh: true,
      }),
    [run, fetchDevices],
  );
  // Overlay row tap: build the headless SDK player inside this user
  // gesture (autoplay policy), then move sound onto it, keeping the current
  // play state. Device priority stays SDK, then active device, then none.
  const transferOverlayCb = useCallback(
    () =>
      void (async () => {
        const seed = (snapRef.current.volume ?? 50) / 100;
        const id = sdkDeviceId ?? (await ensurePlayer(seed));
        if (!id) {
          pushToast("error", "Built-in playback unavailable here — keeping your current device.");
          return;
        }
        setSdkDeviceId((cur) => cur ?? id);
        setSdkVolume(seed);
        writeDeviceChoice({ kind: "sdk" });
        await run(() => api.transfer(id, snapRef.current.isPlaying), {
          queueKey: "transfer:sdk",
          queueLabel: "Transfer",
          transferMove: true,
          after: () => {
            void fetchDevices();
          },
          needsRefresh: true,
        });
      })(),
    [sdkDeviceId, run, fetchDevices, pushToast],
  );
  // Queue row play: one row plays now on the priority device.
  const queuePlayUriCb = useCallback(
    (uri: string) =>
      void run(() => api.playUris([uri], snap.deviceId ?? sdkDeviceId), {
        queueKey: `playQueue:${uri}`,
        queueLabel: "Play",
      }),
    [snap.deviceId, sdkDeviceId, run],
  );
  const lyricsRetryCb = useCallback(
    () => trackIdRef.current && void fetchLyrics(trackIdRef.current),
    [fetchLyrics],
  );
  // Unified-banner retry for the player/visualizer degraded notes: one
  // fresh poll, throttled-aware like every other read.
  const retryPlayerCb = useCallback(() => {
    void fetchPlayer();
  }, [fetchPlayer]);
  const browsePlayContextCb = useCallback(
    (uri: string) =>
      void run(() => api.playContext(uri, snap.deviceId ?? sdkDeviceId), {
        queueKey: `playContext:${uri}`,
        queueLabel: "Play",
      }),
    [snap.deviceId, sdkDeviceId, run],
  );
  const browsePlayUrisCb = useCallback(
    (uris: string[]) =>
      void run(() => api.playUris(uris, snap.deviceId ?? sdkDeviceId), {
        queueKey: `playUris:${uris.join(",")}`,
        queueLabel: "Play",
      }),
    [snap.deviceId, sdkDeviceId, run],
  );
  const browseQueueAddCb = useCallback(
    (uri: string) =>
      void run(() => api.queueAdd(uri, snap.deviceId ?? sdkDeviceId), {
        queueKey: `queueAdd:${uri}`,
        queueLabel: "Queue",
        after: () => {
          if (queueVisibleRef.current) void fetchQueue();
        },
      }),
    [snap.deviceId, sdkDeviceId, run, fetchQueue],
  );
  const browseErrorCb = useCallback((m: string) => flashErrThrottledAware(m), [flashErrThrottledAware]);

  const login = useCallback(async () => {
    try {
      const url = await api.startLogin();
      setAwaitingAuth(true);
      await openUrl(url);
    } catch (e) {
      flashErr(e instanceof Error ? e.message : String(e));
    }
  }, [flashErr]);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch (e) {
      flashErr(e instanceof Error ? e.message : String(e));
    }
  }, [flashErr]);

  const cyclePreset = useCallback(() => {
    // Explicit user action: snapshot for undo, persist, leave preview mode.
    pushUndoSnapshot();
    previewBaseRef.current = null;
    setPreviewing(false);
    setPreset((cur) => {
      const i = PRESET_ORDER.indexOf(cur);
      const next = PRESET_ORDER[(i + 1 + PRESET_ORDER.length) % PRESET_ORDER.length];
      const nl = PRESETS[next]();
      const clamped = clampLayoutToArea(nl, window.innerWidth, window.innerHeight, uiScaleRef.current).panes;
      setLayout(clamped);
      persist(clamped, next);
      return next;
    });
  }, [persist, pushUndoSnapshot]);
  useEffect(() => {
    cyclePresetRef.current = cyclePreset;
  }, [cyclePreset]);

  // Preset preview without persist: selecting a preset repaints the stage
  // from the preset factory but writes nothing to snapify-layout-v3. The
  // first preview snapshots the live arrangement; switching between presets
  // keeps previewing from that same base until Apply or Revert.
  const previewPreset = useCallback((name: string) => {
    if (!PRESETS[name]) return;
    if (!previewBaseRef.current) {
      previewBaseRef.current = {
        panes: clonePanes(layoutRef.current),
        preset: presetRef.current,
      };
    }
    const nl = PRESETS[name]();
    const panes = clampLayoutToArea(
      nl,
      window.innerWidth,
      window.innerHeight,
      uiScaleRef.current,
    ).panes;
    setLayout(panes);
    setPreset(name);
    setPreviewing(true);
  }, []);

  // Explicit Apply: the pre-preview base becomes the undo step (one Ctrl+Z
  // returns to the custom arrangement), then the preview persists.
  const confirmPresetPreview = useCallback(() => {
    const base = previewBaseRef.current;
    previewBaseRef.current = null;
    setPreviewing(false);
    if (base) setUndoStack((prev) => pushLayoutUndo(prev, base));
    setLayout((l) => {
      const clamped = clampLayoutToArea(
        { version: 3, preset: presetRef.current, panes: l },
        window.innerWidth,
        window.innerHeight,
        uiScaleRef.current,
      ).panes;
      persist(clamped, presetRef.current);
      return clamped;
    });
  }, [persist]);

  // Explicit Revert: drop the preview, restore the untouched base.
  const cancelPresetPreview = useCallback(() => {
    const base = previewBaseRef.current;
    previewBaseRef.current = null;
    setPreviewing(false);
    if (!base) return;
    setLayout(
      clampLayoutToArea(
        { version: 3, preset: base.preset, panes: clonePanes(base.panes) },
        window.innerWidth,
        window.innerHeight,
        uiScaleRef.current,
      ).panes,
    );
    setPreset(base.preset);
  }, []);

  // Opacity slider fires per tick: paint immediately, persist debounced.
  const opacityTimer = useRef(0);
  useEffect(
    () => () => {
      if (opacityTimer.current) window.clearTimeout(opacityTimer.current);
    },
    [],
  );
  const setPaneOpacity = useCallback(
    (id: string, opacity: number) => {
      setLayout((l) => l.map((x) => (x.id === id ? { ...x, opacity } : x)));
      if (opacityTimer.current) window.clearTimeout(opacityTimer.current);
      opacityTimer.current = window.setTimeout(() => {
        setLayout((l) => {
          persist(l, preset);
          return l;
        });
      }, 300);
    },
    [persist, preset],
  );

  const togglePaneType = useCallback(
    (type: PaneType) => {
      // Geometry op: snapshot first. The helper flips one pane's visible
      // flag (or appends it) and copies every other pane untouched, so
      // toggling off and on restores the exact geometry.
      pushUndoSnapshot();
      previewBaseRef.current = null;
      setPreviewing(false);
      setLayout((l) => {
        const panes = togglePaneVisibility(l, type);
        // Clamp a freshly appended pane through the same funnel as
        // boot/resize so displayed and persisted geometry agree; the
        // cascade can land under the caption shield on small stages.
        const appended =
          panes.length > l.length && !l.some((p) => p.type === type) ? panes[panes.length - 1] : null;
        const k = uiScaleRef.current || 1;
        const next = appended
          ? [
              ...panes.slice(0, -1),
              clampPaneToArea(appended, window.innerWidth / k, window.innerHeight / k),
            ]
          : panes;
        persist(next, "custom");
        return next;
      });
      setPreset("custom");
    },
    [persist, pushUndoSnapshot],
  );

  // PR8 scene switch: swaps the stage to the scene's saved arrangement
  // (geometry + preset) and persists the new active scene. The outgoing
  // slot is already persisted on every edit, so no write-back is needed
  // first. No undo step, and the stack clears: scenes are destinations,
  // not edits, so undoing across scenes would corrupt the new scene.
  const switchScene = useCallback((name: SceneName) => {
    const doc = docRef.current;
    if (!doc || name === sceneRef.current) return;
    const slot = doc.scenes[name];
    const clamped = clampLayoutToArea(
      { version: 3, preset: slot.preset, panes: slot.panes },
      window.innerWidth,
      window.innerHeight,
      uiScaleRef.current,
    );
    const next: SceneLayout = { ...doc, activeScene: name };
    docRef.current = next;
    sceneRef.current = name;
    undoRef.current = [];
    setUndoStack([]);
    previewBaseRef.current = null;
    setPreviewing(false);
    setScene(name);
    setLayout(clamped.panes);
    setPreset(slot.preset);
    saveSceneLayout(next);
  }, []);

  // PR8 per-pane collapse: flips the persisted collapsed flag, keeping
  // geometry/z/visibility so expand restores the exact pane. One undo
  // step like any geometry op. The preset label stays: collapse is a
  // flag on the arrangement, not a new arrangement.
  const toggleCollapsed = useCallback(
    (id: string) => {
      pushUndoSnapshot();
      previewBaseRef.current = null;
      setPreviewing(false);
      setLayout((l) => {
        const panes = togglePaneCollapsed(l, id);
        persist(panes, presetRef.current);
        return panes;
      });
      // Collapse swaps the pane to header-only (body display:none); the OS
      // shape must tighten without waiting for the 120 ms layout debounce.
      // Post-paint so the measured rect is the collapsed height, not stale.
      requestAnimationFrame(() => {
        void reportOverlayRegions();
      });
    },
    [persist, pushUndoSnapshot],
  );

  // Streaming-safe toggles (snapify-stream key; geometry untouched).
  const toggleStreamHide = useCallback(() => {
    setStream((s) => {
      const next = { ...s, hideOnPause: !s.hideOnPause };
      saveStreamSettings(next);
      return next;
    });
  }, []);
  const toggleStreamDim = useCallback(() => {
    setStream((s) => {
      const next = { ...s, dimInstead: !s.dimInstead };
      saveStreamSettings(next);
      return next;
    });
  }, []);

  // Notch autohide toggle (flat-key sibling of the karaoke flag).
  const toggleNotchHover = useCallback(() => {
    setNotchHover((v) => {
      const next = !v;
      saveNotchHover(next);
      return next;
    });
  }, []);

  // Auto-hide timer: an edge reveal without a dock visit hides again, so a
  // passing cursor never strands the toolbar open. Entering the dock/notch
  // clears it; leaving the toolbar hides at once.
  const notchHideTimer = useRef(0);
  const clearNotchHideTimer = useCallback(() => {
    if (notchHideTimer.current) {
      window.clearTimeout(notchHideTimer.current);
      notchHideTimer.current = 0;
    }
  }, []);
  const revealNotch = useCallback(() => {
    setNotchRevealed(true);
    if (notchHideTimer.current) window.clearTimeout(notchHideTimer.current);
    notchHideTimer.current = window.setTimeout(() => {
      notchHideTimer.current = 0;
      // The dock visit clears this timer on enter; if it fires, the cursor
      // never arrived, so collapse back to the notch.
      const over = document.querySelector(".dock:hover, .notch:hover");
      if (!over) setNotchRevealed(false);
    }, 5000);
  }, []);
  const hideNotch = useCallback(() => {
    if (notchHideTimer.current) {
      window.clearTimeout(notchHideTimer.current);
      notchHideTimer.current = 0;
    }
    setNotchRevealed(false);
  }, []);
  useEffect(() => () => clearNotchHideTimer(), [clearNotchHideTimer]);

  // Hover-top-to-reveal: while editing with autohide on, the window owns
  // mouse events (edit mode is interactive), so a cursor reaching the top
  // ~12 px expands the notch; dropping below the toolbar zone collapses it.
  // The collapsed notch/strip also fire revealNotch on enter for cursors
  // arriving over empty (click-through) pixels via the OS region.
  useEffect(() => {
    if (!loggedIn || !editing || !notchHover) return;
    const onMove = (e: MouseEvent) => {
      if (e.clientY <= 12) revealNotch();
      else if (e.clientY > 160) hideNotch();
    };
    window.addEventListener("mousemove", onMove);
    return () => window.removeEventListener("mousemove", onMove);
  }, [loggedIn, editing, notchHover, revealNotch, hideNotch]);

  // The reveal flag is edit+autohide-only state: leaving edit mode or
  // switching autohide off collapses back immediately.
  useEffect(() => {
    if ((!editing || !notchHover) && notchRevealed) setNotchRevealed(false);
  }, [editing, notchHover, notchRevealed]);

  // Queue "Next from" navigation: reveal the browse pane when hidden, then
  // push the playing context so its detail loads through the normal path.
  const openQueueContext = useCallback(
    (entry: BrowseEntry) => {
      if (!layout.some((p) => p.type === "browse" && p.visible)) togglePaneType("browse");
      setBrowse((s) => ({ ...s, stack: [...s.stack, entry] }));
    },
    [layout, togglePaneType],
  );

  // Queue empty-state "Browse" button: non-destructive reveal of the browse
  // pane. The old path applied the full preset, wiping custom geometry;
  // this only flips/adds browse and leaves every other pane alone.
  const queueBrowseCb = useCallback(() => {
    if (layoutRef.current.some((p) => p.type === "browse" && p.visible)) return;
    pushUndoSnapshot();
    previewBaseRef.current = null;
    setPreviewing(false);
    setLayout((l) => {
      const panes = revealPaneType(l, "browse");
      if (panes === l) return l;
      // Same append clamp as togglePaneType: a fresh browse pane must
      // persist clamped, not under the shield until the next resize.
      const appended = !l.some((p) => p.type === "browse") ? panes[panes.length - 1] : null;
      const k = uiScaleRef.current || 1;
      const next = appended
        ? [
            ...panes.slice(0, -1),
            clampPaneToArea(appended, window.innerWidth / k, window.innerHeight / k),
          ]
        : panes;
      persist(next, "custom");
      return next;
    });
    setPreset("custom");
  }, [persist, pushUndoSnapshot]);

  const changeKeybind = useCallback(
    async (action: KeybindAction, accelerator: string) => {
      try {
        const next = await invoke<Record<KeybindAction, string>>("set_keybind", {
          action,
          accelerator,
        });
        const coerced = coerceKeybinds(next);
        keybindsRef.current = coerced;
        setKeybinds(coerced);
      } catch (e) {
        flashErr(e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    [flashErr],
  );

  const resetKeybinds = useCallback(async () => {
    try {
      const next = await invoke<Record<KeybindAction, string>>("reset_keybinds");
      const coerced = coerceKeybinds(next);
      keybindsRef.current = coerced;
      setKeybinds(coerced);
    } catch (e) {
      flashErr(e instanceof Error ? e.message : String(e));
      try {
        const actual = await invoke<unknown>("get_keybinds");
        const coerced = coerceKeybinds(actual);
        keybindsRef.current = coerced;
        setKeybinds(coerced);
      } catch {
        // Keep previous state when the re-read also fails.
      }
    }
  }, [flashErr]);

  const checkUpdates = useCallback(async () => {
    if (updateBusyRef.current) return;
    updateBusyRef.current = true;
    setUpdate({ kind: "checking" });
    try {
      const found = await check({ timeout: 20000 });
      if (!found) {
        updateRef.current = null;
        setUpdate({ kind: "current" });
        return;
      }
      updateRef.current = found;
      setUpdate({ kind: "available", version: found.version, body: found.body ?? null });
    } catch (e) {
      updateRef.current = null;
      setUpdate({ kind: "error", message: updateError(e) });
    } finally {
      updateBusyRef.current = false;
    }
  }, []);

  const downloadUpdate = useCallback(async () => {
    if (updateBusyRef.current) return;
    const pending = updateRef.current;
    if (!pending) return;
    updateBusyRef.current = true;
    const version = pending.version;
    setUpdate({ kind: "downloading", version, progress: -1 });
    try {
      let received = 0;
      let total = 0;
      const onEvent = (event: DownloadEvent) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
        } else if (event.event === "Progress") {
          received += event.data.chunkLength;
        }
        setUpdate({
          kind: "downloading",
          version,
          progress: total > 0 ? Math.min(1, received / total) : -1,
        });
      };
      await pending.downloadAndInstall(onEvent, { timeout: 300000 });
      updateRef.current = null;
      setUpdate({ kind: "ready", version });
    } catch (e) {
      updateRef.current = null;
      setUpdate({ kind: "error", message: updateError(e) });
    } finally {
      updateBusyRef.current = false;
    }
  }, []);

  const restartUpdate = useCallback(() => {
    void relaunch().catch((e) => {
      flashErr(e instanceof Error ? e.message : String(e));
    });
  }, [flashErr]);

  // Tray menu + global shortcuts arrive as events from Rust.
  useEffect(() => {
    const offPlay = listen("shortcut-playpause", () => {
      const s = snapRef.current;
      if (!s.track) return;
      if (s.isPlaying) {
        void run(() => api.pause(s.deviceId), {
          transport: "pause",
          optimistic: () => setSnap((prev) => ({ ...prev, isPlaying: false })),
        });
      } else {
        void run(() => api.play(s.deviceId), {
          transport: "play",
          optimistic: () => setSnap((prev) => ({ ...prev, isPlaying: true })),
        });
      }
    });
    const offNext = listen("shortcut-next", () => {
      const s = snapRef.current;
      if (!s.track) return;
      void run(() => api.next(s.deviceId), { transport: "next" });
    });
    const offMute = listen("shortcut-mute", () => toggleMuteCb());
    const offLike = listen("shortcut-like", () => {
      void toggleLikeCb();
    });
    const offSeekBack = listen("shortcut-seek-back", () => seekByCb(-10000));
    const offSeekFwd = listen("shortcut-seek-forward", () => seekByCb(10000));
    const offToggle = listen("overlay-toggle-active", () => setInteractive((v) => !v));
    const offEdit = listen("shortcut-edit", () => setEditing((v) => !v));
    const offTrayEdit = listen("tray-toggle-edit", () => setEditing((v) => !v));
    const offTrayPreset = listen("tray-cycle-preset", () => cyclePreset());
    const offTraySettings = listen("tray-open-settings", () => setSettingsOpen(true));
    const offVis = listen("overlay-visibility-changed", (e) => setVisible(Boolean(e.payload)));
    const offSdk = listen<string>("sdk-device-ready", (e) => setSdkDeviceId(String(e.payload)));
    const offSdkErr = listen<string>("sdk-error", (e) => {
      const m = String(e.payload);
      if (/account_error|premium/i.test(m)) setTier("free");
      if (/invalid token scopes/i.test(m)) {
        // Refresh never widens granted scopes, so the only recovery is a
        // fresh login. The "new permissions" phrasing earns the toast's
        // Reconnect button, which runs logout followed by login.
        pushToast(
          "error",
          "Spotify needs new permissions for built-in playback. Reconnect to grant them.",
        );
      } else {
        pushToast("error", m);
      }
    });
    const all = [offPlay, offNext, offMute, offLike, offSeekBack, offSeekFwd, offToggle, offEdit, offTrayEdit, offTrayPreset, offTraySettings, offVis, offSdk, offSdkErr];
    return () => {
      for (const off of all) void off.then((f) => f());
    };
  }, [run, cyclePreset, pushToast, toggleMuteCb, toggleLikeCb, seekByCb]);

  // Headless SDK: create/resume the player inside a user gesture (autoplay
  // policy). Armed once per login; a hidden or suspended webview stops
  // audio, so the view stays alive while logged in. Tauri uses WebView2
  // (Edge/Chromium) on Windows, which supplies EME/Widevine.
  useEffect(() => {
    if (!loggedIn) return;
    const arm = () => {
      window.removeEventListener("pointerdown", arm);
      window.removeEventListener("keydown", arm);
      const seed = (snapRef.current.volume ?? 50) / 100;
      void ensurePlayer(seed).then((id) => {
        if (id) {
          setSdkDeviceId(id);
          setSdkVolume(seed);
        }
      });
    };
    window.addEventListener("pointerdown", arm);
    window.addEventListener("keydown", arm);
    return () => {
      window.removeEventListener("pointerdown", arm);
      window.removeEventListener("keydown", arm);
    };
  }, [loggedIn]);

  // Pane drag + 8-handle resize. Deltas are divided by uiScale because the
  // stage renders under a zoom wrapper while pointer events stay in screen px.
  const beginDrag = (e: React.PointerEvent, id: string, kind: "move" | Handle) => {
    if (!editing) return;
    e.stopPropagation();
    const pane = layout.find((x) => x.id === id);
    if (!pane) return;
    // One undo step per grab: the snapshot predates the whole gesture.
    pushUndoSnapshot();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    // Bring to front on grab.
    const top = layout.reduce((m, x) => Math.max(m, x.z), 0);
    dragRef.current = {
      id,
      kind,
      startX: e.clientX,
      startY: e.clientY,
      origX: pane.x,
      origY: pane.y,
      origW: pane.w,
      origH: pane.h,
    };
    if (pane.z < top) {
      setLayout((l) => {
        const panes = l.map((x) => (x.id === id ? { ...x, z: top + 1 } : x));
        return panes;
      });
    }
    // The OS window region clips painting as well as input, and tight
    // reports lag the gesture by up to 120 ms. Holding the full viewport
    // for the drag keeps the moving pane inside the applied shape, so a
    // fast move never outruns it and clips the leading edge. Repeat
    // fullscreen reports dedupe to one invoke; release re-tightens.
    setOverlayDragCover(true);
    void reportOverlayRegions();
  };

  const dragRaf = useRef(0);
  const dragPending = useRef<{ x: number; y: number; shift: boolean; w: number; h: number } | null>(null);
  useEffect(
    () => () => {
      if (dragRaf.current) window.cancelAnimationFrame(dragRaf.current);
      if (guidesTimer.current) window.clearTimeout(guidesTimer.current);
      if (kbBurstTimer.current) window.clearTimeout(kbBurstTimer.current);
      // Unmount mid-drag must not strand the fullscreen drag-cover shape:
      // clear the flag and flush one tight report so empty pixels go back
      // to click-through (counterpart of the Rust passive reset).
      setOverlayDragCover(false);
      void reportOverlayRegions();
    },
    [],
  );

  const onStageMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const stage = (e.currentTarget as HTMLElement).getBoundingClientRect();
    dragPending.current = {
      x: e.clientX,
      y: e.clientY,
      shift: e.shiftKey,
      w: stage.width,
      h: stage.height,
    };
    if (dragRaf.current) return;
    dragRaf.current = window.requestAnimationFrame(() => {
      dragRaf.current = 0;
      const p = dragPending.current;
      dragPending.current = null;
      const dd = dragRef.current;
      if (!dd || !p) return;
      applyDrag(dd, p);
    });
  };

  const applyDrag = (
    d: NonNullable<typeof dragRef.current>,
    p: { x: number; y: number; shift: boolean; w: number; h: number },
  ) => {
    const k = uiScaleRef.current || 1;
    const dx = (p.x - d.startX) / k;
    const dy = (p.y - d.startY) / k;
    const areaW = p.w / k;
    const areaH = p.h / k;
    setLayout((l) => {
      const panes = l.map((x) => ({ ...x }));
      const m = panes.find((x) => x.id === d.id);
      if (!m) return l;
      const min = getPaneMin(m.type);
      if (d.kind === "move") {
        m.x = Math.max(0, Math.round(d.origX + dx));
        m.y = Math.max(0, Math.round(d.origY + dy));
        if (!p.shift) {
          const s = snapMove(m, panes, areaW, areaH);
          m.x = s.x;
          m.y = s.y;
          setGuides({ v: s.v, h: s.h });
        } else {
          setGuides({ v: [], h: [] });
        }
        // Snap only catches within its threshold; a fast drag sails past
        // the edge, so pin the pane fully inside the area here.
        m.x = Math.min(m.x, Math.max(0, Math.round(areaW - m.w)));
        m.y = Math.min(m.y, Math.max(0, Math.round(areaH - m.h)));
      } else {
        let nx = d.origX;
        let ny = d.origY;
        let nw = d.origW;
        let nh = d.origH;
        if (d.kind.includes("e")) {
          nw = Math.max(min.w, Math.round(d.origW + dx));
          // Resize has no snap threshold on the far side: cap the edge at
          // the area so the pane cannot grow off-screen.
          nw = Math.min(nw, Math.max(min.w, Math.round(areaW - m.x)));
        }
        if (d.kind.includes("s")) {
          nh = Math.max(min.h, Math.round(d.origH + dy));
          nh = Math.min(nh, Math.max(min.h, Math.round(areaH - m.y)));
        }
        if (d.kind.includes("w")) {
          nx = Math.round(d.origX + dx);
          nw = Math.round(d.origW - dx);
          if (nw < min.w) {
            nx -= min.w - nw;
            nw = min.w;
          }
          nx = Math.max(0, nx);
        }
        if (d.kind.includes("n")) {
          ny = Math.round(d.origY + dy);
          nh = Math.round(d.origH - dy);
          if (nh < min.h) {
            ny -= min.h - nh;
            nh = min.h;
          }
          ny = Math.max(0, ny);
        }
        m.x = nx;
        m.y = ny;
        m.w = nw;
        m.h = nh;
        if (!p.shift) {
          const s = snapSize(m, panes, areaW, areaH, {
            east: d.kind.includes("e"),
            south: d.kind.includes("s"),
            west: d.kind.includes("w"),
            north: d.kind.includes("n"),
          });
          m.x = Math.round(s.x);
          m.y = Math.round(s.y);
          m.w = Math.round(s.w);
          m.h = Math.round(s.h);
          setGuides({ v: s.gv, h: s.gh });
        } else {
          setGuides({ v: [], h: [] });
        }
      }
      const c = clampPaneToArea(m, areaW, areaH);
      m.x = c.x;
      m.y = c.y;
      m.w = c.w;
      m.h = c.h;
      return panes;
    });
    // The OS click-through shape lags layout by up to 120 ms by design, so
    // a fast drag outruns it and the leading edge clips until release.
    // Nudging the scheduler here keeps the shape following the gesture.
    scheduleRegionReport();
  };

  const onStageUp = () => {
    if (dragPending.current) dragPending.current = null;
    if (dragRef.current) {
      dragRef.current = null;
      setGuides({ v: [], h: [] });
      setLayout((l) => {
        persist(l, preset);
        return l;
      });
      // The drag held the full viewport; drop it so empty pixels go back
      // to click-through, then flush one tight report for the landed pane.
      setOverlayDragCover(false);
      void reportOverlayRegions();
    }
  };

  // Editing turned off mid-drag (Esc cascade, tray/hotkey double-toggle)
  // strands the fullscreen drag-cover shape: the pointer is gone but the OS
  // region still covers the viewport. Cancel the gesture and force one
  // tight report so empty pixels go back to click-through at once, even
  // though the mode flip already cleared the cover and flushed.
  useEffect(() => {
    if (!editing && dragRef.current) {
      dragRef.current = null;
      if (dragPending.current) dragPending.current = null;
      setGuides({ v: [], h: [] });
      setOverlayDragCover(false);
      void reportOverlayRegions();
    }
  }, [editing]);

  // Window blur mid-drag (Alt+Tab, focus steal) never fires pointerup, so
  // the cover would strand the same way. Release and re-tighten here; the
  // stage onPointerCancel path covers pointercancel, unmount covers teardown.
  useEffect(() => {
    const onBlur = () => {
      if (dragRef.current) {
        dragRef.current = null;
        if (dragPending.current) dragPending.current = null;
        setGuides({ v: [], h: [] });
        setOverlayDragCover(false);
        void reportOverlayRegions();
      }
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []);

  /** Keyboard resize for one resize handle. Arrows drive the handle's own
   *  edge(s) by KB_STEP with the same snap/clamp/persist path as a drag;
   *  one undo snapshot per focus engagement, like one per pointer grab. */
  const handleKeyResize = (e: React.KeyboardEvent, id: string, handle: Handle) => {
    if (
      e.key !== "ArrowLeft" &&
      e.key !== "ArrowRight" &&
      e.key !== "ArrowUp" &&
      e.key !== "ArrowDown"
    ) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (handleUndoElRef.current !== e.currentTarget) {
      handleUndoElRef.current = e.currentTarget;
      pushUndoSnapshot();
    }
    const panes = layoutRef.current.map((x) => ({ ...x }));
    const m = panes.find((x) => x.id === id);
    if (!m || !m.visible) return;
    const k = uiScaleRef.current || 1;
    const areaW = window.innerWidth / k;
    const areaH = window.innerHeight / k;
    const min = getPaneMin(m.type);
    const hasE = handle.includes("e");
    const hasW = handle.includes("w");
    const hasS = handle.includes("s");
    const hasN = handle.includes("n");
    const dw = e.key === "ArrowRight" ? KB_STEP : e.key === "ArrowLeft" ? -KB_STEP : 0;
    const dh = e.key === "ArrowDown" ? KB_STEP : e.key === "ArrowUp" ? -KB_STEP : 0;
    if (dw !== 0 && (hasE || hasW)) {
      if (hasE) {
        m.w += dw;
      } else {
        m.x += dw;
        m.w -= dw;
      }
    }
    if (dh !== 0 && (hasS || hasN)) {
      if (hasS) {
        m.h += dh;
      } else {
        m.y += dh;
        m.h -= dh;
      }
    }
    if (m.w < min.w) {
      if (hasW && !hasE) m.x -= min.w - m.w;
      m.w = min.w;
    }
    if (m.h < min.h) {
      if (hasN && !hasS) m.y -= min.h - m.h;
      m.h = min.h;
    }
    const c = clampPaneToArea(
      { ...m, x: Math.round(m.x), y: Math.round(m.y), w: Math.round(m.w), h: Math.round(m.h) },
      areaW,
      areaH,
    );
    m.x = c.x;
    m.y = c.y;
    m.w = c.w;
    m.h = c.h;
    const s = snapSize(m, panes, areaW, areaH, {
      east: hasE,
      south: hasS,
      west: hasW,
      north: hasN,
    });
    m.x = Math.round(s.x);
    m.y = Math.round(s.y);
    m.w = Math.round(s.w);
    m.h = Math.round(s.h);
    const pinned = clampPaneToArea(m, areaW, areaH);
    m.x = pinned.x;
    m.y = pinned.y;
    m.w = pinned.w;
    m.h = pinned.h;
    flashGuides(s.gv, s.gh);
    setLayout(panes);
    persist(panes, presetRef.current);
  };

  const handleBlurReset = (e: React.FocusEvent) => {
    if (handleUndoElRef.current === e.currentTarget) handleUndoElRef.current = null;
  };

  const progressMs = (() => {
    if (!snap.track) return 0;
    const base = snap.isPlaying ? snap.progressMs + (now - snap.fetchedAt) : snap.progressMs;
    return Math.min(Math.max(0, base), snap.track.durationMs);
  })();

  const renderPane = (pane: PaneState) => {
    if (!pane.visible) return null;
    const collapsed = pane.collapsed === true;
    // Compact flag for the CSS height tier (container queries cannot test
    // height): below 360 px wide or below the pane's own content floor the
    // pane sheds cover art and secondary metadata first.
    const compactPane = isCompactPane(pane.w, pane.h, pane.type);
    return (
      <section
        key={`${preset}:${pane.id}`}
        className={`pane${editing ? " editing" : ""}`}
        onContextMenu={suppressContextMenu}
        data-pane={pane.type}
        data-pane-id={pane.id}
        data-density={density}
        data-compact={compactPane ? "true" : undefined}
        data-collapsed={collapsed ? "true" : undefined}
        tabIndex={-1}
        style={{
          left: pane.x,
          top: pane.y,
          width: pane.w,
          // Collapsed is header-only for every pane type (body display:none
          // in CSS); the stored h survives in state so expand restores it.
          height: collapsed ? "auto" : pane.h,
          zIndex: pane.z,
          opacity: pane.opacity,
        }}
        onPointerDown={(e) => {
          if (editing) e.stopPropagation();
        }}
      >
        <header className="pane-handle" onPointerDown={(e) => beginDrag(e, pane.id, "move")}>
          <h2 className="pane-title">{PANE_TITLES[pane.type]}</h2>
          <button
            className="collapse-btn"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              toggleCollapsed(pane.id);
            }}
            aria-label={collapsed ? `Expand ${PANE_TITLES[pane.type]} pane` : `Collapse ${PANE_TITLES[pane.type]} pane`}
            aria-expanded={!collapsed}
            title={collapsed ? "Expand" : "Collapse"}
          >
            {collapsed ? "▸" : "▾"}
          </button>
          {editing && (
            <>
              <input
                className="pane-op"
                type="range"
                min={40}
                max={100}
                value={Math.round(pane.opacity * 100)}
                aria-label={`${PANE_TITLES[pane.type]} opacity`}
                aria-valuetext={`${Math.round(pane.opacity * 100)} percent`}
                title="Pane opacity"
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => setPaneOpacity(pane.id, Number(e.target.value) / 100)}
              />
              <span className="grip" aria-hidden="true" />
            </>
          )}
        </header>
        <div className="pane-body">
          {pane.type === "player" && (
            <MemoPlayerPane
              snapshot={snap}
              progressMs={progressMs}
              busyPrev={busyPrev}
              busyPlayPause={busyPlayPause}
              busyNext={busyNext}
              pendingAction={pendingAction}
              tier={tier}
              sdkDeviceId={sdkDeviceId}
              queuedCount={pendingCount}
              degraded={degradedUi}
              onRetry={retryPlayerCb}
              // Compact (mini card in DOM) only when EXPANDED and below the
              // compact width (w < COMPACT_W, 360) or at/below the full
              // player content threshold (h <= PLAYER_FULL_H, floor-inclusive).
              // The drag floor sits lower (120), so 120-190 always rests on
              // the mini with no clip. Collapsed stays header-only with no mini.
              compact={!pane.collapsed && (pane.w < COMPACT_W || pane.h <= PLAYER_FULL_H)}
              onPlay={playCb}
              onPause={pauseCb}
              onNext={nextCb}
              onPrev={prevCb}
              onSeek={seekCb}
              onVolume={volumeCb}
              onShuffle={shuffleCb}
              onRepeat={repeatCb}
              onToast={pushToast}
            />
          )}
          {pane.type === "lyrics" && (
            <MemoLyricsPane
              lyrics={lyrics}
              positionMs={progressMs}
              clickToSeek={clickToSeek}
              wordKaraoke={wordKaraoke}
              transLang={transLang}
              lyricScale={lyricScale}
              dyslexia={dyslexia}
              onSeek={seekCb}
              onRetry={lyricsRetryCb}
            />
          )}
          {pane.type === "queue" && (
            <>
              {/* Queue-context skeleton (PR8): while the context name
                resolves the QueuePane hides its button; this placeholder
                holds the row so the pane never jumps. */}
              {queueContext && queueContext.name == null && (
                <div
                  className="queue-context-skel skel"
                  role="status"
                  aria-label="Loading queue context"
                />
              )}
              <MemoQueuePane
                current={queue.current}
                upcoming={queue.upcoming}
                loading={queueLoading}
                context={queueContext}
                queuedCount={pendingCount}
                capped={degradedUi && queue.upcoming.length > 0}
                onRefresh={fetchQueue}
                onBrowse={queueBrowseCb}
                onOpenContext={openQueueContext}
                onPlayUri={queuePlayUriCb}
              />
            </>
          )}
          {pane.type === "visualizer" && (
            <MemoVisualizerPane
              isPlaying={snap.isPlaying}
              seed={snap.track?.id ?? null}
              degraded={degradedUi}
              onRetry={retryPlayerCb}
            />
          )}
          {pane.type === "browse" && (
            <MemoBrowsePane
              state={browse}
              deviceId={snap.deviceId ?? sdkDeviceId}
              queuedCount={pendingCount}
              onChange={setBrowse}
              onPlayContext={browsePlayContextCb}
              onPlayUris={browsePlayUrisCb}
              onQueueAdd={browseQueueAddCb}
              onError={browseErrorCb}
            />
          )}
          {pane.type === "profile" && (
            <MemoProfilePane
              range={profileRange}
              onRange={profileRangeCb}
              queuedCount={pendingCount}
              degraded={degradedUi}
              onPlayContext={browsePlayContextCb}
              onPlayUris={browsePlayUrisCb}
              onQueueAdd={browseQueueAddCb}
              onError={browseErrorCb}
              onRetryPlayer={retryPlayerCb}
            />
          )}
        </div>
        {editing &&
          HANDLES.map((hh) => {
            const hmin = getPaneMin(pane.type);
            // Edges expose their own dimension; corners expose width while
            // the value text always announces both.
            const horizontal = hh.includes("e") || hh.includes("w");
            const edge = hh === "e" || hh === "w" || hh === "n" || hh === "s";
            const k = uiScale || 1;
            const vmax = Math.max(
              horizontal ? hmin.w : hmin.h,
              Math.round((horizontal ? window.innerWidth : window.innerHeight) / k),
            );
            return (
              <div
                key={hh}
                className={`rz rz-${hh}`}
                role="slider"
                tabIndex={0}
                aria-label={`${PANE_TITLES[pane.type]} resize ${HANDLE_LABELS[hh]}`}
                aria-valuemin={horizontal ? hmin.w : hmin.h}
                aria-valuemax={vmax}
                aria-valuenow={Math.round(horizontal ? pane.w : pane.h)}
                aria-valuetext={`${Math.round(pane.w)} by ${Math.round(pane.h)} pixels`}
                aria-orientation={edge ? (horizontal ? "horizontal" : "vertical") : undefined}
                onPointerDown={(e) => beginDrag(e, pane.id, hh)}
                onKeyDown={(e) => handleKeyResize(e, pane.id, hh)}
                onBlur={handleBlurReset}
              />
            );
          })}
      </section>
    );
  };

  // Effective stage area (CSS px divided by uiScale): drives the JS
  // stage tiers. Narrow/short move the dock off fixed-top and split the
  // toast/hint anchors so they never cover each other or the transport.
  const effStageW = viewport.w / (uiScale || 1);
  const effStageH = viewport.h / (uiScale || 1);
  const stageNarrow = effStageW < 480;
  const stageShort = effStageH < 420;

  // Custom overlay vars (2.5.4): --overlay is the normalized hex,
  // --overlay-glass its translucent twin for glass surfaces. The light
  // theme uses a denser scrim (0.62) matching its glass token; every
  // other theme uses 0.42. Empty means theme default: no vars, no attr.
  const overlayGlassAlpha = theme === "light" ? 0.62 : 0.42;
  const overlayStyle =
    overlayColor === ""
      ? undefined
      : ({
          "--overlay": overlayColor,
          "--overlay-glass": overlayColorToRgba(overlayColor, overlayGlassAlpha),
        } as React.CSSProperties);

  const suppressContextMenu = useCallback((e: React.MouseEvent) => {
    const t = e.target as HTMLElement | null;
    if (t?.closest?.("input, textarea, select, [contenteditable]")) return;
    if (t?.isContentEditable) return;
    e.preventDefault();
  }, []);

  return (
    <div
      className="app"
      onContextMenu={suppressContextMenu}
      data-theme={theme}
      data-surface={surface}
      data-corners={corners}
      // Mirrors the editing flag for the CSS paint backstop: the dock/notch
      // gate below unmounts in the same commit, and the
      // .app:not([data-editing="true"]) rule hides any retained node before
      // the region flush, so edit-OFF never lingers a top pill for a frame.
      data-editing={editing ? "true" : undefined}
      data-overlay-color={overlayColor === "" ? undefined : "custom"}
      style={overlayStyle}
      data-narrow={stageNarrow ? "true" : undefined}
      data-short={stageShort ? "true" : undefined}
      data-stream={streamHidden ? (stream.dimInstead ? "dimmed" : "hidden") : undefined}
    >
      {!loggedIn ? (
        <div className="gate">
          <div className="pane gate-card">
            <div className="gate-icon">
              <NoteIcon size={26} />
            </div>
            <h1>Connect Spotify</h1>
            <p>Login opens your browser, then returns here. Premium unlocks control.</p>
            <button className="btn primary" onClick={() => void login()} disabled={awaitingAuth}>
              {awaitingAuth ? "Waiting for browser…" : "Login with Spotify"}
            </button>
            {awaitingAuth && <p className="dim">Port 3000 listens once for the callback.</p>}
          </div>
        </div>
      ) : (
        <div style={{ zoom: uiScale } as React.CSSProperties}>
          <div
            className={`stage${stageNarrow ? " stage-narrow" : ""}${stageShort ? " stage-short" : ""}`}
            onContextMenu={suppressContextMenu}
            onPointerMove={onStageMove}
            onPointerUp={onStageUp}
            onPointerCancel={onStageUp}
            onDoubleClick={(e) => {
              // Reachable only while editing: passive mode passes all
              // mouse events to the game below, so re-entry is via the
              // interact shortcut, edit shortcut, or the tray.
              if (e.target === e.currentTarget) {
                setEditing(false);
              }
            }}
          >
            {layout.map(renderPane)}
            {guides.v.map((x) => (
              <div key={`v${x}`} className="guide-v" style={{ left: x }} />
            ))}
            {guides.h.map((y) => (
              <div key={`h${y}`} className="guide-h" style={{ top: y }} />
            ))}
          </div>
        </div>
      )}

      {/* Occludes behind-window captions seen through transparency.
          .app-level and unconditional: renders in every state (logged-out
          gate and pre-restore included), keeps a constant CSS-px size
          outside the uiScale zoom wrapper, and escapes the stage stream
          opacity. z-index 100 in App.css sits above panes/guides and
          below the dock, modal, notch, and toasts. */}
      <div
        className="caption-shield"
        aria-hidden="true"
        style={{ width: CAPTION_SHIELD_W, height: CAPTION_SHIELD_H }}
      />

      {editing && loggedIn && (notchHover && !notchRevealed && !stageNarrow && !stageShort ? (
        <>
          <div className="notch-strip" aria-hidden="true" onMouseEnter={revealNotch} />
          <div
            className="notch"
            role="toolbar"
            aria-label="Editor toolbar, collapsed"
            onMouseEnter={revealNotch}
            onMouseLeave={hideNotch}
            onFocus={revealNotch}
            onContextMenu={suppressContextMenu}
          >
            <button
              className="notch-hit"
              aria-label="Show editor toolbar"
              onClick={revealNotch}
            >
              <span className="notch-handle" aria-hidden="true" />
            </button>
          </div>
        </>
      ) : (
        <div
          className="dock"
          role="toolbar"
          aria-label="Overlay editor"
          onContextMenu={suppressContextMenu}
          onMouseEnter={notchHover ? clearNotchHideTimer : undefined}
          onMouseLeave={notchHover ? hideNotch : undefined}
        >
          <button
            className="tbtn"
            onClick={toggleVisibility}
            title={`Show / Hide window (${keybinds.toggleVisibility})`}
            aria-label={visible ? "Hide window" : "Show window"}
            aria-pressed={!visible}
          >
            {visible ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />}
            <span className="dock-label">{visible ? "Hide" : "Show"}</span>
          </button>
          <button
            className="tbtn"
            onClick={() => setEditing((v) => !v)}
            title={`Edit lock (${keybinds.toggleEdit})`}
            aria-label="Toggle edit lock"
            aria-pressed={editing}
          >
            <PencilIcon size={15} />
            <span className="dock-label">{editing ? "Lock" : "Edit"}</span>
          </button>
          <button
            className="tbtn"
            onClick={() => setInteractive((v) => !v)}
            title={`Interact / Pass through (${keybinds.toggleInteract})`}
            aria-label="Toggle interact"
            aria-pressed={interactive}
          >
            <CursorIcon size={15} />
            <span className="dock-label">{interactive ? "Pass" : "Interact"}</span>
          </button>
          <button
            className="tbtn"
            onClick={() => undoLayout()}
            title="Undo layout change (Ctrl+Z in edit mode)"
            aria-label="Undo layout change"
            disabled={undoStack.length === 0}
          >
            <UndoIcon size={15} />
            <span className="dock-label">Undo</span>
          </button>
          <span className="dock-sep" aria-hidden="true" />
          {PANE_TYPES.map((t) => {
            const on = layout.some((p) => p.type === t && p.visible);
            return (
              <button
                key={t}
                className={`chip${on ? " chip-on" : ""}`}
                onClick={() => togglePaneType(t)}
                title={`Toggle ${PANE_TITLES[t]} pane`}
                aria-pressed={on}
              >
                {PANE_TITLES[t]}
              </button>
            );
          })}
          <span className="dock-sep" aria-hidden="true" />
          <button
            className="tbtn"
            onClick={() => setSettingsOpen(true)}
            title="Settings"
            aria-label="Open settings"
          >
            <GearIcon size={15} />
            <span className="dock-label">Settings</span>
          </button>
          <button
            className="tbtn"
            onClick={() => {
              setInteractive(false);
              setEditing(false);
            }}
            title={`Pass through (${keybinds.toggleInteract}, Esc)`}
            aria-label="Pass through to game"
          >
            <ThroughIcon size={15} />
            <span className="dock-label">Done</span>
          </button>
          <button
            className="tbtn"
            onClick={() => void getCurrentWindow().close()}
            title="Close"
            aria-label="Close"
          >
            <XIcon size={15} />
            <span className="dock-label">Close</span>
          </button>
        </div>
      ))}

      {loggedIn && !coachDismissed && (
        <button
          className="hint-chip"
          onClick={dismissCoach}
          aria-label="Dismiss shortcut hint"
        >
          {keybinds.toggleInteract} to interact · Esc to pass through — click to dismiss
        </button>
      )}

      <div className="toasts" role="status" aria-live="polite">
        {toasts.slice(-1).map((t) => (
          <div
            key={t.id}
            className={`toast toast-${t.kind}`}
          >
            <span>{t.text}</span>
            <button
              className="btn sm"
              onClick={() => dismissToast(t.id)}
              aria-label="Dismiss notification"
            >
              Dismiss
            </button>
            {/missing permission|new permissions/i.test(t.text) && (
              <button
                className="btn sm"
                onClick={() => {
                  dismissToast(t.id);
                  void logout().finally(() => void login());
                }}
              >
                Reconnect
              </button>
            )}
            <button
              className="btn sm"
              onClick={() => void openUrl("https://open.spotify.com")}
            >
              Open Spotify
            </button>
          </div>
        ))}
      </div>

      {(settingsOpen || settingsClosing) && (
          <SettingsModal
            open={settingsOpen || settingsClosing}
        loggedIn={loggedIn}
        preset={preset}
        uiScale={uiScale}
        theme={theme}
        density={density}
        surface={surface}
        corners={corners}
        overlayColor={overlayColor}
        onOverlayColor={setOverlayColor}
        autostart={autostart}
        interactive={interactive}
        clickToSeek={clickToSeek}
        wordKaraoke={wordKaraoke}
        transLang={transLang}
        lyricScale={lyricScale}
        dyslexia={dyslexia}
        previewing={previewing}
        onPreset={previewPreset}
        onApplyPreset={confirmPresetPreview}
        onRevertPreset={cancelPresetPreview}
        scene={scene}
        onScene={switchScene}
        onCyclePreset={cyclePreset}
        streamHideOnPause={stream.hideOnPause}
        streamDimInstead={stream.dimInstead}
        onToggleStreamHide={toggleStreamHide}
        onToggleStreamDim={toggleStreamDim}
        notchHover={notchHover}
        onToggleNotchHover={toggleNotchHover}
        onUiScale={handleUiScale}
        onLyricScale={(v) => {
          const next = Math.min(1.3, Math.max(0.85, v));
          setLyricScale(next);
          try {
            localStorage.setItem("snapify-lyric-scale", String(next));
          } catch {
          }
        }}
        onDyslexia={(v) => {
          setDyslexia(v);
          try {
            localStorage.setItem("snapify-dyslexia", v ? "1" : "0");
          } catch {
          }
        }}
        onTheme={(v) => {
          setTheme(v);
          try {
            localStorage.setItem("snapify-theme", v);
          } catch {
          }
        }}
        onDensity={(v) => {
          setDensity(v);
          try {
            localStorage.setItem("snapify-density", v);
          } catch {
          }
        }}
        onSurface={(v) => {
          setSurface(v);
          try {
            localStorage.setItem("snapify-surface", v);
          } catch {
          }
        }}
        onCorners={(v) => {
          setCorners(v);
          try {
            localStorage.setItem("snapify-corners", v);
          } catch {
          }
        }}
        onAutostart={(v) => {
          setAutostart(v);
          invoke("set_autostart", { enabled: v }).catch((e) => {
            setAutostart(!v);
            flashErr(e instanceof Error ? e.message : String(e));
          });
        }}
        onInteractToggle={() => setInteractive((v) => !v)}
        onEditToggle={() => setEditing((v) => !v)}
        onVisibilityToggle={toggleVisibility}
        editing={editing}
        visible={visible}
        onClickToSeek={setClickToSeek}
        onWordKaraoke={(v) => {
          setWordKaraoke(v);
          try {
            localStorage.setItem("snapify-karaoke", v ? "1" : "0");
          } catch {
          }
        }}
        onTransLang={(v) => {
          setTransLang(v);
          try {
            localStorage.setItem("snapify-translang", v);
          } catch {
          }
        }}
        onResetLayout={() => {
          pushUndoSnapshot();
          previewBaseRef.current = null;
          setPreviewing(false);
          const fresh = defaultLayoutFor(window.innerWidth, window.innerHeight, uiScaleRef.current);
          const panes = clampLayoutToArea(fresh, window.innerWidth, window.innerHeight, uiScaleRef.current).panes;
          setLayout(panes);
          setPreset(fresh.preset);
          persist(panes, fresh.preset);
        }}
        keybinds={keybinds}
        startupErrors={keybindStartup}
        onKeybind={changeKeybind}
        onResetKeybinds={() => void resetKeybinds()}
        appVersion={appVersion}
        update={update}
        onCheckUpdate={() => void checkUpdates()}
        onDownloadUpdate={() => void downloadUpdate()}
        onRestartUpdate={restartUpdate}
        onLogout={() => void logout()}
        onToast={pushToast}
        onClose={closeSettings}
        devices={devices}
        sdkDeviceId={sdkDeviceId}
        activeDeviceId={snap.deviceId}
        activeDeviceName={snap.deviceName}
        onTransfer={transferCb}
        onTransferOverlay={transferOverlayCb}
        onRefreshDevices={fetchDevices}
      />
      )}
    </div>
  );
}
