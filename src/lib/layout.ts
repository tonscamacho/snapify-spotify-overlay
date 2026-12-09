import type {
  LayoutState,
  LayoutUndoEntry,
  PaneState,
  PaneType,
  SceneLayout,
  SceneName,
  SceneSlot,
} from "./types";

const KEY = "snapify-layout-v3";
export const SNAP_EDGE = 8;
export const SNAP_ZONE = 16;
export const CAPTION_SHIELD_W = 154;
export const CAPTION_SHIELD_H = 44;

export const UI_SCALE_MIN = 0.85;
export const UI_SCALE_MAX = 1.3;

export const CAPTION_ZONE_W = Math.ceil(CAPTION_SHIELD_W / UI_SCALE_MIN);
export const CAPTION_ZONE_H = Math.ceil(CAPTION_SHIELD_H / UI_SCALE_MIN);

export function intersectsCaptionZone(x: number, y: number, w: number, areaW: number): boolean {
  return x + w > areaW - CAPTION_ZONE_W && y < CAPTION_ZONE_H;
}
export const DEFAULT_OPACITY = 0.92;
export const MIN_W = 240;
export const MIN_H = 120;

export const PANE_MIN: Record<PaneType, { w: number; h: number }> = {
  player: { w: 280, h: 120 },
  lyrics: { w: 280, h: 200 },
  queue: { w: 260, h: 180 },
  visualizer: { w: 260, h: 170 },
  browse: { w: 300, h: 340 },
  profile: { w: 320, h: 420 },
};

export function getPaneMin(type: PaneType): { w: number; h: number } {
  return PANE_MIN[type] ?? { w: MIN_W, h: MIN_H };
}

export const COMPACT_PANE_MIN: Record<PaneType, { w: number; h: number }> = {
  player: { w: 200, h: 120 },
  lyrics: { w: 200, h: 140 },
  queue: { w: 200, h: 132 },
  visualizer: { w: 200, h: 120 },
  browse: { w: 220, h: 140 },
  profile: { w: 220, h: 140 },
};

export function getCompactPaneMin(type: PaneType): { w: number; h: number } {
  return COMPACT_PANE_MIN[type] ?? { w: MIN_W, h: MIN_H };
}

export const PLAYER_FULL_H = 190;

export const COMPACT_W = 360;

export const SMALL_WINDOW_W = 640;

export function isCompactPane(w: number, h: number, type: PaneType): boolean {
  const full = getPaneMin(type);
  const floorH = type === "player" ? PLAYER_FULL_H : full.h;
  return w < COMPACT_W || h < floorH;
}

export function clampUiScale(k: unknown): number {
  const n = typeof k === "number" && Number.isFinite(k) ? k : 1;
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, n));
}

export function effectiveArea(
  areaW: number,
  areaH: number,
  uiScale = 1,
): { w: number; h: number } {
  const k = clampUiScale(uiScale) || 1;
  return { w: areaW / k, h: areaH / k };
}

function pane(id: string, type: PaneType, x: number, y: number, w: number, h: number, z: number): PaneState {
  return { id, type, x, y, w, h, opacity: DEFAULT_OPACITY, visible: true, collapsed: false, z };
}

export const PRESETS: Record<string, () => LayoutState> = {
  minimal: () => ({
    version: 3,
    preset: "minimal",
    panes: [pane("player", "player", 24, 24, 340, 196, 1)],
  }),
  full: () => ({
    version: 3,
    preset: "full",
    panes: [
      pane("player", "player", 24, 24, 340, 236, 1),
      pane("queue", "queue", 376, 24, 300, 236, 2),
    ],
  }),
  lyrics: () => ({
    version: 3,
    preset: "lyrics",
    panes: [
      pane("lyrics", "lyrics", 24, 24, 420, 380, 1),
      pane("player", "player", 24, 416, 420, 190, 2),
    ],
  }),
  spotlight: () => ({
    version: 3,
    preset: "spotlight",
    panes: [
      pane("player", "player", 24, 24, 340, 250, 1),
      pane("visualizer", "visualizer", 376, 24, 340, 250, 2),
      pane("lyrics", "lyrics", 24, 286, 692, 320, 3),
    ],
  }),
};

export const LAYOUT_UNDO_DEPTH = 20;

export function clonePanes(panes: PaneState[]): PaneState[] {
  return panes.map((p) => ({ ...p }));
}

