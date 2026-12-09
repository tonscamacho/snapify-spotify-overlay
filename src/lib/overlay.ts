import { invoke } from "@tauri-apps/api/core";

interface OverlayRect {
  x: number;
  y: number;
  w: number;
  h: number;
  radius?: number;
}

const SELECTORS = [
  "section.pane",
  ".caption-shield",
  ".dock",
  ".notch",
  ".modal",
  ".gate-card",
  ".toasts .toast",
  ".hint-chip",
] as const;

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

let lastSignature: string | null = null;

export function resetOverlayRegionDiff(): void {
  lastSignature = null;
}

let dragCover = false;

let overlayEpoch = 0;

export function currentOverlayEpoch(): number {
  return overlayEpoch;
}

export function isOverlayDragCover(): boolean {
  return dragCover;
}

export function setOverlayDragCover(on: boolean): void {
  dragCover = on;
}

const BOOT_T0 = Date.now();
let firstReportLogged = false;
try {
  if (typeof performance !== "undefined" && typeof performance.mark === "function") {
    performance.mark("snapify-boot");
  }
} catch {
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
    await invoke("set_overlay_regions", {
      regions: rects,
      devicePixelRatio: dpr,
      monitorOrigin: { x: ox, y: oy },
    });
    logFirstRegionReport();
    return true;
  } catch {
    return false;
  }
}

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
  overlayEpoch += 1;
  if (!interactive) dragCover = false;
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
  }
}
