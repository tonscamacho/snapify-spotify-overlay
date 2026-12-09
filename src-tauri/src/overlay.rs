use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct OverlayRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default)]
    pub radius: f64,
}

#[derive(Clone, Copy, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct MonitorOrigin {
    pub x: i32,
    pub y: i32,
}

#[derive(Default)]
pub struct OverlayState {
    inner: Mutex<OverlayInner>,
}

#[derive(Default)]
struct OverlayInner {
    interactive: bool,
    regions: Vec<OverlayRect>,
    applied_sig: Option<String>,
    ignore_applied: Option<bool>,
    last_dpr: Option<f64>,
    last_origin: Option<MonitorOrigin>,
}

const MAX_REGIONS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PhysRgn {
    l: i32,
    t: i32,
    r: i32,
    b: i32,
    ew: i32,
    eh: i32,
}

fn radius_ellipse(radius_css: f64, scale: f64, w_phys: i32, h_phys: i32) -> (i32, i32) {
    if !(radius_css.is_finite() && scale.is_finite() && scale > 0.0) {
        return (0, 0);
    }
    if radius_css < 0.5 || w_phys <= 0 || h_phys <= 0 {
        return (0, 0);
    }
    let rp = (radius_css * scale).round() as i32;
    if rp <= 0 {
        return (0, 0);
    }
    let max_r = (w_phys.min(h_phys) / 2).max(0);
    let clamped = rp.min(max_r);
    if clamped <= 0 {
        return (0, 0);
    }
    (clamped * 2, clamped * 2)
}

fn phys_regions(
    regions: &[OverlayRect],
    scale: f64,
    dx: f64,
    dy: f64,
) -> Vec<PhysRgn> {
    if !(scale.is_finite() && scale > 0.0) {
        return Vec::new();
    }
    let dxr = dx.round();
    let dyr = dy.round();
    regions
        .iter()
        .filter(|r| {
            r.w > 0.0
                && r.h > 0.0
                && r.w.is_finite()
                && r.h.is_finite()
                && r.x.is_finite()
                && r.y.is_finite()
        })
        .take(MAX_REGIONS)
        .filter_map(|r| {
            let l = (r.x * scale + dxr).round() as i32;
            let t = (r.y * scale + dyr).round() as i32;
            let rr = ((r.x + r.w) * scale + dxr).round() as i32;
            let b = ((r.y + r.h) * scale + dyr).round() as i32;
            if rr > l && b > t {
                let (ew, eh) = radius_ellipse(r.radius, scale, rr - l, b - t);
                Some(PhysRgn { l, t, r: rr, b, ew, eh })
            } else {
                None
            }
        })
        .collect()
}

fn phys_rects(
    regions: &[OverlayRect],
    scale: f64,
    dx: f64,
    dy: f64,
) -> Vec<(i32, i32, i32, i32)> {
    phys_regions(regions, scale, dx, dy)
        .iter()
        .map(|p| (p.l, p.t, p.r, p.b))
        .collect()
}

fn apply_signature(
    interactive: bool,
    dpr: Option<f64>,
    origin: Option<(i32, i32)>,
    rects: &[(i32, i32, i32, i32, i32, i32)],
) -> String {
    format!("{interactive}|{dpr:?}|{origin:?}|{rects:?}")
}

#[cfg(windows)]
const RGN_OR: i32 = 2;

#[cfg(windows)]
#[link(name = "user32")]
extern "system" {
    fn SetWindowRgn(h_wnd: isize, h_rgn: isize, b_redraw: i32) -> i32;
}

#[cfg(windows)]
#[link(name = "gdi32")]
extern "system" {
    fn CreateRectRgn(l: i32, t: i32, r: i32, b: i32) -> isize;
    fn CreateRoundRectRgn(l: i32, t: i32, r: i32, b: i32, w: i32, h: i32) -> isize;
    fn CombineRgn(h_dest: isize, h_src1: isize, h_src2: isize, mode: i32) -> i32;
    fn DeleteObject(h: isize) -> i32;
}

