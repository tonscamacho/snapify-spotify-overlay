import { describe, expect, it } from "vitest";
import {
  mergeHistory,
  normalizeGenres,
  parseExtendedHistory,
  syncAppend,
} from "./history";
import type { HistoryPlay } from "./history";
import {
  genreLookup,
  genresFromRanks,
  rankArtistsByStreams,
  STREAM_GENRE_TOP_ARTISTS,
  TOP_GENRE_CAP,
} from "./profile";

const T1 = 1719792000000;
const NOW = 1719802800000;

function endsong(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: "2024-07-01T00:00:00.000Z",
    ms_played: 200000,
    master_metadata_track_name: "Song One",
    master_metadata_album_artist_name: "Heavy Rotation",
    master_metadata_album_album_name: "Album A",
    spotify_track_uri: "spotify:track:aaa",
    reason_start: "trackdone",
    reason_end: "trackdone",
    skipped: false,
    ...over,
  };
}

function play(id: string, playedAt: number, over: Partial<HistoryPlay> = {}): HistoryPlay {
  return {
    trackId: id,
    trackName: `Song ${id}`,
    artists: "Heavy Rotation",
    playedAt,
    image: null,
    uri: `spotify:track:${id}`,
    durationMs: 200000,
    ...over,
  };
}

function artist(id: string, name: string, genres: string[]) {
  return { id, name, genres, image: null, uri: "" };
}

describe("normalizeGenres", () => {
  it("trims, drops junk, and dedupes case-insensitively", () => {
    expect(normalizeGenres(["Rock", "indie", "rock", " ", 42, null])).toEqual([
      "Rock",
      "indie",
    ]);
    expect(normalizeGenres("jazz")).toEqual(["jazz"]);
    expect(normalizeGenres(undefined)).toEqual([]);
    expect(normalizeGenres(42)).toEqual([]);
  });
});

describe("genre ingest passthrough", () => {
  it("parseExtendedHistory keeps a supplied genres key", () => {
    const { plays } = parseExtendedHistory(
      [endsong({ genres: ["Rock", "indie", "rock", " ", 42] })],
      NOW,
    );
    expect(plays[0].genres).toEqual(["Rock", "indie"]);
  });

  it("every accepted key spelling reaches the row and the store", () => {
    // `genres`/`genre`/`Genre` is the key set both TS parsers take; Rust
    // `classify_row`/`validate_play` accept the same three, so an enriched
    // row keeps its tags whichever side reads it.
    for (const key of ["genres", "genre", "Genre"]) {
      const { plays } = parseExtendedHistory([endsong({ [key]: ["rock"] })], NOW);
      expect(plays[0].genres, `import dropped ${key}`).toEqual(["rock"]);
      const merged = mergeHistory([], [
        { uri: "spotify:track:s", playedAt: T1, [key]: ["indie"] },
      ]);
      expect(merged.plays[0].genres, `store dropped ${key}`).toEqual(["indie"]);
    }
  });

  it("import rows without genres stay genre-less (no invented key)", () => {
    const { plays } = parseExtendedHistory([endsong()], NOW);
    expect("genres" in plays[0]).toBe(false);
  });

  it("mergeHistory and syncAppend preserve genres", () => {
    const tagged = play("t1", T1, { genres: ["rock"] });
    const merged = mergeHistory([], [tagged]);
    expect(merged.plays[0].genres).toEqual(["rock"]);
    const { store, event } = syncAppend(
      { version: 1 as const, plays: [], importedRanges: [] },
      { ...tagged, uri: "spotify:track:t2", trackId: "t2", playedAt: T1 + 1000 },
      NOW,
    );
    expect(event.reason).toBe("appended");
    expect(store.plays[0].genres).toEqual(["rock"]);
  });
});

describe("genreLookup", () => {
  it("folds case, merges duplicate spellings, skips blank names", () => {
    const lookup = genreLookup([
      artist("a1", "Radiohead", ["rock"]),
      artist("a2", " radiohead ", ["indie", "rock"]),
      artist("a3", "   ", ["jazz"]),
    ]);
    expect(lookup.get("radiohead")).toEqual(["rock", "indie"]);
    expect(lookup.has("")).toBe(false);
  });
});

