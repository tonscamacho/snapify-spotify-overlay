import { invoke } from "@tauri-apps/api/core";

interface OverlayRect {
  x: number;
  y: number;
  w: number;
  h: number;
  /** CSS-px corner radius (0 = square). Pills report h/2 for round-rect. */
  radius?: number;
}

const SELECTORS = [
  "section.pane",
  // Caption shield: dead top-right corner, inside interactive regions so
  // clicks there cannot fall through to the window behind.
  ".caption-shield",
  ".dock",
  // Edit-only notch: the collapsed dock pill. The transparent top-edge hover
  // strip (.notch-strip, 120x12, pointer-events:none in App.css) is
  // deliberately excluded: it is invisible yet OS-clickable, so reporting it
  // strands a click-eating bar across mode flips. Hover reveal flows through
  // the window mousemove listener (App.tsx) instead of the OS region.
  ".notch",
  ".modal",
  ".gate-card",
  ".toasts .toast",
  // Coach pill (PR1 gap): display-only until it resolves to a region. Once
  // listed here the pill is clickable in interactive mode; passive mode is
  // unaffected because the Rust side ignores regions unless interactive.
  ".hint-chip",
] as const;

/** Painted corner radius of an element in CSS px: the minimum of its four
 *  computed corners (the OS round-rect takes a single ellipse, so the
 *  minimum is the safe choice). Percentages resolve against the smaller
 *  box side; non-numeric values fall back to 0 (square). Reading computed
 *  style keeps reports honest across themes (sharp corners report 0) and
 *  pill radii (999px clamps to a stadium in Rust). */
function paintedRadius(el: HTMLElement, w: number, h: number): number {
  const style = getComputedStyle(el);
  const corners = [
    style.borderTopLeftRadius,
    style.borderTopRightRadius,
    style.borderBottomRightRadius,
    style.borderBottomLeftRadius,
  ];
  let best = Number.POSITIVE_INFINITY;
  for (const c of corners) {
    const first = (c || "").split(" ")[0] || "";
    let v: number;
    if (first.endsWith("%")) {
      const pct = parseFloat(first);
      v = Number.isFinite(pct) ? (pct / 100) * Math.min(w, h) : NaN;
    } else {
      v = parseFloat(first);
    }
    if (Number.isFinite(v) && v >= 0) best = Math.min(best, v);
  }
  if (!Number.isFinite(best)) return 0;
  return Math.max(0, Math.round(best));
}

function collectOverlayRegions(): OverlayRect[] {
  // While a pane drag is live the OS window region (SetWindowRgn) clips
  // painting as well as input, and tight per-pane reports lag the gesture
  // by up to 120 ms by design. Reporting the full viewport for the drag
  // keeps the moving pane inside the applied shape, so the leading edge
  // never clips. The signature dedupes repeat fullscreen reports to one
  // invoke; release re-tightens via reportOverlayRegions.
  if (dragCover) {
    const w = typeof window !== "undefined" ? window.innerWidth : 0;
    const h = typeof window !== "undefined" ? window.innerHeight : 0;
    if (w >= 2 && h >= 2) return [{ x: 0, y: 0, w: Math.round(w), h: Math.round(h), radius: 0 }];
  }
  const out: OverlayRect[] = [];
  for (const sel of SELECTORS) {
    const nodes = document.querySelectorAll(sel);
    for (const el of Array.from(nodes)) {
      const html = el as HTMLElement;
      if (!html.isConnected) continue;
      const style = getComputedStyle(html);
      if (style.display === "none" || style.visibility === "hidden") continue;
      if (html instanceof HTMLElement && html.offsetParent === null) {
        const pos = style.position;
        if (pos !== "fixed") continue;
      }
      const r = html.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      // Region shape follows the painted corners: the OS round-rect is
      // built from this radius, so no unpainted pixel inside the region
      // can render the transparent window's grey default (halo).
      const radius = paintedRadius(html, r.width, r.height);
      out.push({
        x: Math.round(r.left),
        y: Math.round(r.top),
        w,
        h,
        radius,
      });
      if (out.length >= 64) return out;
    }
  }
  return out;
}

function signatureFor(rects: OverlayRect[], dpr: number, ox: number, oy: number): string {
  return `${dpr}|${ox},${oy}|` + rects.map((r) => `${r.x},${r.y},${r.w},${r.h},${r.radius ?? 0}`).join(";");
}

// Last reported signature. The Rust applied-signature dedupe is a backstop,
// not the fix: the frontend skips the invoke entirely when the resolved
// regions (plus the additive DPR/origin tags) are unchanged, so toast churn
// and no-op state writes never reach Rust.
let lastSignature: string | null = null;

/** Test seam: forget the last report so the next call always invokes. */
export function resetOverlayRegionDiff(): void {
  lastSignature = null;
}

/** True while a pointer drag holds a pane. While set, region reports
 *  cover the full viewport so the OS shape cannot clip the gesture.
 *  Cleared on release; the release report re-tightens to per-pane rects. */
let dragCover = false;

// Monotonically increasing report epoch. Every mode flip bumps it before
// the mode invoke, so a debounced regions report scheduled before the flip
// can be recognised as stale (App.tsx clears the pending timer on flip and
// relies on the synchronous flush below instead). Exported for the mode
// effect and tests; the Rust side needs no change (frontend-only sequencing).
let overlayEpoch = 0;