export function pushLayoutUndo(
  stack: LayoutUndoEntry[],
  entry: LayoutUndoEntry,
  cap: number = LAYOUT_UNDO_DEPTH,
): LayoutUndoEntry[] {
  const next = [...stack, { panes: clonePanes(entry.panes), preset: entry.preset }];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

export function newPaneForType(panes: PaneState[], type: PaneType, id?: string): PaneState {
  const z = panes.reduce((m, x) => Math.max(m, x.z), 0) + 1;
  const n = panes.length;
  const min = getPaneMin(type);
  const defaultW = type === "browse" ? 400 : Math.max(min.w, type === "lyrics" ? 420 : 340);
  return {
    id: id ?? `${type}-${Date.now() % 100000}`,
    type,
    x: 40 + n * 32,
    y: 40 + n * 32,
    w: defaultW,
    h: Math.max(min.h, type === "lyrics" ? 380 : type === "browse" ? 480 : 230),
    opacity: DEFAULT_OPACITY,
    visible: true,
    collapsed: false,
    z,
  };
}

export function togglePaneVisibility(
  panes: PaneState[],
  type: PaneType,
  id?: string,
): PaneState[] {
  const existing = panes.find((x) => x.type === type);
  if (existing) {
    return panes.map((x) =>
      x.type === type ? { ...x, visible: !x.visible } : { ...x },
    );
  }
  return [...panes.map((p) => ({ ...p })), newPaneForType(panes, type, id)];
}

export function revealPaneType(
  panes: PaneState[],
  type: PaneType,
  id?: string,
): PaneState[] {
  const existing = panes.find((x) => x.type === type);
  if (existing) {
    if (existing.visible) return panes;
    return panes.map((x) =>
      x.type === type ? { ...x, visible: true } : { ...x },
    );
  }
  return [...panes.map((p) => ({ ...p })), newPaneForType(panes, type, id)];
}

export function defaultLayout(): LayoutState {
  return PRESETS.full();
}

export function defaultLayoutFor(areaW: number, areaH: number, uiScale = 1): LayoutState {
  const eff = effectiveArea(areaW, areaH, uiScale);
  const ew = Math.floor(eff.w);
  const eh = Math.floor(eff.h);
  if (ew < SMALL_WINDOW_W) {
    const m = 8;
    const availW = Math.max(0, ew - m * 2);
    const cb = getCompactPaneMin("browse");
    const cp = getCompactPaneMin("player");
    const pw = Math.min(340, availW);
    const phRaw = Math.min(170, Math.max(cp.h, eh - m * 2 - cb.h - m));
    const py = intersectsCaptionZone(m, m, pw, ew) ? CAPTION_ZONE_H : m;
    const ph = Math.max(0, phRaw - (py - m));
    const by = py + ph + m;
    return {
      version: 3,
      preset: "compact",
      panes: [
        {
          id: "player",
          type: "player",
          x: m,
          y: py,
          w: pw,
          h: Math.max(0, ph),
          opacity: DEFAULT_OPACITY,
          visible: true,
          z: 2,
        },
        {
          id: "browse",
          type: "browse",
          x: m,
          y: by,
          w: availW,
          h: Math.max(0, eh - by - m),
          opacity: DEFAULT_OPACITY,
          visible: true,
          z: 1,
        },
      ],
    };
  }
  const W = Math.max(800, ew);
  const H = Math.max(600, eh);
  const lyricsW = 420;
  const playerW = 360;
  const playerH = 230;
  const lyricsH = Math.min(420, H - 48);
  return {
    version: 3,
    preset: "full",
    panes: [
      {
        id: "lyrics",
        type: "lyrics",
        x: Math.max(0, W - lyricsW - 24),
        y: CAPTION_ZONE_H,
        w: lyricsW,
        h: lyricsH,
        opacity: DEFAULT_OPACITY,
        visible: true,
        z: 1,
      },
      {
        id: "player",
        type: "player",
        x: Math.max(0, W - playerW - 24),
        y: Math.max(0, H - playerH - 24),
        w: playerW,
        h: playerH,
        opacity: DEFAULT_OPACITY,
        visible: true,
        z: 2,
      },
    ],
  };
}

export const DOCK_REF_W = 1920;
export const DOCK_TOP = 12;
export const DOCK_MAX_W = 1000;
export const DOCK_CLEAR_Y = 96;
export const DOCK_DEOVERLAP_GAP = 8;

export function dockColumnFor(refW: number = DOCK_REF_W): { x: number; w: number } {
  const w = Math.min(refW * 0.94, DOCK_MAX_W);
  return { x: (refW - w) / 2, w };
}

export function dockColumnForWidth(stageW: number): { x: number; w: number } {
  const safe = Number.isFinite(stageW) && stageW > 0 ? stageW : DOCK_REF_W;
  const w = Math.min(safe * 0.94, DOCK_MAX_W);
  return { x: (safe - w) / 2, w };
}

function rectsOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export function clearDockRow(panes: PaneState[]): PaneState[] {
  const dock = dockColumnFor();
  return panes.map((p) => {
    if (p.visible === false) return { ...p };
    if (p.y >= DOCK_CLEAR_Y) return { ...p };
    if (!(p.x < dock.x + dock.w && dock.x < p.x + p.w)) return { ...p };
    return { ...p, y: DOCK_CLEAR_Y };
  });
}

export function deoverlapPanes(
  panes: PaneState[],
  gap: number = DOCK_DEOVERLAP_GAP,
): PaneState[] {
  const out = panes.map((p) => ({ ...p }));
  for (let pass = 0; pass < out.length; pass++) {
    let moved = false;
    for (let i = 0; i < out.length; i++) {
      const p = out[i];
      if (p.visible === false) continue;
      for (let j = 0; j < i; j++) {
        const q = out[j];
        if (q.visible === false) continue;
        if (rectsOverlap(p, q)) {
          p.y = q.y + q.h + gap;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
  return out;
}

export function healPanesForDock(panes: PaneState[]): PaneState[] {
  return deoverlapPanes(clearDockRow(panes));
}

export function clearDockRowForWidth(
  panes: PaneState[],
  stageW: number,
  uiScale = 1,
): PaneState[] {
  const k = Number.isFinite(uiScale) && uiScale > 0 ? uiScale : 1;
  const effW = stageW / k;
  if (effW < 480) return panes.map((p) => ({ ...p }));
  const css = dockColumnForWidth(stageW);
  const dock = { x: css.x / k, w: css.w / k };
  return panes.map((p) => {
    if (p.visible === false) return { ...p };
    if (p.y >= DOCK_CLEAR_Y) return { ...p };
    if (!(p.x < dock.x + dock.w && dock.x < p.x + p.w)) return { ...p };
    return { ...p, y: DOCK_CLEAR_Y };
  });
}

export function healPanesForDockForWidth(
  panes: PaneState[],
  stageW: number,
  uiScale = 1,
): PaneState[] {
  return deoverlapPanes(clearDockRowForWidth(panes, stageW, uiScale));
}

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function coercePane(raw: Partial<PaneState>, z: number): PaneState | null {
  const types = ["player", "lyrics", "queue", "visualizer", "browse", "profile"];
  if (!raw || typeof raw.id !== "string" || !types.includes(raw.type as string)) return null;
  const min = getPaneMin(raw.type as PaneType);
  return {
    id: raw.id,
    type: raw.type as PaneState["type"],
    x: Math.max(0, Math.round(num(raw.x, 24))),
    y: Math.max(0, Math.round(num(raw.y, 24))),
    w: Math.max(min.w, Math.round(num(raw.w, 340))),
    h: Math.max(min.h, Math.round(num(raw.h, 220))),
    opacity: Math.min(1, Math.max(0.4, num(raw.opacity, DEFAULT_OPACITY))),
    visible: raw.visible !== false,
    collapsed: raw.collapsed === true,
    z: num(raw.z, z),
  };
}

function coerceLayout(parsed: unknown): LayoutState | null {
  if (!parsed || typeof parsed !== "object") return null;
  const l = parsed as Partial<LayoutState>;
  if (!Array.isArray(l.panes) || l.panes.length === 0) return null;
  const panes: PaneState[] = [];
  l.panes.forEach((p, i) => {
    const c = coercePane(p as Partial<PaneState>, i + 1);
    if (c) panes.push(c);
  });
  if (panes.length === 0) return null;
  return {
    version: 3,
    preset: typeof l.preset === "string" && l.preset ? l.preset : "custom",
    panes: healPanesForDock(panes),
  };
}

export function loadLayout(): LayoutState | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    return coerceLayout(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function saveLayout(layout: LayoutState): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...layout, version: 3 }));
  } catch {
  }
}


export const SCENE_NAMES: SceneName[] = ["game", "focus", "stream"];

export const SCENE_LABELS: Record<SceneName, string> = {
  game: "Game",
  focus: "Focus",
  stream: "Stream",
};

export const SCENE_PRESETS: Record<SceneName, string> = {
  game: "minimal",
  focus: "lyrics",
  stream: "full",
};

export const STREAM_HIDE_DELAY_MS = 2500;

export const EXPANDED_COMPACT_H = 68;

function isSceneName(v: unknown): v is SceneName {
  return v === "game" || v === "focus" || v === "stream";
}

function coerceSceneSlot(raw: unknown): SceneSlot | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as { preset?: unknown; panes?: unknown };
  if (!Array.isArray(s.panes) || s.panes.length === 0) return null;
  const panes: PaneState[] = [];
  s.panes.forEach((p, i) => {
    const c = coercePane(p as Partial<PaneState>, i + 1);
    if (c) panes.push(c);
  });
  if (panes.length === 0) return null;
  return {
    preset: typeof s.preset === "string" && s.preset ? s.preset : "custom",
    panes: healPanesForDock(panes),
  };
}

