import { test, expect } from "@playwright/test";
import { stubTauri, seedStorage, commandsNamed } from "./tauri-mock";
import { STADIUM_CLAMP_DIVISOR } from "./geometry";
import { TRACK_NAME } from "./fixtures";
import { CAPTION_SHIELD_H, CAPTION_SHIELD_W } from "../../src/lib/layout";

// Track B (2.5.1 window chrome) + Track E (2.5.4 see-through verdict): the
// app is frameless transparent at all sizes.
// - No native caption buttons exist in-page: the dock exposes only its own
//   Close (minimize/maximize/close live in no pane header, at no width).
// - Collapsed panes are header-only with zero painted spill past their box
//   (collapsed player carries no mini card: header-only like the queue).
// - Overlay regions carry the painted corner radius (panes 14 px, dock
//   stadium) so the OS round-rect shape never leaves a grey halo.
// - 2.5.4 live-Tauri verdict: caption buttons photographed "in" the
//   overlay are the behind-window seen through transparency (maximized
//   CopyFromScreen shows the browser + its min/max/close while the
//   overlay paints only its gate rect). This spec locks the in-DOM half:
//   the overlay itself paints no chrome. Screenshots land in 2.5.4.

function layoutFor(w: number) {
  return {
    version: 3,
    preset: "custom",
    panes: [
      { id: "lyrics", type: "lyrics", x: 1280 - w - 24, y: 24, w, h: 260, opacity: 0.92, visible: true, z: 3 },
      { id: "player", type: "player", x: 24, y: 200, w, h: 260, opacity: 0.92, visible: true, z: 1 },
      { id: "queue", type: "queue", x: 400, y: 200, w, h: 260, opacity: 0.92, visible: true, z: 2 },
    ],
  };
}

/** Every visible descendant border-box must sit inside the pane box. */
async function spillReport(page, sel: string) {
  return page.locator(sel).evaluate((el) => {
    const pr = el.getBoundingClientRect();
    const bad: Array<{ tag: string; cls: string; rect: object }> = [];
    for (const n of Array.from(el.querySelectorAll("*"))) {
      const h = n as HTMLElement;
      const s = getComputedStyle(h);
      if (s.display === "none" || s.visibility === "hidden") continue;
      const r = h.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const eps = 1.5;
      if (
        r.left < pr.left - eps ||
        r.top < pr.top - eps ||
        r.right > pr.right + eps ||
        r.bottom > pr.bottom + eps
      ) {
        bad.push({
          tag: h.tagName.toLowerCase(),
          cls: (h.className?.toString?.() ?? "").slice(0, 60),
          rect: {
            l: Math.round(r.left),
            t: Math.round(r.top),
            r: Math.round(r.right),
            b: Math.round(r.bottom),
          },
        });
        if (bad.length >= 12) break;
      }
    }
    return {
      box: { x: Math.round(pr.left), y: Math.round(pr.top), w: Math.round(pr.width), h: Math.round(pr.height) },
      bad,
    };
  });
}

async function collapse(page, name: string) {
  const pane = page.locator(`section[data-pane="${name}"]`);
  await pane.getByRole("button", { name: `Collapse ${name[0].toUpperCase()}${name.slice(1)} pane` }).click();
  await expect(pane).toHaveAttribute("data-collapsed", "true");
}

async function expectCaptionShield(page) {
  const shield = page.locator(".caption-shield");
  await expect(shield).toHaveCount(1);
  const info: any = await shield.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
      vw: window.innerWidth,
      pe: getComputedStyle(el).pointerEvents,
      bg: getComputedStyle(el).backgroundColor,
    };
  });
  console.log("CAPTION-SHIELD: " + JSON.stringify(info));
  expect(info.pe).toBe("none");
  expect(info.w).toBe(CAPTION_SHIELD_W);
  expect(info.h).toBe(CAPTION_SHIELD_H);
  expect(info.y).toBe(0);
  expect(info.x + info.w).toBe(info.vw);
  const m = (info.bg as string).match(/rgba?\(([^)]+)\)/);
  expect(m).not.toBeNull();
  const parts = m![1].split(",").map((s) => Number(s.trim()));
  expect(parts.length === 4 ? parts[3] : 1).toBe(1);
  // Shield rect rides the interactive region reports.
  await expect
    .poll(
      async () => {
        const reports = [
          ...(await commandsNamed(page, "set_overlay_regions")),
          ...(await commandsNamed(page, "set_overlay_mode_with_regions")),
        ];
        return reports.some((rep: any) =>
          (rep.regions ?? []).some(
            (r: any) =>
              Math.abs(r.x - info.x) <= 1 &&
              Math.abs(r.y - info.y) <= 1 &&
              Math.abs(r.w - info.w) <= 1 &&
              Math.abs(r.h - info.h) <= 1,
          ),
        );
      },
      { timeout: 10000 },
    )
    .toBe(true);
  // No pane sits under the shield.
  const boxes: Array<{ x: number; y: number; w: number; h: number }> = await page
    .locator("section.pane")
    .evaluateAll((els) =>
      els.map((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      }),
    );
  for (const b of boxes) {
    const overlaps =
      b.x < info.x + info.w && b.x + b.w > info.x && b.y < info.y + info.h && b.y + b.h > info.y;
    expect(overlaps, `pane ${JSON.stringify(b)} under shield ${JSON.stringify(info)}`).toBe(false);
  }
}

