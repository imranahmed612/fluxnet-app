use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(windows)]
use tauri::{
    image::Image,
    menu::MenuItem,
    tray::TrayIcon,
    Wry,
};

pub const TRAY_IDLE_TOOLTIP: &str = "FluxNet";
pub const TRAY_IDLE_MENU_TEXT: &str = "No active downloads";
const TRAY_THROTTLE_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrayDisplaySnapshot {
    pub active: bool,
    pub active_count: usize,
    pub tooltip: String,
    pub menu_text: String,
}

/// Format combined download speed to match the Downloads page (one decimal MB/s or KB/s).
pub fn format_tray_speed(bytes_per_second: f64) -> String {
    if !bytes_per_second.is_finite() || bytes_per_second <= 0.0 {
        return "0.0 KB/s".into();
    }
    if bytes_per_second >= 1_000_000.0 {
        return format!("{:.1} MB/s", bytes_per_second / 1_000_000.0);
    }
    format!("{:.1} KB/s", bytes_per_second / 1_000.0)
}

/// Build the exact tooltip + disabled first menu item text from active download count & combined speed.
pub fn format_tray_status(active_count: usize, combined_speed_bps: f64) -> TrayDisplaySnapshot {
    if active_count == 0 {
        return TrayDisplaySnapshot {
            active: false,
            active_count: 0,
            tooltip: TRAY_IDLE_TOOLTIP.into(),
            menu_text: TRAY_IDLE_MENU_TEXT.into(),
        };
    }
    let speed = format_tray_speed(combined_speed_bps);
    let count_label = if active_count == 1 {
        "1 download".to_owned()
    } else {
        format!("{active_count} downloads")
    };
    let summary = format!("↓ {speed} · {count_label}");
    TrayDisplaySnapshot {
        active: true,
        active_count,
        tooltip: format!("FluxNet — {summary}"),
        menu_text: summary,
    }
}

/// Pure decision helper: determines whether an incoming snapshot should be pushed to the OS tray now.
/// - Always pushes immediately when active state or active_count changes (start, count change, finish/cancel -> idle).
/// - While active with unchanged count, pushes at most once per second AND only when displayed text changed.
/// - Never pushes when idle if already displaying idle (zero idle churn).
pub fn should_apply_tray_update(
    previous: Option<&TrayDisplaySnapshot>,
    last_updated_at: Option<Instant>,
    next: &TrayDisplaySnapshot,
    now: Instant,
) -> bool {
    let Some(prev) = previous else {
        return true;
    };
    if prev == next {
        return false;
    }
    // Immediate transition on idle <-> active or active count change
    if prev.active != next.active || prev.active_count != next.active_count {
        return true;
    }
    // Same active count, speed text changed: throttle to at most once per second
    match last_updated_at {
        Some(last) => now.saturating_duration_since(last) >= TRAY_THROTTLE_INTERVAL,
        None => true,
    }
}

/// Synthesize an Olive-accent activity dot variant of the tray icon RGBA buffer (bottom-right corner).
pub fn build_activity_dot_rgba(base_rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = base_rgba.to_vec();
    if width < 8 || height < 8 || out.len() != (width as usize) * (height as usize) * 4 {
        return out;
    }
    let w = width as f32;
    let h = height as f32;
    let min_dim = w.min(h);
    let dot_radius = (min_dim * 0.21).max(2.5);
    let halo_radius = dot_radius + (min_dim * 0.06).max(1.0);
    let cx = w - halo_radius - 0.5;
    let cy = h - halo_radius - 0.5;

    // Olive & Sand accent (#C9E47E) with dark olive halo (#141709)
    let dot_color = [201_u8, 228_u8, 126_u8];
    let halo_color = [20_u8, 23_u8, 9_u8];

    for y in 0..height {
        for x in 0..width {
            let dx = (x as f32 + 0.5) - cx;
            let dy = (y as f32 + 0.5) - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist <= halo_radius + 0.6 {
                let idx = ((y as usize) * (width as usize) + (x as usize)) * 4;
                if dist <= dot_radius - 0.4 {
                    out[idx] = dot_color[0];
                    out[idx + 1] = dot_color[1];
                    out[idx + 2] = dot_color[2];
                    out[idx + 3] = 255;
                } else if dist <= dot_radius + 0.4 {
                    let t = ((dot_radius + 0.4) - dist) / 0.8;
                    for c in 0..3 {
                        out[idx + c] =
                            (dot_color[c] as f32 * t + halo_color[c] as f32 * (1.0 - t)).round() as u8;
                    }
                    out[idx + 3] = 255;
                } else if dist <= halo_radius + 0.5 {
                    let alpha = ((halo_radius + 0.5 - dist) / 1.0).clamp(0.0, 1.0);
                    let inv = 1.0 - alpha;
                    for c in 0..3 {
                        out[idx + c] =
                            (halo_color[c] as f32 * alpha + out[idx + c] as f32 * inv).round() as u8;
                    }
                    out[idx + 3] = (255.0 * alpha + out[idx + 3] as f32 * inv).round().min(255.0) as u8;
                }
            }
        }
    }
    out
}

#[cfg(windows)]
struct TrayControllerInner {
    last_snapshot: Option<TrayDisplaySnapshot>,
    last_updated_at: Option<Instant>,
}

