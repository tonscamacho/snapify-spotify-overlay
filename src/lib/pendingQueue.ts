
import type { PlayerSnapshot, QueueItem } from "./types";

export interface QueuedWrite {
  key: string;
  label: string;
  idempotencyKey: string;
  enqueuedAt: number;
  run: () => Promise<unknown>;
}

function newIdempotencyKey(key: string, counter: number): string {
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? (crypto as Crypto).randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${key}-${Date.now().toString(36)}-${counter.toString(36)}-${rand}`;
}

export class PendingQueue {
  private entries = new Map<string, QueuedWrite>();
  private flushing = false;
  private counter = 0;
  private listeners = new Set<() => void>();

  size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  enqueue(
    key: string,
    run: () => Promise<unknown>,
    label?: string,
  ): { entry: QueuedWrite; coalesced: boolean } {
    const coalesced = this.entries.has(key);
    this.counter += 1;
    const entry: QueuedWrite = {
      key,
      label: label ?? key,
      idempotencyKey: newIdempotencyKey(key, this.counter),
      enqueuedAt: Date.now(),
      run,
    };
    this.entries.set(key, entry);
    this.notify();
    return { entry, coalesced };
  }

  private notify(): void {
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
      }
    }
  }

  async flush(
    runner?: (entry: QueuedWrite) => Promise<unknown>,
  ): Promise<Array<{ key: string; ok: boolean; error?: string }>> {
    if (this.flushing) return [];
    if (this.entries.size === 0) return [];
    this.flushing = true;
    const batch = [...this.entries.values()];
    this.entries.clear();
    this.notify();
    const out: Array<{ key: string; ok: boolean; error?: string }> = [];
    try {
      for (const entry of batch) {
        try {
          await (runner ? runner(entry) : entry.run());
          out.push({ key: entry.key, ok: true });
        } catch (e) {
          out.push({
            key: entry.key,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    } finally {
      this.flushing = false;
    }
    return out;
  }
}

export function flushDelayMs(retryAfterSec: number | null, fallbackMs = 2000): number {
  if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec >= 0) {
    return Math.min(30000, Math.max(250, Math.round(retryAfterSec * 1000)));
  }
  return Math.min(30000, Math.max(250, fallbackMs));
}

export type TransportSlot = "playPause" | "next" | "prev" | "seek";

export function transportSlot(
  action: "play" | "pause" | "next" | "prev" | "seek",
): TransportSlot {
  if (action === "play" || action === "pause") return "playPause";
  return action;
}

export class ActionGate {
  private inflight = new Set<TransportSlot>();
  private trailing = new Map<TransportSlot, () => Promise<unknown>>();

  isInflight(slot: TransportSlot): boolean {
    return this.inflight.has(slot);
  }

  hasTrailing(slot: TransportSlot): boolean {
    return this.trailing.has(slot);
  }

  enter(slot: TransportSlot): boolean {
    if (this.inflight.has(slot)) return false;
    this.inflight.add(slot);
    return true;
  }

  parkTrailing(slot: TransportSlot, run: () => Promise<unknown>): void {
    this.trailing.set(slot, run);
  }

  release(slot: TransportSlot): (() => Promise<unknown>) | null {
    this.inflight.delete(slot);
    const next = this.trailing.get(slot) ?? null;
    if (next) this.trailing.delete(slot);
    return next;
  }
}

export function applyOptimisticTransport(
  prev: PlayerSnapshot,
  action: "play" | "pause" | "next" | "prev" | "seek",
  seekMs?: number,
): PlayerSnapshot {
  switch (action) {
    case "play":
      return { ...prev, isPlaying: true };
    case "pause":
      return { ...prev, isPlaying: false };
    case "next":
    case "prev":
      return { ...prev, progressMs: 0, fetchedAt: Date.now() };
    case "seek":
      return {
        ...prev,
        progressMs: seekMs ?? prev.progressMs,
        fetchedAt: Date.now(),
      };
  }
}

export interface QueueView {
  current: QueueItem | null;
  upcoming: QueueItem[];
}

export function shiftQueueForNext(q: QueueView): QueueView {
  if (q.upcoming.length === 0) return q;
  const [head, ...rest] = q.upcoming;
  return { current: head, upcoming: rest };
}