async function expectNoCaptionButtons(page) {
  // No native-style caption controls anywhere in-page, at any width.
  expect(await page.getByRole("button", { name: /minimize/i }).count()).toBe(0);
  expect(await page.getByRole("button", { name: /maximize/i }).count()).toBe(0);
  // The dock exposes exactly its own Close and nothing caption-like.
  expect(await page.locator('.dock [aria-label="Close"]').count()).toBe(1);
}

async function expectRadii(page, paneRadius: number) {
  const regions = await commandsNamed(page, "set_overlay_regions");
  expect(regions.length).toBeGreaterThan(0);
  const last = regions[regions.length - 1] as unknown as {
    regions: Array<{ x: number; y: number; w: number; h: number; radius: number }>;
  };
  // Match each live pane box to its reported region: the region must carry
  // the painted corner radius (14 px panes), never the old square 0.
  const boxes: Array<{ x: number; y: number; w: number; h: number }> = await page
    .locator("section.pane")
    .evaluateAll((els) =>
      els.map((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      }),
    );
  expect(boxes.length).toBeGreaterThan(0);
  for (const b of boxes) {
    const hit = (last.regions ?? []).find(
      (r) => Math.abs(r.x - b.x) <= 1 && Math.abs(r.y - b.y) <= 1 && Math.abs(r.w - b.w) <= 1 && Math.abs(r.h - b.h) <= 1,
    );
    expect(hit, `region for pane ${JSON.stringify(b)}`).toBeDefined();
    expect(hit!.radius).toBe(paneRadius);
  }
  const dock = (last.regions ?? []).find((r) => r.h > 70 && r.h < 90);
  if (dock) expect(dock.radius).toBeGreaterThanOrEqual(Math.round(dock.h / STADIUM_CLAMP_DIVISOR));
}

for (const w of [280, 360]) {
  test(`chrome census at ${w}px: header-only, zero spill, painted radii`, async ({ page }) => {
    await stubTauri(page, { layout: layoutFor(w), edit: true });
    await page.goto("/");
    await expect(page.locator('section[data-pane="player"]').getByText(TRACK_NAME).first()).toBeAttached();
    await collapse(page, "lyrics");
    await collapse(page, "player");
    await collapse(page, "queue");
    await page.waitForTimeout(400);

    for (const name of ["lyrics", "player", "queue"]) {
      const rep: any = await spillReport(page, `section[data-pane="${name}"]`);
      console.log(`${name.toUpperCase()}@${w}: ` + JSON.stringify(rep));
      expect(rep.bad).toEqual([]);
    }
    const pm: any = await spillReport(page, 'section[data-pane="player"]');
    const qm: any = await spillReport(page, 'section[data-pane="queue"]');
    const lm: any = await spillReport(page, 'section[data-pane="lyrics"]');
    expect(pm.box.h).toBeLessThanOrEqual(48);
    expect(qm.box.h).toBeLessThanOrEqual(48);
    expect(lm.box.h).toBeLessThanOrEqual(48);
    await expectNoCaptionButtons(page);
    await expectRadii(page, 14);
    await expectCaptionShield(page);
    await page.screenshot({ path: `docs/bug-reports/2.5.4/chrome-${w}.png` });
  });
}