#[cfg(windows)]
fn set_window_region(hwnd: isize, rects: &[PhysRgn]) {
    unsafe {
        let acc = CreateRectRgn(0, 0, 0, 0);
        if acc == 0 {
            return;
        }
        for p in rects {
            let mut part = 0;
            if p.ew > 0 && p.eh > 0 {
                part = CreateRoundRectRgn(p.l, p.t, p.r, p.b, p.ew, p.eh);
            }
            if part == 0 {
                part = CreateRectRgn(p.l, p.t, p.r, p.b);
            }
            if part == 0 {
                continue;
            }
            CombineRgn(acc, acc, part, RGN_OR);
            DeleteObject(part);
        }
        if SetWindowRgn(hwnd, acc, 1) == 0 {
            DeleteObject(acc);
        }
    }
}

fn frame_offset(win: &tauri::WebviewWindow) -> (f64, f64) {
    match (win.inner_position(), win.outer_position()) {
        (Ok(inner), Ok(outer)) => (
            f64::from(inner.x - outer.x),
            f64::from(inner.y - outer.y),
        ),
        _ => (0.0, 0.0),
    }
}

pub(crate) fn window_covers_monitor(win_w: u32, win_h: u32, mon_w: u32, mon_h: u32) -> bool {
    win_w >= mon_w && win_h >= mon_h
}

pub(crate) fn logical_to_physical(logical_px: f64, scale: f64) -> Option<f64> {
    if !(logical_px.is_finite() && scale.is_finite() && scale > 0.0) {
        return None;
    }
    Some(logical_px * scale)
}

pub(crate) fn backup_path_for(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".bak");
    PathBuf::from(name)
}

fn restrict_file_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

pub(crate) fn atomic_write_json(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    if path.exists() {
        let bak = backup_path_for(path);
        let _ = std::fs::remove_file(&bak);
        let _ = std::fs::copy(path, &bak);
        restrict_file_permissions(&bak);
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text)?;
    restrict_file_permissions(&tmp);
    std::fs::rename(&tmp, path)?;
    restrict_file_permissions(path);
    Ok(())
}

