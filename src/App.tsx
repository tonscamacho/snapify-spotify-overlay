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

const KB_STEP = 8;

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

const FAST_REFETCH_MS = 400;
const CONFIRM_REFETCH_MS = 1500;

function resolveKeyboardPane(panes: PaneState[]): PaneState | null {
  const vis = panes.filter((p) => p.visible);
  if (vis.length === 0) return null;
  const el = document.activeElement as HTMLElement | null;
  const id = el?.closest?.("section[data-pane-id]")?.getAttribute("data-pane-id");
  const hit = id ? vis.find((p) => p.id === id) : undefined;
  if (hit) return hit;
  return vis.reduce((a, b) => (b.z > a.z ? b : a));
}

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
  const [busyPrev, setBusyPrev] = useState(false);
  const [busyPlayPause, setBusyPlayPause] = useState(false);
  const [busyNext, setBusyNext] = useState(false);
  const [pendingAction, setPendingAction] = useState<"play" | "pause" | "next" | "prev" | null>(null);

  const [layout, setLayout] = useState<PaneState[]>([]);
  const [preset, setPreset] = useState("full");
  const [scene, setScene] = useState<SceneName>("game");
  const docRef = useRef<SceneLayout | null>(null);
  const sceneRef = useRef<SceneName>("game");
  const [stream, setStream] = useState<StreamSettings>(() => loadStreamSettings());
  const [streamHidden, setStreamHidden] = useState(false);
  const [undoStack, setUndoStack] = useState<LayoutUndoEntry[]>([]);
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
  const [notchHover, setNotchHover] = useState(() => loadNotchHover());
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
  const [keybindStartup, setKeybindStartup] = useState<string[]>([]);
  const [appVersion, setAppVersion] = useState("");
  const [update, setUpdate] = useState<UpdateStatus>({ kind: "idle" });
  const updateRef = useRef<Update | null>(null);
  const updateBusyRef = useRef(false);

  const trackIdRef = useRef<string | null>(null);
  const snapRef = useRef<PlayerSnapshot>(EMPTY_SNAP);
  const uiScaleRef = useRef(uiScale);
  const historyStoreRef = useRef(emptyStore());
  const historyIndexRef = useRef<Set<string>>(new Set());
  const historyAnchorRef = useRef<{ uri: string; firstSeen: number; playedAt: number } | null>(null);

  useEffect(() => {
    snapRef.current = snap;
  }, [snap]);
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
  const kbBurstRef = useRef(false);
  const kbBurstTimer = useRef(0);
  const mutePrevRef = useRef<number | null>(null);
  const handleUndoElRef = useRef<unknown>(null);

  const persist = useCallback((panes: PaneState[], name: string) => {
    const base = docRef.current ?? defaultSceneLayout();
    const next = setActiveSlot({ ...base, activeScene: sceneRef.current }, panes, name);
    docRef.current = next;
    saveSceneLayout(next);
  }, []);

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

  const pushUndoSnapshot = useCallback(() => {
    const snap: LayoutUndoEntry = {
      panes: clonePanes(layoutRef.current),
      preset: presetRef.current,
    };
    setUndoStack((prev) => pushLayoutUndo(prev, snap));
  }, []);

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

  const flashGuides = useCallback((v: number[], h: number[]) => {
    setGuides({ v, h });
    if (guidesTimer.current) window.clearTimeout(guidesTimer.current);
    guidesTimer.current = window.setTimeout(() => setGuides({ v: [], h: [] }), 600);
  }, []);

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
    setToasts([{ id, kind, text }]);
    window.setTimeout(() => {
      setToasts((t) => t.filter((x) => x.id !== id));
    }, 6500);
  }, []);

  const closeSettings = useCallback(() => {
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

  const toggleVisibility = useCallback(() => {
    void invoke("toggle_visibility").catch(() => {
    });
  }, []);

  const flashErr = useCallback(
    (m: string) => {
      pushToast("error", m);
    },
    [pushToast],
  );

  const degradedRef = useRef(false);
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
    const seq = expectedSeq ?? snapSeq.current;
    try {
      const raw = await invoke<unknown>("get_player");
      if (seq !== snapSeq.current) return true;
      const parsed = parsePlayer(raw);
      setSnap(parsed);
      noteRecovered();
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
      const m = e instanceof Error ? e.message : String(e);
      if (toThrottleError(m)) {
        noteDegraded(m);
        setQueue((prev) => ({ current: prev.current, upcoming: prev.upcoming.slice(0, 10) }));
      }
    } finally {
      setQueueLoading(false);
    }
  }, [noteDegraded]);

  const fetchDevices = useCallback(async () => {
    try {
      setDevices(await api.devices());
    } catch {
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
    const healed = healPanesForDockForWidth(clamped.panes, w, uiScaleRef.current);
    const final = clampLayoutToArea(
      { version: 3, preset: slot.preset, panes: healed },
      w,
      hgt,
      uiScaleRef.current,
    );
    setLayout(final.panes);
    setPreset(slot.preset);
    persist(final.panes, slot.preset);
    invoke<boolean>("autostart_state").then(setAutostart).catch(() => {});
    invoke<unknown>("get_keybinds")
      .then((raw) => {
        const next = coerceKeybinds(raw);
        keybindsRef.current = next;
        setKeybinds(next);
      })
      .catch(() => {});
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

  const snapSeq = useRef(0);
  const gateRef = useRef<ActionGate | null>(null);
  if (!gateRef.current) gateRef.current = new ActionGate();
  const runRef = useRef<(fn: () => Promise<unknown>, opts?: RunOpts) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const rollbackRef = useRef<{
    seq: number;
    snap: PlayerSnapshot;
    queue: { current: QueueItem | null; upcoming: QueueItem[] };
  } | null>(null);
  const transferInflightRef = useRef(false);
  const postTransferRef = useRef<(() => void) | null>(null);
  const postTransferToastedRef = useRef(false);
  const confirmTimers = useRef<number[]>([]);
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

  const resizeClampTimer = useRef(0);
  const queueResizeClamp = useCallback(() => {
    if (resizeClampTimer.current) window.clearTimeout(resizeClampTimer.current);
    resizeClampTimer.current = window.setTimeout(() => {
      resizeClampTimer.current = 0;
      if (dragRef.current) return;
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
  const confirmFetch = useCallback(
    async (mySeq: number, isFinal: boolean) => {
      if (mySeq !== snapSeq.current) return;
      if (!document.hidden) {
        const ok = await fetchPlayer(mySeq);
        if (mySeq !== snapSeq.current) return;
        if (ok || isFinal) setPendingAction(null);
      } else if (isFinal) {
        if (mySeq === snapSeq.current) setPendingAction(null);
      }
    },
    [fetchPlayer],
  );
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
        gate?.parkTrailing(slot, () => runRef.current(fn, opts));
        return;
      }
      const setSlot = (v: boolean) => {
        if (slot === "playPause") setBusyPlayPause(v);
        else if (slot === "next") setBusyNext(v);
        else if (slot === "prev") setBusyPrev(v);
      };
      setSlot(true);
      const mySeq = ++snapSeq.current;
      rollbackRef.current = { seq: mySeq, snap: snapRef.current, queue: queueRef.current };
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
        scheduleConfirm(mySeq);
      } catch (e) {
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

  const playCb = useCallback(
    () =>
      void (async () => {
        const seed = (snapRef.current.volume ?? 50) / 100;
        let target = snapRef.current.deviceId;
        if (!target && sdkDeviceId && isSdkReady()) target = sdkDeviceId;
        if (!target) {
          target = await ensurePlayer(seed);
          if (target) setSdkDeviceId((cur) => cur ?? target);
        }
        setSdkVolume(seed);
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
      pushUndoSnapshot();
      previewBaseRef.current = null;
      setPreviewing(false);
      setLayout((l) => {
        const panes = togglePaneVisibility(l, type);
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
      requestAnimationFrame(() => {
        void reportOverlayRegions();
      });
    },
    [persist, pushUndoSnapshot],
  );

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

  const toggleNotchHover = useCallback(() => {
    setNotchHover((v) => {
      const next = !v;
      saveNotchHover(next);
      return next;
    });
  }, []);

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

  useEffect(() => {
    if (!loggedIn || !editing || !notchHover) return;
    const onMove = (e: MouseEvent) => {
      if (e.clientY <= 12) revealNotch();
      else if (e.clientY > 160) hideNotch();
    };
    window.addEventListener("mousemove", onMove);
    return () => window.removeEventListener("mousemove", onMove);
  }, [loggedIn, editing, notchHover, revealNotch, hideNotch]);

  useEffect(() => {
    if ((!editing || !notchHover) && notchRevealed) setNotchRevealed(false);
  }, [editing, notchHover, notchRevealed]);

  const openQueueContext = useCallback(
    (entry: BrowseEntry) => {
      if (!layout.some((p) => p.type === "browse" && p.visible)) togglePaneType("browse");
      setBrowse((s) => ({ ...s, stack: [...s.stack, entry] }));
    },
    [layout, togglePaneType],
  );

  const queueBrowseCb = useCallback(() => {
    if (layoutRef.current.some((p) => p.type === "browse" && p.visible)) return;
    pushUndoSnapshot();
    previewBaseRef.current = null;
    setPreviewing(false);
    setLayout((l) => {
      const panes = revealPaneType(l, "browse");
      if (panes === l) return l;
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

  const beginDrag = (e: React.PointerEvent, id: string, kind: "move" | Handle) => {
    if (!editing) return;
    e.stopPropagation();
    const pane = layout.find((x) => x.id === id);
    if (!pane) return;
    pushUndoSnapshot();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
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
        m.x = Math.min(m.x, Math.max(0, Math.round(areaW - m.w)));
        m.y = Math.min(m.y, Math.max(0, Math.round(areaH - m.h)));
      } else {
        let nx = d.origX;
        let ny = d.origY;
        let nw = d.origW;
        let nh = d.origH;
        if (d.kind.includes("e")) {
          nw = Math.max(min.w, Math.round(d.origW + dx));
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
      setOverlayDragCover(false);
      void reportOverlayRegions();
    }
  };

  useEffect(() => {
    if (!editing && dragRef.current) {
      dragRef.current = null;
      if (dragPending.current) dragPending.current = null;
      setGuides({ v: [], h: [] });
      setOverlayDragCover(false);
      void reportOverlayRegions();
    }
  }, [editing]);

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

  const effStageW = viewport.w / (uiScale || 1);
  const effStageH = viewport.h / (uiScale || 1);
  const stageNarrow = effStageW < 480;
  const stageShort = effStageH < 420;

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
