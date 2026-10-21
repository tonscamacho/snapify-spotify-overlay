// Profile pane presentation contract (slice E): the stat grid, the genre
// strip, and the section rhythm. Locks what the pane looks like, not what
// it fetches: eight cards on one grid with one gutter and one padding, a
// value/label type scale, a stable column width under a long genre name,
// chips that carry a surface, and a gap below every sticky header that
// matches the gap above the next one. The visible strings are pinned by
// profile-pane.spec.ts and profile-clocks.spec.ts.
import { test, expect, type Page } from "@playwright/test";
import { stubTauri, seedStorage } from "./tauri-mock";
import { PROFILE_ME_NAME } from "./fixtures";

const SHOTS = "docs/design/profile-pane";

function layout(w: number) {
  return {
    version: 3,
    preset: "custom",
    panes: [
      { id: "profile", type: "profile", x: 24, y: 96, w, h: 560, opacity: 0.92, visible: true, z: 1 },
    ],
  };
}

/** A genre long enough to overflow a stat tile. The chips strip below
 *  carries the full name, so the tile is allowed to ellipsize. */
const LONG_GENRE = "contemporary southern rock";

const longGenreWindow = {
  artists: {
    items: [
      { id: "lg-1", name: "Short Band One", genres: [LONG_GENRE], images: [], uri: "spotify:artist:lg-1" },
    ],
    total: 1,
  },
  tracks: { items: [], total: 0 },
};

const emptyWindow = { artists: { items: [], total: 0 }, tracks: { items: [], total: 0 } };

async function boot(
  page: Page,
  opts: { w?: number; theme?: string; surface?: string; fixtures?: Record<string, unknown> } = {},
) {
  const { w = 420, theme, surface, fixtures } = opts;
  await stubTauri(page, { layout: layout(w), edit: true, fixtures });
  if (theme) await seedStorage(page, { "snapify-theme": theme, "snapify-surface": surface ?? "solid" });
  await page.goto("/");
  const pane = page.locator('section[data-pane="profile"]');
  await expect(pane).toBeVisible();
  await expect(pane.locator(".detail-head .detail-title")).toContainText(PROFILE_ME_NAME);
  await expect(pane.getByText("Stats", { exact: true })).toBeVisible();
  return pane;
}

/** One pass over the grid: card widths and heights, the gutter, the card
 *  padding, the value/label type scale, and any horizontal pane overflow. */
async function gridReport(pane: ReturnType<Page["locator"]>) {
  return pane.evaluate((el) => {
    const grid = el.querySelector(".profile-stats") as HTMLElement;
    const tiles = [...el.querySelectorAll(".profile-stat")] as HTMLElement[];
    const value = tiles[1].querySelector("dd") as HTMLElement;
    const label = tiles[1].querySelector("dt") as HTMLElement;
    const body = el.querySelector(".pane-body") as HTMLElement;
    const round = (n: number) => Math.round(n * 10) / 10;
    const style = (n: Element) => getComputedStyle(n);
    return {
      count: tiles.length,
      tracks: style(grid).gridTemplateColumns.split(" ").length,
      widths: [...new Set(tiles.map((t) => round(t.getBoundingClientRect().width)))],
      heights: [...new Set(tiles.map((t) => round(t.getBoundingClientRect().height)))],
      gap: style(grid).gap,
      padding: style(tiles[1]).padding,
      valueFont: parseFloat(style(value).fontSize),
      valueWeight: style(value).fontWeight,
      valueTabular: style(value).fontVariantNumeric,
      valueLines: Math.round(value.getBoundingClientRect().height / parseFloat(style(value).fontSize)),
      labelFont: parseFloat(style(label).fontSize),
      labelWeight: style(label).fontWeight,
      labels: tiles.map((t) => t.querySelector("dt")?.textContent ?? ""),
      filled: tiles.every((t) => (t.querySelector("dd")?.textContent ?? "").trim() !== ""),
      overflowX: body.scrollWidth - body.clientWidth,
    };
  });
}

