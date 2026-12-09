import { describe, expect, it } from "vitest";
import tauriConf from "../../src-tauri/tauri.conf.json";


describe("window chrome (frameless transparent)", () => {
  const windows = (tauriConf as { app: { windows: Array<Record<string, unknown>> } }).app.windows;

  it("declares at least one window", () => {
    expect(windows.length).toBeGreaterThan(0);
  });

  for (const w of windows) {
    it(`window "${String(w["label"] ?? "?")}" stays frameless transparent`, () => {
      expect(w["transparent"]).toBe(true);
      expect(w["decorations"]).toBe(false);
      expect(w["shadow"]).toBe(false);
    });

    it(`window "${String(w["label"] ?? "?")}" stays a maximized fullscreen-surface`, () => {


      expect(w["maximized"]).toBe(true);
      expect(w["fullscreen"]).toBe(false);
    });
  }
});
