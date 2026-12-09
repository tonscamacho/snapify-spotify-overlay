import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { shouldRegisterOverlayDevice } from "./devices";

declare global {
  interface Window {
    Spotify?: {
      Player: new (opts: {
        name: string;
        getOAuthToken: (cb: (token: string) => void) => void;
        volume?: number;
      }) => SpotifyPlayer;
    };
    onSpotifyWebPlaybackSDKReady?: () => void;
  }
}

interface SpotifyPlayer {
  connect(): Promise<boolean>;
  disconnect(): void;
  addListener(event: string, cb: (arg?: unknown) => void): boolean;
  getCurrentState(): Promise<unknown>;
  setVolume(v: number): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
}

let player: SpotifyPlayer | null = null;
let deviceId: string | null = null;
let ready = false;

function clampGain(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  return Math.min(1, Math.max(0, v));
}

function clampPercent(p: number): number {
  if (!Number.isFinite(p)) return 50;
  return Math.min(100, Math.max(0, p));
}

export function percentToSdkGain(percent: number): number {
  const f = clampPercent(percent) / 100;
  return f * f;
}

export function sdkGainToPercent(gain: number): number {
  const g = clampGain(gain);
  return Math.round(Math.sqrt(g) * 100);
}

function curveFraction(fraction: number): number {
  const f = clampGain(fraction);
  return f * f;
}

function loadScript(): Promise<void> {
  if (document.querySelector('script[data-spotify-sdk="1"]')) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://sdk.scdn.co/spotify-player.js";
    s.async = true;
    s.dataset.spotifySdk = "1";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Spotify SDK script failed to load"));
    document.head.appendChild(s);
  });
}

function waitReady(): Promise<void> {
  if (window.Spotify?.Player) return Promise.resolve();
  return new Promise((resolve) => {
    window.onSpotifyWebPlaybackSDKReady = () => resolve();
    window.setTimeout(() => resolve(), 8000);
  });
}

async function freshToken(): Promise<string> {
  return invoke<string>("get_fresh_token");
}

export async function ensurePlayer(initialVolume?: number): Promise<string | null> {
  if (ready && deviceId) return deviceId;
  try {
    await loadScript();
    await waitReady();
    if (!window.Spotify?.Player) {
      await emit("sdk-error", "Spotify SDK unavailable in this webview (EME/Widevine check needed).");
      return null;
    }
    if (!player) {
      player = new window.Spotify.Player({
        name: "Snapify Overlay",
        getOAuthToken: (cb) => {
          void freshToken()
            .then(cb)
            .catch(() => cb(""));
        },
        volume: curveFraction(initialVolume ?? 0.5),
      });
      player.addListener("ready", (e) => {
        const id = (e as { device_id?: string } | undefined)?.device_id ?? null;
        if (!id) return;
        deviceId = id;
        ready = true;
        void invoke<unknown>("get_player")
          .then((raw) => {
            if (!shouldRegisterOverlayDevice(raw)) return;
            return invoke("transfer_playback", { deviceId: id, playNow: false }).catch(() => {});
          })
          .catch(() => {})
          .finally(() => {
            void emit("sdk-device-ready", id);
          });
      });
      player.addListener("not_ready", () => {
        ready = false;
        deviceId = null;
        void emit("sdk-error", "Snapify Overlay device went offline.");
      });
      player.addListener("initialization_error", (e) =>
        emit("sdk-error", `Player init failed: ${JSON.stringify(e)}`),
      );
      player.addListener("authentication_error", (e) =>
        emit("sdk-error", `Player auth failed (Spotify SDK rejected the token): ${JSON.stringify(e)}`),
      );
      player.addListener("account_error", () =>
        emit("sdk-error", "account_error: Spotify Premium is required for headless playback."),
      );
      player.addListener("player_state_changed", () => {});
    }
    const ok = await player.connect();
    if (!ok) {
      await emit("sdk-error", "Player connect() returned false; Spotify app fallback remains.");
      return null;
    }
    return deviceId;
  } catch (e) {
    await emit("sdk-error", e instanceof Error ? e.message : String(e));
    return null;
  }
}

export function setSdkVolume(v: number): void {
  if (!player) return;
  try {
    void player.setVolume(curveFraction(v));
  } catch {
  }
}

export function teardownPlayer(): void {
  try {
    player?.disconnect();
  } catch {
  }
  player = null;
  deviceId = null;
  ready = false;
}

export function isSdkReady(): boolean {
  return ready && deviceId !== null;
}

export async function sdkResume(): Promise<void> {
  if (!player || !ready) throw new Error("SDK player not ready");
  await player.resume();
}

export async function sdkPause(): Promise<void> {
  if (!player || !ready) throw new Error("SDK player not ready");
  await player.pause();
}
