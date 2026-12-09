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
/** Caption shield size in CSS px: the painted dead corner at the window
 *  top-right. Rendered outside the uiScale zoom wrapper, so its painted
 *  size is exactly this at every uiScale. The behind-window 3-button
 *  caption cluster runs ~138x32, so the shield adds 16 px width and
 *  12 px height of margin. */
export const CAPTION_SHIELD_W = 154;
export const CAPTION_SHIELD_H = 44;

/** Supported uiScale range. Single source for the clamp and for the
 *  caption-zone derivation below. */
export const UI_SCALE_MIN = 0.85;
export const UI_SCALE_MAX = 1.3;

/** Logical caption-zone reserve (logical px) at the window top-right.
 *  Panes live in logical coordinates under the zoom wrapper while the
 *  shield paints at fixed CSS px outside it, so the reserve must cover
 *  the shield at the smallest supported scale, where one logical px
 *  paints fewest CSS px: ceil(154 / 0.85) = 182 wide, ceil(44 / 0.85) =
 *  52 high. At larger scales the reserve is conservative (panes stand
 *  a bit further from the corner than the painted shield needs). */
export const CAPTION_ZONE_W = Math.ceil(CAPTION_SHIELD_W / UI_SCALE_MIN);
export const CAPTION_ZONE_H = Math.ceil(CAPTION_SHIELD_H / UI_SCALE_MIN);

/** True when a rect starting at x,y intrudes on the caption zone in an
 *  area of the given width. Pure. */
export function intersectsCaptionZone(x: number, y: number, w: number, areaW: number): boolean {
  return x + w > areaW - CAPTION_ZONE_W && y < CAPTION_ZONE_H;
}
export const DEFAULT_OPACITY = 0.92;
/** Global fallback floor for unknown pane types. */
export const MIN_W = 240;
export const MIN_H = 120;

/** Content floors per pane type. One global minimum forced dead
 *  space in small panes and clipping in browse, so each pane gets
 *  the smallest size its own chrome can survive. The player drag floor
 *  is 120: heights 120-190 rest on the mini card (see PLAYER_FULL_H),
 *  so the full card never has to survive below its own threshold. */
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

/** Compact content floors (Track A). When the stage itself is smaller than
 *  the full PANE_MIN, clampPaneToArea yields down to these instead of
 *  overflowing the stage; the App marks such panes data-compact so CSS
 *  sheds cover art and secondary metadata first. */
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

/** Full-player content threshold (Track A, 2.5.3): at or below this
 *  height an EXPANDED player swaps the full card for the mini
 *  (floor-inclusive), even though the drag floor (PANE_MIN.player.h)
 *  sits lower at 120. Keeping the swap on the content size — not the
 *  drag minimum — means 120-190 always rests on the mini with no clip,
 *  and compact shedding keeps its old reach. */
export const PLAYER_FULL_H = 190;

/** Compact width breakpoint: below 360 px a pane sheds cover art first,
 *  then secondary metadata. Height compactness is per-type (below the
 *  pane's own full minimum height). */
export const COMPACT_W = 360;

/** Windows under 640 px logical width never take the full preset. */
export const SMALL_WINDOW_W = 640;

/** True when a pane box is squeezed below its comfortable chrome. The App
 *  reflects this as data-compact so CSS (which cannot query height) can
 *  shed secondary chrome. The player reads against PLAYER_FULL_H (the
 *  full card's threshold), not the 120 drag floor, so 120-190 keeps the
 *  same shedding it had when 190 was the minimum. Pure. */
export function isCompactPane(w: number, h: number, type: PaneType): boolean {
  const full = getPaneMin(type);
  const floorH = type === "player" ? PLAYER_FULL_H : full.h;
  return w < COMPACT_W || h < floorH;
}

/** Clamp a uiScale into the supported 0.85–1.30 range. Pure. */
export function clampUiScale(k: unknown): number {
  const n = typeof k === "number" && Number.isFinite(k) ? k : 1;
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, n));
}

/** Logical stage area for a CSS-pixel window at a uiScale. Layout state
 *  stays in logical px while the stage renders under a zoom wrapper, so
 *  presets and tiers always decide on these divided dims. Pure. */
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

/** Maximum layout-undo steps kept. Ctrl+Z in edit mode pops the last. */
export const LAYOUT_UNDO_DEPTH = 20;