test("eight stat cards share one grid, gutter, padding, and type scale", async ({ page }) => {
  const pane = await boot(page);
  // Screenshots are the proof here, so wait for the genre row to land.
  await expect(pane.locator(".profile-chips")).toBeVisible();
  const g = await gridReport(pane);

  expect(g.count).toBe(8);
  expect(g.labels).toEqual([
    "Streams",
    "Minutes",
    "Hours",
    "Tracks",
    "Artists",
    "Albums",
    "Top genre",
    "Peak hour",
  ]);
  expect(g.filled).toBe(true);

  // One grid: every card the same width and the same height.
  expect(g.tracks).toBe(3);
  expect(g.widths).toHaveLength(1);
  expect(g.heights).toHaveLength(1);

  // One gutter, one padding.
  expect(g.gap).toBe("8px");
  expect(g.padding).toBe("8px");

  // Value reads above label: bigger, heavier, tabular, one line.
  expect(g.valueFont).toBeGreaterThan(g.labelFont);
  expect(g.valueWeight).toBe("600");
  expect(g.labelWeight).toBe("500");
  expect(g.valueTabular).toContain("tabular-nums");
  expect(g.valueLines).toBe(1);

  // Tabs stay on one row and nothing spills sideways.
  expect(g.overflowX).toBe(0);

  await pane.screenshot({ path: `${SHOTS}/slice-e-02-after-420-dark.png` });

  const light = await boot(page, { theme: "light" });
  await expect(light.locator(".profile-stats")).toBeVisible();
  await expect(light.locator(".profile-chips")).toBeVisible();
  expect((await gridReport(light)).heights).toHaveLength(1);
  await light.screenshot({ path: `${SHOTS}/slice-e-05-after-420-light.png` });
});

test("a long genre name ellipsizes inside its card and the columns hold", async ({ page }) => {
  const pane = await boot(page, {
    fixtures: { topShort: longGenreWindow, topMedium: longGenreWindow, topLong: longGenreWindow },
  });
  await expect(pane.getByText(LONG_GENRE, { exact: true }).first()).toBeVisible();
  await expect(pane.getByText("Top genres", { exact: true })).toBeVisible();

  const report = await pane.evaluate((el) => {
    const tiles = [...el.querySelectorAll(".profile-stat")] as HTMLElement[];
    const genre = tiles[6].querySelector("dd") as HTMLElement;
    const body = el.querySelector(".pane-body") as HTMLElement;
    const round = (n: number) => Math.round(n * 10) / 10;
    return {
      // Clipped, not wrapped and not overflowing.
      lines: Math.round(genre.getBoundingClientRect().height / parseFloat(getComputedStyle(genre).fontSize)),
      clipped: genre.scrollWidth > genre.clientWidth,
      cardWidths: [...new Set(tiles.map((t) => round(t.getBoundingClientRect().width)))],
      overflowX: body.scrollWidth - body.clientWidth,
    };
  });

  expect(report.lines).toBe(1);
  expect(report.clipped).toBe(true);
  expect(report.cardWidths).toHaveLength(1);
  expect(report.overflowX).toBe(0);
  await pane.screenshot({ path: `${SHOTS}/slice-e-04-after-long-genre.png` });
});

test("narrow panes drop to two stat columns without overflow", async ({ page }) => {
  // 340 is the default profile width and keeps three columns; 320, the pane
  // floor, gets two. The 330px tier measures the pane's content box, so
  // with the pane's 1px borders it still applies at pane width 331.
  for (const [w, tracks] of [
    [420, 3],
    [340, 3],
    [320, 2],
    [220, 2],
  ] as const) {
    const pane = await boot(page, { w });
    const g = await gridReport(pane);
    expect(g.tracks, `width ${w}`).toBe(tracks);
    expect(g.widths, `width ${w}`).toHaveLength(1);
    expect(g.overflowX, `width ${w}`).toBe(0);
    if (w === 320) await pane.screenshot({ path: `${SHOTS}/slice-e-03-after-320-two-columns.png` });
  }

  // Both sides of the tier: 331 (content box 329) is inside it, the 340
  // default (content box 338) is outside it.
  const at331 = await boot(page, { w: 331 });
  expect((await gridReport(at331)).tracks, "width 331, inside the 330px content-box tier").toBe(2);
  const at340 = await boot(page, { w: 340 });
  expect((await gridReport(at340)).tracks, "width 340, default pane width").toBe(3);
});