#[cfg(windows)]
pub struct TrayStatusController {
    tray: TrayIcon<Wry>,
    status_item: MenuItem<Wry>,
    idle_icon: Image<'static>,
    active_icon: Image<'static>,
    inner: Mutex<TrayControllerInner>,
}

#[cfg(windows)]
impl TrayStatusController {
    pub fn new(
        tray: TrayIcon<Wry>,
        status_item: MenuItem<Wry>,
        base_icon: &Image<'_>,
    ) -> Self {
        let width = base_icon.width();
        let height = base_icon.height();
        let idle_rgba = base_icon.rgba().to_vec();
        let active_rgba = build_activity_dot_rgba(&idle_rgba, width, height);
        let idle_icon = Image::new_owned(idle_rgba, width, height);
        let active_icon = Image::new_owned(active_rgba, width, height);
        Self {
            tray,
            status_item,
            idle_icon,
            active_icon,
            inner: Mutex::new(TrayControllerInner {
                last_snapshot: Some(format_tray_status(0, 0.0)),
                last_updated_at: None,
            }),
        }
    }

    /// Event-driven update called from DownloadManager whenever download state/progress updates.
    /// Zero background timers or wakeups when idle.
    pub fn sync_downloads(&self, active_count: usize, combined_speed_bps: f64) {
        let next = format_tray_status(active_count, combined_speed_bps);
        let now = Instant::now();
        let icon_changed = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            if !should_apply_tray_update(
                guard.last_snapshot.as_ref(),
                guard.last_updated_at,
                &next,
                now,
            ) {
                return;
            }
            let prev_active = guard.last_snapshot.as_ref().is_some_and(|s| s.active);
            guard.last_snapshot = Some(next.clone());
            guard.last_updated_at = Some(now);
            prev_active != next.active
        };

        let _ = self.tray.set_tooltip(Some(next.tooltip.as_str()));
        let _ = self.status_item.set_text(next.menu_text.as_str());
        if icon_changed {
            let icon = if next.active {
                self.active_icon.clone()
            } else {
                self.idle_icon.clone()
            };
            let _ = self.tray.set_icon(Some(icon));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_idle_and_active_tray_status_with_one_decimal_speed() {
        let idle = format_tray_status(0, 0.0);
        assert!(!idle.active);
        assert_eq!(idle.tooltip, "FluxNet");
        assert_eq!(idle.menu_text, "No active downloads");

        let single = format_tray_status(1, 8_420_000.0);
        assert!(single.active);
        assert_eq!(single.tooltip, "FluxNet — ↓ 8.4 MB/s · 1 download");
        assert_eq!(single.menu_text, "↓ 8.4 MB/s · 1 download");

        let multi = format_tray_status(2, 420_500.0);
        assert!(multi.active);
        assert_eq!(multi.tooltip, "FluxNet — ↓ 420.5 KB/s · 2 downloads");
        assert_eq!(multi.menu_text, "↓ 420.5 KB/s · 2 downloads");
    }

    #[test]
    fn throttles_active_speed_ticks_to_one_second_but_transitions_immediately() {
        let t0 = Instant::now();
        let idle = format_tray_status(0, 0.0);
        let active1 = format_tray_status(1, 5_000_000.0);
        let active1_same = format_tray_status(1, 5_010_000.0); // still "5.0 MB/s"
        let active1_faster = format_tray_status(1, 8_400_000.0);
        let active2 = format_tray_status(2, 8_400_000.0);

        // Idle -> Idle: never updates
        assert!(!should_apply_tray_update(Some(&idle), Some(t0), &idle, t0 + Duration::from_secs(5)));
        // Idle -> Active: immediate
        assert!(should_apply_tray_update(Some(&idle), Some(t0), &active1, t0 + Duration::from_millis(50)));
        // Same displayed string: skipped even after >1s
        assert!(!should_apply_tray_update(Some(&active1), Some(t0), &active1_same, t0 + Duration::from_secs(2)));
        // Different speed within <1s: throttled
        assert!(!should_apply_tray_update(Some(&active1), Some(t0), &active1_faster, t0 + Duration::from_millis(400)));
        // Different speed at >=1s: allowed
        assert!(should_apply_tray_update(Some(&active1), Some(t0), &active1_faster, t0 + Duration::from_secs(1)));
        // Active count changed within <1s: immediate
        assert!(should_apply_tray_update(Some(&active1_faster), Some(t0), &active2, t0 + Duration::from_millis(100)));
        // Active -> Idle (finish/cancel) within <1s: immediate
        assert!(should_apply_tray_update(Some(&active2), Some(t0), &idle, t0 + Duration::from_millis(100)));
    }

    #[test]
    fn activity_dot_rgba_paints_olive_accent_dot_in_bottom_right() {
        let base = vec![0_u8; 32 * 32 * 4];
        let dotted = build_activity_dot_rgba(&base, 32, 32);
        assert_eq!(dotted.len(), base.len());
        // Bottom-right region around (24, 24) should contain the #C9E47E olive dot
        let has_olive_pixel = dotted
            .chunks_exact(4)
            .any(|px| px[0] == 201 && px[1] == 228 && px[2] == 126 && px[3] == 255);
        assert!(has_olive_pixel, "expected olive accent dot pixels in active tray icon");
    }
}
