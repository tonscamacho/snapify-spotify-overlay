import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProfileRange } from "../lib/types";

/**
 * The repo has no DOM/test-renderer, so this suite drives the real pane
 * through a minimal hook harness: state slots persist across renders,
 * effects run after render, and the returned element tree is inspected
 * as text. It pins the two reviewer defects at the user-visible level:
 * a failed top-artists fetch must not read as "No genres yet.", and a
 * range switch must not paint the previous range's aggregates.
 */

const rt = vi.hoisted(() => {
  interface EffectSlot {
    deps?: readonly unknown[];
    run: (() => void | (() => void)) | null;
    cleanup?: () => void;
    mounted: boolean;
  }

  const slots: unknown[] = [];
  const effects: EffectSlot[] = [];
  let index = 0;
  let dirty = false;

  const sameDeps = (
    a: readonly unknown[] | undefined,
    b: readonly unknown[] | undefined,
  ): boolean => {
    if (!a || !b) return false;
    return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  };

  const reset = (): void => {
    slots.length = 0;
    effects.length = 0;
    index = 0;
    dirty = false;
  };

  const useState = <T,>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
    const i = index++;
    if (!(i in slots)) slots[i] = typeof init === "function" ? (init as () => T)() : init;
    const set = (next: T | ((prev: T) => T)): void => {
      const prev = slots[i] as T;
      const value = typeof next === "function" ? (next as (prev: T) => T)(prev) : next;
      if (!Object.is(prev, value)) {
        slots[i] = value;
        dirty = true;
      }
    };
    return [slots[i] as T, set];
  };

  const useRef = <T,>(init: T): { current: T } => {
    const i = index++;
    if (!(i in slots)) slots[i] = { current: init };
    return slots[i] as { current: T };
  };

  const useMemo = <T,>(fn: () => T, deps?: readonly unknown[]): T => {
    const i = index++;
    const prev = slots[i] as { deps?: readonly unknown[]; value: T } | undefined;
    if (!prev || !sameDeps(prev.deps, deps)) {
      const value = fn();
      slots[i] = { deps, value };
      return value;
    }
    return prev.value;
  };

  const useCallback = <T,>(fn: T, deps?: readonly unknown[]): T => useMemo(() => fn, deps);

  const useEffect = (
    fn: () => void | (() => void),
    deps?: readonly unknown[],
  ): void => {
    const i = index++;
    const prev = effects[i];
    if (!prev) {
      effects[i] = { deps, run: fn, mounted: false };
    } else if (!sameDeps(prev.deps, deps)) {
      prev.deps = deps;
      prev.run = fn;
      prev.mounted = false;
    }
  };

  const flushEffects = (): void => {
    for (let i = 0; i < effects.length; i += 1) {
      const slot = effects[i];
      if (!slot || slot.mounted || !slot.run) continue;
      slot.cleanup?.();
      slot.cleanup = undefined;
      slot.mounted = true;
      const cleanup = slot.run();
      if (typeof cleanup === "function") slot.cleanup = cleanup;
    }
  };

  const unmount = (): void => {
    for (let i = 0; i < effects.length; i += 1) {
      const slot = effects[i];
      if (!slot) continue;
      slot.cleanup?.();
      slot.cleanup = undefined;
    }
  };

  const begin = (): void => {
    index = 0;
    dirty = false;
  };

  return {
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    flushEffects,
    unmount,
    begin,
    isDirty: () => dirty,
    reset,
  };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: rt.useState,
    useRef: rt.useRef,
    useMemo: rt.useMemo,
    useCallback: rt.useCallback,
    useEffect: rt.useEffect,
  };
});

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

const spotify = vi.hoisted(() => ({
  me: vi.fn(),
  recent: vi.fn(),
  top: vi.fn(),
}));
vi.mock("../lib/spotify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/spotify")>();
  return {
    ...actual,
    api: { ...actual.api, me: spotify.me, recent: spotify.recent, top: spotify.top },
  };
});

vi.mock("./ListeningClocks", () => ({ default: () => null }));
vi.mock("./ProfileRangeMenu", () => ({ default: () => null }));
vi.mock("./icons", () => ({ LikePlusIcon: () => null, PlayIcon: () => null }));

import ProfilePane from "./ProfilePane";

type PaneProps = Parameters<typeof ProfilePane>[0];

function makeProps(range: ProfileRange): PaneProps {
  return {
    range,
    onRange: () => {},
    onRangeChange: () => {},
    queuedCount: 0,
    degraded: false,
    onPlayContext: () => {},
    onPlayUris: () => {},
    onQueueAdd: () => {},
    onError: () => {},
    onRetryPlayer: () => {},
  };
}

let props: PaneProps = makeProps("fourWeeks");
let tree: unknown = null;

function renderPane(): void {
  for (let guard = 0; guard < 100; guard += 1) {
    rt.begin();
    tree = ProfilePane(props);
    rt.flushEffects();
    if (!rt.isDirty()) return;
  }
  throw new Error("ProfilePane render did not settle");
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

async function settle(ms = 0): Promise<void> {
  renderPane();
  await flushMicrotasks();
  renderPane();
  if (ms > 0) {
    await vi.advanceTimersByTimeAsync(ms);
    await flushMicrotasks();
    renderPane();
  }
  await flushMicrotasks();
  renderPane();
}

function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object") {
    const el = node as { props?: Record<string, unknown> };
    if (el.props) return textOf(el.props["children"]);
  }
  return "";
}

