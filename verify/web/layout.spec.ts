import { test, expect } from "@playwright/test";
import { stubTauri, invokedCommands } from "./tauri-mock";
import { MINIMAL_LAYOUT, buildFixtures } from "./fixtures";
import fs from "node:fs";

test.beforeEach(async ({ page }) => {


  await stubTauri(page, { layout: MINIMAL_LAYOUT, edit: true });
  await page.goto("/");
});

test("cycle preset swaps the visible pane set", async ({ page }) => {
  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  await expect(page.locator('section[data-pane="queue"]')).toHaveCount(0);


  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Next preset" }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  await expect(page.locator('section[data-pane="queue"]')).toBeVisible();
  await page.screenshot({ path: "verify/web/test-results/layout.png" });
});

test("pane toggle hides and shows the queue pane", async ({ page }) => {
  const chip = page.getByTitle("Toggle Queue pane");
  const queue = page.locator('section[data-pane="queue"]');

  await chip.click();
  await expect(queue).toBeVisible();
  await expect(chip).toHaveAttribute("aria-pressed", "true");

  await chip.click();
  await expect(queue).toHaveCount(0);
  await expect(chip).toHaveAttribute("aria-pressed", "false");
});

const CUSTOM_LAYOUT = {
  version: 3,
  preset: "custom",
  panes: [
    {
      id: "player",
      type: "player",
      x: 100,
      y: 150,
      w: 340,
      h: 230,
      opacity: 0.92,
      visible: true,
      z: 1,
    },
    {
      id: "queue",
      type: "queue",
      x: 460,
      y: 150,
      w: 300,
      h: 236,
      opacity: 0.92,
      visible: true,
      z: 2,
    },
  ],
};

async function playerBox(page) {
  return page.locator('section[data-pane="player"]').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  });
}

test("toggle off/on restores the exact custom geometry", async ({ page }) => {
  const seed = buildFixtures();
  await stubTauri(page, {
    layout: CUSTOM_LAYOUT,
    edit: true,
    fixtures: { queue: { ...(seed.queue as Record<string, unknown>) } },
  });
  await page.goto("/");

  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();

  const before = await playerBox(page);
  expect(before).toEqual({ x: 100, y: 150, w: 340, h: 230 });

  const chip = page.getByTitle("Toggle Player pane");
  await chip.click();
  await expect(page.locator('section[data-pane="player"]')).toHaveCount(0);
  await chip.click();
  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  expect(await playerBox(page)).toEqual(before);


  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.version).toBe(4);
  expect(saved.scenes[saved.activeScene].preset).toBe("custom");
  expect(saved.scenes[saved.activeScene].panes.find((p) => p.type === "player")).toMatchObject(before);
});

test("reload keeps the persisted custom layout", async ({ page }) => {
  await stubTauri(page, { layout: CUSTOM_LAYOUT, edit: true });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();


  await page.getByTitle("Toggle Queue pane").click();
  await expect(page.locator('section[data-pane="queue"]')).toHaveCount(0);
  const saved = await page.evaluate(() => localStorage.getItem("snapify-layout-v3"));



  await stubTauri(page, { layout: JSON.parse(saved!) });
  await page.reload();
  expect(await playerBox(page)).toEqual({ x: 100, y: 150, w: 340, h: 230 });
  await expect(page.locator('section[data-pane="queue"]')).toHaveCount(0);
});

