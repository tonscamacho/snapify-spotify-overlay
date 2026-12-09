import { test, expect } from "@playwright/test";
import { stubTauri } from "./tauri-mock";
import { assertNotchCentered, assertPaneWithinStage, assertRegionTight } from "./geometry";
import { MINIMAL_LAYOUT } from "./fixtures";







async function dismissCoach(page) {
  await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();
}

async function notchBox(page) {
  const box = await page.locator(".notch").boundingBox();
  if (!box) throw new Error("notch has no box");
  return box;
}

test("edit mode with autohide on collapses the dock behind a top notch", async ({
  page,
}) => {
  await stubTauri(page, { layout: MINIMAL_LAYOUT, edit: true, notchHover: true });
  await page.goto("/");
  await dismissCoach(page);

  await expect(page.locator(".notch")).toBeVisible();
  await expect(page.locator(".notch-strip")).toBeAttached();
  await expect(page.locator(".dock")).toHaveCount(0);

  await assertNotchCentered(page);
  await assertPaneWithinStage(page, "player");

  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
});

test("hovering the notch reveals the full dock; leaving collapses it", async ({
  page,
}) => {
  await stubTauri(page, { layout: MINIMAL_LAYOUT, edit: true, notchHover: true });
  await page.goto("/");
  await dismissCoach(page);
  await expect(page.locator(".notch")).toBeVisible();


  const nb = await notchBox(page);
  await page.mouse.move(nb.x + nb.width / 2, nb.y + nb.height / 2);
  const dock = page.locator(".dock");
  await expect(dock).toBeVisible();
  await expect(page.locator(".notch")).toHaveCount(0);


  const dockRect = await dock.boundingBox();
  if (!dockRect) throw new Error("dock has no box");
  await assertRegionTight(
    page,
    {
      x: Math.round(dockRect.x),
      y: Math.round(dockRect.y),
      w: Math.round(dockRect.width),
      h: Math.round(dockRect.height),
    },
    { tolerance: 2 },
  );


  await page.mouse.move(640, 600);
  await expect(page.locator(".notch")).toBeVisible();
  await expect(dock).toHaveCount(0);
  const nb2 = await notchBox(page);
  await assertRegionTight(
    page,
    {
      x: Math.round(nb2.x),
      y: Math.round(nb2.y),
      w: Math.round(nb2.width),
      h: Math.round(nb2.height),
    },
    { tolerance: 2 },
  );
});

test("interactive-alone shows panes with no chrome; Esc still exits", async ({
  page,
}) => {
  await stubTauri(page, { layout: MINIMAL_LAYOUT, interact: true });
  await page.goto("/");
  await dismissCoach(page);


  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  await expect(page.locator(".dock")).toHaveCount(0);
  await expect(page.locator(".notch")).toHaveCount(0);
  await expect(page.locator(".notch-strip")).toHaveCount(0);



  await page.keyboard.press("Escape");
  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  await expect(page.locator(".dock")).toHaveCount(0);
  await expect(page.locator(".notch")).toHaveCount(0);
});

test("autohide off keeps the dock pinned; the setting round-trips", async ({
  page,
}) => {
  await stubTauri(page, { layout: MINIMAL_LAYOUT, edit: true });
  await page.goto("/");
  await dismissCoach(page);


  await expect(page.locator(".dock")).toBeVisible();
  await expect(page.locator(".notch")).toHaveCount(0);


  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  const toggle = dialog.getByLabel("Autohide editor toolbar");
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  expect(await page.evaluate(() => localStorage.getItem("snapify-notch-hover"))).toBe("1");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".notch")).toBeVisible();
  await expect(page.locator(".dock")).toHaveCount(0);


  await page.getByRole("button", { name: "Show editor toolbar" }).click();
  await expect(page.locator(".dock")).toBeVisible();
  await page.getByRole("button", { name: "Open settings" }).click();
  await dialog.getByLabel("Autohide editor toolbar").uncheck();
  expect(await page.evaluate(() => localStorage.getItem("snapify-notch-hover"))).toBe("0");
  await page.keyboard.press("Escape");
  await expect(page.locator(".dock")).toBeVisible();
  await expect(page.locator(".notch")).toHaveCount(0);
});

test("a missing notch key defaults to autohide on", async ({ page }) => {
  await stubTauri(page, { layout: MINIMAL_LAYOUT, edit: true });

  await page.addInitScript(() => {
    try {
      localStorage.removeItem("snapify-notch-hover");
    } catch {

    }
  });
  await page.goto("/");
  await dismissCoach(page);

  await expect(page.locator(".notch")).toBeVisible();
  await expect(page.locator(".dock")).toHaveCount(0);
});