function hasAriaLabel(node: unknown, label: string): boolean {
  if (node === null || node === undefined || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((child) => hasAriaLabel(child, label));
  const el = node as { props?: Record<string, unknown> };
  if (el.props?.["aria-label"] === label) return true;
  return hasAriaLabel(el.props?.["children"], label);
}

interface ButtonInfo {
  label: string;
  aria: string | undefined;
  onClick: (() => void) | undefined;
}

function buttonsOf(node: unknown, out: ButtonInfo[] = []): ButtonInfo[] {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) buttonsOf(child, out);
    return out;
  }
  const el = node as {
    type?: unknown;
    props?: Record<string, unknown>;
  };
  if (el.type === "button") {
    out.push({
      label: textOf(el.props?.["children"]),
      aria: typeof el.props?.["aria-label"] === "string" ? el.props["aria-label"] : undefined,
      onClick: typeof el.props?.["onClick"] === "function" ? (el.props["onClick"] as () => void) : undefined,
    });
  }
  buttonsOf(el.props?.["children"], out);
  return out;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function aggregatesRaw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    total: 0,
    totalMs: 0,
    minutes: 0,
    hours: 0,
    uniqueTracks: 0,
    uniqueArtists: 0,
    uniqueAlbums: 0,
    hasImported: true,
    clocks: [],
    peakHour: 0,
    artistRanks: [],
    ...over,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  (globalThis as unknown as { window: unknown }).window = globalThis;
  rt.reset();
  spotify.me.mockResolvedValue({ id: "me", display_name: "Me", images: [] });
  spotify.recent.mockResolvedValue({ items: [] });
  spotify.top.mockResolvedValue({ items: [] });
  tauri.invoke.mockReset();
  props = makeProps("fourWeeks");
  tree = null;
});

afterEach(() => {
  rt.unmount();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("ProfilePane genre error state", () => {
  it("shows Genres unavailable with retry when the top-artists fetch fails", async () => {
    spotify.top.mockImplementation((kind: string) =>
      kind === "artists"
        ? Promise.reject(new Error("top artists failed"))
        : Promise.resolve({ items: [] }),
    );
    tauri.invoke.mockImplementation((cmd: string) => {
      if (cmd === "get_history_stats") return Promise.resolve(aggregatesRaw({ total: 0 }));
      if (cmd === "get_history_plays") return Promise.resolve([]);
      if (cmd === "get_history_page") {
        return Promise.resolve({ items: [], total: 0, nextCursor: null });
      }
      return Promise.resolve(null);
    });

    await settle(250);

    const page = textOf(tree);
    expect(page).toContain("Genres unavailable");
    expect(page).not.toContain("No genres yet.");
    const retry = buttonsOf(tree).find((b) => b.aria === "Retry genres");
    expect(retry).toBeDefined();
    expect(retry?.label).toContain("Retry");
    expect(retry?.onClick).toBeTypeOf("function");

    spotify.top.mockClear();
    retry?.onClick?.();
    await flushMicrotasks();
    renderPane();
    expect(spotify.top.mock.calls.some((call) => call[0] === "artists")).toBe(true);
  });
});

describe("ProfilePane range aggregates", () => {
  it("drops the old range's numbers while loading and surfaces a refetch error", async () => {
    const statsCalls: Deferred<unknown>[] = [];
    tauri.invoke.mockImplementation((cmd: string) => {
      if (cmd === "get_history_stats") {
        const call = deferred<unknown>();
        statsCalls.push(call);
        return call.promise;
      }
      if (cmd === "get_history_page") {
        return Promise.resolve({ items: [], total: 0, nextCursor: null });
      }
      if (cmd === "get_history_plays") return Promise.resolve([]);
      return Promise.resolve(null);
    });

    renderPane();
    await flushMicrotasks();
    expect(statsCalls).toHaveLength(1);
    statsCalls[0].resolve(aggregatesRaw({ total: 231000, minutes: 1 }));
    await flushMicrotasks();
    renderPane();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();
    expect(statsCalls.length).toBeGreaterThanOrEqual(2);

    statsCalls[1].resolve(
      aggregatesRaw({
        total: 4321,
        minutes: 111,
        hours: 7,
        uniqueTracks: 222,
        uniqueArtists: 33,
        uniqueAlbums: 44,
      }),
    );
    await flushMicrotasks();
    renderPane();
    await flushMicrotasks();
    renderPane();
    expect(textOf(tree)).toContain("4321 streams");
    expect(textOf(tree)).toContain("111");

    props = { ...props, range: "today" };
    renderPane();
    expect(hasAriaLabel(tree, "Loading stats")).toBe(true);
    expect(hasAriaLabel(tree, "Loading listening clocks")).toBe(true);
    expect(textOf(tree)).not.toContain("4321 streams");
    expect(textOf(tree)).not.toContain("111");

    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();
    expect(statsCalls.length).toBeGreaterThanOrEqual(3);
    statsCalls[statsCalls.length - 1].reject(new Error("stats refetch failed"));
    await flushMicrotasks();
    renderPane();
    await flushMicrotasks();
    renderPane();

    const page = textOf(tree);
    expect(page).toContain("Range stats unavailable");
    expect(page).toContain("stats refetch failed");
    expect(page).not.toContain("4321 streams");
    expect(page).not.toContain("111");

    const retry = buttonsOf(tree).find((b) => b.label.includes("Retry"));
    expect(retry).toBeDefined();
    const beforeRetry = statsCalls.length;
    retry?.onClick?.();
    await flushMicrotasks();
    renderPane();
    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();
    expect(statsCalls.length).toBeGreaterThan(beforeRetry);
  });
});