/** Deep copy so undo snapshots never alias live pane objects. */
export function clonePanes(panes: PaneState[]): PaneState[] {
  return panes.map((p) => ({ ...p }));
}

/** Push a snapshot, dropping the oldest entries past the cap. Pure: the
 *  input stack and entry panes are copied, never mutated or aliased. */
export function pushLayoutUndo(
  stack: LayoutUndoEntry[],
  entry: LayoutUndoEntry,
  cap: number = LAYOUT_UNDO_DEPTH,
): LayoutUndoEntry[] {
  const next = [...stack, { panes: clonePanes(entry.panes), preset: entry.preset }];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** Default geometry for a newly added pane of a type. Matches the cascade
 *  the editor used historically so toggles keep their old placement. */
export function newPaneForType(panes: PaneState[], type: PaneType, id?: string): PaneState {
  const z = panes.reduce((m, x) => Math.max(m, x.z), 0) + 1;
  const n = panes.length;
  const min = getPaneMin(type);
  // Browse defaults to 400 px wide so a fresh pane lands above the 380 px
  // tab-collapse breakpoint (content 398 > 380): the seven tabs stay
  // clickable until the user narrows the pane into the select fallback.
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

/** Flip one pane type visible/hidden, appending it when missing. Every other
 *  pane keeps its exact geometry, so toggle off/on always restores. Pure. */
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

/** Non-destructive reveal: make one pane type visible without touching any
 *  other pane's geometry. Returns the input array untouched when the pane
 *  is already visible so callers can skip persist/setState. Pure. */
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

/**
 * First-run arrangement for a fullscreen canvas: lyrics top-right,
 * player bottom-right, the rest cascading top-left. Areas are logical
 * (CSS px divided by uiScale); windows under 640 px logical width take
 * the small-window preset (player on top, browse below) instead of the
 * full preset so a 400x300 window fits by construction.
 */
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
    // Mirror the full branch: a player intruding on the caption zone
    // starts below it, funded from its height so its bottom (and the
    // browse pane below) keeps the plain-stack position.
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

/* ---------- Load-time dock clearance (desktop positioning fix) ----------
 * Stale custom docs predate the single-row dock: panes persisted under the
 * old two-row pill (or dragged there) reload overlapping the edit-mode
 * toolbar. Factory presets bypass this file's parse path (they are built
 * in code, not parsed), so healing here touches persisted customs only.
 *
 * Layering: coerce (load/migrate) heals with the 1920 reference stage
 * below — parse time knows no viewport. The boot path then runs
 * clampLayoutToArea with the live window, which re-fits anything the
 * shift pushed past an edge. clampLayoutToArea itself never heals, so
 * deliberate drag placements survive resizes and every clamp unit pin
 * keeps its exact geometry.
 *
 * The dock column mirrors .dock in App.css (fixed top-12 pill, max-width
 * min(94vw, DOCK_MAX_W), centered): DOCK_MAX_W must track the CSS cap.
 * Panes fully left/right of that column (e.g. lyrics x1476, the minimal
 * player x24 w340) never intersect it and load byte-identical. */
export const DOCK_REF_W = 1920;
export const DOCK_TOP = 12;
/** Must match the .dock max-width cap in App.css. */
export const DOCK_MAX_W = 1000;
/** Panes starting above this line inside the dock column move below it. */
export const DOCK_CLEAR_Y = 96;
/** Vertical gap left when de-overlapping panes. */
export const DOCK_DEOVERLAP_GAP = 8;

/** Centered dock column on the reference stage. Pure. */
export function dockColumnFor(refW: number = DOCK_REF_W): { x: number; w: number } {
  const w = Math.min(refW * 0.94, DOCK_MAX_W);
  return { x: (refW - w) / 2, w };
}

/** Centered dock column on the live stage width (CSS px). Mirrors .dock
 *  (max-width min(94vw, DOCK_MAX_W), centered): at 1920 it equals the
 *  reference column, at 2560/3440/3840 it shifts right, at 1366/1080 it
 *  shifts left. Pure. */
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

/** Push visible panes that start inside the dock band clear of it
 *  (y -> DOCK_CLEAR_Y). Only panes horizontally intersecting the dock
 *  column move; widths/heights/x are never touched, hidden panes keep
 *  their restore geometry. Pure: inputs are copied, never mutated. */
export function clearDockRow(panes: PaneState[]): PaneState[] {
  const dock = dockColumnFor();
  return panes.map((p) => {
    if (p.visible === false) return { ...p };
    if (p.y >= DOCK_CLEAR_Y) return { ...p };
    if (!(p.x < dock.x + dock.w && dock.x < p.x + p.w)) return { ...p };
    return { ...p, y: DOCK_CLEAR_Y };
  });
}

/** Minimal pane-to-pane de-overlap for restored docs: when two visible
 *  panes intersect, the later one shifts down just below the earlier
 *  (plus gap). Never resizes and never moves x — only y, only on strict
 *  overlap, so deliberate non-overlapping placements load untouched.
 *  Runs to a fixpoint (bounded by pane count) so a shift that lands on a
 *  third pane resolves too. Pure: inputs are copied, never mutated. */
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

/** Load-time heal for persisted customs: dock clearance first (freed
 *  panes may land on a sibling), then pane-to-pane de-overlap.
 *  Idempotent — healing a healed doc is a no-op. Pure. */
export function healPanesForDock(panes: PaneState[]): PaneState[] {
  return deoverlapPanes(clearDockRow(panes));
}

/** Live-width dock clearance (resolution-matrix fix): the 1920-ref heal
 *  above leaves probes under the live centered dock on any other width
 *  (e.g. 1500,24 is just right of the 1920 dock but under the 2560/
 *  3440/3840 dock, and clamped 1006,24 is under the 1366 dock). The dock
 *  lives outside the uiScale zoom wrapper (CSS px) while layout state is
 *  logical, so the CSS column is divided by k before comparing. Narrow/
 *  short stages move the dock to the bottom row (App.css data-narrow/
 *  short), so top clearance is skipped there. Pure. */
export function clearDockRowForWidth(
  panes: PaneState[],
  stageW: number,
  uiScale = 1,
): PaneState[] {
  const k = Number.isFinite(uiScale) && uiScale > 0 ? uiScale : 1;
  const effW = stageW / k;
  // Bottom-dock stages never need top clearance.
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

/** Boot/resize twin of healPanesForDock with the live stage width:
 *  clamp-then-heal (not heal-then-clamp) so a clamped x that slides inside
 *  the live column still clears. Idempotent. Pure. */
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
    // Stale customs predate the single-row dock: heal the dock band and
    // pane overlaps now so a persisted doc can never reload under chrome.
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
    // Storage full or blocked. Layout stays in memory.
  }
}

/* ---------- PR8 scenes (schema v4), collapse, stream-safe ---------- */

export const SCENE_NAMES: SceneName[] = ["game", "focus", "stream"];

export const SCENE_LABELS: Record<SceneName, string> = {
  game: "Game",
  focus: "Focus",
  stream: "Stream",
};

/** Fresh-install factory preset per scene. Game stays glance-only
 *  (player), Focus pairs lyrics with the player, Stream keeps the
 *  player plus the queue for chat-driven picks. */
export const SCENE_PRESETS: Record<SceneName, string> = {
  game: "minimal",
  focus: "lyrics",
  stream: "full",
};

/** Pause-to-hide delay for streaming-safe mode. Fixed at 2.5 s per
 *  the PR8 spec (on/off + dim are the only settings). */
export const STREAM_HIDE_DELAY_MS = 2500;

/** Expanded-compact mini height: the 68 px mini card (slim header +
 *  circular art, title/artist, thin progress, prev/play/next) shown when
 *  an EXPANDED player pane is resized narrow/small. Collapsed is
 *  header-only (auto, like the queue); this constant never pins a
 *  collapsed pane. Specs still assert the 72 px ceiling. */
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
    // Same stale-custom heal as the v3 path (see coerceLayout).
    panes: healPanesForDock(panes),
  };
}