/** Current report epoch (bumps on every mode flip). */
export function currentOverlayEpoch(): number {
  return overlayEpoch;
}

/** Test seam: read the fullscreen drag-cover flag. */
export function isOverlayDragCover(): boolean {
  return dragCover;
}

export function setOverlayDragCover(on: boolean): void {
  dragCover = on;
}

// Startup timing, frontend half of the Rust `note_boot` /
// `note_first_report` pair in src-tauri/src/overlay.rs. Module load runs
// before first paint (imported by main.tsx), so it approximates app boot.
const BOOT_T0 = Date.now();
let firstReportLogged = false;
try {
  if (typeof performance !== "undefined" && typeof performance.mark === "function") {
    performance.mark("snapify-boot");
  }
} catch {
  // Marks are best-effort; reporting must never depend on them.
}

function logFirstRegionReport(): void {
  if (firstReportLogged) return;
  firstReportLogged = true;
  try {
    console.info(`snapify: boot-to-first-region-report ${Date.now() - BOOT_T0}ms`);
    if (typeof performance !== "undefined" && typeof performance.mark === "function") {
      performance.mark("snapify-first-region-report");
    }
  } catch {
    // Logging never breaks reporting.
  }
}

export async function reportOverlayRegions(): Promise<boolean> {
  const rects = collectOverlayRegions();
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio : 1;
  const ox = typeof window !== "undefined" ? Math.round(window.screenX) : 0;
  const oy = typeof window !== "undefined" ? Math.round(window.screenY) : 0;
  const sig = signatureFor(rects, dpr, ox, oy);
  if (sig === lastSignature) return false;
  lastSignature = sig;
  try {
    // devicePixelRatio + monitor origin ride the Rust applied-signature so
    // a same-CSS-rects hop across mixed-DPI monitors still re-applies.
    // Scaling math is untouched: Rust converts with its live scale factor.
    await invoke("set_overlay_regions", {
      regions: rects,
      devicePixelRatio: dpr,
      monitorOrigin: { x: ox, y: oy },
    });
    logFirstRegionReport();
    return true;
  } catch {
    // Web / mocked runs have no Rust side. CSS pointer-events still keeps
    // in-window hit-testing honest for the Playwright repro.
    return false;
  }
}

/**
 * ResizeObserver over the region elements so size changes that never touch
 * layout state (toast growth, uiScale zoom reflow, font load) still
 * schedule a report. Position-only changes (drags) already flow through the
 * App layout effect; callers must pass the same debounced scheduler so the
 * observer can never exceed the <10/s report bound on its own.
 */
export function watchRegionElementSizes(onDirty: () => void): () => void {
  if (typeof document === "undefined" || typeof ResizeObserver === "undefined") {
    return () => {};
  }
  const seen = new Set<Element>();
  let ro: ResizeObserver | null = null;
  try {
    ro = new ResizeObserver(() => {
      onDirty();
    });
  } catch {
    return () => {};
  }
  const scan = () => {
    let nodes: NodeListOf<Element>;
    try {
      nodes = document.querySelectorAll(SELECTORS.join(", "));
    } catch {
      return;
    }
    for (const n of Array.from(nodes)) {
      if (seen.has(n)) continue;
      seen.add(n);
      try {
        ro?.observe(n);
      } catch {
        // Detached mid-scan; the next mutation rescan picks it up.
      }
    }
  };
  scan();
  let mo: MutationObserver | null = null;
  try {
    if (typeof MutationObserver !== "undefined" && document.body) {
      mo = new MutationObserver(() => {
        scan();
      });
      mo.observe(document.body, { childList: true, subtree: true });
    }
  } catch {
    // The observer is best-effort; state effects still report.
  }
  return () => {
    try {
      ro?.disconnect();
    } catch {
    }
    try {
      mo?.disconnect();
    } catch {
    }
  };
}

export async function reportOverlayMode(interactive: boolean): Promise<void> {
  // Atomic mode+regions flush (root fix for the edit-OFF → interactive-ON
  // native caption spill): the old two-invoke sequence sent set_overlay_mode
  // first, and Rust's apply_region re-applied the stored pre-flip regions
  // before the set_overlay_regions leg arrived, flashing the dock strip for
  // a frame. A single set_overlay_mode_with_regions invoke stores mode+rects
  // under one Rust lock and applies once, so no interim stale shape exists.
  // Bumping the epoch first lets a pending debounce recognise itself as
  // stale; clearing dragCover on the passive transition keeps a mid-drag
  // fullscreen payload from stranding across the flip.
  overlayEpoch += 1;
  if (!interactive) dragCover = false;
  // Forgetting the frontend diff used to force the second regions invoke;
  // now the fresh rects ride the atomic invoke itself, and the signature is
  // set here so a trailing debounced duplicate skips (no double OS apply).
  lastSignature = null;
  const rects = collectOverlayRegions();
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio : 1;
  const ox = typeof window !== "undefined" ? Math.round(window.screenX) : 0;
  const oy = typeof window !== "undefined" ? Math.round(window.screenY) : 0;
  lastSignature = signatureFor(rects, dpr, ox, oy);
  try {
    await invoke("set_overlay_mode_with_regions", {
      interactive,
      regions: rects,
      devicePixelRatio: dpr,
      monitorOrigin: { x: ox, y: oy },
    });
    logFirstRegionReport();
  } catch {
    // Same fallback as above.
  }
}
