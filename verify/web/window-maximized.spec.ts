










import { test, expect } from "@playwright/test";
import { stubTauri } from "./tauri-mock";
import {
  assertNotchCentered,
  assertPaneWithinStage,
  assertRegionTight,
  assertWindowFillsViewport,
  paneBox,
} from "./geometry";




const CORNER_LAYOUT = {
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

test.use({ viewport: { width: 1920, height: 1080 } });

test("maximized 1920x1080 window fills the work area, pane untouched", async ({
  page,
}) => {
  await stubTauri(page, { layout: CORNER_LAYOUT, edit: true, notchHover: true });
  await page.goto("/");
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();


  const win = await assertWindowFillsViewport(page, 1920, 1080);
  expect(win.dpr).toBeGreaterThan(0);


  expect(await paneBox(page, "player")).toMatchObject({
    x: 1500,
    y: 800,
    w: 340,
  });
  const box = await assertPaneWithinStage(page, "player");
  await assertNotchCentered(page);
  await assertRegionTight(page, box, { tolerance: 2 });

  await page.screenshot({
    path: "docs/bug-reports/2.10.0/window-after-maximized-1920x1080.png",
  });
});

test.describe("restored-rect contrast", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("restored 1280x800 window is visibly smaller (the before state)", async ({
    page,
  }) => {
    await stubTauri(page, { layout: CORNER_LAYOUT, edit: true });
    await page.goto("/");
    await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();




    await assertWindowFillsViewport(page, 1280, 800);
    const box = await paneBox(page, "player");


    expect(box.x + box.w).toBeLessThanOrEqual(1281.5);
    expect(box.y + box.h).toBeLessThanOrEqual(801.5);

    await page.screenshot({
      path: "docs/bug-reports/2.10.0/window-before-restored-1280x800.png",
    });
  });
});
