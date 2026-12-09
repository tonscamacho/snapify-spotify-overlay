import { test, expect } from "@playwright/test";
import { stubTauri } from "./tauri-mock";
import { TRACK_NAME, TRACK_ARTISTS } from "./fixtures";














const PREFIX = process.env.CENTER_SNAP_PREFIX ?? "after";
const DIR = "docs/bug-reports/2.5.3";

interface Case {
  w: number;
  h: number;
  card: "mini" | "full";
}

const CASES: Case[] = [
  { w: 280, h: 190, card: "mini" },
  { w: 280, h: 120, card: "mini" },
  { w: 360, h: 200, card: "full" },
  { w: 480, h: 260, card: "full" },
  { w: 360, h: 120, card: "mini" },
  { w: 360, h: 160, card: "mini" },


  { w: 480, h: 520, card: "full" },
];

function layoutFor(w: number, h: number) {
  return {
    version: 3,
    preset: "custom",
    panes: [
      {
        id: "player",
        type: "player",
        x: 24,
        y: 100,
        w,
        h,
        opacity: 0.92,
        visible: true,
        z: 1,
      },
    ],
  };
}

test("reduced-motion still kills the title marquee", async ({ page }) => {
  await stubTauri(page, { layout: layoutFor(480, 520) });
  await page.goto("/");
  const player = page.locator('section[data-pane="player"]');
  await expect(player.getByText(TRACK_NAME)).toBeVisible();


  const title = player.locator(".track-title");
  const cs = await title.evaluate((el) => {
    const s = getComputedStyle(el);
    return { ws: s.whiteSpace, ov: s.overflow, to: s.textOverflow };
  });
  expect(cs.ws).toBe("nowrap");
  expect(cs.ov).toBe("hidden");
  expect(cs.to).toBe("ellipsis");
  const killBlock = await page.evaluate(() => {
    const hits: string[] = [];
    for (const sh of Array.from(document.styleSheets)) {
      let rules: CSSRuleList | null = null;
      try {
        rules = sh.cssRules;
      } catch {
        continue;
      }
      if (!rules) continue;
      for (const r of Array.from(rules)) {
        if (r instanceof CSSMediaRule && r.conditionText.includes("prefers-reduced-motion")) {
          hits.push(r.conditionText);
        }
      }
    }
    return hits;
  });
  expect(killBlock.length).toBeGreaterThan(0);
});

