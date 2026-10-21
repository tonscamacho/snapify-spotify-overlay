import { describe, expect, it } from "vitest";
import { parseExtendedHistory } from "./history";
import { bucketListeningClocks, deriveStats } from "./profile";

/**
 * stats.fm parity repro.
 *
 * Feeds one synthetic Extended-history export through the real import path
 * (`parseExtendedHistory` -> `deriveStats`) and prints the overlay numbers
 * beside the numbers stats.fm's documented rules produce for the same rows.
 *
 * stats.fm rules under test (support.stats.fm/docs/import): a stream is a
 * row that reached >=30s; skipped/preview/local-file/podcast rows are not
 * music streams; one uri at one timestamp is one listen.
 *
 * Tolerance: exact (0) for the counting metrics. The fixture is built so the
 * total listened ms is an exact multiple of 60000, which keeps minute/hour
 * rounding from masking a counting defect; rounding has its own test below.
 */

// 2024-07-01T00:00:00.000Z and two following days.
const D1 = 1719792000000;
const DAY = 86400000;

function row(o: Record<string, unknown>): Record<string, unknown> {
  return {
    reason_start: "trackdone",
    reason_end: "trackdone",
    skipped: false,
    ...o,
  };
}

/**
 * The fixture. Deliberate edge cases, each labelled with what it probes:
 *
 * - r1-r3  compilation credits: album artist is the same label for all three,
 *         the performing artists differ. Probes distinct-ARTIST identity.
 * - r4     a 12s preview. Must not count.
 * - r5     an exact `uri@playedAt` repeat of r1. Must not count twice.
 * - r6-r7  same album, two tracks, two days. Probes multi-day + album dedupe.
 * - r8     blank album artist, real track artist supplied. Probes fallback.
 * - r9     blank album NAME, known artist. Proves an unknown album is never
 *         invented and never credited.
 * - r10    podcast uri. Must not count.
 * - r11    local file, empty uri. Must not count.
 * - r12    skipped:true, 200s. Counts under the current documented rule.
 * - r13    reason_end=fwdbtn, 100s. Counts under the current rule.
 * - r14    exactly 30000ms. The floor is inclusive.
 */
const FIXTURE: Record<string, unknown>[] = [
  row({
    ts: "2024-07-01T01:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "Comp Track One",
    master_metadata_album_artist_name: "Various Artists",
    master_metadata_artist_name_1: "Performer One",
    master_metadata_album_album_name: "Compilation One",
    spotify_track_uri: "spotify:track:t1",
  }),
  row({
    ts: "2024-07-01T02:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "Comp Track Two",
    master_metadata_album_artist_name: "Various Artists",
    master_metadata_artist_name_1: "Performer Two",
    master_metadata_album_album_name: "Compilation One",
    spotify_track_uri: "spotify:track:t2",
  }),
  row({
    ts: "2024-07-01T03:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "Comp Track Three",
    master_metadata_album_artist_name: "Various Artists",
    master_metadata_artist_name_1: "Performer One",
    master_metadata_album_album_name: "Compilation One",
    spotify_track_uri: "spotify:track:t3",
  }),
  row({
    ts: "2024-07-01T04:00:00.000Z",
    ms_played: 12000,
    master_metadata_track_name: "Preview",
    master_metadata_album_artist_name: "Performer Four",
    master_metadata_album_album_name: "Album One",
    spotify_track_uri: "spotify:track:t4",
  }),
  row({
    ts: "2024-07-01T01:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "Comp Track One",
    master_metadata_album_artist_name: "Various Artists",
    master_metadata_artist_name_1: "Performer One",
    master_metadata_album_album_name: "Compilation One",
    spotify_track_uri: "spotify:track:t1",
  }),
  row({
    ts: "2024-07-02T01:00:00.000Z",
    ms_played: 330000,
    master_metadata_track_name: "Album Track One",
    master_metadata_album_artist_name: "Performer One",
    master_metadata_album_album_name: "Album One",
    spotify_track_uri: "spotify:track:t5",
  }),
  row({
    ts: "2024-07-02T02:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "Album Track Two",
    master_metadata_album_artist_name: "Performer One",
    master_metadata_album_album_name: "Album One",
    spotify_track_uri: "spotify:track:t6",
  }),
  row({
    ts: "2024-07-02T03:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "Featured Track",
    master_metadata_album_artist_name: "",
    master_metadata_artist_name_1: "Performer Three",
    master_metadata_album_album_name: "Album Two",
    spotify_track_uri: "spotify:track:t7",
  }),
  row({
    ts: "2024-07-02T04:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "No Album Track",
    master_metadata_album_artist_name: "",
    master_metadata_artist_name_1: "Performer Four",
    master_metadata_album_album_name: "",
    spotify_track_uri: "spotify:track:t8",
  }),
  row({
    ts: "2024-07-02T05:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "An Episode",
    master_metadata_album_artist_name: "A Podcast",
    master_metadata_album_album_name: "A Show",
    spotify_track_uri: "spotify:episode:ep1",
  }),
  row({
    ts: "2024-07-02T06:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "A Local File",
    master_metadata_album_artist_name: "Someone Local",
    master_metadata_album_album_name: "",
    spotify_track_uri: "",
  }),
  row({
    ts: "2024-07-03T01:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "Skipped Track",
    master_metadata_album_artist_name: "Performer One",
    master_metadata_album_album_name: "Album One",
    spotify_track_uri: "spotify:track:t9",
    skipped: true,
  }),
  row({
    ts: "2024-07-03T02:00:00.000Z",
    ms_played: 100000,
    master_metadata_track_name: "Forwarded Track",
    master_metadata_album_artist_name: "Performer Five",
    master_metadata_album_album_name: "Album Three",
    spotify_track_uri: "spotify:track:t10",
    reason_end: "fwdbtn",
  }),
  row({
    ts: "2024-07-03T03:00:00.000Z",
    ms_played: 30000,
    master_metadata_track_name: "Exactly Thirty",
    master_metadata_album_artist_name: "Performer Six",
    master_metadata_album_album_name: "Album Four",
    spotify_track_uri: "spotify:track:t11",
  }),
];