test("chrome census on narrow stage", async ({ page }) => {
  await page.setViewportSize({ width: 460, height: 800 });
  await stubTauri(page, {
    edit: true,
    layout: {
      version: 3,
      preset: "custom",
      panes: [
        { id: "lyrics", type: "lyrics", x: 160, y: 24, w: 280, h: 260, opacity: 0.92, visible: true, z: 3 },
        { id: "player", type: "player", x: 8, y: 100, w: 280, h: 260, opacity: 0.92, visible: true, z: 1 },
      ],
    },
  });
  await page.goto("/");
  await expect(page.locator('section[data-pane="player"]').getByText(TRACK_NAME).first()).toBeAttached();
  await collapse(page, "lyrics");
  await collapse(page, "player");
  await page.waitForTimeout(400);
  for (const name of ["lyrics", "player"]) {
    const rep: any = await spillReport(page, `section[data-pane="${name}"]`);
    console.log(`${name.toUpperCase()}@narrow: ` + JSON.stringify(rep));
    expect(rep.bad).toEqual([]);
  }
  const lm: any = await spillReport(page, 'section[data-pane="lyrics"]');
  const pm: any = await spillReport(page, 'section[data-pane="player"]');
  expect(lm.box.h).toBeLessThanOrEqual(48);
  expect(pm.box.h).toBeLessThanOrEqual(48);
  await expectNoCaptionButtons(page);
  await expectRadii(page, 14);
  await expectCaptionShield(page);
  await page.screenshot({ path: `docs/bug-reports/2.5.4/chrome-narrow.png` });
});

test("edit-OFF to interactive-ON leaves no light strip atop PLAYER", async ({ page }) => {
  // The behind-window -/square/X is out of scope here (see the header
  // note): this test pins the in-DOM half after the edit-OFF flip. With
  // interact seeded on, Lock turns editing off while staying interactive.
  await stubTauri(page, { layout: layoutFor(360), edit: true });
  await page.goto("/");
  const player = page.locator('section[data-pane="player"]');
  await expect(player.getByText(TRACK_NAME).first()).toBeAttached();
  // Edit mode paints the dock pill at top:12px.
  await expect(page.locator(".dock")).toBeVisible();
  await expect(page.locator(".app")).toHaveAttribute("data-editing", "true");

  await page.getByRole("button", { name: "Toggle edit lock" }).click();

  // The edit-mode dock unmounts synchronously: no lingering top pill paints
  // for a frame, and the CSS data-editing backstop hides any retained node
  // before the region flush.
  await expect(page.locator(".app")).not.toHaveAttribute("data-editing", "true");
  await expect(page.locator(".dock")).toHaveCount(0);
  await expect(page.locator(".notch, .notch-strip")).toHaveCount(0);

  // The backstop rule survives in the stylesheet even when no dock node does.
  const backstop: string[] = await page.evaluate(() => {
    const found: string[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList | null = null;
      try {
        rules = (sheet as CSSStyleSheet).cssRules;
      } catch {
        continue;
      }
      for (const r of Array.from(rules)) {
        if (r.cssText.includes('[data-editing="true"]')) found.push(r.cssText);
      }
    }
    return found;
  });
  expect(backstop.some((c) => c.includes(".dock"))).toBe(true);

  // PLAYER top edge: painted 14px clip, transparent/dark header, no
  // near-white bar spanning the card, collapse grouped with the title.
  const audit: any = await player.evaluate((el) => {
    const pane = el as HTMLElement;
    const pr = pane.getBoundingClientRect();
    const ps = getComputedStyle(pane);
    const head = pane.querySelector(".pane-handle") as HTMLElement | null;
    const hs = head ? getComputedStyle(head) : null;
    const btn = pane.querySelector(".collapse-btn") as HTMLElement | null;
    const br = btn?.getBoundingClientRect();
    const parse = (bg: string) => {
      const m = bg.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const p = m[1].split(",").map((s) => Number(s.trim()));
      return { r: p[0], g: p[1], b: p[2], a: p.length === 4 ? p[3] : 1 };
    };
    const whiteBars: string[] = [];
    if (head) {
      for (const n of Array.from(head.querySelectorAll("*"))) {
        const h = n as HTMLElement;
        const s = getComputedStyle(h);
        if (s.display === "none" || s.visibility === "hidden") continue;
        const c = parse(s.backgroundColor);
        if (!c || c.a <= 0.5) continue;
        if (Math.min(c.r, c.g, c.b) < 200) continue;
        const r = h.getBoundingClientRect();
        if (r.width > pr.width * 0.5) {
          whiteBars.push(
            `${h.tagName.toLowerCase()}.${(h.className?.toString?.() ?? "").slice(0, 40)}:${Math.round(r.width)}px`,
          );
        }
      }
    }
    return {
      radiusTL: ps.borderTopLeftRadius,
      radiusTR: ps.borderTopRightRadius,
      overflow: ps.overflow,
      headerBg: hs?.backgroundColor ?? null,
      whiteBars,
      btnRightGap: br ? Math.round(pr.right - br.right) : null,
    };
  });
  console.log("PLAYER@edit-off: " + JSON.stringify(audit));
  expect(audit.radiusTL).toBe("14px");
  expect(audit.radiusTR).toBe("14px");
  expect(audit.overflow).toBe("hidden");
  // Transparent (alpha 0) or dark: no light strip.
  expect(audit.headerBg).not.toBeNull();
  const m = (audit.headerBg as string).match(/rgba?\(([^)]+)\)/);
  expect(m).not.toBeNull();
  const parts = m![1].split(",").map((s: string) => Number(s.trim()));
  const alpha = parts.length === 4 ? parts[3] : 1;
  const peak = Math.max(parts[0], parts[1], parts[2]);
  expect(alpha === 0 || peak <= 40).toBe(true);
  expect(audit.whiteBars).toEqual([]);
  // Collapse grouped with the title, well clear of the caption corner.
  expect(audit.btnRightGap).not.toBeNull();
  expect(audit.btnRightGap).toBeGreaterThan(40);
  await page.screenshot({ path: `docs/bug-reports/2.5.4/chrome-edit-off-player.png` });
});