pub(crate) fn read_json_guarded(
    path: &Path,
    parse_ok: impl Fn(&str) -> bool,
) -> Option<String> {
    let primary = std::fs::read_to_string(path)
        .ok()
        .filter(|t| !t.trim().is_empty());
    if let Some(text) = primary.as_deref() {
        if parse_ok(text) {
            return primary;
        }
    }
    let bak = backup_path_for(path);
    let btext = std::fs::read_to_string(&bak)
        .ok()
        .filter(|t| !t.trim().is_empty())?;
    if !parse_ok(&btext) {
        return None;
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    let tmp = path.with_extension("tmp");
    if std::fs::write(&tmp, &btext).is_ok() {
        restrict_file_permissions(&tmp);
        let _ = std::fs::rename(&tmp, path);
        restrict_file_permissions(path);
    }
    Some(btext)
}

static BOOT_INSTANT: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
static FIRST_REPORT_ONCE: std::sync::Once = std::sync::Once::new();
static WINDOW_LISTENERS_ONCE: std::sync::Once = std::sync::Once::new();

pub fn note_boot() {
    let _ = BOOT_INSTANT.set(std::time::Instant::now());
}

fn note_first_report(kind: &str) {
    FIRST_REPORT_ONCE.call_once(|| match BOOT_INSTANT.get() {
        Some(t0) => eprintln!(
            "snapify: boot-to-first-overlay-report ({kind}) {}ms",
            t0.elapsed().as_millis()
        ),
        None => eprintln!("snapify: first overlay report ({kind}); boot instant unknown"),
    });
}

fn ensure_window_listeners(app: &AppHandle) {
    WINDOW_LISTENERS_ONCE.call_once(|| {
        let Some(win) = app.get_webview_window("main") else {
            return;
        };
        let handle = app.clone();
        win.on_window_event(move |event| match event {
            tauri::WindowEvent::ScaleFactorChanged { .. } => apply_region(&handle),
            tauri::WindowEvent::Moved(_) => apply_region(&handle),
            tauri::WindowEvent::Resized(_) => apply_region(&handle),
            _ => {}
        });
    });
}

pub(crate) fn apply_region(app: &AppHandle) {
    let (interactive, regions) = match app.try_state::<OverlayState>() {
        Some(s) => match s.inner.lock() {
            Ok(g) => (g.interactive, g.regions.clone()),
            Err(_) => return,
        },
        None => return,
    };
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    if !win.is_visible().unwrap_or(true) {
        return;
    }
    let Some(state) = app.try_state::<OverlayState>() else {
        return;
    };
    let want_ignore = !interactive;
    {
        let mut guard = match state.inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if guard.ignore_applied != Some(want_ignore) {
            guard.ignore_applied = Some(want_ignore);
            drop(guard);
            let _ = win.set_ignore_cursor_events(want_ignore);
        }
    }
    if !interactive {
        let (dpr, origin) = match state.inner.lock() {
            Ok(g) => (g.last_dpr, g.last_origin.map(|o| (o.x, o.y))),
            Err(_) => return,
        };
        let sig = apply_signature(false, dpr, origin, &[]);
        {
            let mut guard = match state.inner.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if guard.applied_sig.as_deref() == Some(sig.as_str()) {
                return;
            }
            guard.applied_sig = Some(sig);
        }
        #[cfg(windows)]
        {
            let hwnd = match win.hwnd() {
                Ok(h) => h.0 as isize,
                Err(_) => return,
            };
            unsafe {
                SetWindowRgn(hwnd, 0, 1);
            }
        }
        return;
    }
    let scale = win.scale_factor().unwrap_or(1.0);
    if !(scale > 0.0) {
        return;
    }
    let (dx, dy) = frame_offset(&win);
    let phys = phys_regions(&regions, scale, dx, dy);
    let rects: Vec<(i32, i32, i32, i32, i32, i32)> =
        phys.iter().map(|p| (p.l, p.t, p.r, p.b, p.ew, p.eh)).collect();
    let (dpr, origin) = match state.inner.lock() {
        Ok(g) => (g.last_dpr, g.last_origin.map(|o| (o.x, o.y))),
        Err(_) => return,
    };
    let sig = apply_signature(interactive, dpr, origin, &rects);
    {
        let mut guard = match state.inner.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if guard.applied_sig.as_deref() == Some(sig.as_str()) {
            return;
        }
        guard.applied_sig = Some(sig);
    }
    #[cfg(windows)]
    {
        let hwnd = match win.hwnd() {
            Ok(h) => h.0 as isize,
            Err(_) => return,
        };
        set_window_region(hwnd, &phys);
    }
}

#[tauri::command]
pub fn set_overlay_mode(app: AppHandle, interactive: bool) -> Result<(), String> {
    let state = app
        .try_state::<OverlayState>()
        .ok_or("overlay state missing")?;
    {
        let mut guard = state.inner.lock().map_err(|e| e.to_string())?;
        guard.interactive = interactive;
    }
    ensure_window_listeners(&app);
    apply_region(&app);
    note_first_report("mode");
    Ok(())
}

fn sanitize_regions(regions: Vec<OverlayRect>) -> Vec<OverlayRect> {
    regions
        .into_iter()
        .filter(|r| {
            r.w > 0.0
                && r.h > 0.0
                && r.w.is_finite()
                && r.h.is_finite()
                && r.x.is_finite()
                && r.y.is_finite()
        })
        .map(|mut r| {
            if !(r.radius.is_finite() && r.radius >= 0.0) {
                r.radius = 0.0;
            }
            r
        })
        .take(MAX_REGIONS)
        .collect()
}

#[tauri::command]
pub fn set_overlay_mode_with_regions(
    app: AppHandle,
    interactive: bool,
    regions: Vec<OverlayRect>,
    device_pixel_ratio: Option<f64>,
    monitor_origin: Option<MonitorOrigin>,
) -> Result<(), String> {
    let state = app
        .try_state::<OverlayState>()
        .ok_or("overlay state missing")?;
    {
        let mut guard = state.inner.lock().map_err(|e| e.to_string())?;
        guard.interactive = interactive;
        guard.regions = sanitize_regions(regions);
        if device_pixel_ratio
            .map(|d| d.is_finite() && d > 0.0)
            .unwrap_or(false)
        {
            guard.last_dpr = device_pixel_ratio;
        }
        if monitor_origin.is_some() {
            guard.last_origin = monitor_origin;
        }
    }
    ensure_window_listeners(&app);
    apply_region(&app);
    note_first_report("mode+regions");
    Ok(())
}

#[tauri::command]
pub fn set_overlay_regions(
    app: AppHandle,
    regions: Vec<OverlayRect>,
    device_pixel_ratio: Option<f64>,
    monitor_origin: Option<MonitorOrigin>,
) -> Result<(), String> {
    let state = app
        .try_state::<OverlayState>()
        .ok_or("overlay state missing")?;
    {
        let mut guard = state.inner.lock().map_err(|e| e.to_string())?;
        guard.regions = sanitize_regions(regions);
        if device_pixel_ratio
            .map(|d| d.is_finite() && d > 0.0)
            .unwrap_or(false)
        {
            guard.last_dpr = device_pixel_ratio;
        }
        if monitor_origin.is_some() {
            guard.last_origin = monitor_origin;
        }
    }
    ensure_window_listeners(&app);
    apply_region(&app);
    note_first_report("regions");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        apply_signature, atomic_write_json, backup_path_for, logical_to_physical,
        phys_rects, phys_regions, radius_ellipse, read_json_guarded, sanitize_regions,
        window_covers_monitor,
    };
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIRS: AtomicU64 = AtomicU64::new(0);

    fn test_dir(name: &str) -> PathBuf {
        let n = TEST_DIRS.fetch_add(1, Ordering::SeqCst);
        let dir =
            std::env::temp_dir().join(format!("snapify-overlay-test-{name}-{}-{n}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    fn parse_ok_json(t: &str) -> bool {
        serde_json::from_str::<serde_json::Value>(t).is_ok()
    }

    #[test]
    fn css_rects_scale_and_offset_to_physical() {
        let regions = vec![super::OverlayRect {
            x: 10.0,
            y: 20.0,
            w: 100.0,
            h: 50.0,
            radius: 0.0,
        }];
        assert_eq!(phys_rects(&regions, 1.5, -7.0, 0.0), vec![(8, 30, 158, 105)]);
    }

    #[test]
    fn fractional_and_double_dpi_scale() {
        let regions = vec![super::OverlayRect {
            x: 10.0,
            y: 20.0,
            w: 100.0,
            h: 50.0,
            radius: 0.0,
        }];
        assert_eq!(phys_rects(&regions, 1.25, -7.0, 0.0), vec![(6, 25, 131, 88)]);
        assert_eq!(phys_rects(&regions, 2.0, -7.0, 0.0), vec![(13, 40, 213, 140)]);
    }

    #[test]
    fn signature_tags_dpr_and_origin() {
        let rects = vec![(8, 30, 158, 105, 0, 0)];
        assert_ne!(
            apply_signature(true, Some(1.0), Some((0, 0)), &rects),
            apply_signature(true, Some(2.0), Some((0, 0)), &rects)
        );
        assert_ne!(
            apply_signature(true, Some(1.0), Some((0, 0)), &rects),
            apply_signature(true, Some(1.0), Some((1920, 0)), &rects)
        );
        assert_eq!(
            apply_signature(true, Some(1.0), Some((0, 0)), &rects),
            apply_signature(true, Some(1.0), Some((0, 0)), &rects)
        );
    }

    #[test]
    fn degenerate_rects_never_reach_the_os() {
        let regions = vec![
            super::OverlayRect { x: 0.0, y: 0.0, w: 0.0, h: 10.0, radius: 0.0 },
            super::OverlayRect { x: 5.0, y: 5.0, w: -3.0, h: 4.0, radius: 0.0 },
            super::OverlayRect { x: f64::NAN, y: 0.0, w: 4.0, h: 4.0, radius: 0.0 },
        ];
        assert!(phys_rects(&regions, 1.0, 0.0, 0.0).is_empty());
    }

    #[test]
    fn signature_settles_identical_reports() {
        let rects = vec![(8, 30, 158, 105, 0, 0)];
        assert_eq!(
            apply_signature(true, None, None, &rects),
            apply_signature(true, None, None, &rects)
        );
        assert_ne!(
            apply_signature(true, None, None, &rects),
            apply_signature(true, None, None, &[(8, 30, 159, 105, 0, 0)])
        );
        assert_ne!(
            apply_signature(true, None, None, &rects),
            apply_signature(false, None, None, &rects)
        );
    }

    #[test]
    fn signature_reapplies_on_radius_only_change() {
        let rounded = vec![(8, 30, 158, 105, 28, 28)];
        let sharp = vec![(8, 30, 158, 105, 0, 0)];
        assert_ne!(
            apply_signature(true, None, None, &rounded),
            apply_signature(true, None, None, &sharp)
        );
        assert_eq!(
            apply_signature(true, None, None, &rounded),
            apply_signature(true, None, None, &rounded)
        );
    }

    #[test]
    fn empty_region_list_means_passthrough() {
        assert!(phys_rects(&[], 1.0, 0.0, 0.0).is_empty());
    }

    #[test]
    fn nonfinite_wh_never_reaches_the_os() {
        let regions = vec![
            super::OverlayRect { x: 0.0, y: 0.0, w: f64::NAN, h: 10.0, radius: 0.0 },
            super::OverlayRect { x: 0.0, y: 0.0, w: 10.0, h: f64::INFINITY, radius: 0.0 },
            super::OverlayRect { x: 0.0, y: f64::INFINITY, w: 10.0, h: 10.0, radius: 0.0 },
        ];
        assert!(phys_rects(&regions, 1.0, 0.0, 0.0).is_empty());
        assert!(phys_regions(&regions, 1.0, 0.0, 0.0).is_empty());
    }

    #[test]
    fn zero_area_after_rounding_is_dropped() {
        let regions = vec![super::OverlayRect {
            x: 10.0, y: 10.0, w: 0.4, h: 0.4, radius: 0.0,
        }];
        assert!(phys_rects(&regions, 1.0, 0.0, 0.0).is_empty());
    }

    #[test]
    fn invalid_scale_yields_empty() {
        let regions = vec![super::OverlayRect {
            x: 10.0, y: 20.0, w: 100.0, h: 50.0, radius: 0.0,
        }];
        assert!(phys_rects(&regions, 0.0, 0.0, 0.0).is_empty());
        assert!(phys_rects(&regions, f64::NAN, 0.0, 0.0).is_empty());
        assert!(phys_rects(&regions, f64::INFINITY, 0.0, 0.0).is_empty());
    }

    #[test]
    fn frame_offset_snaps_to_whole_device_px() {
        let regions = vec![super::OverlayRect {
            x: 10.0, y: 20.0, w: 100.0, h: 50.0, radius: 0.0,
        }];
        assert_eq!(
            phys_rects(&regions, 1.0, 0.6, 0.6),
            phys_rects(&regions, 1.0, 1.0, 1.0)
        );
        assert_eq!(
            phys_rects(&regions, 1.0, 0.4, -0.4),
            phys_rects(&regions, 1.0, 0.0, 0.0)
        );
    }

    #[test]
    fn pill_radius_maps_to_stadium_ellipse() {
        let regions = vec![super::OverlayRect {
            x: 100.0, y: 12.0, w: 400.0, h: 44.0, radius: 22.0,
        }];
        let phys = phys_regions(&regions, 1.0, 0.0, 0.0);
        assert_eq!(phys.len(), 1);
        assert_eq!((phys[0].r - phys[0].l, phys[0].b - phys[0].t), (400, 44));
        assert_eq!((phys[0].ew, phys[0].eh), (44, 44));
    }

    #[test]
    fn pill_radius_scales_with_dpr() {
        let regions = vec![super::OverlayRect {
            x: 100.0, y: 12.0, w: 400.0, h: 44.0, radius: 22.0,
        }];
        let phys = phys_regions(&regions, 1.5, 0.0, 0.0);
        assert_eq!(phys.len(), 1);
        let h_phys = phys[0].b - phys[0].t;
        assert_eq!(h_phys, 66);
        assert_eq!((phys[0].ew, phys[0].eh), (66, 66));
    }

    #[test]
    fn radius_clamps_and_square_falls_back() {
        assert_eq!(radius_ellipse(0.0, 1.0, 400, 44), (0, 0));
        assert_eq!(radius_ellipse(0.2, 1.0, 400, 44), (0, 0));
        assert_eq!(radius_ellipse(f64::NAN, 1.0, 400, 44), (0, 0));
        assert_eq!(radius_ellipse(999.0, 1.0, 400, 44), (44, 44));
        assert_eq!(radius_ellipse(22.0, 1.0, 20, 44), (20, 20));
        assert_eq!(radius_ellipse(999.0, 2.0, 800, 88), (88, 88));
    }

    #[test]
    fn phys_regions_geometry_matches_rects() {
        let regions = vec![
            super::OverlayRect { x: 10.0, y: 20.0, w: 100.0, h: 50.0, radius: 0.0 },
            super::OverlayRect { x: 100.0, y: 12.0, w: 400.0, h: 44.0, radius: 22.0 },
        ];
        let tuples = phys_rects(&regions, 1.5, -7.0, 0.0);
        let phys = phys_regions(&regions, 1.5, -7.0, 0.0);
        assert_eq!(tuples.len(), 2);
        assert_eq!(phys.len(), 2);
        for (i, (l, t, r, b)) in tuples.iter().enumerate() {
            assert_eq!((phys[i].l, phys[i].t, phys[i].r, phys[i].b), (*l, *t, *r, *b));
        }
        assert_eq!((phys[0].ew, phys[0].eh), (0, 0));
        assert!(phys[1].ew > 0 && phys[1].eh > 0);
    }

    #[test]
    fn overlay_rect_radius_defaults_to_zero() {
        let r: super::OverlayRect = serde_json::from_str(
            r#"{"x":1.0,"y":2.0,"w":3.0,"h":4.0}"#,
        )
        .expect("radius defaults");
        assert_eq!(r.radius, 0.0);
    }

    #[test]
    fn passive_sig_clears_and_settles() {
        let empty: Vec<(i32, i32, i32, i32, i32, i32)> = vec![];
        assert_ne!(
            apply_signature(false, None, None, &empty),
            apply_signature(true, None, None, &empty)
        );
        assert_eq!(
            apply_signature(false, Some(1.0), Some((0, 0)), &empty),
            apply_signature(false, Some(1.0), Some((0, 0)), &empty)
        );
        assert_ne!(
            apply_signature(false, Some(1.0), Some((0, 0)), &empty),
            apply_signature(false, Some(2.0), Some((0, 0)), &empty)
        );
    }

    #[test]
    fn atomic_write_roundtrips_through_guarded_read() {
        let dir = test_dir("roundtrip");
        let path = dir.join("k.json");
        atomic_write_json(&path, r#"{"a":1}"#).unwrap();
        let back = read_json_guarded(&path, parse_ok_json).expect("read back");
        assert_eq!(back, r#"{"a":1}"#);
        assert!(!backup_path_for(&path).exists());
        atomic_write_json(&path, r#"{"a":2}"#).unwrap();
        let bak = std::fs::read_to_string(backup_path_for(&path)).unwrap();
        assert_eq!(bak, r#"{"a":1}"#);
    }

    #[test]
    fn corrupt_primary_restores_from_backup() {
        let dir = test_dir("restore");
        let path = dir.join("k.json");
        atomic_write_json(&path, r#"{"good":true}"#).unwrap();
        atomic_write_json(&path, r#"{"good":false}"#).unwrap();
        std::fs::write(&path, "{corrupt").unwrap();
        let back = read_json_guarded(&path, parse_ok_json).expect("backup rescue");
        assert_eq!(back, r#"{"good":true}"#);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"{"good":true}"#);
        assert_eq!(
            std::fs::read_to_string(backup_path_for(&path)).unwrap(),
            r#"{"good":true}"#
        );
    }

    #[test]
    fn missing_or_doubly_corrupt_yields_none() {
        let dir = test_dir("none");
        let path = dir.join("absent.json");
        assert!(read_json_guarded(&path, parse_ok_json).is_none());
        std::fs::write(&path, "{bad").unwrap();
        std::fs::write(backup_path_for(&path), "{alsobad").unwrap();
        assert!(read_json_guarded(&path, parse_ok_json).is_none());
    }

    #[test]
    fn sanitize_drops_degenerate_and_normalizes_radius() {
        let regions = vec![
            super::OverlayRect { x: 10.0, y: 10.0, w: 100.0, h: 50.0, radius: 0.0 },
            super::OverlayRect { x: 0.0, y: 0.0, w: 0.0, h: 10.0, radius: 0.0 },
            super::OverlayRect { x: 5.0, y: 5.0, w: -3.0, h: 4.0, radius: 0.0 },
            super::OverlayRect { x: f64::NAN, y: 0.0, w: 4.0, h: 4.0, radius: 0.0 },
            super::OverlayRect { x: 20.0, y: 20.0, w: 50.0, h: 20.0, radius: f64::NAN },
            super::OverlayRect { x: 30.0, y: 30.0, w: 50.0, h: 20.0, radius: -4.0 },
        ];
        let clean = sanitize_regions(regions);
        assert_eq!(clean.len(), 3);
        assert_eq!((clean[0].x, clean[0].y, clean[0].w, clean[0].h), (10.0, 10.0, 100.0, 50.0));
        assert_eq!(clean[0].radius, 0.0);
        assert_eq!(clean[1].radius, 0.0);
        assert_eq!(clean[2].radius, 0.0);
    }

    #[test]
    fn sanitize_caps_at_max_regions() {
        let regions: Vec<super::OverlayRect> = (0..200)
            .map(|i| super::OverlayRect {
                x: i as f64,
                y: 0.0,
                w: 10.0,
                h: 10.0,
                radius: 0.0,
            })
            .collect();
        assert_eq!(sanitize_regions(regions).len(), super::MAX_REGIONS);
    }

    #[test]
    fn window_config_is_maximized_transparent_overlay() {
        let raw = include_str!("../tauri.conf.json");
        let cfg: serde_json::Value =
            serde_json::from_str(raw).expect("tauri.conf.json parses");
        let win = cfg
            .pointer("/app/windows/0")
            .expect("main window block exists");
        assert_eq!(win["maximized"], true, "must start maximized");
        assert_eq!(win["fullscreen"], false, "exclusive fullscreen hides games");
        assert_eq!(win["transparent"], true, "game shows through gaps");
        assert_eq!(win["decorations"], false, "frameless chromeless overlay");
        assert_eq!(win["alwaysOnTop"], true, "pins over the game");
        assert_eq!(win["center"], true, "boot lands on the current monitor");
        assert_eq!(win["maximizable"], true, "maximize must be allowed");
        assert_eq!(win["focus"], false, "boot must not steal the game");
        assert_eq!(win["visible"], true, "first paint is visible");
        let w = win["width"].as_u64().expect("width present");
        let h = win["height"].as_u64().expect("height present");
        assert!(w < 1920 && h < 1080, "restored rect stays a fallback");
    }

    #[test]
    fn restored_1280x800_does_not_cover_1080p() {
        assert!(!window_covers_monitor(1280, 800, 1920, 1080));
        assert!(window_covers_monitor(1920, 1080, 1920, 1080));
        assert!(window_covers_monitor(1920, 1040, 1920, 1040));
        assert!(!window_covers_monitor(1920, 1040, 1920, 1080));
    }

    #[test]
    fn dpr_virtualization_shifts_the_restored_rect() {
        assert_eq!(logical_to_physical(1920.0, 1.0), Some(1920.0));
        assert_eq!(logical_to_physical(1536.0, 1.25), Some(1920.0));
        assert_eq!(logical_to_physical(1280.0, 1.5), Some(1920.0));
        assert_eq!(logical_to_physical(1920.0, 1.25), Some(2400.0));
        assert_eq!(logical_to_physical(1280.0, 0.0), None);
        assert_eq!(logical_to_physical(f64::NAN, 1.0), None);
    }

    #[test]
    fn maximized_is_work_area_not_exclusive_fullscreen() {
        let (full_w, full_h) = (1920u32, 1080u32);
        let (work_w, work_h) = (1920u32, 1040u32);
        assert!(work_w <= full_w && work_h < full_h);
        assert!(!window_covers_monitor(1280, 800, work_w, work_h));
        assert!(window_covers_monitor(work_w, work_h, work_w, work_h));
    }

    #[test]
    fn maximized_covers_every_matrix_monitor() {
        for &(win_w, win_h, mon_w, mon_h) in [
            (1366u32, 768u32, 1366u32, 768u32),
            (1920, 1080, 1920, 1080),
            (2560, 1440, 2560, 1440),
            (3840, 2160, 3840, 2160),
            (3440, 1440, 3440, 1440),
            (1080, 1920, 1080, 1920),
        ]
        .iter()
        {
            assert!(
                window_covers_monitor(win_w, win_h, mon_w, mon_h),
                "maximized {win_w}x{win_h} must cover {mon_w}x{mon_h}"
            );
            assert!(
                !window_covers_monitor(1280, 800, mon_w, mon_h)
                    || (mon_w <= 1280 && mon_h <= 800),
                "restored 1280x800 must not cover {mon_w}x{mon_h}"
            );
        }
        assert!(window_covers_monitor(1920, 1040, 1920, 1040));
        assert!(window_covers_monitor(2560, 1400, 2560, 1400));
        assert!(!window_covers_monitor(1920, 1040, 1920, 1080));
    }

    #[test]
    fn dpr_matrix_maps_logical_to_physical() {
        assert_eq!(logical_to_physical(1366.0, 1.0), Some(1366.0));
        assert_eq!(logical_to_physical(1536.0, 1.25), Some(1920.0));
        assert_eq!(logical_to_physical(1280.0, 1.5), Some(1920.0));
        assert_eq!(logical_to_physical(1920.0, 1.25), Some(2400.0));
        assert_eq!(logical_to_physical(2560.0, 1.0), Some(2560.0));
        assert_eq!(logical_to_physical(1728.0, 1.25), Some(2160.0));
        assert_eq!(logical_to_physical(1920.0, 2.0), Some(3840.0));
        assert_eq!(logical_to_physical(3440.0, 1.0), Some(3440.0));
        assert_eq!(logical_to_physical(1080.0, 1.0), Some(1080.0));
        assert_eq!(logical_to_physical(1080.0, 0.0), None);
        assert_eq!(logical_to_physical(f64::NAN, 1.25), None);
    }

    #[test]
    fn atomic_sig_matches_split_sig_for_same_payload() {
        let rects = vec![(8, 30, 158, 105, 0, 0)];
        assert_eq!(
            apply_signature(true, Some(1.0), Some((0, 0)), &rects),
            apply_signature(true, Some(1.0), Some((0, 0)), &rects)
        );
        let empty: Vec<(i32, i32, i32, i32, i32, i32)> = vec![];
        assert_ne!(
            apply_signature(false, Some(1.0), Some((0, 0)), &empty),
            apply_signature(true, Some(1.0), Some((0, 0)), &rects)
        );
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_restricts_owner_only_perms() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_dir("perms");
        let path = dir.join("cred.json");
        atomic_write_json(&path, r#"{"a":1}"#).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600,
            "fallback primary must be owner-only"
        );
        atomic_write_json(&path, r#"{"a":2}"#).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600,
            "rewritten fallback must stay owner-only"
        );
        assert_eq!(
            std::fs::metadata(backup_path_for(&path))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600,
            "backup copy must be owner-only too"
        );
        assert!(!path.with_extension("tmp").exists());
        std::fs::write(&path, "{corrupt").unwrap();
        let back = read_json_guarded(&path, parse_ok_json).expect("backup rescue");
        assert_eq!(back, r#"{"a":1}"#);
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600,
            "restored primary must stay owner-only"
        );
    }
}