/**
 * Hand-derived from the fixture above under the documented rules.
 *
 * kept rows: r1,r2,r3,r6,r7,r8,r9,r12,r13,r14 = 10
 * listened ms: 7*200000 + 330000 + 100000 + 30000 = 1860000 = exactly 31 minutes
 *   (31 / 60 = 0.5167, so hours rounds to 1 without a half-minute edge)
 * distinct tracks: t1..t11 = 10
 * distinct artists (performer identity, not album label):
 *   Performer One, Two, Three, Four, Five, Six = 6
 * distinct albums (non-empty, case-folded):
 *   Compilation One, Album One, Album Two, Album Three, Album Four = 5
 */
const EXPECTED = {
  streams: 10,
  minutes: 31,
  hours: 1,
  uniqueTracks: 10,
  uniqueArtists: 6,
  uniqueAlbums: 5,
} as const;

const NOW = D1 + 4 * DAY;

function report(label: string, got: Record<string, number>): string {
  const rows = (Object.keys(EXPECTED) as (keyof typeof EXPECTED)[])
    .map((k) => {
      const delta = got[k] - EXPECTED[k];
      const mark = delta === 0 ? "ok" : `DELTA ${delta > 0 ? "+" : ""}${delta}`;
      return `  ${k.padEnd(14)} overlay=${String(got[k]).padStart(4)}  stats.fm=${String(
        EXPECTED[k],
      ).padStart(4)}  ${mark}`;
    })
    .join("\n");
  return `${label}\n${rows}`;
}

describe("stats.fm parity repro (fixture-driven)", () => {
  it("matches stats.fm counts on the labelled fixture", () => {
    const { plays, counts } = parseExtendedHistory(FIXTURE, NOW);
    const stats = deriveStats(plays);
    const got = {
      streams: stats.plays,
      minutes: stats.minutes,
      hours: stats.hours,
      uniqueTracks: stats.uniqueTracks,
      uniqueArtists: stats.uniqueArtists,
      uniqueAlbums: stats.uniqueAlbums,
    };
    // Printed so the repro always shows both sides.
    console.log(report("stats.fm parity repro", got));
    console.log(
      `  import tally: total=${counts.total} kept=${counts.kept} short=${counts.droppedShort} ` +
        `skipped=${counts.droppedSkipped} noUri=${counts.droppedNoUri} dup=${counts.droppedDuplicate} ` +
        `invalid=${counts.droppedInvalid}`,
    );
    // The tally must stay honest: kept + every dropped bucket == total.
    expect(
      counts.kept +
        counts.droppedShort +
        counts.droppedSkipped +
        counts.droppedNoUri +
        counts.droppedDuplicate +
        counts.droppedInvalid,
    ).toBe(counts.total);

    for (const k of Object.keys(EXPECTED) as (keyof typeof EXPECTED)[]) {
      expect(`${k}:${got[k]}`).toBe(`${k}:${EXPECTED[k]}`);
    }
  });

  it("keeps the 30s floor inclusive at exactly 30000ms", () => {
    const { plays } = parseExtendedHistory(FIXTURE, NOW);
    expect(plays.some((p) => p.uri === "spotify:track:t11")).toBe(true);
  });

  it("never invents an album or an artist for unknown metadata", () => {
    const { plays } = parseExtendedHistory(FIXTURE, NOW);
    const noAlbum = plays.find((p) => p.uri === "spotify:track:t8");
    expect(noAlbum?.albumName ?? "").toBe("");
    const stats = deriveStats(plays);
    // The blank-album row contributes a stream but never an album.
    expect(stats.uniqueAlbums).toBe(EXPECTED.uniqueAlbums);
  });

  it("rounds minutes half-up and derives hours from the rounded total", () => {
    // 90s = 1.5 min -> 2 minutes, not 1. Pins the rule Rust must mirror.
    const { plays } = parseExtendedHistory(
      [
        row({
          ts: "2024-07-01T01:00:00.000Z",
          ms_played: 90000,
          master_metadata_track_name: "Half Minute Over",
          master_metadata_album_artist_name: "Performer One",
          master_metadata_album_album_name: "Album One",
          spotify_track_uri: "spotify:track:h1",
        }),
      ],
      NOW,
    );
    const stats = deriveStats(plays);
    expect(stats.minutes).toBe(2);
    expect(stats.hours).toBe(0);
  });

  it("folds artist case so the count agrees with the artist ranking", () => {
    const { plays } = parseExtendedHistory(
      [
        row({
          ts: "2024-07-01T01:00:00.000Z",
          ms_played: 200000,
          master_metadata_track_name: "Case One",
          master_metadata_album_artist_name: "Radiohead",
          master_metadata_album_album_name: "Album One",
          spotify_track_uri: "spotify:track:c1",
        }),
        row({
          ts: "2024-07-01T02:00:00.000Z",
          ms_played: 200000,
          master_metadata_track_name: "Case Two",
          master_metadata_album_artist_name: "radiohead",
          master_metadata_album_album_name: "album one",
          spotify_track_uri: "spotify:track:c2",
        }),
      ],
      NOW,
    );
    const stats = deriveStats(plays);
    expect(stats.plays).toBe(2);
    expect(stats.uniqueTracks).toBe(2);
    // Same artist and same album, differently spelled.
    expect(stats.uniqueArtists).toBe(1);
    expect(stats.uniqueAlbums).toBe(1);
  });
});