test("caption shield: present and reported in the logged-out gate state", async ({ page }) => {
  await stubTauri(page, { authStatus: { logged_in: false, awaiting_callback: false } });
  await page.goto("/");
  await expect(page.locator(".gate-card")).toBeVisible();
  await expectCaptionShield(page);
});

test("caption shield: toggle-appended queue pane clamps clear of the shield at 400x300", async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 300 });
  await stubTauri(page, {
    edit: true,
    layout: {
      version: 3,
      preset: "custom",
      panes: [
        { id: "player", type: "player", x: 8, y: 60, w: 280, h: 170, opacity: 0.92, visible: true, z: 1 },
      ],
    },
  });
  await page.goto("/");
  await expect(page.locator('section[data-pane="player"]')).toBeVisible();
  await expect(page.locator('section[data-pane="queue"]')).toHaveCount(0);
  const chip = page.getByTitle("Toggle Queue pane");
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await chip.click();
  const queue = page.locator('section[data-pane="queue"]');
  await expect(queue).toBeVisible();
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expectCaptionShield(page);
  // No pane under the shield is necessary but not sufficient here: the
  // raw cascade for this 1-pane seed is (72,72,340x230), whose top
  // already clears the 44px shield while its right/bottom (412/302)
  // strand off the 400x300 stage. The viewport bounds fail if the App
  // append-site clampPaneToArea call is removed.
  const rect: any = await queue.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
  });
  console.log("QUEUE@toggle-append-400x300: " + JSON.stringify(rect));
  expect(rect.x).toBeGreaterThanOrEqual(0);
  expect(rect.y).toBeGreaterThanOrEqual(0);
  expect(rect.right).toBeLessThanOrEqual(400);
  expect(rect.bottom).toBeLessThanOrEqual(300);
});

test("caption shield: visual rect stays constant at uiScale 1, 0.85 and 1.3", async ({ page }) => {
  await stubTauri(page, { layout: layoutFor(280), edit: true });
  for (const k of [1, 0.85, 1.3]) {
    await seedStorage(page, { "snapify-ui-scale": String(k) });
    await page.goto("/");
    await expect(page.locator('section[data-pane="player"]').getByText(TRACK_NAME).first()).toBeAttached();
    const shield = page.locator(".caption-shield");
    await expect(shield).toHaveCount(1);
    const info: any = await shield.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
        vw: window.innerWidth,
      };
    });
    console.log(`CAPTION-SHIELD@k=${k}: ` + JSON.stringify(info));
    expect(Math.abs(info.w - CAPTION_SHIELD_W)).toBeLessThanOrEqual(1);
    expect(Math.abs(info.h - CAPTION_SHIELD_H)).toBeLessThanOrEqual(1);
    expect(info.y).toBe(0);
    expect(Math.abs(info.x + info.w - info.vw)).toBeLessThanOrEqual(1);
    // The zoom must actually apply per k, not just leave the shield
    // alone: computed zoom on the stage wrapper and the player pane's
    // painted width (280 logical px times k) both track the scale.
    const zoomInfo: any = await page.locator('section[data-pane="player"]').evaluate((el) => {
      const wrap = el.closest(".stage")?.parentElement ?? null;
      const r = el.getBoundingClientRect();
      return { zoom: wrap ? getComputedStyle(wrap).zoom : null, paneW: r.width };
    });
    console.log(`ZOOM@k=${k}: ` + JSON.stringify(zoomInfo));
    expect(zoomInfo.zoom).not.toBeNull();
    expect(Math.abs(Number(zoomInfo.zoom) - k)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(zoomInfo.paneW - 280 * k)).toBeLessThanOrEqual(3);
  }
});