test("queue Browse reveals browse without destroying custom geometry", async ({ page }) => {
  const seed = buildFixtures();
  await stubTauri(page, {
    layout: CUSTOM_LAYOUT,
    fixtures: { queue: { currently_playing: null, queue: [] } },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();

  const before = await playerBox(page);
  await expect(page.locator('section[data-pane="browse"]')).toHaveCount(0);



  await page.locator('section[data-pane="queue"]').getByRole("button", { name: "Browse" }).click();
  await expect(page.locator('section[data-pane="browse"]')).toBeVisible();
  expect(await playerBox(page)).toEqual(before);

  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes[saved.activeScene].preset).toBe("custom");
  expect(saved.scenes[saved.activeScene].panes.find((p) => p.type === "player")).toMatchObject(before);
  expect(saved.scenes[saved.activeScene].panes.some((p) => p.type === "browse" && p.visible)).toBe(true);
});

test("preset select previews without persisting; Apply saves, Revert restores", async ({ page }) => {
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();
  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  const presetGroup = dialog.getByRole("group", { name: "Preset" });


  await presetGroup.getByRole("button", { name: "lyrics", exact: true }).click();
  await expect(page.locator('section[data-pane="lyrics"]')).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Apply" })).toBeVisible();
  let saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes[saved.activeScene].preset).toBe("minimal");
  expect(saved.scenes[saved.activeScene].panes.some((p) => p.type === "lyrics")).toBe(false);


  await dialog.getByRole("button", { name: "Revert" }).click();
  await expect(page.locator('section[data-pane="lyrics"]')).toHaveCount(0);
  await expect(page.locator('section[data-pane="player"]')).toBeVisible();


  await presetGroup.getByRole("button", { name: "full", exact: true }).click();
  await expect(page.locator('section[data-pane="queue"]')).toBeVisible();
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(dialog.getByRole("button", { name: "Apply" })).toHaveCount(0);
  saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes[saved.activeScene].preset).toBe("full");
  expect(saved.scenes[saved.activeScene].panes.some((p) => p.type === "queue")).toBe(true);
});

test("closing settings without Apply restores the pre-preview layout", async ({ page }) => {
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();
  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("group", { name: "Preset" }).getByRole("button", { name: "spotlight", exact: true }).click();
  await expect(page.locator('section[data-pane="visualizer"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('section[data-pane="visualizer"]')).toHaveCount(0);
  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes[saved.activeScene].preset).toBe("minimal");
});

test("Reset still restores the default arrangement", async ({ page }) => {
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();
  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.locator("div.row", { hasText: "Layout" }).getByRole("button").click();
  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes[saved.activeScene].panes.length).toBeGreaterThan(0);
  expect(saved.scenes[saved.activeScene].preset).toBe("full");
});

test("Ctrl+Z in edit mode undoes the last geometry change", async ({ page }) => {
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();

  const undo = page.getByRole("button", { name: "Undo layout change" });
  await expect(undo).toBeDisabled();

  await page.getByTitle("Toggle Queue pane").click();
  const queue = page.locator('section[data-pane="queue"]');
  await expect(queue).toBeVisible();
  await expect(undo).toBeEnabled();


  await page.keyboard.press("Control+z");
  await expect(queue).toHaveCount(0);
  await expect(undo).toBeDisabled();
});

test("dock has labeled distinct controls and wraps at 800px", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.reload();
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();
  const dock = page.locator(".dock");
  await expect(dock).toBeVisible();


  let labels = (await dock.locator(".dock-label").allTextContents()).map((s) => s.trim());
  for (const want of ["Hide", "Lock", "Pass", "Undo", "Settings", "Done", "Close"]) {
    expect(labels).toContain(want);
  }


  await page.getByRole("button", { name: "Toggle interact" }).click();
  labels = (await dock.locator(".dock-label").allTextContents()).map((s) => s.trim());
  expect(labels).toContain("Interact");
  expect(labels).toContain("Lock");


  const glyphs = await dock.locator(".tbtn svg").evaluateAll((els) =>
    els.map((el) => el.innerHTML),
  );
  expect(new Set(glyphs).size).toBe(glyphs.length);


  expect(await dock.evaluate((el) => getComputedStyle(el).flexWrap)).toBe("wrap");
  const box = await dock.boundingBox();
  if (!box) throw new Error("dock has no box");
  expect(box.width).toBeLessThanOrEqual(800);
  expect(box.x).toBeGreaterThanOrEqual(0);
  await dock.screenshot({ path: "verify/web/test-results/dock-800.png" });
});