export function defaultScenes(): Record<SceneName, SceneSlot> {
  const take = (name: SceneName): SceneSlot => {
    const factory = PRESETS[SCENE_PRESETS[name]] ?? PRESETS.minimal;
    const l = factory();
    return { preset: l.preset, panes: clonePanes(l.panes) };
  };
  return { game: take("game"), focus: take("focus"), stream: take("stream") };
}

export function defaultSceneLayout(): SceneLayout {
  return { version: 4, activeScene: "game", scenes: defaultScenes() };
}

export function defaultSceneLayoutFor(areaW: number, areaH: number): SceneLayout {
  const first = defaultLayoutFor(areaW, areaH);
  const factories = defaultScenes();
  return {
    version: 4,
    activeScene: "game",
    scenes: {
      game: { preset: first.preset, panes: clonePanes(first.panes) },
      focus: factories.focus,
      stream: factories.stream,
    },
  };
}

export function migrateV3ToV4(v3: LayoutState): SceneLayout {
  const slot = (preset: string, panes: PaneState[]): SceneSlot => ({
    preset,
    panes: healPanesForDock(clonePanes(panes)),
  });
  return {
    version: 4,
    activeScene: "game",
    scenes: {
      game: slot(v3.preset, v3.panes),
      focus: slot(v3.preset, v3.panes),
      stream: slot(v3.preset, v3.panes),
    },
  };
}