/** Fresh per-scene arrangements from the scene factories. Pure. */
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

/** First-run doc for a known canvas: the game scene opens the historic
 *  first-run stage (lyrics + player from defaultLayoutFor, kept under
 *  its legacy "full" label) so fresh installs land on the familiar
 *  arrangement with lyrics visible; focus/stream start from their
 *  factories and diverge from there. Pure. */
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

/** v3 → v4 migration: the stored v3 arrangement seeds every scene so a
 *  pre-v4 custom layout survives the upgrade on all three scenes, then
 *  each scene diverges as the user arranges it. Pure. */
export function migrateV3ToV4(v3: LayoutState): SceneLayout {
  const slot = (preset: string, panes: PaneState[]): SceneSlot => ({
    preset,
    // Direct callers bypass the coerce heal, so heal here too; docs that
    // already came through coerce are unaffected (the heal is idempotent).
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
    // A v4 doc with no usable scene is corrupt; fall through to null so
    // the caller falls back to defaults instead of an empty stage.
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
  // v3 read fallback: any v3-shaped doc migrates in place.
  const v3 = coerceLayout(parsed);
  return v3 ? migrateV3ToV4(v3) : null;
}

/** Load the v4 scene doc, migrating a stored v3 arrangement in place. A stored v3
 *  arrangement loads (migrated); only a missing or corrupt entry yields
 *  null so the caller can seed factory scenes. */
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
    // Storage full or blocked. Scenes stay in memory.
  }
}

