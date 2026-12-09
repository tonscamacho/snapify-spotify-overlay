import { test, expect } from "@playwright/test";
import { stubTauri, commandsNamed } from "./tauri-mock";
import { TRACK_NAME } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await stubTauri(page, { edit: true });
  await page.goto("/");
});






test("arming the overlay never steals playback while another device plays", async ({
  page,
}) => {
  const player = page.locator('section[data-pane="player"]');
  await expect(player.getByText(TRACK_NAME)).toBeVisible();





  await page.keyboard.press("p");



  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const panel = dialog.getByRole("group", { name: "Playback device" });
  await expect(panel.getByRole("button", { name: "Snapify Overlay" })).toBeVisible({
    timeout: 10000,
  });

  await expect
    .poll(async () => (await commandsNamed(page, "get_player")).length, { timeout: 10000 })
    .toBeGreaterThan(0);



  await page.waitForTimeout(1500);
  expect(await commandsNamed(page, "transfer_playback")).toHaveLength(0);

  await dialog.getByRole("button", { name: "Close settings" }).click();
  await expect(dialog).toBeHidden();
});






test("volume 50 percent drives curved SDK gain with matching API percent", async ({
  page,
}) => {
  const player = page.locator('section[data-pane="player"]');
  await expect(player.getByText(TRACK_NAME)).toBeVisible();


  await page.keyboard.press("p");
  await page.getByRole("button", { name: "Open settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog.locator(".device-cell", { hasText: "Snapify Overlay" })).toHaveCount(1, {
    timeout: 10000,
  });
  await dialog.getByRole("button", { name: "Close settings" }).click();
  await expect(dialog).toBeHidden();



  const vol = player.locator("input.vol");
  await vol.evaluate((el: HTMLInputElement) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, "50");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vol.dispatchEvent("keyup");
  await expect(vol).toHaveAttribute("aria-valuetext", "50 percent");


  await expect
    .poll(
      async () =>
        (await commandsNamed(page, "set_volume")).some((a) => a["volumePercent"] === 50),
      { timeout: 10000 },
    )
    .toBe(true);



  const lastVol = await page.evaluate(
    () => (window as unknown as Record<string, unknown>)["__SDK_LAST_VOLUME__"],
  );
  expect(lastVol).toBeCloseTo(0.25, 10);
  await page.screenshot({ path: "verify/web/test-results/device-volume-parity.png" });
});