test("genre chips carry a surface and the count recedes", async ({ page }) => {
  const pane = await boot(page);
  await expect(pane.getByText("Top genres", { exact: true })).toBeVisible();
  const chip = pane.locator(".profile-chip").first();
  await expect(chip).toBeVisible();

  const s = await chip.evaluate((el) => {
    const cs = getComputedStyle(el);
    const count = el.querySelector(".profile-chip-count") as HTMLElement;
    return {
      bg: cs.backgroundColor,
      border: `${cs.borderTopWidth} ${cs.borderTopStyle}`,
      radius: cs.borderRadius,
      padding: cs.padding,
      nameColor: cs.color,
      countColor: getComputedStyle(count).color,
      countTabular: getComputedStyle(count).fontVariantNumeric,
    };
  });

  // Before the pass a chip was a bare span: no fill, no border, no radius.
  expect(s.bg).not.toBe("rgba(0, 0, 0, 0)");
  expect(s.border).toBe("1px solid");
  expect(s.radius).toBe("8px");
  expect(s.padding).toBe("3px 8px");
  expect(s.countColor).not.toBe(s.nameColor);
  expect(s.countTabular).toContain("tabular-nums");
});

test("no genre data keeps the honest empty state and mutes both placeholders", async ({ page }) => {
  const pane = await boot(page, {
    fixtures: {
      topShort: emptyWindow,
      topMedium: emptyWindow,
      topLong: emptyWindow,
      recentPlays: { items: [], total: 0 },
    },
  });

  const empty = pane.locator(".profile-empty .empty-title");
  await expect(empty).toHaveText("No genres yet.");
  await expect(empty).toBeVisible();

  // Both word tiles carry the placeholder marker, so the dash reads as
  // absent rather than as a small count.
  const marked = await pane.locator('.profile-stat[data-empty]').count();
  expect(marked).toBe(2);
  const dashes = await pane.locator('.profile-stat[data-empty] dd').allTextContents();
  expect(dashes).toEqual(["—", "—"]);
  const muted = await pane.locator('.profile-stat[data-empty] dd').first().evaluate((el) => {
    const dash = getComputedStyle(el).color;
    const reference = (el.closest(".profile-stats") as HTMLElement).querySelector(
      ".profile-stat:not([data-empty]) dd",
    ) as Element;
    return {
      dash,
      filled: getComputedStyle(reference).color,
      // The reference must come from a filled tile, not the empty one.
      referenceIsFilled: !(reference.closest(".profile-stat") as HTMLElement).hasAttribute("data-empty"),
    };
  });
  expect(muted.referenceIsFilled).toBe(true);
  expect(muted.dash).not.toBe(muted.filled);
  await pane.screenshot({ path: `${SHOTS}/slice-e-06-after-empty-state.png` });
});

test("every sticky header leaves the same gap above its block", async ({ page }) => {
  const pane = await boot(page);
  await expect(pane.getByText("Listening clocks", { exact: true })).toBeVisible();
  // Wait for the genres fetch so the chips row is the block under test.
  await expect(pane.locator(".profile-chips")).toBeVisible();

  const rhythm = await pane.evaluate((el) => {
    const heads = [...el.querySelectorAll(".profile-subhead")] as HTMLElement[];
    const cs = getComputedStyle(heads[1]);
    // Gap from the header's own text baseline box down to the first block
    // it owns, measured the same way for two different sections.
    const gapAfter = (head: HTMLElement) => {
      const block = head.nextElementSibling as HTMLElement;
      const headBox = head.getBoundingClientRect();
      const blockBox = block.getBoundingClientRect();
      const style = getComputedStyle(head);
      const textBottom = headBox.top + parseFloat(style.paddingTop) + parseFloat(style.fontSize) * 1.2;
      return Math.round((blockBox.top - textBottom) * 10) / 10;
    };
    const afterStats = gapAfter(heads[0]);
    const afterGenres = gapAfter(heads[1]);
    const afterClocks = gapAfter(heads[2]);
    return {
      marginTop: cs.marginTop,
      marginBottom: cs.marginBottom,
      blockMargins: [".profile-stats", ".profile-chips", ".listening-clocks"].map((s) => {
        const node = el.querySelector(s) as HTMLElement;
        const m = getComputedStyle(node);
        return `${m.marginTop}/${m.marginBottom}`;
      }),
      afterStats,
      afterGenres,
      afterClocks,
    };
  });

  // The header owns both sides of its row.
  expect(rhythm.marginTop).toBe("8px");
  expect(rhythm.marginBottom).toBe("8px");
  // The blocks between headers carry no margin of their own.
  expect(rhythm.blockMargins).toEqual(["0px/0px", "0px/0px", "0px/0px"]);
  // One step, not the old 9.4px / 16px mix.
  expect(rhythm.afterStats).toBeGreaterThan(13);
  expect(Math.abs(rhythm.afterStats - rhythm.afterGenres)).toBeLessThanOrEqual(1);
  expect(Math.abs(rhythm.afterGenres - rhythm.afterClocks)).toBeLessThanOrEqual(1);
});