test("caption shield: hidden under data-stream=hidden, opaque under dimmed", async ({ page }) => {
  await stubTauri(page, { layout: layoutFor(280), edit: true });
  await page.goto("/");
  await expect(page.locator('section[data-pane="player"]').getByText(TRACK_NAME).first()).toBeAttached();
  const probe = () =>
    page.locator(".caption-shield").evaluate((el) => {
      const s = getComputedStyle(el);
      return {
        display: s.display,
        opacity: s.opacity,
        insideStage: el.closest(".stage") !== null,
      };
    });

  const shown = await probe();
  console.log("CAPTION-SHIELD@stream=none: " + JSON.stringify(shown));
  expect(shown.display).not.toBe("none");
  expect(shown.opacity).toBe("1");
  expect(shown.insideStage).toBe(false);

  await page.evaluate(() => document.querySelector(".app")?.setAttribute("data-stream", "hidden"));
  const hidden = await probe();
  console.log("CAPTION-SHIELD@stream=hidden: " + JSON.stringify(hidden));
  expect(hidden.display).toBe("none");

  await page.evaluate(() => document.querySelector(".app")?.setAttribute("data-stream", "dimmed"));
  const dimmed = await probe();
  console.log("CAPTION-SHIELD@stream=dimmed: " + JSON.stringify(dimmed));
  expect(dimmed.display).not.toBe("none");
  expect(dimmed.opacity).toBe("1");
  // Together, not just the shield: the stage rule must dim the panes
  // to 0.18 while the shield stays opaque. Deleting the stage dim
  // rule fails here even though the shield assert would still pass.
  // Poll: the stage opacity transition settles at 0.18, it does not
  // jump there in the same frame the attribute flips.
  await expect
    .poll(async () => page.locator(".stage").evaluate((el) => getComputedStyle(el).opacity), {
      timeout: 5000,
    })
    .toBe("0.18");
});

test("caption shield: paints below the dock at 800px edit mode", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await stubTauri(page, { layout: layoutFor(280), edit: true });
  await page.goto("/");
  await expect(page.locator(".dock")).toBeVisible();
  const done = page.getByRole("button", { name: "Pass through to game" });
  await expect(done).toBeVisible();
  const report: any = await page.evaluate(() => {
    const shield = document.querySelector(".caption-shield") as HTMLElement;
    const dock = document.querySelector(".dock") as HTMLElement;
    const sr = shield.getBoundingClientRect();
    const dr = dock.getBoundingClientRect();
    const doneBtn = dock.querySelector('[aria-label="Pass through to game"]') as HTMLElement;
    const br = doneBtn.getBoundingClientRect();
    const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) as HTMLElement | null;
    const cornerHit = document.elementFromPoint(window.innerWidth - 8, 8) as HTMLElement | null;
    return {
      shieldZ: Number(getComputedStyle(shield).zIndex),
      dockZ: Number(getComputedStyle(dock).zIndex),
      shieldPE: getComputedStyle(shield).pointerEvents,
      overlap: sr.left < dr.right && sr.right > dr.left && sr.top < dr.bottom && sr.bottom > dr.top,
      hitInDock: hit ? hit.closest(".dock") !== null : false,
      cornerIsShield: cornerHit ? cornerHit.classList.contains("caption-shield") : false,
      cornerInPane: cornerHit ? cornerHit.closest("section.pane") !== null : false,
    };
  });
  console.log("CAPTION-SHIELD@dock800: " + JSON.stringify(report));
  // The shield rect and the dock right end share pixels at 800px, so paint
  // order decides what is seen there: the dock must win.
  expect(report.overlap).toBe(true);
  expect(report.shieldZ).toBeLessThan(report.dockZ);
  expect(report.hitInDock).toBe(true);
  // The shield itself is click-through by design (pointer-events none);
  // the OS region report, asserted in expectCaptionShield, is what makes
  // the dead corner non-fall-through in the real window.
  expect(report.shieldPE).toBe("none");
  expect(report.cornerInPane).toBe(false);
  // The corner point itself skips the (pointer-events-none) shield and
  // lands on no pane: the dead corner is paint-and-region only.
  expect(report.cornerIsShield).toBe(false);
  // Real click on the dock Done button at its painted point: exiting
  // edit mode unmounts the dock. This is the observable effect behind
  // the hitInDock geometry check above.
  await done.click();
  await expect(page.locator(".dock")).toHaveCount(0);
  await expect(page.locator(".app")).not.toHaveAttribute("data-editing", "true");
});
