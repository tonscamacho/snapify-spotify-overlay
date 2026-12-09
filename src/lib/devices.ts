import type { DeviceInfo } from "./types";

export const OVERLAY_DEVICE_NAME = "Snapify Overlay";

export interface DeviceRow {
  id: string;
  name: string;
  isActive: boolean;
  isOverlay: boolean;
}

export function mergeDeviceRows(
  devices: DeviceInfo[],
  sdkDeviceId?: string | null,
  activeDeviceId?: string | null,
): DeviceRow[] {
  const seen = new Set<string>();
  const rest: DeviceRow[] = [];
  let apiOverlay: DeviceRow | null = null;
  for (const d of devices ?? []) {
    if (!d || typeof d.id !== "string" || !d.id) continue;
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    if (d.name === OVERLAY_DEVICE_NAME) {
      if (sdkDeviceId) continue;
      if (!apiOverlay) {
        apiOverlay = { id: d.id, name: d.name, isActive: d.isActive, isOverlay: true };
      }
      continue;
    }
    if (sdkDeviceId && d.id === sdkDeviceId) continue;
    rest.push({ id: d.id, name: d.name, isActive: d.isActive, isOverlay: false });
  }
  const rows: DeviceRow[] = [];
  if (sdkDeviceId) {
    rows.push({
      id: sdkDeviceId,
      name: OVERLAY_DEVICE_NAME,
      isActive: activeDeviceId != null && activeDeviceId === sdkDeviceId,
      isOverlay: true,
    });
  } else if (apiOverlay) {
    rows.push(apiOverlay);
  }
  rows.push(...rest);
  return rows;
}

export function shouldRegisterOverlayDevice(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Record<string, unknown>;
  if (o["empty"] === true) return true;
  if (!o["item"]) return true;
  return o["is_playing"] !== true;
}

export type DeviceTapAction = { kind: "overlay" } | { kind: "connect"; deviceId: string };

export function tapActionFor(row: DeviceRow): DeviceTapAction {
  if (row.isOverlay) return { kind: "overlay" };
  return { kind: "connect", deviceId: row.id };
}