test("overlay chrome paints only inside interactive elements", async ({ page }) => {
  const chromeSelectors = [
    "section.pane",
    ".dock",
    ".modal",
    ".gate-card",
    ".toasts .toast",
    ".hint-chip",
  ];
  const capture = async (name: string) => {
    const info = await page.evaluate((sels: string[]) => {
      const out: Array<{ sel: string; x: number; y: number; w: number; h: number }> = [];
      for (const sel of sels) {
        for (const el of Array.from(document.querySelectorAll(sel))) {
          const r = (el as HTMLElement).getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          out.push({ sel, x: r.left, y: r.top, w: r.width, h: r.height });
        }
      }
      return { rects: out, vw: window.innerWidth, vh: window.innerHeight };
    }, chromeSelectors);
    const shot = await page.screenshot({ omitBackground: true });
    fs.writeFileSync(`verify/web/test-results/${name}.png`, shot);
    fs.writeFileSync(`verify/web/test-results/${name}.json`, JSON.stringify(info));
  };


  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  const pill = page.getByRole("button", { name: "Dismiss shortcut hint" });
  await expect(pill).toBeVisible();
  expect(await pill.evaluate((el) => getComputedStyle(el).backgroundClip)).toBe(
    "padding-box",
  );
  expect(
    await page.locator(".app").evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe("rgba(0, 0, 0, 0)");
  const dock = page.locator(".dock");
  await expect(dock).toBeVisible();
  expect(await dock.evaluate((el) => getComputedStyle(el).backgroundClip)).toBe(
    "padding-box",
  );
  expect(await dock.evaluate((el) => getComputedStyle(el).borderRadius)).toContain(
    "999px",
  );

  const layers = await page.evaluate(() => {
    const num = (sel: string) => {
      const el = document.querySelector(sel);
      return el ? Number(getComputedStyle(el as HTMLElement).zIndex) : NaN;
    };
    return { toasts: num(".toasts"), dock: num(".dock") };
  });
  expect(layers.toasts).toBe(300);
  expect(layers.dock).toBe(200);
  expect(layers.toasts).toBeGreaterThan(layers.dock);
  await pill.click();
  await capture("chrome-wide");


  await page.setViewportSize({ width: 800, height: 600 });
  await page.reload();
  await expect(dock).toBeVisible();
  expect(await dock.evaluate((el) => getComputedStyle(el).flexWrap)).toBe("wrap");
  const box800 = await dock.boundingBox();
  if (!box800) throw new Error("dock has no box at 800px");
  expect(box800.width).toBeLessThanOrEqual(800);
  expect(box800.x).toBeGreaterThanOrEqual(0);
  expect(await dock.evaluate((el) => getComputedStyle(el).backgroundClip)).toBe(
    "padding-box",
  );
  await capture("chrome-800");


  expect(await page.locator(".modal-back").count()).toBe(0);
  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  const back = page.locator(".modal-back");
  await expect(back).toBeVisible();
  expect(await back.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("none");
  expect(await back.evaluate((el) => getComputedStyle(el).position)).toBe("fixed");
  expect(await dialog.evaluate((el) => getComputedStyle(el).backgroundClip)).toBe(
    "padding-box",
  );
  await capture("chrome-modal");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await page.locator(".modal-back").count()).toBe(0);


  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("group", { name: "Surface" })
    .getByRole("button", { name: "glass", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await dock.evaluate((el) => getComputedStyle(el).backdropFilter)).not.toBe(
    "none",
  );
  const glassBox = await dock.boundingBox();
  if (!glassBox) throw new Error("dock has no box in glass");
  expect(glassBox.width).toBeLessThan(1280);
  await capture("chrome-glass");

  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("group", { name: "Surface" })
    .getByRole("button", { name: "solid", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);


  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("group", { name: "Theme" })
    .getByRole("button", { name: "light", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(
    await page.locator(".app").evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe("rgba(0, 0, 0, 0)");
  expect(await dock.evaluate((el) => getComputedStyle(el).backgroundClip)).toBe(
    "padding-box",
  );
  await capture("chrome-light");

  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("group", { name: "Theme" })
    .getByRole("button", { name: "dark", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);


  await page.setViewportSize({ width: 420, height: 800 });
  await page.reload();
  await expect(page.locator(".app")).toHaveAttribute("data-narrow", "true");
  await expect(dock).toBeVisible();
  expect(await dock.evaluate((el) => getComputedStyle(el).flexWrap)).toBe("nowrap");
  const overflowX = await dock.evaluate((el) => getComputedStyle(el).overflowX);
  expect(["auto", "scroll"]).toContain(overflowX);
  const narrowBox = await dock.boundingBox();
  if (!narrowBox) throw new Error("dock has no box when narrow");
  expect(narrowBox.width).toBeLessThanOrEqual(420);
  expect(await dock.evaluate((el) => getComputedStyle(el).backgroundClip)).toBe(
    "padding-box",
  );
  await capture("chrome-narrow");
});

test("first-run coach pill shows the keys, then dismisses forever", async ({ page }) => {
  const pill = page.getByRole("button", { name: "Dismiss shortcut hint" });
  await expect(pill).toBeVisible();
  await expect(pill).toContainText("Shift+Tab");
  await expect(pill).toContainText("Esc");
  await pill.click();
  await expect(pill).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("snapify-coach-dismissed"))).toBe("1");
  await page.reload();
  await expect(page.getByRole("button", { name: "Dismiss shortcut hint" })).toHaveCount(0);
});






test("coach pill is topmost under its center and covered by reported regions", async ({
  page,
}) => {
  const pill = page.getByRole("button", { name: "Dismiss shortcut hint" });
  await expect(pill).toBeVisible();

  const box = await pill.boundingBox();
  if (!box) throw new Error("coach pill has no box");
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;


  const hit = await page.evaluate(
    ({ x, y }) => {
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      if (!el) return "none";
      return el.closest(".hint-chip")
        ? "pill"
        : `${el.tagName}.${String(el.className ?? "")}`;
    },
    { x: cx, y: cy },
  );
  expect(hit).toBe("pill");








  await expect
    .poll(
      async () => {
        const all = await invokedCommands(page);
        const reports = all.filter(
          (c) => c.cmd === "set_overlay_regions" || c.cmd === "set_overlay_mode_with_regions",
        );
        const latest = reports[reports.length - 1]?.args as unknown as {
          regions: Array<{ x: number; y: number; w: number; h: number }>;
        } | undefined;
        const regs = latest?.regions ?? [];
        return regs.some(
          (rg) =>
            rg.x <= box.x + 2 &&
            rg.y <= box.y + 2 &&
            rg.x + rg.w >= box.x + box.width - 2 &&
            rg.y + rg.h >= box.y + box.height - 2,
        );
      },
      { timeout: 10000 },
    )
    .toBe(true);
});

test("Alt+Arrows moves the focused pane, persists, flashes guides, undoes", async ({ page }) => {
  await stubTauri(page, { layout: CUSTOM_LAYOUT, edit: true });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();




  await page.locator('section[data-pane="player"] .pane-title').click();
  const before = await playerBox(page);
  expect(before).toEqual({ x: 100, y: 150, w: 340, h: 230 });

  await page.keyboard.press("Alt+ArrowRight");
  await expect
    .poll(async () => (await playerBox(page)).x, { timeout: 5000 })
    .toBe(before.x + 8);

  await expect(page.locator(".guide-h")).toHaveCount(1);

  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes[saved.activeScene].preset).toBe("custom");
  expect(saved.scenes[saved.activeScene].panes.find((p) => p.type === "player")).toMatchObject({ x: before.x + 8, y: 150 });



  await page.keyboard.press("Control+z");
  await expect
    .poll(async () => (await playerBox(page)).x, { timeout: 5000 })
    .toBe(before.x);
});

test("Alt+Shift+Arrows resizes the focused pane and persists", async ({ page }) => {
  await stubTauri(page, { layout: CUSTOM_LAYOUT, edit: true });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();

  await page.locator('section[data-pane="player"] .pane-title').click();

  await page.keyboard.press("Alt+Shift+ArrowRight");
  await expect
    .poll(async () => (await playerBox(page)).w, { timeout: 5000 })
    .toBe(348);


  await page.keyboard.press("Alt+Shift+ArrowDown");
  await expect
    .poll(async () => (await playerBox(page)).h, { timeout: 5000 })
    .toBe(236);

  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes[saved.activeScene].panes.find((p) => p.type === "player")).toMatchObject({ w: 348, h: 236 });
});

test("resize handles are sliders: labeled, valued, keyboard-operable, focus-ringed", async ({ page }) => {
  await stubTauri(page, { layout: CUSTOM_LAYOUT, edit: true });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();


  const east = page.locator('section[data-pane="player"] .rz-e');
  await expect(east).toHaveAttribute("role", "slider");
  await expect(east).toHaveAttribute("aria-label", "Player resize right edge");
  await expect(east).toHaveAttribute("aria-valuenow", "340");
  await expect(east).toHaveAttribute("aria-orientation", "horizontal");
  const corner = page.locator('section[data-pane="player"] .rz-se');
  await expect(corner).toHaveAttribute("aria-label", "Player resize bottom right corner");
  await expect(corner).toHaveAttribute("aria-valuetext", "340 by 230 pixels");

  await east.focus();

  const outline = await east.evaluate((el) => getComputedStyle(el).outlineWidth);
  expect(outline).toBe("2px");

  await page.keyboard.press("ArrowRight");
  await expect(east).toHaveAttribute("aria-valuenow", "348");
  expect(await playerBox(page)).toMatchObject({ w: 348 });
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes[saved.activeScene].panes.find((p) => p.type === "player")).toMatchObject({ w: 348 });
});

const SCENES_V4 = {
  version: 4,
  activeScene: "game",
  scenes: {
    game: {
      preset: "minimal",
      panes: [
        { id: "player", type: "player", x: 24, y: 24, w: 340, h: 236, opacity: 0.92, visible: true, z: 1 },
      ],
    },
    focus: {
      preset: "lyrics",
      panes: [
        { id: "lyrics", type: "lyrics", x: 24, y: 24, w: 420, h: 380, opacity: 0.92, visible: true, z: 1 },
        { id: "player", type: "player", x: 24, y: 416, w: 420, h: 190, opacity: 0.92, visible: true, z: 2 },
      ],
    },
    stream: {
      preset: "full",
      panes: [
        { id: "player", type: "player", x: 24, y: 24, w: 340, h: 236, opacity: 0.92, visible: true, z: 1 },
        { id: "queue", type: "queue", x: 376, y: 24, w: 300, h: 236, opacity: 0.92, visible: true, z: 2 },
      ],
    },
  },
};

test("Game/Focus/Stream swap per-scene geometry and persist it", async ({ page }) => {
  await stubTauri(page, { layout: SCENES_V4, edit: true });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();


  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const scenes = dialog.getByRole("group", { name: "Scene" });
  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  await expect(page.locator('section[data-pane="lyrics"]')).toHaveCount(0);
  await expect(page.locator('section[data-pane="queue"]')).toHaveCount(0);


  await scenes.getByRole("button", { name: "Focus", exact: true }).click();
  await expect(page.locator('section[data-pane="lyrics"]')).toBeVisible();
  await expect(scenes.getByRole("button", { name: "Focus", exact: true })).toHaveAttribute("aria-pressed", "true");
  let saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.version).toBe(4);
  expect(saved.activeScene).toBe("focus");



  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.getByTitle("Toggle Player pane").click();
  await expect(page.locator('section[data-pane="player"]')).toHaveCount(0);


  await page.getByRole("button", { name: "Open settings" }).click();
  await scenes.getByRole("button", { name: "Game", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  await page.getByRole("button", { name: "Open settings" }).click();
  await scenes.getByRole("button", { name: "Focus", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator('section[data-pane="player"]')).toHaveCount(0);

  saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes.focus.panes.find((p) => p.type === "player").visible).toBe(false);
  expect(saved.scenes.game.panes.find((p) => p.type === "player").visible).toBe(true);


  await stubTauri(page, { layout: JSON.parse(JSON.stringify(saved)) });
  await page.reload();
  await expect(page.locator('section[data-pane="lyrics"]')).toBeVisible();
  await expect(page.locator('section[data-pane="player"]')).toHaveCount(0);
  const reloaded = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(reloaded.activeScene).toBe("focus");
});

test("stored v3 migrates into every v4 scene", async ({ page }) => {
  await stubTauri(page, { layout: CUSTOM_LAYOUT });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();



  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.version).toBe(4);
  expect(saved.activeScene).toBe("game");
  for (const s of ["game", "focus", "stream"]) {
    expect(saved.scenes[s].preset).toBe("custom");
    expect(saved.scenes[s].panes.find((p) => p.type === "player")).toMatchObject({ x: 100, y: 150 });
  }
  expect(await playerBox(page)).toEqual({ x: 100, y: 150, w: 340, h: 230 });
});

test("pause auto-hide hides the stage after 2.5s; resume restores; Dim ghosts", async ({ page }) => {
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();
  const app = page.locator(".app");
  const player = page.locator('section[data-pane="player"]');


  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  const autoHide = dialog.getByLabel("Auto-hide on pause");
  const dim = dialog.getByLabel("Dim instead of hiding");
  await expect(dim).toBeDisabled();
  await autoHide.check();
  await expect(autoHide).toBeChecked();
  await expect(dim).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);


  await player.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(player.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await expect(app).toHaveAttribute("data-stream", "hidden", { timeout: 8000 });


  await player.getByRole("button", { name: "Play", exact: true }).click();
  await expect(app).not.toHaveAttribute("data-stream", "hidden");


  expect(await page.evaluate(() => localStorage.getItem("snapify-stream"))).toBe(
    JSON.stringify({ hideOnPause: true, dimInstead: false }),
  );


  await page.getByRole("button", { name: "Open settings" }).click();
  await dim.check();
  await expect(dim).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await player.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(app).toHaveAttribute("data-stream", "dimmed", { timeout: 8000 });
});

const BROWSE_NARROW_LAYOUT = {
  version: 3,
  preset: "custom",
  panes: [
    {
      id: "player",
      type: "player",
      x: 24,
      y: 24,
      w: 340,
      h: 230,
      opacity: 0.92,
      visible: true,
      z: 1,
    },
    {
      id: "browse",
      type: "browse",
      x: 376,
      y: 24,
      w: 320,
      h: 480,
      opacity: 0.92,
      visible: true,
      z: 2,
    },
  ],
};

test("narrow browse shows a section select; lists skip off-screen paint", async ({ page }) => {
  await stubTauri(page, { layout: BROWSE_NARROW_LAYOUT });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();


  const browse = page.locator('section[data-pane="browse"]');
  await expect(browse).toBeVisible();



  await expect(browse.getByLabel("Library section")).toBeVisible();
  await expect(browse.locator(".lib-tab")).toHaveCount(0);

  await expect(browse.locator('[role="tablist"]')).toBeVisible();


  await browse.getByLabel("Library section").selectOption("tracks");
  await expect(browse.getByLabel("Library section")).toHaveValue("tracks");


  const cv = await browse
    .locator("ol.queue")
    .first()
    .evaluate((el) => getComputedStyle(el).contentVisibility);
  expect(cv).toBe("auto");
});