/** Read one scene slot out of a doc. Pure. */
export function getSceneSlot(
  doc: SceneLayout,
  name: SceneName,
): SceneSlot {
  return doc.scenes[name];
}

/** Replace the active scene's slot, returning a new doc. Pure: inputs
 *  are copied, never aliased. */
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

/** Flip one pane's collapsed flag by id, copying every other pane
 *  untouched (geometry, z, visibility all preserved). Pure. */
export function togglePaneCollapsed(panes: PaneState[], id: string): PaneState[] {
  return panes.map((x) =>
    x.id === id ? { ...x, collapsed: !(x.collapsed === true) } : { ...x },
  );
}

/** Streaming-safe settings, persisted under their own key so toggling
 *  them never rewrites scene geometry. Full browser-source export is
 *  deferred (PR8); see the OBS notes for the window-capture path. */
export const STREAM_KEY = "snapify-stream";

export interface StreamSettings {
  /** Pause-delay auto-hide (fixed 2.5 s). Off by default so upgrades
   *  never surprise a running overlay. */
  hideOnPause: boolean;
  /** Dim to a ghost instead of hiding fully. */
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
    // Private mode. Settings last the session.
  }
}

/** Notch autohide (flat boolean key, sibling of the karaoke flag): true
 *  collapses the edit-mode dock behind a top-center notch until the cursor
 *  reaches the top edge; false keeps the full dock visible while editing.
 *  On by default so upgrades never add chrome to a running overlay. */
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
    // Private mode. Setting lasts the session.
  }
}

/** Clamp one pane fully inside an area, shrinking it first when the area
 *  itself is smaller. At full-size areas the per-type content floor holds;
 *  when the stage itself is smaller, yield down to the compact floor (the
 *  App marks the pane data-compact so CSS sheds chrome to match) so the
 *  pane never exceeds the stage. Position bounds use the pane's own
 *  clamped size, so a wide pane cannot strand its right edge off-screen. */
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
  // Caption-zone reserve: a pane intruding on the top-right corner sits
  // below the zone, unless the pane nearly fills the height (pushing it
  // would overflow the south edge), where the plain clamp above stands.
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

/** Clamp a restored layout into the live window so panes never strand off-screen.
 *  Areas are divided by uiScale because the stage renders under a zoom
 *  wrapper while layout state stays in logical px. */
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
  /** Vertical guide lines (x positions) where the snap landed. */
  v: number[];
  /** Horizontal guide lines (y positions) where the snap landed. */
  h: number[];
}

function snapValue(value: number, targets: { at: number }[], threshold: number): { at: number; line: number | null } {
  const v = Math.round(value);
  for (const t of targets) {
    if (Math.abs(v - t.at) <= threshold) return { at: t.at, line: t.at };
  }
  return { at: v, line: null };
}

/**
 * Magnet snap for a dragged pane. Snaps x/y to screen edges, screen
 * thirds/center, and sibling edges. Hold Shift to bypass (caller-owned).
 */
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
  // A pane landing in the caption corner snaps its top to the zone
  // bottom instead of the screen top.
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

/**
 * Magnet snap for a resized pane. Snaps the dragged edge(s) to screen
 * edges and sibling edges so resizing docks as well as moving does.
 */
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