for (const c of CASES) {
  test(`player ${c.w}x${c.h} shows ${c.card}, centered, no spill`, async ({ page }) => {
    await stubTauri(page, { layout: layoutFor(c.w, c.h) });
    await page.goto("/");
    await page.getByRole("button", { name: "Dismiss shortcut hint" }).click();
    const player = page.locator('section[data-pane="player"]');


    if (c.card === "mini") {
      await expect(player.locator(".mini-row")).toBeVisible();
    } else {
      await expect(player.locator(".player-full")).toBeVisible();
    }

    await page.screenshot({ path: `${DIR}/${PREFIX}-${c.w}x${c.h}.png` });

    const box = await player.boundingBox();
    if (!box) throw new Error("player has no box");

    if (c.card === "mini") {
      const mini = player.locator(".mini-row");
      await expect(mini).toBeVisible();
      await expect(player.locator(".player-full")).toBeHidden();
      await expect(mini.locator("img.mini-cover")).toBeVisible();
      await expect(mini.locator(".mini-title")).toContainText(TRACK_NAME);
      await expect(mini.locator(".mini-artist")).toContainText(TRACK_ARTISTS);
      await expect(mini.getByRole("button", { name: "Previous track" })).toBeVisible();
      await expect(mini.getByRole("button", { name: "Next track" })).toBeVisible();


      await expect(mini.getByRole("button", { name: "Adjust volume" })).toBeVisible();
      await expect(mini.locator("input.vol")).toHaveCount(1);
      const miniVolW = await mini.locator("input.vol").evaluate((el) => el.getBoundingClientRect().width);
      expect(miniVolW).toBeLessThanOrEqual(1);
      await expect(player.getByRole("button", { name: "Pause", exact: true })).toHaveCount(1);


      expect(Math.round(box.height)).toBe(c.h);


      for (const sel of [
        'section[data-pane="player"] .mini-row',
        'section[data-pane="player"] .pane-body',
        'section[data-pane="player"]',
      ]) {
        const m = await page.locator(sel).evaluate((el) => ({
          scrollW: el.scrollWidth,
          clientW: el.clientWidth,
          scrollH: el.scrollHeight,
          clientH: el.clientHeight,
        }));
        expect(m.scrollW, `${sel} horizontal`).toBeLessThanOrEqual(m.clientW + 1);
        expect(m.scrollH, `${sel} vertical`).toBeLessThanOrEqual(m.clientH + 1);
      }
      const rowBox = await mini.boundingBox();
      if (!rowBox) throw new Error("mini-row has no box");
      expect(rowBox.height).toBeLessThanOrEqual(72);



      const m = await player.evaluate((pane) => {
        const body = pane.querySelector(".pane-body") as HTMLElement;
        const cover = pane.querySelector(".mini-cover") as HTMLElement;
        const b = body.getBoundingClientRect();
        const bs = getComputedStyle(body);
        const top = b.top + parseFloat(bs.paddingTop);
        const bottom = b.bottom - parseFloat(bs.paddingBottom);
        const cr = cover.getBoundingClientRect();
        return {
          bodyCenterY: (top + bottom) / 2,
          coverCenterY: cr.top + cr.height / 2,
        };
      });
      console.log(`CENTER ${c.w}x${c.h}: ` + JSON.stringify(m));
      expect(Math.abs(m.coverCenterY - m.bodyCenterY)).toBeLessThanOrEqual(8);
    } else {
      await expect(player.locator(".player-full")).toBeVisible();
      await expect(player.locator(".mini-row")).toHaveCount(0);


      for (const sel of [
        'section[data-pane="player"] .player-full',
        'section[data-pane="player"] .pane-body',
        'section[data-pane="player"]',
      ]) {
        const m = await page.locator(sel).evaluate((el) => ({
          scrollW: el.scrollWidth,
          clientW: el.clientWidth,
        }));
        expect(m.scrollW, `${sel} horizontal`).toBeLessThanOrEqual(m.clientW + 1);
      }



      const wrap = await player.locator(".art-transport").evaluate(
        (el) => getComputedStyle(el).flexWrap,
      );
      expect(wrap).toBe("nowrap");
      const centers = await player.locator(".art-transport").evaluate((el) =>
        Array.from(el.querySelectorAll("button")).map((b) => {
          const r = b.getBoundingClientRect();
          return r.top + r.height / 2;
        }),
      );
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);



      const vm = await player.locator(".volume-row").evaluate((el) => ({
        scrollW: el.scrollWidth,
        clientW: el.clientWidth,
      }));
      console.log(`VOLUME ${c.w}x${c.h}: ` + JSON.stringify(vm));
      expect(vm.scrollW).toBeLessThanOrEqual(vm.clientW + 1);



      const artW = await player
        .locator(".art-top .art-img")
        .evaluate((el) => el.getBoundingClientRect().width);
      console.log(`ART ${c.w}x${c.h}: ` + JSON.stringify({ artW }));
      if (c.w < 478) {
        expect(artW).toBeGreaterThan(100);
      } else {
        expect(artW).toBeGreaterThan(148);
      }

      const g = await player.evaluate((pane) => {
        const body = pane.querySelector(".pane-body") as HTMLElement;
        const card = pane.querySelector(".player-full") as HTMLElement;
        const art = pane.querySelector(".art-top") as HTMLElement;
        const b = body.getBoundingClientRect();
        const bs = getComputedStyle(body);
        const padT = parseFloat(bs.paddingTop);
        const padB = parseFloat(bs.paddingBottom);
        const padL = parseFloat(bs.paddingLeft);
        const padR = parseFloat(bs.paddingRight);
        const c = card.getBoundingClientRect();
        const a = art.getBoundingClientRect();
        return {
          bodyContentH: b.height - padT - padB,
          cardH: c.height,
          topGap: c.top - (b.top + padT),
          bottomGap: b.bottom - padB - c.bottom,
          cardCenterY: c.top + c.height / 2,
          bodyCenterY: b.top + padT + (b.height - padT - padB) / 2,
          artCenterX: a.left + a.width / 2,
          bodyCenterX: b.left + padL + (b.width - padL - padR) / 2,
          scrollTop: body.scrollTop,
        };
      });
      console.log(`FULL ${c.w}x${c.h}: ` + JSON.stringify(g));
      if (g.cardH <= g.bodyContentH + 1) {

        expect(Math.abs(g.topGap - g.bottomGap)).toBeLessThanOrEqual(8);
        expect(Math.abs(g.cardCenterY - g.bodyCenterY)).toBeLessThanOrEqual(8);
        expect(Math.abs(g.artCenterX - g.bodyCenterX)).toBeLessThanOrEqual(8);
      } else {

        expect(Math.abs(g.topGap)).toBeLessThanOrEqual(1);
        expect(g.scrollTop).toBe(0);
      }


      await player.locator(".volume-row .vol").scrollIntoViewIfNeeded();
      await expect(player.locator(".volume-row .vol")).toBeVisible();
    }
  });
}