function coerceSceneLayout(parsed: unknown): SceneLayout | null {
  if (!parsed || typeof parsed !== "object") return null;
  const d = parsed as Partial<SceneLayout> & Partial<LayoutState>;
  if (d.version === 4 && d.scenes && typeof d.scenes === "object") {
    const scenes = d.scenes as Record<string, unknown>;
    const game = coerceSceneSlot(scenes["game"]);
    const focus = coerceSceneSlot(scenes["focus"]);
    const stream = coerceSceneSlot(scenes["stream"]);
    if (!game && !focus && !stream) return null;
    const fallback = defaultScenes();
    return {
      version: 4,
      activeScene: isSceneName(d.activeScene) ? d.activeScene : "game",
      scenes: {
        game: game ?? fallback.game,
        focus: focus ?? fallback.focus,
        stream: stream ?? fallback.stream,
      },
    };
  }
  const v3 = coerceLayout(parsed);
  return v3 ? migrateV3ToV4(v3) : null;
}

export function loadSceneLayout(): SceneLayout | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    return coerceSceneLayout(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function saveSceneLayout(doc: SceneLayout): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...doc, version: 4 }));
  } catch {
  }
}

export function getSceneSlot(
  doc: SceneLayout,
  name: SceneName,
): SceneSlot {
  return doc.scenes[name];
}

export function setActiveSlot(
  doc: SceneLayout,
  panes: PaneState[],
  preset: string,
): SceneLayout {
  return {
    version: 4,
    activeScene: doc.activeScene,
    scenes: {
      ...doc.scenes,
      [doc.activeScene]: { preset, panes: clonePanes(panes) },
    },
  };
}

export function togglePaneCollapsed(panes: PaneState[], id: string): PaneState[] {
  return panes.map((x) =>
    x.id === id ? { ...x, collapsed: !(x.collapsed === true) } : { ...x },
  );
}