describe("genresFromRanks", () => {
  it("weighs each stream by every genre of every artist on its row", () => {
    const artists = [
      artist("a1", "Heavy Rotation", ["Rock", "indie"]),
      artist("b1", "Guest Band", ["rock"]),
    ];
    const plays = [
      play("t1", T1),
      play("t2", T1 + 1, { artists: "Heavy Rotation, Guest Band" }),
      play("t3", T1 + 2, { artists: "heavy rotation" }),
    ];
    // t1 and t3 credit rock+indie, the joint row credits rock twice.
    expect(genresFromRanks(rankArtistsByStreams(plays), artists, plays)).toEqual([
      { genre: "rock", count: 4 },
      { genre: "indie", count: 3 },
    ]);
  });

  it("keeps a joint row at rock 19 / pop 10 on both branches", () => {
    // 1 solo A play + 9 `A, B` joint plays, A carrying rock+pop and B
    // carrying rock. One rule — a counted stream credits every genre of
    // every artist on its row — gives rock 10 (A) + 9 (B) = 19 and pop 10
    // (A only). The weaker rule (credit the row's genre union once per
    // genre) gives rock 10 / pop 10, and the alphabetical tie-break then
    // ranks pop first, flipping Top genre.
    const artists = [
      artist("a1", "Artist A", ["rock", "pop"]),
      artist("b1", "Artist B", ["rock"]),
    ];
    const plays = [
      play("solo", T1, { artists: "Artist A" }),
      ...Array.from({ length: 9 }, (_, i) =>
        play(`joint${i}`, T1 + 1000 + i, { artists: "Artist A, Artist B" }),
      ),
    ];
    const expected = [
      { genre: "rock", count: 19 },
      { genre: "pop", count: 10 },
    ];
    // Slice branch: ranks derived from the rows.
    expect(genresFromRanks(rankArtistsByStreams(plays), artists, plays)).toEqual(expected);
    // Large-store branch: Rust's top-50 ranks for the same slice.
    expect(
      genresFromRanks(
        [
          { artist: "Artist A", streams: 10, minutes: 33 },
          { artist: "Artist B", streams: 9, minutes: 30 },
        ],
        artists,
      ),
    ).toEqual(expected);
  });

  it("windows both branches at STREAM_GENRE_TOP_ARTISTS: a 51st-ranked genre never counts", () => {
    expect(STREAM_GENRE_TOP_ARTISTS).toBe(50);
    const leaders = Array.from({ length: 51 }, (_, i) =>
      artist(`a${i}`, `Band ${String(i).padStart(2, "0")}`, i === 50 ? ["jazz"] : ["rock"]),
    );
    const plays = leaders.map((a, i) => play(`t${i}`, T1 + i, { artists: a.name }));
    const allRanks = rankArtistsByStreams(plays, leaders.length);
    expect(allRanks).toHaveLength(51);
    // Rust hands the pane its top 50; the slice branch must read the same
    // window, so the 51st artist's jazz cannot leak into the strip.
    const large = genresFromRanks(allRanks.slice(0, STREAM_GENRE_TOP_ARTISTS), leaders);
    const small = genresFromRanks(allRanks, leaders);
    expect(small).toEqual(large);
    expect(small).toEqual([{ genre: "rock", count: 50 }]);
  });

  it("falls back to row tags when the fetched artist list yields no genre", () => {
    const plays = [
      play("t1", T1, { artists: "Unknown Band", genres: ["Jazz"] }),
      play("t2", T1 + 1, { artists: "Other Band", genres: ["indie"] }),
    ];
    // Both branches pass their rows (the slice, or the large store's
    // page); with no fetched genres the row tags are the only source.
    expect(genresFromRanks(rankArtistsByStreams(plays), [], plays)).toEqual([
      { genre: "indie", count: 1 },
      { genre: "jazz", count: 1 },
    ]);
  });

  it("falls back to the tags a row carries when its artists match nothing", () => {
    const fetched = [artist("a1", "Heavy Rotation", ["rock"])];
    const plays = [
      play("t1", T1, { artists: "Unknown Band", genres: ["jazz"] }),
      play("t2", T1 + 1, { artists: "other band", genres: ["indie"] }),
    ];
    expect(genresFromRanks(rankArtistsByStreams(plays), fetched, plays)).toEqual([
      { genre: "indie", count: 1 },
      { genre: "jazz", count: 1 },
    ]);
  });

  it("prefers fetched artist genres over the row's own tags", () => {
    // The fetch is current and per-artist; the stored tags are only the
    // fallback for artists the window never carried.
    const fetched = [artist("a1", "Heavy Rotation", ["rock"])];
    const plays = [play("t1", T1, { genres: ["jazz"] })];
    expect(genresFromRanks(rankArtistsByStreams(plays), fetched, plays)).toEqual([
      { genre: "rock", count: 1 },
    ]);
  });

  it("ignores short/podcast rows and returns [] with no genre data", () => {
    const fetched = [artist("a1", "Heavy Rotation", ["rock"])];
    const plays = [
      play("short", T1, { msPlayed: 5000, durationMs: 5000 }),
      play("pod", T1 + 1, { uri: "spotify:episode:x" }),
      play("genre-less", T1 + 2, { artists: "Nobody Fetched" }),
    ];
    expect(genresFromRanks(rankArtistsByStreams(plays), fetched, plays)).toEqual([]);
    expect(genresFromRanks([], fetched)).toEqual([]);
  });

  it("caps output", () => {
    expect(TOP_GENRE_CAP).toBe(5);
    const artists = Array.from({ length: 6 }, (_, i) =>
      artist(`a${i}`, `Band ${i}`, [`g${i}`]),
    );
    const plays = artists.map((a, i) =>
      play(`t${i}`, T1 + i, { artists: a.name }),
    );
    expect(genresFromRanks(rankArtistsByStreams(plays), artists, plays)).toHaveLength(
      TOP_GENRE_CAP,
    );
  });

  it("end to end: an import joins the fetched carriers and weighs streams", () => {
    const { plays } = parseExtendedHistory(
      [
        endsong({ spotify_track_uri: "spotify:track:a1" }),
        endsong({
          spotify_track_uri: "spotify:track:a2",
          ts: "2024-07-01T01:00:00.000Z",
        }),
        endsong({
          spotify_track_uri: "spotify:track:a3",
          ts: "2024-07-01T02:00:00.000Z",
        }),
      ],
      NOW,
    );
    const fetched = [artist("a1", "Heavy Rotation", ["rock", "indie"])];
    expect(genresFromRanks(rankArtistsByStreams(plays), fetched, plays)).toEqual([
      { genre: "indie", count: 3 },
      { genre: "rock", count: 3 },
    ]);
  });
});