describe("stats.fm parity repro (artist identity precedence)", () => {
  /** The artist string the parser derives for one row. */
  function artistOf(over: Record<string, unknown>): string {
    const { plays } = parseExtendedHistory(
      [
        row({
          ts: "2024-07-01T01:00:00.000Z",
          ms_played: 200000,
          master_metadata_track_name: "Song",
          master_metadata_album_album_name: "Album One",
          spotify_track_uri: "spotify:track:z1",
          ...over,
        }),
      ],
      NOW,
    );
    return plays[0]?.artists ?? "";
  }

  it("prefers the performing artists over the album label", () => {
    expect(
      artistOf({
        master_metadata_album_artist_name: "Various Artists",
        master_metadata_artist_name_1: "Performer One",
        master_metadata_artist_name_2: "Performer Two",
      }),
    ).toBe("Performer One, Performer Two");
  });

  it("falls back through every artist shape the exports use", () => {
    // Newer endsong: an album-artists array of objects.
    expect(
      artistOf({
        master_metadata_album_artist_name: "Label",
        master_metadata_album_artists: [{ name: "Array Performer" }, { name: "Second" }],
      }),
    ).toBe("Array Performer, Second");
    // Older Streaming_History: a flat comma-joined string.
    expect(
      artistOf({
        master_metadata_album_artist_name: "Label",
        artists: "Flat Performer",
      }),
    ).toBe("Flat Performer");
    // Minimal audio rows: a single album-artist name.
    expect(artistOf({ master_metadata_album_artist_name: "Label" })).toBe("Label");
    // Nothing at all: never invented, and it then contributes no artist.
    expect(artistOf({})).toBe("");
  });

  it("counts a blank artist as no artist rather than an Unknown one", () => {
    const { plays } = parseExtendedHistory(FIXTURE, NOW);
    const stats = deriveStats(plays);
    // Two fixture rows carry no album artist; if either were invented into
    // an "Unknown" bucket the artist total would exceed the expected six.
    expect(stats.uniqueArtists).toBe(EXPECTED.uniqueArtists);
  });
});

describe("stats.fm parity repro (hour buckets)", () => {
  it("sums per-hour minutes with the same rounding as the totals", () => {
    // 270000ms = 4.5 minutes. Each hour bucket rounds its own ms half-up
    // (to 5), the rule `deriveStats` applies to the lifetime total. The
    // stamps are built in local time so the hour index is the same on
    // every machine; the second play sits in the next local hour.
    const atNine = new Date(2024, 6, 1, 9, 10).getTime();
    const atTen = new Date(2024, 6, 1, 10, 40).getTime();
    const { plays } = parseExtendedHistory(
      [
        row({
          playedAt: atNine,
          ms_played: 270000,
          master_metadata_track_name: "Clock A",
          master_metadata_album_artist_name: "Performer One",
          master_metadata_album_album_name: "Album One",
          spotify_track_uri: "spotify:track:k1",
        }),
        row({
          playedAt: atTen,
          ms_played: 270000,
          master_metadata_track_name: "Clock B",
          master_metadata_album_artist_name: "Performer One",
          master_metadata_album_album_name: "Album One",
          spotify_track_uri: "spotify:track:k2",
        }),
      ],
      NOW,
    );
    const buckets = bucketListeningClocks(plays);
    expect(buckets).toHaveLength(24);
    // 4.5 min rounds to 5, not 4 or 4.5.
    expect(buckets[9]).toEqual({ hour: 9, plays: 1, minutes: 5 });
    // The second play lands in its own hour bucket, not hour 9.
    expect(buckets[10]).toEqual({ hour: 10, plays: 1, minutes: 5 });
    expect(buckets[11].minutes).toBe(0);
    expect(buckets.reduce((n, b) => n + b.plays, 0)).toBe(2);
  });
});