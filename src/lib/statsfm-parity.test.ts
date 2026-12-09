import { describe, expect, it } from "vitest";
import { parseExtendedHistory } from "./history";
import { bucketListeningClocks, deriveStats } from "./profile";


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

    console.log(report("stats.fm parity repro", got));
    console.log(
      `  import tally: total=${counts.total} kept=${counts.kept} short=${counts.droppedShort} ` +
        `skipped=${counts.droppedSkipped} noUri=${counts.droppedNoUri} dup=${counts.droppedDuplicate} ` +
        `invalid=${counts.droppedInvalid}`,
    );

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

    expect(stats.uniqueAlbums).toBe(EXPECTED.uniqueAlbums);
  });

  it("rounds minutes half-up and derives hours from the rounded total", () => {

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

    expect(stats.uniqueArtists).toBe(1);
    expect(stats.uniqueAlbums).toBe(1);
  });
});

describe("stats.fm parity repro (artist identity precedence)", () => {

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

    expect(
      artistOf({
        master_metadata_album_artist_name: "Label",
        master_metadata_album_artists: [{ name: "Array Performer" }, { name: "Second" }],
      }),
    ).toBe("Array Performer, Second");

    expect(
      artistOf({
        master_metadata_album_artist_name: "Label",
        artists: "Flat Performer",
      }),
    ).toBe("Flat Performer");

    expect(artistOf({ master_metadata_album_artist_name: "Label" })).toBe("Label");

    expect(artistOf({})).toBe("");
  });

  it("counts a blank artist as no artist rather than an Unknown one", () => {
    const { plays } = parseExtendedHistory(FIXTURE, NOW);
    const stats = deriveStats(plays);


    expect(stats.uniqueArtists).toBe(EXPECTED.uniqueArtists);
  });
});

describe("stats.fm parity repro (hour buckets)", () => {
  it("sums per-hour minutes with the same rounding as the totals", () => {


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

    expect(buckets[9]).toEqual({ hour: 9, plays: 1, minutes: 5 });

    expect(buckets[10]).toEqual({ hour: 10, plays: 1, minutes: 5 });
    expect(buckets[11].minutes).toBe(0);
    expect(buckets.reduce((n, b) => n + b.plays, 0)).toBe(2);
  });
});