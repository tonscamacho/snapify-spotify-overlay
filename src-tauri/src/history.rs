use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::overlay::{atomic_write_json, read_json_guarded};

pub const HISTORY_MIN_MS: i64 = 30000;

pub const HISTORY_STORE_VERSION: u8 = 2;
pub const HISTORY_STORE_VERSION_V1: u8 = 1;

pub const HISTORY_IMPORT_MAX_BYTES: u64 = 25 * 1024 * 1024;

pub const HISTORY_STORE_CAP: usize = 50_000;

pub const HISTORY_PAGE_LIMIT: usize = 100;

const HISTORY_FILE: &str = "history-store.json";

fn unknown_name() -> String {
    "Unknown".to_string()
}

fn api_source() -> String {
    "api".to_string()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPlay {
    #[serde(default)]
    pub track_id: String,
    #[serde(default = "unknown_name")]
    pub track_name: String,
    #[serde(default)]
    pub artists: String,
    #[serde(default)]
    pub played_at: i64,
    #[serde(default)]
    pub image: Option<String>,
    #[serde(default)]
    pub uri: String,
    #[serde(default)]
    pub duration_ms: i64,
    #[serde(default)]
    pub ms_played: i64,
    #[serde(default)]
    pub skipped: bool,
    #[serde(default)]
    pub album_name: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub genres: Vec<String>,
    #[serde(default = "api_source")]
    pub source: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMeta {
    #[serde(default)]
    pub track_id: String,
    #[serde(default = "unknown_name")]
    pub track_name: String,
    #[serde(default)]
    pub artists: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub genres: Vec<String>,
    #[serde(default)]
    pub uri: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactPlay {
    pub track: u32,
    pub played_at: i64,
    pub ms: u32,
    #[serde(default)]
    pub flags: u8,
}

pub const FLAG_SKIPPED: u8 = 0x01;
pub const FLAG_IMPORTED: u8 = 0x02;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryStore {
    pub version: u8,
    #[serde(default)]
    pub tracks: Vec<TrackMeta>,
    #[serde(default)]
    pub plays: Vec<CompactPlay>,
    #[serde(default)]
    pub imported_ranges: Vec<String>,
}

impl Default for HistoryStore {
    fn default() -> Self {
        Self {
            version: HISTORY_STORE_VERSION,
            tracks: Vec::new(),
            plays: Vec::new(),
            imported_ranges: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryStoreV1 {
    #[serde(default)]
    pub version: u8,
    #[serde(default)]
    pub plays: Vec<HistoryPlay>,
    #[serde(default)]
    pub imported_ranges: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCounts {
    pub total: usize,
    pub kept: usize,
    pub dropped_short: usize,
    pub dropped_skipped: usize,
    pub dropped_no_uri: usize,
    pub dropped_duplicate: usize,
    pub dropped_invalid: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppendReason {
    Appended,
    Duplicate,
    Short,
    Skipped,
    NoUri,
    Future,
    Invalid,
}

impl AppendReason {
    pub fn as_str(self) -> &'static str {
        match self {
            AppendReason::Appended => "appended",
            AppendReason::Duplicate => "duplicate",
            AppendReason::Short => "short",
            AppendReason::Skipped => "skipped",
            AppendReason::NoUri => "no-uri",
            AppendReason::Future => "future",
            AppendReason::Invalid => "invalid",
        }
    }
}

fn opt_str(v: &Value, keys: &[&str]) -> String {
    for k in keys {
        if let Some(s) = v.get(*k).and_then(Value::as_str) {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    String::new()
}

fn ms_field(v: &Value) -> Option<i64> {
    let n = v
        .get("ms_played")
        .or_else(|| v.get("msPlayed"))
        .or_else(|| v.get("durationMs"))?;
    if let Some(m) = n.as_i64() {
        return if m >= 0 { Some(m) } else { None };
    }
    n.as_f64()
        .filter(|f| f.is_finite() && *f >= 0.0)
        .map(|f| f as i64)
}

fn parse_ts_millis(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => {
            if let Some(m) = n.as_i64() {
                if m > 0 {
                    return Some(m);
                }
            }
            n.as_f64().map(|f| f as i64).filter(|m| *m > 0)
        }
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return None;
            }
            if t.bytes().all(|b| b.is_ascii_digit()) {
                return t.parse::<i64>().ok().filter(|m| *m > 0);
            }
            parse_iso_millis(t)
        }
        _ => None,
    }
}

fn parse_iso_millis(raw: &str) -> Option<i64> {
    let s = raw.trim().replace(' ', "T");
    let after_t = s.split('T').nth(1).unwrap_or("");
    let has_zone = s.ends_with('Z')
        || s.ends_with('z')
        || after_t.contains('+')
        || after_t.contains('-');
    let norm = if has_zone { s } else { format!("{s}Z") };
    chrono::DateTime::parse_from_rfc3339(&norm)
        .ok()
        .map(|d| d.timestamp_millis())
        .filter(|m| *m > 0)
}

fn id_from_uri(uri: &str) -> String {
    uri.rsplit(':')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(uri)
        .to_string()
}

pub fn is_track_uri(uri: &str) -> bool {
    uri.starts_with("spotify:track:")
}

pub fn is_counted(ms: i64, uri: &str) -> bool {
    ms >= HISTORY_MIN_MS && is_track_uri(uri)
}

pub fn play_key(uri: &str, played_at: i64) -> String {
    format!("{uri}@{played_at}")
}

pub fn build_play_index(plays: &[HistoryPlay]) -> HashSet<String> {
    plays.iter().map(|p| play_key(&p.uri, p.played_at)).collect()
}

fn normalize_genres_list(genres: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for g in genres {
        let t = g.trim();
        if t.is_empty() {
            continue;
        }
        if out.iter().any(|h: &String| h.eq_ignore_ascii_case(t)) {
            continue;
        }
        out.push(t.to_string());
    }
    out
}
fn track_index_for(tracks: &mut Vec<TrackMeta>, meta: TrackMeta) -> u32 {
    if let Some(ix) = tracks.iter().position(|t| t.uri == meta.uri) {
        {
            let stored = &mut tracks[ix];
            if stored.album.trim().is_empty() && !meta.album.trim().is_empty() {
                stored.album = meta.album.clone();
            }
            if stored.artists.trim().is_empty() && !meta.artists.trim().is_empty() {
                stored.artists = meta.artists.clone();
            }
            let stored_generic =
                stored.track_name.trim().is_empty() || stored.track_name == unknown_name();
            if stored_generic
                && !meta.track_name.trim().is_empty()
                && meta.track_name != unknown_name()
            {
                stored.track_name = meta.track_name.clone();
            }
        }
        for g in meta.genres {
            let t = g.trim();
            if t.is_empty() {
                continue;
            }
            let known = tracks[ix]
                .genres
                .iter()
                .any(|h| h.eq_ignore_ascii_case(t));
            if !known {
                tracks[ix].genres.push(t.to_string());
            }
        }
        return ix as u32;
    }
    tracks.push(meta);
    (tracks.len() - 1) as u32
}

fn normalize_genres(v: Option<&Value>) -> Vec<String> {
    let Some(v) = v else {
        return Vec::new();
    };
    let items: Vec<&str> = match v {
        Value::Array(arr) => arr.iter().filter_map(Value::as_str).collect(),
        Value::String(s) => vec![s.as_str()],
        _ => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    for g in items {
        let t = g.trim();
        if t.is_empty() {
            continue;
        }
        if out.iter().any(|h: &String| h.eq_ignore_ascii_case(t)) {
            continue;
        }
        out.push(t.to_string());
    }
    out
}

fn genres_of(v: &Value) -> Vec<String> {
    for key in ["genres", "genre", "Genre"] {
        let genres = normalize_genres(v.get(key));
        if !genres.is_empty() {
            return genres;
        }
    }
    Vec::new()
}

fn album_of(v: &Value) -> String {
    opt_str(
        v,
        &[
            "master_metadata_album_album_name",
            "albumName",
            "album_name",
            "album",
        ],
    )
}

fn names_from_list(v: Option<&Value>) -> Vec<String> {
    let Some(items) = v.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let raw = match item {
            Value::String(s) => s.clone(),
            Value::Object(_) => opt_str(item, &["name"]),
            _ => String::new(),
        };
        let t = raw.trim();
        if t.is_empty() || out.iter().any(|h: &String| h == t) {
            continue;
        }
        out.push(t.to_string());
    }
    out
}

fn artists_of(v: &Value) -> String {
    let mut numbered: Vec<String> = Vec::new();
    for i in 1..=10 {
        let name = opt_str(v, &[&format!("master_metadata_artist_name_{i}")]);
        if name.is_empty() {
            break;
        }
        if !numbered.contains(&name) {
            numbered.push(name);
        }
    }
    if !numbered.is_empty() {
        return numbered.join(", ");
    }
    let list = names_from_list(v.get("master_metadata_album_artists"));
    if !list.is_empty() {
        return list.join(", ");
    }
    let flat = names_from_list(v.get("artists"));
    if !flat.is_empty() {
        return flat.join(", ");
    }
    opt_str(
        v,
        &[
            "artists",
            "master_metadata_album_artist_name",
            "artistName",
        ],
    )
}

pub fn play_from_compact(tracks: &[TrackMeta], c: &CompactPlay) -> Option<HistoryPlay> {
    let t = tracks.get(c.track as usize)?;
    Some(HistoryPlay {
        track_id: t.track_id.clone(),
        track_name: t.track_name.clone(),
        artists: t.artists.clone(),
        played_at: c.played_at,
        image: None,
        uri: t.uri.clone(),
        duration_ms: c.ms as i64,
        ms_played: c.ms as i64,
        skipped: (c.flags & FLAG_SKIPPED) != 0,
        album_name: t.album.clone(),
        album: t.album.clone(),
        genres: t.genres.clone(),
        source: if (c.flags & FLAG_IMPORTED) != 0 {
            "imported".to_string()
        } else {
            "api".to_string()
        },
    })
}

fn compact_from_play(tracks: &mut Vec<TrackMeta>, p: &HistoryPlay) -> CompactPlay {
    let album = if !p.album_name.is_empty() {
        p.album_name.clone()
    } else if !p.album.is_empty() {
        p.album.clone()
    } else {
        String::new()
    };
    let meta = TrackMeta {
        track_id: if p.track_id.is_empty() {
            id_from_uri(&p.uri)
        } else {
            p.track_id.clone()
        },
        track_name: if p.track_name.is_empty() {
            unknown_name()
        } else {
            p.track_name.clone()
        },
        artists: p.artists.clone(),
        album,
        genres: normalize_genres_list(&p.genres),
        uri: p.uri.clone(),
    };
    let idx = track_index_for(tracks, meta);
    let heard = if p.duration_ms > 0 {
        p.ms_played.clamp(0, p.duration_ms)
    } else {
        p.ms_played.max(0)
    };
    let ms = heard.min(u32::MAX as i64) as u32;
    let mut flags: u8 = 0;
    if p.skipped {
        flags |= FLAG_SKIPPED;
    }
    if p.source == "imported" {
        flags |= FLAG_IMPORTED;
    }
    CompactPlay {
        track: idx,
        played_at: p.played_at,
        ms,
        flags,
    }
}

pub fn store_plays(store: &HistoryStore) -> Vec<HistoryPlay> {
    let mut out: Vec<HistoryPlay> = store
        .plays
        .iter()
        .filter_map(|c| play_from_compact(&store.tracks, c))
        .collect();
    sort_plays(&mut out);
    out
}

pub fn store_insert(store: &mut HistoryStore, incoming: &[HistoryPlay]) {
    let mut seen: HashSet<String> = HashSet::with_capacity(store.plays.len() + incoming.len());
    for c in &store.plays {
        if let Some(t) = store.tracks.get(c.track as usize) {
            seen.insert(play_key(&t.uri, c.played_at));
        }
    }
    for p in incoming {
        if p.uri.is_empty() || p.played_at <= 0 {
            continue;
        }
        let key = play_key(&p.uri, p.played_at);
        if !seen.insert(key) {
            continue;
        }
        let c = compact_from_play(&mut store.tracks, p);
        store.plays.push(c);
    }
    sort_compact(store);
}

fn sort_compact(store: &mut HistoryStore) {
    let tracks = &store.tracks;
    store.plays.sort_by(|a, b| {
        b.played_at.cmp(&a.played_at).then_with(|| {
            let ua = tracks.get(a.track as usize).map(|t| t.uri.as_str()).unwrap_or("");
            let ub = tracks.get(b.track as usize).map(|t| t.uri.as_str()).unwrap_or("");
            ua.cmp(ub)
        })
    });
}

fn migrate_v1_store(v1: HistoryStoreV1) -> HistoryStore {
    let mut store = HistoryStore {
        version: HISTORY_STORE_VERSION,
        tracks: Vec::new(),
        plays: Vec::new(),
        imported_ranges: v1.imported_ranges,
    };
    store_insert(&mut store, &v1.plays);
    store
}

enum RowOutcome {
    Invalid,
    NoUri,
    Short,
    Skipped,
    Keep(HistoryPlay),
}

fn classify_row(v: &Value, now_ms: i64) -> RowOutcome {
    if v.as_object().is_none() {
        return RowOutcome::Invalid;
    }
    let played_at = v
        .get("ts")
        .or_else(|| v.get("playedAt"))
        .or_else(|| v.get("played_at"))
        .and_then(parse_ts_millis);
    let Some(played_at) = played_at else {
        return RowOutcome::Invalid;
    };
    if played_at > now_ms {
        return RowOutcome::Invalid;
    }
    let Some(ms) = ms_field(v) else {
        return RowOutcome::Invalid;
    };
    let uri = opt_str(v, &["spotify_track_uri", "uri"]);
    if uri.is_empty() || !is_track_uri(&uri) {
        return RowOutcome::NoUri;
    }
    if ms < HISTORY_MIN_MS {
        return RowOutcome::Short;
    }
    let reason_end = opt_str(v, &["reason_end", "reasonEnd"]);
    let skipped = v
        .get("skipped")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || reason_end == "fwdbtn";
    let mut track_name = opt_str(
        v,
        &[
            "master_metadata_track_name",
            "trackName",
            "track_name",
            "name",
        ],
    );
    if track_name.is_empty() {
        track_name = unknown_name();
    }
    let artists = artists_of(v);
    let album = album_of(v);
    let genres = genres_of(v);
    RowOutcome::Keep(HistoryPlay {
        track_id: id_from_uri(&uri),
        track_name,
        artists,
        played_at,
        image: None,
        uri,
        duration_ms: ms,
        ms_played: ms,
        skipped,
        album_name: album.clone(),
        album,
        genres,
        source: "imported".to_string(),
    })
}

fn sort_plays(plays: &mut [HistoryPlay]) {
    plays.sort_by(|a, b| {
        b.played_at
            .cmp(&a.played_at)
            .then_with(|| a.uri.cmp(&b.uri))
    });
}

fn trim_to_cap(_plays: &mut Vec<HistoryPlay>) {}

pub fn import_parse(rows: &[Value], now_ms: i64) -> (Vec<HistoryPlay>, ImportCounts) {
    let mut counts = ImportCounts {
        total: rows.len(),
        kept: 0,
        dropped_short: 0,
        dropped_skipped: 0,
        dropped_no_uri: 0,
        dropped_duplicate: 0,
        dropped_invalid: 0,
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut plays: Vec<HistoryPlay> = Vec::new();
    for r in rows {
        match classify_row(r, now_ms) {
            RowOutcome::Invalid => counts.dropped_invalid += 1,
            RowOutcome::NoUri => counts.dropped_no_uri += 1,
            RowOutcome::Short => counts.dropped_short += 1,
            RowOutcome::Skipped => counts.dropped_skipped += 1,
            RowOutcome::Keep(p) => {
                let key = format!("{}@{}", p.uri, p.played_at);
                if seen.insert(key) {
                    plays.push(p);
                } else {
                    counts.dropped_duplicate += 1;
                }
            }
        }
    }
    sort_plays(&mut plays);
    counts.kept = plays.len();
    (plays, counts)
}

pub fn merge_dedupe(base: &[HistoryPlay], incoming: &[HistoryPlay]) -> Vec<HistoryPlay> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<HistoryPlay> = Vec::new();
    for p in base.iter().chain(incoming.iter()) {
        if p.uri.is_empty() || p.played_at <= 0 {
            continue;
        }
        let key = play_key(&p.uri, p.played_at);
        if seen.insert(key) {
            out.push(p.clone());
        }
    }
    sort_plays(&mut out);
    out
}

fn validate_play(v: &Value) -> Option<HistoryPlay> {
    let uri = opt_str(v, &["uri"]);
    if uri.is_empty() {
        return None;
    }
    let played_at = v.get("playedAt").and_then(parse_ts_millis)?;
    if played_at <= 0 {
        return None;
    }
    let duration_ms = v
        .get("durationMs")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let ms_played = v
        .get("msPlayed")
        .and_then(Value::as_i64)
        .unwrap_or(duration_ms);
    let mut track_id = opt_str(v, &["trackId", "track_id"]);
    if track_id.is_empty() {
        track_id = id_from_uri(&uri);
    }
    let mut track_name = opt_str(v, &["trackName", "track_name", "name"]);
    if track_name.is_empty() {
        track_name = unknown_name();
    }
    let album = opt_str(v, &["albumName", "album_name", "album"]);
    let source = normalize_source(v.get("source").and_then(Value::as_str)).to_string();
    let genres = genres_of(v);
    Some(HistoryPlay {
        track_id,
        track_name,
        artists: opt_str(v, &["artists"]),
        played_at,
        image: v
            .get("image")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        uri,
        duration_ms,
        ms_played,
        skipped: v
            .get("skipped")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        album_name: album.clone(),
        album,
        genres,
        source,
    })
}

pub fn append_listen(
    plays: &[HistoryPlay],
    candidate: &HistoryPlay,
    now_ms: i64,
) -> (Vec<HistoryPlay>, AppendReason) {
    if candidate.uri.is_empty() || !is_track_uri(&candidate.uri) {
        return (plays.to_vec(), AppendReason::NoUri);
    }
    if candidate.played_at <= 0 {
        return (plays.to_vec(), AppendReason::Invalid);
    }
    if candidate.played_at > now_ms {
        return (plays.to_vec(), AppendReason::Future);
    }
    let ms = if candidate.ms_played > 0 {
        candidate.ms_played
    } else {
        candidate.duration_ms
    };
    if ms <= 0 {
        return (plays.to_vec(), AppendReason::Invalid);
    }
    if ms < HISTORY_MIN_MS {
        return (plays.to_vec(), AppendReason::Short);
    }
    let index = build_play_index(plays);
    if index.contains(&play_key(&candidate.uri, candidate.played_at)) {
        return (plays.to_vec(), AppendReason::Duplicate);
    }
    let mut out = plays.to_vec();
    let newest_first = out.first().map(|p| candidate.played_at >= p.played_at).unwrap_or(true);
    if newest_first {
        out.insert(0, candidate.clone());
    } else {
        out.push(candidate.clone());
        sort_plays(&mut out);
    }
    (out, AppendReason::Appended)
}

pub fn store_append(store: &mut HistoryStore, candidate: &HistoryPlay, now_ms: i64) -> AppendReason {
    if candidate.uri.is_empty() || !is_track_uri(&candidate.uri) {
        return AppendReason::NoUri;
    }
    if candidate.played_at <= 0 {
        return AppendReason::Invalid;
    }
    if candidate.played_at > now_ms {
        return AppendReason::Future;
    }
    let ms = if candidate.ms_played > 0 {
        candidate.ms_played
    } else {
        candidate.duration_ms
    };
    if ms <= 0 {
        return AppendReason::Invalid;
    }
    if ms < HISTORY_MIN_MS {
        return AppendReason::Short;
    }
    let mut seen: HashSet<String> = HashSet::with_capacity(store.plays.len() + 1);
    for c in &store.plays {
        if let Some(t) = store.tracks.get(c.track as usize) {
            seen.insert(play_key(&t.uri, c.played_at));
        }
    }
    let key = play_key(&candidate.uri, candidate.played_at);
    if !seen.insert(key) {
        return AppendReason::Duplicate;
    }
    let c = compact_from_play(&mut store.tracks, candidate);
    let is_newest = store.plays.first().map(|f| c.played_at >= f.played_at).unwrap_or(true);
    if is_newest {
        store.plays.insert(0, c);
    } else {
        store.plays.push(c);
        sort_compact(store);
    }
    AppendReason::Appended
}

fn history_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|d| d.join(HISTORY_FILE))
}

fn load_store_from(path: &Path) -> HistoryStore {
    let text = match read_json_guarded(path, |t| {
        serde_json::from_str::<serde_json::Value>(t).is_ok()
    }) {
        Some(t) => t,
        None => return HistoryStore::default(),
    };
    if let Ok(s) = serde_json::from_str::<HistoryStore>(&text) {
        if s.version == HISTORY_STORE_VERSION {
            return s;
        }
    }
    if let Ok(v1) = serde_json::from_str::<HistoryStoreV1>(&text) {
        if v1.version == HISTORY_STORE_VERSION_V1 {
            return migrate_v1_store(v1);
        }
    }
    HistoryStore::default()
}

fn load_store(app: &AppHandle) -> HistoryStore {
    match history_path(app) {
        Some(p) => load_store_from(&p),
        None => HistoryStore::default(),
    }
}

fn save_store(app: &AppHandle, store: &HistoryStore) -> Result<(), String> {
    let path = history_path(app).ok_or("history dir unavailable")?;
    let text = serde_json::to_string(store).map_err(|e| e.to_string())?;
    atomic_write_json(&path, &text).map_err(|e| e.to_string())
}

fn minutes_of(ms: i64) -> i64 {
    (ms.max(0) as f64 / 60000.0).round() as i64
}

fn local_offset_secs(played_at: i64) -> i32 {
    chrono::DateTime::from_timestamp_millis(played_at)
        .map(|utc| {
            chrono::TimeZone::offset_from_utc_datetime(&chrono::Local, &utc.naive_utc())
                .local_minus_utc()
        })
        .unwrap_or(0)
}

fn local_hour(played_at: i64, offset_secs: i32) -> usize {
    let local_ms = played_at + (offset_secs as i64) * 1000;
    local_ms.div_euclid(3_600_000).rem_euclid(24) as usize
}

pub fn store_aggregates(store: &HistoryStore, start: Option<i64>, now_ms: i64) -> Value {
    use std::collections::HashMap;
    let mut total: usize = 0;
    let mut total_ms: i64 = 0;
    let mut tracks: HashSet<String> = HashSet::new();
    let mut artists: HashSet<String> = HashSet::new();
    let mut albums: HashSet<String> = HashSet::new();
    let mut ms_per_hour = [0i64; 24];
    let mut plays_per_hour = [0usize; 24];
    let mut by_artist: HashMap<String, (String, usize, i64)> = HashMap::new();
    for c in &store.plays {
        if c.played_at > now_ms {
            continue;
        }
        if let Some(s) = start {
            if c.played_at < s {
                continue;
            }
        }
        let Some(t) = store.tracks.get(c.track as usize) else {
            continue;
        };
        let ms = c.ms as i64;
        if !is_counted(ms, &t.uri) {
            continue;
        }
        total += 1;
        total_ms += ms.max(0);
        tracks.insert(t.track_id.clone());
        for a in t.artists.split(',') {
            let name = a.trim();
            if name.is_empty() {
                continue;
            }
            artists.insert(name.to_lowercase());
            let key = name.to_lowercase();
            let e = by_artist.entry(key).or_insert((name.to_string(), 0, 0));
            e.1 += 1;
            e.2 += ms.max(0);
        }
        let alb = t.album.trim();
        if !alb.is_empty() {
            albums.insert(alb.to_lowercase());
        }
        let h = local_hour(c.played_at, local_offset_secs(c.played_at));
        plays_per_hour[h] += 1;
        ms_per_hour[h] += ms.max(0);
    }
    let minutes = minutes_of(total_ms);
    let hours = (minutes as f64 / 60.0).round() as i64;
    let mut clocks: Vec<Value> = Vec::with_capacity(24);
    for h in 0..24 {
        clocks.push(serde_json::json!({
            "hour": h,
            "plays": plays_per_hour[h],
            "minutes": minutes_of(ms_per_hour[h]),
        }));
    }
    let mut peak_hour = 0usize;
    for h in 1..24 {
        if plays_per_hour[h] > plays_per_hour[peak_hour] {
            peak_hour = h;
        }
    }
    let mut ranks: Vec<(String, usize, i64)> = by_artist.into_values().collect();
    ranks.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase())));
    ranks.truncate(50);
    let artist_ranks: Vec<Value> = ranks
        .into_iter()
        .map(|(artist, streams, ms)| {
            serde_json::json!({ "artist": artist, "streams": streams, "minutes": minutes_of(ms) })
        })
        .collect();
    let has_imported = !store.imported_ranges.is_empty()
        || store.plays.iter().any(|c| (c.flags & FLAG_IMPORTED) != 0);
    serde_json::json!({
        "total": total,
        "totalMs": total_ms,
        "minutes": minutes,
        "hours": hours,
        "uniqueTracks": tracks.len(),
        "uniqueArtists": artists.len(),
        "uniqueAlbums": albums.len(),
        "hasImported": has_imported,
        "clocks": clocks,
        "peakHour": peak_hour,
        "artistRanks": artist_ranks,
    })
}

pub fn store_page(
    store: &HistoryStore,
    start: Option<i64>,
    now_ms: i64,
    cursor: Option<&str>,
    limit: usize,
) -> (Vec<HistoryPlay>, Option<String>, usize) {
    let limit = limit.clamp(1, 500);
    let mut window: Vec<HistoryPlay> = Vec::new();
    for c in &store.plays {
        if c.played_at > now_ms {
            continue;
        }
        if let Some(s) = start {
            if c.played_at < s {
                continue;
            }
        }
        let Some(t) = store.tracks.get(c.track as usize) else {
            continue;
        };
        let ms = c.ms as i64;
        if !is_counted(ms, &t.uri) {
            continue;
        }
        if let Some(p) = play_from_compact(&store.tracks, c) {
            window.push(p);
        }
    }
    let total = window.len();
    let mut ix0 = 0usize;
    if let Some(cur) = cursor {
        if let Some(ix) = window.iter().position(|p| play_key(&p.uri, p.played_at) == cur) {
            ix0 = ix + 1;
        }
    }
    if ix0 >= total {
        return (Vec::new(), None, total);
    }
    let end = (ix0 + limit).min(total);
    let items = window[ix0..end].to_vec();
    let next = if end < total && !items.is_empty() {
        let last = &items[items.len() - 1];
        Some(play_key(&last.uri, last.played_at))
    } else {
        None
    };
    (items, next, total)
}

#[tauri::command]
pub fn import_history(
    app: AppHandle,
    rows: Vec<Value>,
    batch: Option<String>,
) -> Result<ImportCounts, String> {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let mut store = load_store(&app);
    let (plays, counts) = import_parse(&rows, now_ms);
    if !plays.is_empty() {
        store_insert(&mut store, &plays);
    }
    if let Some(b) = batch {
        let b = b.trim().to_string();
        if !b.is_empty() {
            store.imported_ranges = union_ranges(&store.imported_ranges, &[b]);
        }
    }
    save_store(&app, &store)?;
    Ok(counts)
}

#[tauri::command]
pub fn get_history_stats(
    app: AppHandle,
    start: Option<i64>,
    now: Option<i64>,
) -> Result<Value, String> {
    let store = load_store(&app);
    let now_ms = now
        .filter(|n| *n > 0)
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    Ok(store_aggregates(&store, start, now_ms))
}

#[tauri::command]
pub fn append_listen_cmd(app: AppHandle, play: Value) -> Result<Value, String> {
    let candidate = validate_play(&play).ok_or("invalid play")?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    let mut store = load_store(&app);
    let reason = store_append(&mut store, &candidate, now_ms);
    if reason == AppendReason::Appended {
        save_store(&app, &store)?;
    }
    Ok(serde_json::json!({ "reason": reason.as_str() }))
}

#[tauri::command]
pub fn get_history_plays(app: AppHandle) -> Result<Value, String> {
    let store = load_store(&app);
    let plays = store_plays(&store);
    Ok(serde_json::json!({
        "version": store.version,
        "plays": plays,
        "importedRanges": store.imported_ranges,
    }))
}

#[tauri::command]
pub fn get_history_page(
    app: AppHandle,
    start: Option<i64>,
    now: Option<i64>,
    cursor: Option<String>,
    limit: Option<usize>,
) -> Result<Value, String> {
    let store = load_store(&app);
    let now_ms = now
        .filter(|n| *n > 0)
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let lim = limit.unwrap_or(HISTORY_PAGE_LIMIT);
    let (items, next, total) = store_page(&store, start, now_ms, cursor.as_deref(), lim);
    Ok(serde_json::json!({
        "items": items,
        "nextCursor": next,
        "total": total,
    }))
}

#[tauri::command]
pub fn read_history_file(path: String) -> Result<String, String> {
    let p = path.trim().to_string();
    if p.is_empty() {
        return Err("empty path".to_string());
    }
    if let Ok(meta) = std::fs::metadata(&p) {
        if meta.len() > HISTORY_IMPORT_MAX_BYTES {
            return Err(format!(
                "file over 25MB ({} bytes), skipped",
                meta.len()
            ));
        }
    }
    let text = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    if text.len() as u64 > HISTORY_IMPORT_MAX_BYTES {
        return Err(format!(
            "file over 25MB ({} bytes), skipped",
            text.len()
        ));
    }
    Ok(text)
}

fn normalize_source(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim) {
        Some("imported") => "imported",
        _ => "api",
    }
}

