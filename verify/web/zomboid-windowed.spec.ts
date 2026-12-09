import { test, expect } from "@playwright/test";
import { stubTauri, commandsNamed } from "./tauri-mock";
import { MINIMAL_LAYOUT } from "./fixtures";








async function paneBox(page) {
  return page.locator('section[data-pane="player"]').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  });
}

async function dragHandleTo(page, dx: number, dy: number) {
  const pane = page.locator('section[data-pane="player"]');


  const title = pane.locator(".pane-title");
  const start = await title.boundingBox();
  if (!start) throw new Error("pane title has no box");
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2 + dx, start.y + start.height / 2 + dy, {
    steps: 15,
  });
  await page.mouse.up();
}

async function latestRegions(page) {
  const all = await commandsNamed(page, "set_overlay_regions");
  const last = all[all.length - 1] as unknown as
    | { regions: Array<{ x: number; y: number; w: number; h: number }> }
    | undefined;
  return last?.regions ?? [];
}

test("windowed 1280x720: pane roams the full overlay surface, regions follow", async ({
  page,
}) => {
  await stubTauri(page, { layout: MINIMAL_LAYOUT, edit: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();



  const stage = await page.evaluate(() => {
    const r = document.querySelector(".stage")!.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), vw: window.innerWidth, vh: window.innerHeight };
  });
  expect(stage.w).toBe(stage.vw);
  expect(stage.h).toBe(stage.vh);





  await dragHandleTo(page, 1000, 460);
  await expect
    .poll(async () => paneBox(page), { timeout: 5000 })
    .toMatchObject({ x: 1280 - 340, y: 720 - 236 });


  const box = await paneBox(page);
  await expect
    .poll(
      async () => {
        const regs = await latestRegions(page);
        return regs.some(
          (rg) =>
            rg.x <= box.x + 1 &&
            rg.y <= box.y + 1 &&
            rg.x + rg.w >= box.x + box.w - 1 &&
            rg.y + rg.h >= box.y + box.h - 1,
        );
      },
      { timeout: 10000 },
    )
    .toBe(true);
});

test("fullscreen 1920x1080: pane roams the full overlay surface", async ({ page }) => {
  await stubTauri(page, { layout: MINIMAL_LAYOUT, edit: true });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();


  await dragHandleTo(page, 1600, 820);
  await expect
    .poll(async () => paneBox(page), { timeout: 5000 })
    .toMatchObject({ x: 1920 - 340, y: 1080 - 236 });
});






const FAR_CORNER_LAYOUT = {
  version: 3,
  preset: "custom",
  panes: [
    {
      id: "player",
      type: "player",
      x: 1500,
      y: 800,
      w: 340,
      h: 236,
      opacity: 0.92,
      visible: true,
      z: 1,
    },
  ],
};

test("runtime shrink pulls a stranded pane fully on-screen and persists", async ({
  page,
}) => {
  await stubTauri(page, { layout: FAR_CORNER_LAYOUT });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();


  expect(await paneBox(page)).toMatchObject({ x: 1500, y: 800 });


  await page.setViewportSize({ width: 1280, height: 720 });
  await expect
    .poll(async () => paneBox(page), { timeout: 8000 })
    .toMatchObject({ x: 1280 - 340, y: 720 - 236 });


  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("snapify-layout-v3")!));
  expect(saved.scenes[saved.activeScene].panes.find((p) => p.type === "player")).toMatchObject({
    x: 1280 - 340,
    y: 720 - 236,
  });


  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.waitForTimeout(800);
  expect(await paneBox(page)).toMatchObject({ x: 1280 - 340, y: 720 - 236 });
});