export const STREAM_KEY = "snapify-stream";

export interface StreamSettings {
  hideOnPause: boolean;
  dimInstead: boolean;
}

export const DEFAULT_STREAM: StreamSettings = {
  hideOnPause: false,
  dimInstead: false,
};

export function loadStreamSettings(): StreamSettings {
  try {
    const raw = localStorage.getItem(STREAM_KEY);
    if (!raw) return { ...DEFAULT_STREAM };
    const v = JSON.parse(raw) as Partial<StreamSettings>;
    return {
      hideOnPause: v.hideOnPause === true,
      dimInstead: v.dimInstead === true,
    };
  } catch {
    return { ...DEFAULT_STREAM };
  }
}

export function saveStreamSettings(s: StreamSettings): void {
  try {
    localStorage.setItem(
      STREAM_KEY,
      JSON.stringify({ hideOnPause: s.hideOnPause === true, dimInstead: s.dimInstead === true }),
    );
  } catch {
  }
}

export const NOTCH_HOVER_KEY = "snapify-notch-hover";

export function loadNotchHover(): boolean {
  try {
    return localStorage.getItem(NOTCH_HOVER_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveNotchHover(on: boolean): void {
  try {
    localStorage.setItem(NOTCH_HOVER_KEY, on ? "1" : "0");
  } catch {
  }
}

export function clampPaneToArea(
  p: PaneState,
  areaW: number,
  areaH: number,
): PaneState {
  const full = getPaneMin(p.type);
  const cmin = getCompactPaneMin(p.type);
  const W = Math.floor(areaW);
  const H = Math.floor(areaH);
  const availW = W - 16;
  const availH = H - 16;
  const floorW = availW < full.w ? Math.min(cmin.w, Math.max(0, availW)) : full.w;
  const floorH = availH < full.h ? Math.min(cmin.h, Math.max(0, availH)) : full.h;
  const w = Math.min(Math.max(floorW, Math.round(p.w)), Math.max(floorW, availW));
  const h = Math.min(Math.max(floorH, Math.round(p.h)), Math.max(floorH, availH));
  const x = Math.min(Math.max(0, Math.round(p.x)), Math.max(0, W - w));
  let y = Math.min(Math.max(0, Math.round(p.y)), Math.max(0, H - h));
  if (intersectsCaptionZone(x, y, w, W) && H - h >= CAPTION_ZONE_H) {
    y = CAPTION_ZONE_H;
  }
  return {
    ...p,
    w,
    h,
    x,
    y,
  };
}

export function clampLayoutToArea(
  layout: LayoutState,
  areaW: number,
  areaH: number,
  uiScale = 1,
): LayoutState {
  const k = uiScale || 1;
  const panes = layout.panes.map((p) => clampPaneToArea(p, areaW / k, areaH / k));
  return { ...layout, panes };
}

export interface SnapResult {
  x: number;
  y: number;
  v: number[];
  h: number[];
}

function snapValue(value: number, targets: { at: number }[], threshold: number): { at: number; line: number | null } {
  const v = Math.round(value);
  for (const t of targets) {
    if (Math.abs(v - t.at) <= threshold) return { at: t.at, line: t.at };
  }
  return { at: v, line: null };
}

export function snapMove(
  moving: PaneState,
  siblings: PaneState[],
  areaW: number,
  areaH: number,
): SnapResult {
  const xs = [{ at: 0 }, { at: Math.max(0, Math.round(areaW - moving.w)) }];
  const ys = [{ at: 0 }, { at: Math.max(0, Math.round(areaH - moving.h)) }];
  for (const s of siblings) {
    if (!s.visible || s.id === moving.id) continue;
    xs.push({ at: Math.round(s.x) }, { at: Math.round(s.x + s.w) }, { at: Math.round(s.x - moving.w) }, {
      at: Math.round(s.x + s.w - moving.w),
    });
    ys.push({ at: Math.round(s.y) }, { at: Math.round(s.y + s.h) }, { at: Math.round(s.y - moving.h) }, {
      at: Math.round(s.y + s.h - moving.h),
    });
  }
  const sx = snapValue(moving.x, xs, SNAP_EDGE);
  let x = sx.at;
  const v: number[] = sx.line !== null ? [sx.line] : [];
  if (sx.line === null) {
    const zone = snapValue(moving.x, [
      { at: Math.round(areaW / 2 - moving.w / 2) },
      { at: Math.round(areaW / 3 - moving.w / 2) },
      { at: Math.round((2 * areaW) / 3 - moving.w / 2) },
    ], SNAP_ZONE);
    x = zone.at;
    if (zone.line !== null) v.push(zone.line);
  }
  const cornerX = intersectsCaptionZone(x, 0, moving.w, areaW);
  if (cornerX) ys[0] = { at: CAPTION_ZONE_H };
  const sy = snapValue(moving.y, ys, SNAP_EDGE);
  let y = sy.at;
  const h: number[] = sy.line !== null ? [sy.line] : [];
  if (sy.line === null) {
    const zone = snapValue(moving.y, [
      { at: Math.round(areaH / 2 - moving.h / 2) },
      { at: Math.round(areaH / 3 - moving.h / 2) },
    ], SNAP_ZONE);
    y = zone.at;
    if (zone.line !== null) h.push(zone.line);
  }
  if (cornerX && y < CAPTION_ZONE_H && areaH - moving.h >= CAPTION_ZONE_H) {
    y = CAPTION_ZONE_H;
    for (let i = 0; i < h.length; i++) {
      if (h[i] < CAPTION_ZONE_H) h[i] = CAPTION_ZONE_H;
    }
  }
  return { x: Math.max(0, x), y: Math.max(0, y), v, h };
}

export interface ResizeSnap {
  x: number;
  y: number;
  w: number;
  h: number;
  gv: number[];
  gh: number[];
}

export function snapSize(
  moving: PaneState,
  siblings: PaneState[],
  areaW: number,
  areaH: number,
  edges: { east: boolean; south: boolean; west: boolean; north: boolean },
): ResizeSnap {
  const gv: number[] = [];
  const gh: number[] = [];
  let { x, y, w, h: hh } = moving;
  const min = getPaneMin(moving.type);
  const rightTargets = [{ at: Math.round(areaW) }];
  const bottomTargets = [{ at: Math.round(areaH) }];
  const leftTargets = [{ at: 0 }];
  const topTargets = [{ at: 0 }];
  for (const s of siblings) {
    if (!s.visible || s.id === moving.id) continue;
    rightTargets.push({ at: Math.round(s.x) }, { at: Math.round(s.x + s.w) });
    bottomTargets.push({ at: Math.round(s.y) }, { at: Math.round(s.y + s.h) });
    leftTargets.push({ at: Math.round(s.x) }, { at: Math.round(s.x + s.w) });
    topTargets.push({ at: Math.round(s.y) }, { at: Math.round(s.y + s.h) });
  }
  if (edges.east) {
    const s = snapValue(x + w, rightTargets, SNAP_EDGE);
    if (s.line !== null) {
      w = Math.max(min.w, s.at - x);
      gv.push(s.line);
    }
  }
  if (edges.south) {
    const s = snapValue(y + hh, bottomTargets, SNAP_EDGE);
    if (s.line !== null) {
      hh = Math.max(min.h, s.at - y);
      gh.push(s.line);
    }
  }
  if (edges.west) {
    const s = snapValue(x, leftTargets, SNAP_EDGE);
    if (s.line !== null) {
      const right = x + w;
      x = Math.min(s.at, right - min.w);
      w = right - x;
      gv.push(s.line);
    }
  }
  if (edges.north) {
    if (intersectsCaptionZone(x, 0, w, areaW)) topTargets[0] = { at: CAPTION_ZONE_H };
    const s = snapValue(y, topTargets, SNAP_EDGE);
    if (s.line !== null) {
      const bottom = y + hh;
      y = Math.min(s.at, bottom - min.h);
      hh = bottom - y;
      gh.push(s.line);
    }
  }
  if (intersectsCaptionZone(x, y, w, areaW)) {
    if (edges.north) {
      const bottom = y + hh;
      hh = Math.max(min.h, bottom - CAPTION_ZONE_H);
      y = Math.max(CAPTION_ZONE_H, bottom - hh);
    } else if (areaH - hh >= CAPTION_ZONE_H) {
      y = CAPTION_ZONE_H;
    }
    if (y >= CAPTION_ZONE_H) {
      for (let i = 0; i < gh.length; i++) {
        if (gh[i] < CAPTION_ZONE_H) gh[i] = CAPTION_ZONE_H;
      }
    }
  }
  return { x, y, w, h: hh, gv, gh };
}