fn union_ranges(base: &[String], extra: &[String]) -> Vec<String> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for r in base.iter().chain(extra.iter()) {
        if !r.trim().is_empty() && seen.insert(r.as_str()) {
            out.push(r.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{
        append_listen, artists_of, build_play_index, import_parse, is_counted, is_track_uri,
        load_store_from, local_hour, merge_dedupe, minutes_of, normalize_source,
        parse_iso_millis, parse_ts_millis, play_key, store_aggregates,
        store_append, store_insert, store_page, store_plays, trim_to_cap, union_ranges,
        classify_row, validate_play, AppendReason, HistoryPlay, HistoryStore,
        RowOutcome,
        HISTORY_IMPORT_MAX_BYTES, HISTORY_MIN_MS, HISTORY_PAGE_LIMIT, HISTORY_STORE_CAP,
        HISTORY_STORE_VERSION, HISTORY_STORE_VERSION_V1,
    };
    use crate::overlay::{atomic_write_json, read_json_guarded};
    use serde_json::{json, Value};
    use std::collections::HashSet;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIRS: AtomicU64 = AtomicU64::new(0);

    const T1: i64 = 1719792000000;
    const T2: i64 = 1719795600000;
    const NOW: i64 = 1719802800000;

    fn test_dir(name: &str) -> PathBuf {
        let n = TEST_DIRS.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "snapify-history-test-{name}-{}-{n}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    fn endsong(uri: &str, ms: i64) -> Value {
        json!({
            "ts": "2024-07-01T00:00:00.000Z",
            "ms_played": ms,
            "master_metadata_track_name": "Song",
            "master_metadata_album_artist_name": "Band",
            "master_metadata_album_album_name": "Album",
            "spotify_track_uri": uri,
            "reason_start": "trackdone",
            "reason_end": "trackdone",
            "skipped": false,
            "mystery_future_field": [1, 2, 3],
        })
    }

    fn play(uri: &str, at: i64) -> HistoryPlay {
        HistoryPlay {
            track_id: uri.rsplit(':').next().unwrap_or(uri).to_string(),
            track_name: uri.to_string(),
            artists: "Band".to_string(),
            played_at: at,
            image: None,
            uri: uri.to_string(),
            duration_ms: 200000,
            ms_played: 200000,
            skipped: false,
            album_name: "Album".to_string(),
            album: "Album".to_string(),
            genres: Vec::new(),
            source: "imported".to_string(),
        }
    }

    fn seq_play(i: usize, base_ms: i64) -> HistoryPlay {
        let uri = format!("spotify:track:seq-{i:06}");
        HistoryPlay {
            track_id: format!("seq-{i:06}"),
            track_name: format!("Song {i}"),
            artists: "Band".to_string(),
            played_at: base_ms + (i as i64) * 1000,
            image: None,
            uri,
            duration_ms: 200000,
            ms_played: 200000,
            skipped: false,
            album_name: format!("Album {:03}", i % 50),
            album: format!("Album {:03}", i % 50),
            genres: Vec::new(),
            source: "imported".to_string(),
        }
    }

    #[test]
    fn floor_and_version_are_pinned() {
        assert_eq!(HISTORY_MIN_MS, 30000);
        assert_eq!(HISTORY_STORE_VERSION, 2);
        assert_eq!(HISTORY_STORE_VERSION_V1, 1);
        assert_eq!(HISTORY_IMPORT_MAX_BYTES, 25 * 1024 * 1024);
        assert_eq!(HISTORY_STORE_CAP, 50_000);
        assert_eq!(HISTORY_PAGE_LIMIT, 100);
    }

    #[test]
    fn allowlist_ignores_unknown_fields() {
        let (plays, counts) = import_parse(&[endsong("spotify:track:aaa", 200000)], NOW);
        assert_eq!(counts.kept, 1);
        assert_eq!(plays[0].uri, "spotify:track:aaa");
        assert_eq!(plays[0].track_id, "aaa");
        assert_eq!(plays[0].played_at, T1);
        assert_eq!(plays[0].source, "imported");
    }

    #[test]
    fn import_counts_drops_by_bucket() {
        let rows = vec![
            endsong("spotify:track:keep", 200000),
            endsong("spotify:track:short", 29999),
            json!({
                "ts": "2024-07-01T00:00:00.000Z",
                "ms_played": 200000,
                "master_metadata_track_name": "S",
                "master_metadata_album_artist_name": "B",
                "master_metadata_album_album_name": "Album S",
                "spotify_track_uri": "spotify:track:skipped-long",
                "skipped": true,
            }),
            json!({
                "ts": "2024-07-01T00:00:01.000Z",
                "ms_played": 200000,
                "master_metadata_track_name": "F",
                "master_metadata_album_artist_name": "B",
                "master_metadata_album_album_name": "Album F",
                "spotify_track_uri": "spotify:track:fwd-long",
                "reason_end": "fwdbtn",
            }),
            json!({
                "ts": "2024-07-01T00:00:00.000Z",
                "ms_played": 10000,
                "master_metadata_track_name": "SS",
                "master_metadata_album_artist_name": "B",
                "spotify_track_uri": "spotify:track:skipped-short",
                "skipped": true,
            }),
            endsong("", 200000),
            json!({
                "ts": "2024-07-01T00:00:00.000Z",
                "ms_played": 200000,
                "master_metadata_track_name": "Pod",
                "master_metadata_album_artist_name": "B",
                "spotify_track_uri": "spotify:episode:pod123",
                "reason_end": "trackdone",
                "skipped": false,
            }),
            Value::Null,
            endsong("spotify:track:keep", 200000),
            endsong("spotify:track:exact", 30000),
        ];
        let (plays, counts) = import_parse(&rows, NOW);
        assert_eq!(counts.total, 10);
        assert_eq!(counts.kept, 4);
        assert_eq!(counts.dropped_short, 2);
        assert_eq!(counts.dropped_skipped, 0);
        assert_eq!(counts.dropped_no_uri, 2);
        assert_eq!(counts.dropped_duplicate, 1);
        assert_eq!(counts.dropped_invalid, 1);
        assert!(plays.iter().any(|p| p.uri == "spotify:track:skipped-long" && p.skipped));
        assert!(plays.iter().any(|p| p.uri == "spotify:track:fwd-long"));
        assert!(!plays.iter().any(|p| p.uri == "spotify:episode:pod123"));
    }

    #[test]
    fn skipped_long_counts_in_aggregates() {
        let rows = vec![
            endsong("spotify:track:keep", 200000),
            json!({
                "ts": "2024-07-01T01:00:00.000Z",
                "ms_played": 200000,
                "master_metadata_track_name": "S",
                "master_metadata_album_artist_name": "B",
                "master_metadata_album_album_name": "Album",
                "spotify_track_uri": "spotify:track:skipped-long",
                "skipped": true,
            }),
        ];
        let (plays, counts) = import_parse(&rows, NOW);
        assert_eq!(counts.kept, 2);
        assert_eq!(counts.dropped_skipped, 0);
        let mut store = HistoryStore::default();
        store_insert(&mut store, &plays);
        let agg = store_aggregates(&store, None, NOW);
        assert_eq!(agg["total"], 2);
        assert_eq!(agg["uniqueAlbums"], 1);
    }

    #[test]
    fn enriched_rows_keep_genres_through_the_store() {
        let mut tagged = endsong("spotify:track:rock-1", 200000);
        tagged["genres"] = json!(["Rock", "indie", "rock", " ", 42]);
        let (plays, counts) = import_parse(&[tagged, endsong("spotify:track:plain", 200000)], NOW);
        assert_eq!(counts.kept, 2);
        assert_eq!(plays[0].genres, Vec::<String>::new());
        assert_eq!(plays[1].genres, vec!["Rock".to_string(), "indie".to_string()]);
        let mut store = HistoryStore::default();
        store_insert(&mut store, &plays);
        let back = store_plays(&store);
        let tagged_back = back
            .iter()
            .find(|p| p.uri == "spotify:track:rock-1")
            .expect("tagged row survives the store");
        assert_eq!(tagged_back.genres, vec!["Rock".to_string(), "indie".to_string()]);
        assert!(back
            .iter()
            .find(|p| p.uri == "spotify:track:plain")
            .expect("plain row survives the store")
            .genres
            .is_empty());
    }

    #[test]
    fn later_play_unions_genres_into_track_metadata() {
        let (first, _) = import_parse(&[endsong("spotify:track:a", 200000)], NOW);
        let mut store = HistoryStore::default();
        store_insert(&mut store, &first);
        assert_eq!(store.tracks.len(), 1);
        assert!(store.tracks[0].genres.is_empty());
        let mut enriched = endsong("spotify:track:a", 200000);
        enriched["ts"] = json!("2024-07-01T01:00:00.000Z");
        enriched["genres"] = json!(["rock"]);
        let (second, second_counts) = import_parse(&[enriched], NOW);
        assert_eq!(second_counts.kept, 1);
        store_insert(&mut store, &second);
        assert_eq!(store.tracks.len(), 1);
        assert_eq!(store.plays.len(), 2);
        assert_eq!(store.tracks[0].genres, vec!["rock".to_string()]);
        let back = store_plays(&store);
        assert_eq!(back.len(), 2);
        assert!(back.iter().all(|p| p.genres == vec!["rock".to_string()]));
    }

    #[test]
    fn genre_keys_are_the_same_in_both_parsers() {
        for key in ["genres", "genre", "Genre"] {
            let mut export_row = row_at(
                "spotify:track:k",
                "Album",
                "Band",
                200000,
                "2024-07-01T00:00:00Z",
            );
            export_row[key] = json!(["rock"]);
            let (plays, _) = import_parse(&[export_row], NOW);
            assert_eq!(
                plays[0].genres,
                vec!["rock".to_string()],
                "import parser dropped {key}"
            );
            let mut stored_row = json!({
                "uri": "spotify:track:k",
                "playedAt": T1,
                "msPlayed": 200000,
            });
            stored_row[key] = json!(["rock"]);
            assert_eq!(
                validate_play(&stored_row).map(|p| p.genres),
                Some(vec!["rock".to_string()]),
                "store parser dropped {key}"
            );
        }
        let plain = row_at(
            "spotify:track:plain",
            "Album",
            "Band",
            200000,
            "2024-07-01T00:00:00Z",
        );
        assert!(import_parse(&[plain], NOW).0[0].genres.is_empty());
        assert!(validate_play(&json!({
            "uri": "spotify:track:plain",
            "playedAt": T1,
            "msPlayed": 200000,
        }))
        .expect("plain stored row parses")
        .genres
        .is_empty());
    }

    #[test]
    fn null_genres_falls_through_to_next_key() {
        for absent in [Value::Null, json!([]), json!(""), json!(42), json!({})] {
            let mut export_row = row_at(
                "spotify:track:fallthrough",
                "Album",
                "Band",
                200000,
                "2024-07-01T00:00:00Z",
            );
            export_row["genres"] = absent.clone();
            export_row["genre"] = json!("rock");
            match classify_row(&export_row, NOW) {
                RowOutcome::Keep(play) => assert_eq!(
                    play.genres,
                    vec!["rock".to_string()],
                    "classify_row dropped the genre after {absent}"
                ),
                _ => panic!("row should keep"),
            }
            let stored_row = json!({
                "uri": "spotify:track:fallthrough",
                "playedAt": T1,
                "msPlayed": 200000,
                "genres": absent.clone(),
                "genre": "rock",
            });
            assert_eq!(
                validate_play(&stored_row).map(|p| p.genres),
                Some(vec!["rock".to_string()]),
                "validate_play dropped the genre after {absent}"
            );
        }
    }

    #[test]
    fn track_uri_gate_drops_podcasts() {
        assert!(is_track_uri("spotify:track:abc"));
        assert!(!is_track_uri("spotify:episode:abc"));
        assert!(!is_track_uri("spotify:show:abc"));
        assert!(!is_track_uri(""));
        assert!(is_counted(200000, "spotify:track:abc"));
        assert!(!is_counted(200000, "spotify:episode:abc"));
        assert!(!is_counted(10000, "spotify:track:abc"));
    }

    #[test]
    fn multi_file_rows_dedupe_in_one_parse() {
        let shared = endsong("spotify:track:shared", 200000);
        let mut file_a = vec![shared.clone()];
        file_a.push(endsong("spotify:track:only-a", 200000));
        let mut file_b = vec![shared.clone()];
        file_b.push(endsong("spotify:track:only-b", 200000));
        let mut rows: Vec<Value> = Vec::new();
        rows.extend(file_a);
        rows.extend(file_b);
        let (plays, counts) = import_parse(&rows, NOW);
        assert_eq!(counts.total, 4);
        assert_eq!(counts.kept, 3);
        assert_eq!(counts.dropped_duplicate, 1);
        let mut uris: Vec<&str> = plays.iter().map(|p| p.uri.as_str()).collect();
        uris.sort_unstable();
        assert_eq!(
            uris,
            vec![
                "spotify:track:only-a",
                "spotify:track:only-b",
                "spotify:track:shared"
            ]
        );
    }

    #[test]
    fn merge_is_idempotent_and_sorted() {
        let once = merge_dedupe(&[play("spotify:track:a", T1)], &[play("spotify:track:b", T2)]);
        assert_eq!(once.len(), 2);
        assert_eq!(once[0].uri, "spotify:track:b");
        let twice = merge_dedupe(
            &once,
            &[play("spotify:track:a", T1), play("spotify:track:b", T2)],
        );
        assert_eq!(twice, once);
    }

    #[test]
    fn merge_grows_trim_free_newest_first() {
        let base: Vec<HistoryPlay> = (0..HISTORY_STORE_CAP + 500).map(|i| seq_play(i, T1)).collect();
        let out = merge_dedupe(&base, &[]);
        assert_eq!(out.len(), HISTORY_STORE_CAP + 500);
        assert_eq!(out[0].played_at, T1 + (HISTORY_STORE_CAP as i64 + 499) * 1000);
        assert_eq!(out[out.len() - 1].played_at, T1);
    }

    #[test]
    fn trim_to_cap_is_identity() {
        let mut small = vec![play("spotify:track:a", T1)];
        trim_to_cap(&mut small);
        assert_eq!(small.len(), 1);
        let mut big: Vec<HistoryPlay> = (0..HISTORY_STORE_CAP + 10).map(|i| seq_play(i, T1)).collect();
        trim_to_cap(&mut big);
        assert_eq!(big.len(), HISTORY_STORE_CAP + 10);
    }

    #[test]
    fn normalized_roundtrip_preserves_rows() {
        let plays = vec![play("spotify:track:a", T1), play("spotify:track:b", T2)];
        let mut store = HistoryStore::default();
        store_insert(&mut store, &plays);
        assert_eq!(store.tracks.len(), 2);
        assert_eq!(store.plays.len(), 2);
        let back = store_plays(&store);
        assert_eq!(back.len(), 2);
        assert_eq!(back[0].uri, "spotify:track:b");
        store_insert(&mut store, &plays);
        assert_eq!(store.plays.len(), 2);
        for c in &store.plays {
            let _ = c.track;
            let _ = c.played_at;
            let _ = c.ms;
            let _ = c.flags;
        }
    }

    #[test]
    fn compact_stores_heard_time_not_track_length() {
        let mut partial = play("spotify:track:partial", T1);
        partial.ms_played = 30_000;
        partial.duration_ms = 240_000;
        let mut store = HistoryStore::default();
        assert_eq!(
            store_append(&mut store, &partial, NOW),
            AppendReason::Appended
        );
        assert_eq!(
            store.plays[0].ms, 30_000,
            "partial listen stored as the full track length"
        );
        assert_eq!(
            store_aggregates(&store, None, NOW)["minutes"],
            1,
            "30s of a 240s track must count as 1 minute, not 4"
        );

        let mut full = play("spotify:track:full", T2);
        full.ms_played = 240_000;
        full.duration_ms = 240_000;
        let mut store = HistoryStore::default();
        assert_eq!(store_append(&mut store, &full, NOW), AppendReason::Appended);
        assert_eq!(store.plays[0].ms, 240_000);

        let mut unknown_len = play("spotify:track:unknown-len", T1);
        unknown_len.ms_played = 45_000;
        unknown_len.duration_ms = 0;
        let mut store = HistoryStore::default();
        assert_eq!(
            store_append(&mut store, &unknown_len, NOW),
            AppendReason::Appended
        );
        assert_eq!(store.plays[0].ms, 45_000);

        let mut silent = play("spotify:track:silent", T1);
        silent.ms_played = 0;
        silent.duration_ms = 240_000;
        let mut store = HistoryStore::default();
        store_insert(&mut store, &[silent]);
        assert_eq!(store.plays[0].ms, 0);
        assert_eq!(store_aggregates(&store, None, NOW)["total"], 0);
    }

    #[test]
    fn normalized_dedupe_across_batches() {
        let mut store = HistoryStore::default();
        store_insert(&mut store, &[play("spotify:track:a", T1)]);
        store_insert(&mut store, &[play("spotify:track:a", T1), play("spotify:track:b", T2)]);
        assert_eq!(store.plays.len(), 2);
        let agg = store_aggregates(&store, None, NOW);
        assert_eq!(agg["total"], 2);
    }

    #[test]
    fn aggregates_mirror_ts_semantics() {
        let rows = vec![
            endsong("spotify:track:t1", 200000),
            json!({
                "ts": "2024-07-01T01:00:00.000Z",
                "ms_played": 180000,
                "master_metadata_track_name": "T2",
                "master_metadata_album_artist_name": "Band B",
                "master_metadata_album_album_name": "Album B",
                "spotify_track_uri": "spotify:track:t2",
                "skipped": true,
            }),
            json!({
                "ts": "2024-07-01T02:00:00.000Z",
                "ms_played": 60000,
                "master_metadata_track_name": "T3",
                "master_metadata_album_artist_name": "Band C",
                "master_metadata_album_album_name": "Album B",
                "spotify_track_uri": "spotify:track:t3",
                "reason_end": "trackdone",
                "skipped": false,
            }),
            endsong("spotify:track:short", 10000),
            json!({
                "ts": "2024-07-01T02:00:00.000Z",
                "ms_played": 200000,
                "master_metadata_track_name": "Pod",
                "master_metadata_album_artist_name": "B",
                "spotify_track_uri": "spotify:episode:x",
                "skipped": false,
            }),
        ];
        let (plays, _) = import_parse(&rows, NOW);
        assert_eq!(plays.len(), 3);
        let mut store = HistoryStore::default();
        store_insert(&mut store, &plays);
        let agg = store_aggregates(&store, None, NOW);
        assert_eq!(agg["total"], 3);
        assert_eq!(agg["hours"], 0);
        assert_eq!(agg["uniqueTracks"], 3);
        assert_eq!(agg["uniqueArtists"], 3);
        assert_eq!(agg["uniqueAlbums"], 2);
        assert_eq!(agg["clocks"].as_array().unwrap().len(), 24);
        let boundary_minutes = |parts: [i64; 3]| {
            let plays: Vec<HistoryPlay> = parts
                .iter()
                .enumerate()
                .map(|(i, ms)| {
                    let mut p = play(
                        &format!("spotify:track:minute-edge-{i}"),
                        T1 + i as i64 * 1_000,
                    );
                    p.ms_played = *ms;
                    p.duration_ms = *ms;
                    p
                })
                .collect();
            let mut boundary = HistoryStore::default();
            store_insert(&mut boundary, &plays);
            store_aggregates(&boundary, None, NOW)["minutes"].clone()
        };
        assert_eq!(boundary_minutes([150_000, 150_000, 149_999]), 7);
        assert_eq!(boundary_minutes([150_000, 150_000, 150_001]), 8);
    }

    #[test]
    fn clocks_bucket_in_local_timezone() {
        use chrono::{Offset as _, TimeZone as _};

        fn independent_local_hour(at: i64) -> (usize, i32) {
            let offset = chrono::Local
                .timestamp_millis_opt(at)
                .single()
                .expect("fixed instant is in range")
                .offset()
                .fix()
                .local_minus_utc();
            let hour =
                (at.div_euclid(1_000) + offset as i64).rem_euclid(86_400) as usize / 3_600;
            (hour, offset)
        }

        let (expected_t1, offset_t1) = independent_local_hour(T1);
        let (expected_t2, offset_t2) = independent_local_hour(T2);
        assert_ne!(expected_t1, expected_t2);
        if offset_t1 != 0 {
            assert_ne!(expected_t1, T1.div_euclid(3_600_000).rem_euclid(24) as usize);
        }
        if offset_t2 != 0 {
            assert_ne!(expected_t2, T2.div_euclid(3_600_000).rem_euclid(24) as usize);
        }

        let mut store = HistoryStore::default();
        store_insert(
            &mut store,
            &[
                play("spotify:track:tz-a", T1),
                play("spotify:track:tz-b", T2),
            ],
        );
        let agg = store_aggregates(&store, None, NOW);
        let clocks = agg["clocks"].as_array().unwrap();
        assert_eq!(clocks.len(), 24);
        assert_eq!(
            clocks[expected_t1]["plays"], 1,
            "T1 should bucket at {expected_t1}"
        );
        assert_eq!(
            clocks[expected_t2]["plays"], 1,
            "T2 should bucket at {expected_t2}"
        );
        assert_eq!(agg["total"], 2);
    }

    #[test]
    fn local_hour_applies_the_offset_not_utc() {
        assert_eq!(local_hour(T1, 0), 0);
        assert_eq!(local_hour(T1, 8 * 3600), 8);
        assert_eq!(local_hour(T1, -5 * 3600), 19);
        assert_eq!(local_hour(T1, 19_800), 5);
        assert_eq!(local_hour(-3_600_000, 0), 23);
        assert_eq!(local_hour(-3_600_000, 3600), 0);
    }

    #[test]
    fn paging_serves_100_row_cursor_windows() {
        let plays: Vec<HistoryPlay> = (0..250).map(|i| seq_play(i, T1)).collect();
        let mut store = HistoryStore::default();
        store_insert(&mut store, &plays);
        let (p1, cur1, total) = store_page(&store, None, NOW, None, 100);
        assert_eq!(total, 250);
        assert_eq!(p1.len(), 100);
        assert!(cur1.is_some());
        let (p2, cur2, _) = store_page(&store, None, NOW, cur1.as_deref(), 100);
        assert_eq!(p2.len(), 100);
        assert!(cur2.is_some());
        let (p3, cur3, _) = store_page(&store, None, NOW, cur2.as_deref(), 100);
        assert_eq!(p3.len(), 50);
        assert_eq!(cur3, None);
        let k1: HashSet<String> = p1.iter().map(|p| play_key(&p.uri, p.played_at)).collect();
        for p in p2.iter().chain(p3.iter()) {
            assert!(!k1.contains(&play_key(&p.uri, p.played_at)));
        }
    }

    #[test]
    fn scale_grows_trim_free_with_correct_aggregates() {
        let n = 60_000usize;
        let mut plays: Vec<HistoryPlay> = Vec::with_capacity(n);
        for i in 0..n {
            let k = i % 1000;
            plays.push(HistoryPlay {
                track_id: format!("big-{k:04}"),
                track_name: format!("Big Song {k}"),
                artists: format!("Big Band {:02}", k % 50),
                played_at: T1 + (i as i64) * 1000,
                image: None,
                uri: format!("spotify:track:big-{k:04}"),
                duration_ms: 200000,
                ms_played: 200000,
                skipped: i % 7 == 0,
                album_name: format!("Big Album {:02}", k % 20),
                album: format!("Big Album {:02}", k % 20),
                genres: Vec::new(),
                source: "imported".to_string(),
            });
        }
        let mut store = HistoryStore::default();
        store_insert(&mut store, &plays);
        assert_eq!(store.plays.len(), n);
        assert_eq!(store.tracks.len(), 1000);
        let agg = store_aggregates(&store, None, T1 + (n as i64) * 1000 + 1000);
        assert_eq!(agg["total"], n);
        assert_eq!(agg["uniqueTracks"], 1000);
        assert_eq!(agg["uniqueAlbums"], 20);
    }

    #[test]
    fn append_reasons_cover_every_refusal() {
        let base = vec![play("spotify:track:a", T1)];
        let mut dup = play("spotify:track:a", T1);
        dup.source = "api".to_string();
        assert_eq!(append_listen(&base, &dup, NOW).1, AppendReason::Duplicate);
        let mut short = play("spotify:track:new", T2);
        short.ms_played = 10000;
        short.duration_ms = 10000;
        assert_eq!(append_listen(&base, &short, NOW).1, AppendReason::Short);
        let mut skipped_long = play("spotify:track:new", T2);
        skipped_long.skipped = true;
        assert_eq!(append_listen(&base, &skipped_long, NOW).1, AppendReason::Appended);
        let mut skipped_short = play("spotify:track:new2", T2);
        skipped_short.skipped = true;
        skipped_short.ms_played = 5000;
        skipped_short.duration_ms = 5000;
        assert_eq!(append_listen(&base, &skipped_short, NOW).1, AppendReason::Short);
        let mut no_uri = play("spotify:track:new", T2);
        no_uri.uri = String::new();
        assert_eq!(append_listen(&base, &no_uri, NOW).1, AppendReason::NoUri);
        let mut pod = play("spotify:track:new", T2);
        pod.uri = "spotify:episode:pod1".to_string();
        assert_eq!(append_listen(&base, &pod, NOW).1, AppendReason::NoUri);
        let future = play("spotify:track:new", NOW + 5000);
        assert_eq!(append_listen(&base, &future, NOW).1, AppendReason::Future);
        let mut bad = play("spotify:track:new", T2);
        bad.played_at = -1;
        assert_eq!(append_listen(&base, &bad, NOW).1, AppendReason::Invalid);
        let fresh = play("spotify:track:new", T2);
        let (out, reason) = append_listen(&base, &fresh, NOW);
        assert_eq!(reason, AppendReason::Appended);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].uri, "spotify:track:new");
        let idx = build_play_index(&base);
        assert!(idx.contains(&play_key("spotify:track:a", T1)));
        assert!(!idx.contains(&play_key("spotify:track:new", T2)));
    }

    #[test]
    fn append_on_large_store_grows_without_evicting() {
        let base: Vec<HistoryPlay> = (0..1000).map(|i| seq_play(i, NOW - 1000 * 1000)).collect();
        let mut fresh = seq_play(9999, NOW - 1000 * 1000);
        fresh.uri = "spotify:track:newest".to_string();
        fresh.track_id = "newest".to_string();
        fresh.played_at = NOW;
        let (out, reason) = append_listen(&base, &fresh, NOW);
        assert_eq!(reason, AppendReason::Appended);
        assert_eq!(out.len(), 1001);
        assert_eq!(out[0].uri, "spotify:track:newest");
        assert!(out.iter().any(|p| p.uri == "spotify:track:seq-000000"));
        let mut store = HistoryStore::default();
        store_insert(&mut store, &base);
        let r = store_append(&mut store, &fresh, NOW);
        assert_eq!(r, AppendReason::Appended);
        assert_eq!(store.plays.len(), 1001);
    }

    #[test]
    fn compact_append_uses_index_set_without_rescan() {
        let mut store = HistoryStore::default();
        store_insert(&mut store, &[play("spotify:track:a", T1)]);
        let dup = play("spotify:track:a", T1);
        assert_eq!(store_append(&mut store, &dup, NOW), AppendReason::Duplicate);
        assert_eq!(store.plays.len(), 1);
        let mut skipped_long = play("spotify:track:b", T2);
        skipped_long.skipped = true;
        assert_eq!(store_append(&mut store, &skipped_long, NOW), AppendReason::Appended);
        assert_eq!(store.plays.len(), 2);
    }

    #[test]
    fn stamps_accept_iso_and_millis() {
        assert_eq!(parse_ts_millis(&json!("2024-07-01T00:00:00.000Z")), Some(T1));
        assert_eq!(parse_ts_millis(&json!(T1)), Some(T1));
        assert_eq!(parse_ts_millis(&json!(T1.to_string())), Some(T1));
        assert_eq!(parse_ts_millis(&json!("not-a-date")), None);
        assert_eq!(parse_ts_millis(&json!(-5)), None);
        assert_eq!(parse_iso_millis("2024-07-01 00:00:00"), Some(T1));
    }

    #[test]
    fn source_allowlist_falls_back_to_api() {
        assert_eq!(normalize_source(Some("imported")), "imported");
        assert_eq!(normalize_source(Some("spotify")), "api");
        assert_eq!(normalize_source(None), "api");
    }

    #[test]
    fn ranges_union_without_repeats() {
        assert_eq!(
            union_ranges(
                &["a".to_string()],
                &["b".to_string(), "a".to_string(), "".to_string()]
            ),
            vec!["a".to_string(), "b".to_string()]
        );
    }

    #[test]
    fn corrupt_primary_restores_from_backup() {
        let dir = test_dir("restore");
        let path = dir.join("history-store.json");
        let mut store = HistoryStore::default();
        store_insert(&mut store, &[play("spotify:track:a", T1)]);
        atomic_write_json(&path, &serde_json::to_string(&store).unwrap()).unwrap();
        atomic_write_json(&path, &serde_json::to_string(&store).unwrap()).unwrap();
        std::fs::write(&path, "{corrupt").unwrap();
        let back = load_store_from(&path);
        assert_eq!(back.version, 2);
        assert_eq!(back.plays.len(), 1);
        let flat = store_plays(&back);
        assert_eq!(flat[0].uri, "spotify:track:a");
        assert!(read_json_guarded(&path, |t| {
            serde_json::from_str::<HistoryStore>(t).is_ok()
        })
        .is_some());
    }

    #[test]
    fn v1_store_migrates_to_normalized_v2() {
        let dir = test_dir("migrate");
        let path = dir.join("history-store.json");
        let v1 = serde_json::json!({
            "version": 1,
            "plays": [
                {"trackId": "a", "trackName": "Song A", "artists": "Band",
                 "playedAt": T1, "image": null, "uri": "spotify:track:a",
                 "durationMs": 200000, "msPlayed": 200000, "skipped": false, "source": "imported"},
                {"trackId": "b", "trackName": "Song B", "artists": "Band",
                 "playedAt": T2, "image": null, "uri": "spotify:track:b",
                 "durationMs": 200000, "msPlayed": 200000, "skipped": false, "source": "imported"}
            ],
            "importedRanges": ["endsong_0"]
        });
        std::fs::write(&path, serde_json::to_string(&v1).unwrap()).unwrap();
        let back = load_store_from(&path);
        assert_eq!(back.version, HISTORY_STORE_VERSION);
        assert_eq!(back.plays.len(), 2);
        assert_eq!(back.tracks.len(), 2);
        assert_eq!(back.imported_ranges, vec!["endsong_0".to_string()]);
        let agg = store_aggregates(&back, None, NOW);
        assert_eq!(agg["total"], 2);
    }

    #[test]
    fn version_mismatch_falls_back_to_empty() {
        let dir = test_dir("version");
        let path = dir.join("history-store.json");
        std::fs::write(&path, r#"{"version":99,"tracks":[],"plays":[],"importedRanges":[]}"#).unwrap();
        let back = load_store_from(&path);
        assert_eq!(back.version, HISTORY_STORE_VERSION);
        assert!(back.plays.is_empty());
    }

    #[test]
    fn page_cursor_never_overlaps_and_total_is_honest() {
        let plays: Vec<HistoryPlay> = (0..5).map(|i| seq_play(i, T1)).collect();
        let mut store = HistoryStore::default();
        store_insert(&mut store, &plays);
        let (a, c1, total) = store_page(&store, None, NOW, None, 2);
        assert_eq!(total, 5);
        assert_eq!(a.len(), 2);
        let (b, c2, _) = store_page(&store, None, NOW, c1.as_deref(), 2);
        assert_eq!(b.len(), 2);
        let (c, c3, _) = store_page(&store, None, NOW, c2.as_deref(), 2);
        assert_eq!(c.len(), 1);
        assert_eq!(c3, None);
        let all: Vec<String> = a.iter().chain(b.iter()).chain(c.iter())
            .map(|p| play_key(&p.uri, p.played_at)).collect();
        let uniq: HashSet<String> = all.iter().cloned().collect();
        assert_eq!(all.len(), uniq.len());
    }

    fn row_at(uri: &str, album: &str, artist: &str, ms: i64, ts: &str) -> Value {
        json!({
            "ts": ts,
            "ms_played": ms,
            "master_metadata_track_name": "Song",
            "master_metadata_album_artist_name": artist,
            "master_metadata_album_album_name": album,
            "spotify_track_uri": uri,
        })
    }

    fn recents_row(uri: &str, ms: i64, ts: i64) -> Value {
        json!({
            "uri": uri,
            "playedAt": ts,
            "trackId": uri.rsplit(':').next().unwrap_or(uri),
            "trackName": "Song",
            "artists": "Band",
            "durationMs": ms,
            "msPlayed": ms,
            "source": "api",
        })
    }

    fn count_parity_fixture() -> Vec<Value> {
        vec![
            recents_row("spotify:track:a", 200000, T2),
            row_at("spotify:track:a", "Album One", "Band", 200000, "2024-07-01T00:00:00Z"),
            row_at("spotify:track:a", "Album One", "Band", 200000, "2024-07-01T00:00:00Z"),
            row_at("spotify:track:b", "Preview Only", "Band", 29999, "2024-07-01T00:05:00Z"),
            json!({
                "ts": "2024-07-01T00:06:00Z",
                "ms_played": 200000,
                "master_metadata_album_album_name": "Podcast Show",
                "spotify_track_uri": "spotify:episode:ep1",
            }),
            row_at("spotify:track:c", "Album Two", "", 150000, "2024-07-02T09:00:00Z"),
            recents_row("spotify:track:d", 180000, T1),
            row_at("spotify:track:d", "Album Three", "Other Band", 180000, "2024-07-02T10:00:00Z"),
        ]
    }

    fn fixture_truth_albums(rows: &[Value]) -> usize {
        let mut set: HashSet<String> = HashSet::new();
        for r in rows {
            let uri = r["spotify_track_uri"].as_str().unwrap_or("");
            let ms = r["ms_played"].as_i64().unwrap_or(0);
            if !is_counted(ms, uri) {
                continue;
            }
            let album = r["master_metadata_album_album_name"].as_str().unwrap_or("").trim();
            if !album.is_empty() {
                set.insert(album.to_lowercase());
            }
        }
        set.len()
    }

    #[test]
    fn aggregates_never_lose_albums_the_store_rows_carry() {
        let recent_plays: Vec<HistoryPlay> = {
            let rows = vec![
                recents_row("spotify:track:a", 200000, T2),
                recents_row("spotify:track:d", 180000, T1),
            ];
            rows.iter()
                .filter_map(|r| {
                    let mut store = HistoryStore::default();
                    store_insert(&mut store, &[HistoryPlay {
                        track_id: r["trackId"].as_str().unwrap_or("").to_string(),
                        track_name: "Song".to_string(),
                        artists: "Band".to_string(),
                        played_at: r["playedAt"].as_i64().unwrap_or(0),
                        image: None,
                        uri: r["uri"].as_str().unwrap_or("").to_string(),
                        duration_ms: 200000,
                        ms_played: 200000,
                        skipped: false,
                        album_name: String::new(),
                        album: String::new(),
                        genres: Vec::new(),
                        source: "api".to_string(),
                    }]);
                    store_plays(&store).into_iter().next()
                })
                .collect()
        };
        assert_eq!(recent_plays.len(), 2);

        let fixture = count_parity_fixture();
        let fixture_now = 1719964800000;
        let (plays, counts) = import_parse(&fixture, fixture_now);
        assert_eq!(counts.total, fixture.len());
        assert_eq!(counts.dropped_short, 1);
        assert_eq!(counts.dropped_no_uri, 1);
        assert_eq!(counts.dropped_duplicate, 1);
        assert_eq!(counts.kept, 5);

        let mut store = HistoryStore::default();
        store_insert(&mut store, &recent_plays);
        store_insert(&mut store, &plays);
        let agg = store_aggregates(&store, None, fixture_now);

        let truth_albums = fixture_truth_albums(&fixture);
        let got_albums = agg["uniqueAlbums"].as_u64().unwrap() as usize;
        println!(
            "count-parity repro | plays overlay={} kept={} | albums overlay={got_albums} fixture={truth_albums}",
            agg["total"], counts.kept
        );
        assert_eq!(agg["total"], 5);
        assert_eq!(
            got_albums, truth_albums,
            "store dropped albums the rows carry"
        );
        assert_eq!(got_albums, 3);
    }

    #[test]
    fn statsfm_parity_credits_performers_not_the_album_label() {
        let rows = vec![
            json!({
                "ts": "2024-07-01T01:00:00Z",
                "ms_played": 200000,
                "master_metadata_track_name": "One",
                "master_metadata_album_artist_name": "Various Artists",
                "master_metadata_artist_name_1": "Performer One",
                "master_metadata_album_album_name": "Compilation",
                "spotify_track_uri": "spotify:track:t1",
            }),
            json!({
                "ts": "2024-07-01T02:00:00Z",
                "ms_played": 200000,
                "master_metadata_track_name": "Two",
                "master_metadata_album_artist_name": "Various Artists",
                "master_metadata_artist_name_1": "Performer Two",
                "master_metadata_album_album_name": "Compilation",
                "spotify_track_uri": "spotify:track:t2",
            }),
        ];
        let (plays, _) = import_parse(&rows, NOW);
        assert_eq!(plays.len(), 2);
        assert_eq!(plays[0].artists, "Performer Two");
        assert_eq!(plays[1].artists, "Performer One");
        let mut store = HistoryStore::default();
        store_insert(&mut store, &plays);
        let agg = store_aggregates(&store, None, NOW);
        assert_eq!(agg["uniqueArtists"].as_u64(), Some(2));
        assert_eq!(agg["uniqueTracks"].as_u64(), Some(2));
        assert_eq!(agg["uniqueAlbums"].as_u64(), Some(1));
    }

    #[test]
    fn statsfm_parity_falls_back_through_every_artist_shape() {
        let cases = vec![
            (
                json!({
                    "master_metadata_album_artist_name": "Label",
                    "master_metadata_album_artists": [
                        { "name": "Array Performer" },
                        { "name": "Second" },
                    ],
                }),
                "Array Performer, Second",
            ),
            (
                json!({
                    "master_metadata_album_artist_name": "Label",
                    "artists": "Flat Performer",
                }),
                "Flat Performer",
            ),
            (
                json!({
                    "master_metadata_album_artist_name": "Label",
                }),
                "Label",
            ),
            (json!({}), ""),
        ];
        for (row, want) in cases {
            assert_eq!(artists_of(&row), want);
        }
    }

    #[test]
    fn minutes_round_half_up_like_the_ts_derivation() {
        assert_eq!(minutes_of(90_000), 2);
        assert_eq!(minutes_of(89_999), 1);
        assert_eq!(minutes_of(0), 0);
        assert_eq!(minutes_of(-5_000), 0);
        assert_eq!(minutes_of(1_860_000), 31);
    }

    #[test]
    fn aggregates_fold_artist_case_so_the_count_matches_the_ranking() {
        let rows = vec![
            json!({
                "ts": "2024-07-01T01:00:00Z",
                "ms_played": 200000,
                "master_metadata_album_artist_name": "Radiohead",
                "master_metadata_album_album_name": "Album One",
                "spotify_track_uri": "spotify:track:c1",
            }),
            json!({
                "ts": "2024-07-01T02:00:00Z",
                "ms_played": 200000,
                "master_metadata_album_artist_name": "radiohead",
                "master_metadata_album_album_name": "album one",
                "spotify_track_uri": "spotify:track:c2",
            }),
        ];
        let (plays, _) = import_parse(&rows, NOW);
        let mut store = HistoryStore::default();
        store_insert(&mut store, &plays);
        let agg = store_aggregates(&store, None, NOW);
        assert_eq!(agg["total"].as_u64(), Some(2));
        assert_eq!(agg["uniqueTracks"].as_u64(), Some(2));
        assert_eq!(agg["uniqueArtists"].as_u64(), Some(1));
        assert_eq!(agg["uniqueAlbums"].as_u64(), Some(1));
        let ranks = agg["artistRanks"].as_array().unwrap();
        assert_eq!(ranks.len(), 1);
        assert_eq!(ranks[0]["streams"].as_u64(), Some(2));
    }

    #[test]
    fn album_backfill_never_overwrites_a_known_name() {
        let known = HistoryPlay {
            track_id: "a".to_string(),
            track_name: "Song".to_string(),
            artists: "Band".to_string(),
            played_at: T1,
            image: None,
            uri: "spotify:track:a".to_string(),
            duration_ms: 200000,
            ms_played: 200000,
            skipped: false,
            album_name: "Album One".to_string(),
            album: "Album One".to_string(),
            genres: Vec::new(),
            source: "imported".to_string(),
        };
        let mut later = known.clone();
        later.played_at = T2;
        later.album_name = "Album Renamed".to_string();
        later.album = "Album Renamed".to_string();
        later.artists = "Other Band".to_string();

        let mut store = HistoryStore::default();
        store_insert(&mut store, &[known]);
        store_insert(&mut store, &[later]);
        assert_eq!(store.tracks.len(), 1);
        assert_eq!(store.tracks[0].album, "Album One");
        assert_eq!(store.tracks[0].artists, "Band");
        assert_eq!(store_plays(&store).len(), 2);
    }
}
