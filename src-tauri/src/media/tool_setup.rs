//! Silent, single-flight background bootstrap for pinned external media tools
//! (`yt-dlp 2026.10.26`, BtbN LGPL `ffmpeg.exe 9.0.2`, `ffprobe.exe 9.0.2`,
//! and `FFMPEG-LICENSE.txt`).
//!
//! Design & security invariants (Parts 46–47):
//! - Zero UI interruption: runs silently in the background on startup (at most
//!   one automatic startup attempt per launch) and on download demand (with
//!   exponential backoff so offline retries never storm the network).
//! - Single-flight: at most one setup run executes at any time; concurrent
//!   discoveries or downloads await the active run via `tokio::sync::Notify`
//!   and wake as soon as their specific required tool verifies.
//! - Clean crash/close recovery: stale `.*.tmp-*` files in `tools/` are deleted
//!   before checking/downloading; already-committed binaries are re-verified
//!   rather than re-downloaded.
//! - Fail-closed security: HTTPS only, pinned official GitHub release asset URLs
//!   only, strict GitHub CDN redirect host allowlist (max 5 hops), exact size +
//!   SHA-256 verification on exclusive temp files BEFORE atomic rename,
//!   traversal-safe ZIP Central Directory parsing extracting ONLY `bin/ffmpeg.exe`,
//!   `bin/ffprobe.exe`, and `LICENSE.txt`. Unverified binaries are never executed.

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

pub const SETUP_PROGRESS_EVENT: &str = "media-tools-setup-progress";
pub const FFMPEG_LICENSE_FILENAME: &str = "FFMPEG-LICENSE.txt";
const MAX_REDIRECT_HOPS: usize = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SetupTrigger {
    Startup,
    DownloadDemand,
    ManualRetry,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequiredTool {
    YtDlp,
    Ffmpeg,
    Ffprobe,
}

impl RequiredTool {
    #[cfg(windows)]
    pub(crate) fn unavailable_message(self) -> &'static str {
        match self {
            Self::YtDlp => crate::media::yt_dlp::VERIFIED_YTDLP_UNAVAILABLE_MSG,
            Self::Ffmpeg => crate::media::ffmpeg::VERIFIED_FFMPEG_UNAVAILABLE_MSG,
            Self::Ffprobe => crate::media::ffmpeg::VERIFIED_FFPROBE_UNAVAILABLE_MSG,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolSetupRowProgress {
    pub tool: String,
    pub label: String,
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolSetupProgressEvent {
    pub overall_phase: String,
    pub overall_downloaded_bytes: u64,
    pub overall_total_bytes: u64,
    pub rows: Vec<ToolSetupRowProgress>,
    pub error: Option<String>,
}

struct CoordinatorInner {
    in_flight: bool,
    startup_attempted: bool,
    consecutive_failures: u32,
    last_failure_at: Option<Instant>,
    cancel_flag: Option<Arc<AtomicBool>>,
    active_downloading: [bool; 3], // [yt-dlp, ffmpeg, ffprobe]
    last_error: Option<String>,
}

impl Default for CoordinatorInner {
    fn default() -> Self {
        Self {
            in_flight: false,
            startup_attempted: false,
            consecutive_failures: 0,
            last_failure_at: None,
            cancel_flag: None,
            active_downloading: [false; 3],
            last_error: None,
        }
    }
}

pub(crate) type CustomInstallerHook = Arc<
    dyn Fn(PathBuf, Arc<AtomicBool>, Arc<tokio::sync::Notify>) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone, Default)]
pub struct ToolSetupControl {
    inner: Arc<Mutex<CoordinatorInner>>,
    notify: Arc<tokio::sync::Notify>,
    #[cfg(test)]
    test_tools_dir: Arc<Mutex<Option<PathBuf>>>,
    #[cfg(test)]
    test_installer: Arc<Mutex<Option<CustomInstallerHook>>>,
    #[cfg(test)]
    test_backoff_base: Arc<Mutex<Option<Duration>>>,
}

pub(crate) fn compute_backoff_duration(consecutive_failures: u32, base: Duration) -> Duration {
    if consecutive_failures == 0 {
        return Duration::ZERO;
    }
    let shift = consecutive_failures.saturating_sub(1).min(3);
    let mult = 1u32 << shift; // 1x, 2x, 4x, 8x
    base.saturating_mul(mult).min(Duration::from_secs(120))
}

impl ToolSetupControl {
    pub fn cancel(&self) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(flag) = guard.cancel_flag.as_ref() {
                flag.store(true, Ordering::Release);
            }
        }
        self.notify.notify_waiters();
    }

    pub fn is_tool_downloading(&self, tool: &str) -> bool {
        let idx = match tool {
            "yt-dlp" => 0,
            "ffmpeg" => 1,
            "ffprobe" => 2,
            _ => return false,
        };
        self.inner
            .lock()
            .ok()
            .is_some_and(|g| g.in_flight && g.active_downloading[idx])
    }

    pub fn is_in_flight(&self) -> bool {
        self.inner.lock().ok().is_some_and(|g| g.in_flight)
    }

    fn backoff_base(&self) -> Duration {
        #[cfg(test)]
        if let Some(custom) = self.test_backoff_base.lock().ok().and_then(|g| *g) {
            return custom;
        }
        Duration::from_secs(15)
    }

    #[cfg(test)]
    pub(crate) fn with_test_harness(
        tools_dir: PathBuf,
        backoff_base: Duration,
        installer: CustomInstallerHook,
    ) -> Self {
        Self {
            inner: Arc::new(Mutex::new(CoordinatorInner::default())),
            notify: Arc::new(tokio::sync::Notify::new()),
            test_tools_dir: Arc::new(Mutex::new(Some(tools_dir))),
            test_installer: Arc::new(Mutex::new(Some(installer))),
            test_backoff_base: Arc::new(Mutex::new(Some(backoff_base))),
        }
    }

    #[cfg(windows)]
    fn resolve_tools_dir(&self, app: Option<&tauri::AppHandle>) -> Result<PathBuf, String> {
        #[cfg(test)]
        if let Some(dir) = self.test_tools_dir.lock().ok().and_then(|g| g.clone()) {
            return Ok(dir);
        }
        use tauri::Manager;
        let Some(app) = app else {
            return Err("FluxNet app handle is unavailable for tool resolution.".into());
        };
        app.path()
            .app_data_dir()
            .map(|dir| crate::media::yt_dlp::trusted_tools_dir(&dir))
            .map_err(|err| format!("Could not resolve FluxNet app data directory: {err}"))
    }

    #[cfg(windows)]
    fn is_required_tool_ready(
        &self,
        app: Option<&tauri::AppHandle>,
        tools_dir: &Path,
        tool: RequiredTool,
    ) -> bool {
        #[cfg(test)]
        if self.test_tools_dir.lock().ok().is_some_and(|g| g.is_some()) {
            return match tool {
                RequiredTool::YtDlp => {
                    crate::media::yt_dlp::verify_ytdlp_executable(&tools_dir.join("yt-dlp.exe"))
                        .is_ok()
                }
                RequiredTool::Ffmpeg => {
                    crate::media::ffmpeg::verify_ffmpeg_executable(&tools_dir.join("ffmpeg.exe"))
                        .is_ok()
                }
                RequiredTool::Ffprobe => {
                    crate::media::ffmpeg::verify_ffprobe_executable(&tools_dir.join("ffprobe.exe"))
                        .is_ok()
                }
            };
        }
        let skip_dev = std::env::var_os("FLUXNET_SKIP_DEV_TOOLS").is_some_and(|v| v == "1");
        match tool {
            RequiredTool::YtDlp => {
                crate::media::yt_dlp::verify_ytdlp_executable(&tools_dir.join("yt-dlp.exe")).is_ok()
                    || (!skip_dev && crate::media::yt_dlp::resolve_verified_executable(app).is_ok())
            }
            RequiredTool::Ffmpeg => {
                crate::media::ffmpeg::verify_ffmpeg_executable(&tools_dir.join("ffmpeg.exe")).is_ok()
                    || (!skip_dev
                        && crate::media::ffmpeg::resolve_verified_ffmpeg_executable(app).is_ok())
            }
            RequiredTool::Ffprobe => {
                crate::media::ffmpeg::verify_ffprobe_executable(&tools_dir.join("ffprobe.exe"))
                    .is_ok()
                    || (!skip_dev
                        && crate::media::ffmpeg::resolve_verified_ffprobe_executable(app).is_ok())
            }
        }
    }

    /// Silently launches background setup if needed, respecting single-flight,
    /// one-startup-attempt-per-launch, and polite exponential backoff.
    #[cfg(windows)]
    pub fn trigger_background_setup(
        &self,
        app: Option<tauri::AppHandle>,
        trigger: SetupTrigger,
        target_trusted_dir_only: bool,
    ) -> bool {
        let Ok(tools_dir) = self.resolve_tools_dir(app.as_ref()) else {
            return false;
        };
        cleanup_stale_tool_temp_files(&tools_dir);

        let (
            trusted_ytdlp,
            trusted_ffmpeg,
            trusted_ffprobe,
            eff_ytdlp,
            eff_ffmpeg,
            eff_ffprobe,
        ) = {
            #[cfg(test)]
            if self.test_tools_dir.lock().ok().is_some_and(|g| g.is_some()) {
                let yt =
                    crate::media::yt_dlp::verify_ytdlp_executable(&tools_dir.join("yt-dlp.exe"))
                        .is_ok();
                let ff =
                    crate::media::ffmpeg::verify_ffmpeg_executable(&tools_dir.join("ffmpeg.exe"))
                        .is_ok();
                let fp =
                    crate::media::ffmpeg::verify_ffprobe_executable(&tools_dir.join("ffprobe.exe"))
                        .is_ok();
                (yt, ff, fp, yt, ff, fp)
            } else {
                inspect_tools_state(app.as_ref(), &tools_dir)
            }
            #[cfg(not(test))]
            {
                inspect_tools_state(app.as_ref(), &tools_dir)
            }
        };

        let (yt_ok, ff_ok, fp_ok) = if target_trusted_dir_only {
            (trusted_ytdlp, trusted_ffmpeg, trusted_ffprobe)
        } else {
            (eff_ytdlp, eff_ffmpeg, eff_ffprobe)
        };

        let cancel_flag = {
            let Ok(mut inner) = self.inner.lock() else {
                return false;
            };
            if trigger == SetupTrigger::Startup {
                if inner.startup_attempted {
                    return false;
                }
                inner.startup_attempted = true;
            }
            if yt_ok && ff_ok && fp_ok {
                if let Some(ref app_handle) = app {
                    use tauri::Emitter;
                    let payload = ToolSetupProgressEvent {
                        overall_phase: "completed".into(),
                        overall_downloaded_bytes: 0,
                        overall_total_bytes: 0,
                        rows: build_initial_rows(true, true, true),
                        error: None,
                    };
                    let _ = app_handle.emit(SETUP_PROGRESS_EVENT, &payload);
                }
                return false;
            }
            if inner.in_flight {
                return true;
            }
            if trigger == SetupTrigger::DownloadDemand {
                if let Some(failed_at) = inner.last_failure_at {
                    let wait_for =
                        compute_backoff_duration(inner.consecutive_failures, self.backoff_base());
                    if failed_at.elapsed() < wait_for {
                        return false;
                    }
                }
            } else if trigger == SetupTrigger::ManualRetry {
                inner.last_failure_at = None;
            }

            let flag = Arc::new(AtomicBool::new(false));
            inner.in_flight = true;
            inner.cancel_flag = Some(Arc::clone(&flag));
            inner.active_downloading = [!yt_ok, !ff_ok, !fp_ok];
            inner.last_error = None;
            flag
        };

        let this = self.clone();
        tauri::async_runtime::spawn(async move {
            this.run_background_worker(app, tools_dir, target_trusted_dir_only, cancel_flag)
                .await;
        });
        true
    }

    #[cfg(windows)]
    async fn run_background_worker(
        &self,
        app: Option<tauri::AppHandle>,
        tools_dir: PathBuf,
        target_trusted_dir_only: bool,
        cancel_flag: Arc<AtomicBool>,
    ) {
        #[cfg(test)]
        let custom_hook = self.test_installer.lock().ok().and_then(|g| g.clone());
        #[cfg(not(test))]
        let custom_hook: Option<CustomInstallerHook> = None;

        let outcome: Result<(), SetupError> = if let Some(hook) = custom_hook {
            match hook(
                tools_dir.clone(),
                Arc::clone(&cancel_flag),
                Arc::clone(&self.notify),
            )
            .await
            {
                Ok(()) => Ok(()),
                Err(msg) if msg == "cancelled" => Err(SetupError::Cancelled),
                Err(msg) => Err(SetupError::Network(msg)),
            }
        } else {
            self.execute_real_install(
                app.as_ref(),
                &tools_dir,
                target_trusted_dir_only,
                &cancel_flag,
            )
            .await
        };

        cleanup_stale_tool_temp_files(&tools_dir);

        if let Ok(mut inner) = self.inner.lock() {
            inner.in_flight = false;
            inner.cancel_flag = None;
            inner.active_downloading = [false; 3];
            match outcome {
                Ok(()) => {
                    inner.consecutive_failures = 0;
                    inner.last_failure_at = None;
                    inner.last_error = None;
                }
                Err(SetupError::Cancelled) => {
                    inner.last_error = None;
                }
                Err(err) => {
                    inner.consecutive_failures = inner.consecutive_failures.saturating_add(1);
                    inner.last_failure_at = Some(Instant::now());
                    inner.last_error = Some(err.to_string());
                }
            }
        }
        self.notify.notify_waiters();
    }

    #[cfg(windows)]
    async fn execute_real_install(
        &self,
        app: Option<&tauri::AppHandle>,
        tools_dir: &Path,
        target_trusted_dir_only: bool,
        cancel_flag: &Arc<AtomicBool>,
    ) -> Result<(), SetupError> {
        use tauri::{Emitter, Manager};

        let clean_dir = ensure_non_reparse_tools_dir(tools_dir)?;
        cleanup_stale_tool_temp_files(&clean_dir);

        let app_clone = app.cloned();
        let dir_for_inspect = clean_dir.clone();
        let (
            trusted_ytdlp,
            trusted_ffmpeg,
            trusted_ffprobe,
            eff_ytdlp,
            eff_ffmpeg,
            eff_ffprobe,
        ) = tauri::async_runtime::spawn_blocking(move || {
            inspect_tools_state(app_clone.as_ref(), &dir_for_inspect)
        })
        .await
        .map_err(|_| SetupError::Filesystem("Could not inspect existing media tools.".into()))?;

        let (ytdlp_done, ffmpeg_done, ffprobe_done) = if target_trusted_dir_only {
            (trusted_ytdlp, trusted_ffmpeg, trusted_ffprobe)
        } else {
            (eff_ytdlp, eff_ffmpeg, eff_ffprobe)
        };

        let need_ytdlp = !ytdlp_done;
        let need_ffmpeg = !ffmpeg_done;
        let need_ffprobe = !ffprobe_done;
        let need_archive = need_ffmpeg || need_ffprobe;
        let overall_total = compute_required_network_bytes(need_ytdlp, need_archive);

        if let Ok(mut inner) = self.inner.lock() {
            inner.active_downloading = [need_ytdlp, need_ffmpeg, need_ffprobe];
        }

        let rows = Arc::new(Mutex::new(build_initial_rows(
            ytdlp_done,
            ffmpeg_done,
            ffprobe_done,
        )));

        let emit_snapshot = |overall_phase: &str, overall_dl: u64, error: Option<String>| {
            if let Some(app_handle) = app {
                let current_rows = rows.lock().map(|g| g.clone()).unwrap_or_default();
                let payload = ToolSetupProgressEvent {
                    overall_phase: overall_phase.into(),
                    overall_downloaded_bytes: overall_dl,
                    overall_total_bytes: overall_total,
                    rows: current_rows,
                    error,
                };
                let _ = app_handle.emit(SETUP_PROGRESS_EVENT, &payload);
            }
        };

        if !need_ytdlp && !need_archive {
            emit_snapshot("completed", 0, None);
            return Ok(());
        }

        let client = build_secure_github_client()?;
        let mut completed_network_bytes = 0u64;

        // Step 1: Download + verify yt-dlp 2026.10.26 first (23.6 MB) so discovery unblocks ASAP.
        if need_ytdlp {
            if let Ok(mut g) = rows.lock() {
                g[0].phase = "downloading".into();
                g[0].downloaded_bytes = 0;
                g[0].total_bytes = crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES;
                g[0].detail = "downloading…".into();
            }
            emit_snapshot("downloading", completed_network_bytes, None);

            let dl_res = download_pinned_asset_to_temp(
                &client,
                crate::media::yt_dlp::YTDLP_ASSET_DOWNLOAD_URL,
                &clean_dir,
                "yt-dlp.exe",
                "yt-dlp 2026.10.26",
                crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES,
                &crate::media::yt_dlp::VERIFIED_YTDLP_SHA256,
                cancel_flag,
                |written, total| {
                    if let Ok(mut g) = rows.lock() {
                        g[0].phase = "downloading".into();
                        g[0].downloaded_bytes = written;
                        g[0].total_bytes = total;
                        g[0].detail = "downloading…".into();
                    }
                    emit_snapshot("downloading", completed_network_bytes + written, None);
                },
            )
            .await;

            let temp_ytdlp = match dl_res {
                Ok(p) => p,
                Err(err) => {
                    if let Ok(mut g) = rows.lock() {
                        g[0].phase = if matches!(err, SetupError::Cancelled) {
                            "cancelled".into()
                        } else {
                            "failed".into()
                        };
                        g[0].detail = "missing".into();
                    }
                    emit_snapshot("failed", completed_network_bytes, Some(err.to_string()));
                    return Err(err);
                }
            };

            completed_network_bytes += crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES;
            let clean_for_commit = clean_dir.clone();
            let verified_dest = tauri::async_runtime::spawn_blocking(
                move || -> Result<PathBuf, SetupError> {
                    if let Err(msg) = crate::media::yt_dlp::verify_ytdlp_executable(&temp_ytdlp) {
                        let _ = std::fs::remove_file(&temp_ytdlp);
                        return Err(SetupError::InvalidArchive(msg));
                    }
                    let dest = clean_for_commit.join("yt-dlp.exe");
                    commit_verified_temp_file(&temp_ytdlp, &dest, "yt-dlp.exe")?;
                    crate::media::yt_dlp::verify_ytdlp_executable(&dest)
                        .map_err(|_| SetupError::HashMismatch { label: "yt-dlp 2026.10.26" })
                },
            )
            .await
            .map_err(|_| SetupError::Filesystem("yt-dlp commit worker failed.".into()))??;

            if let Some(app_handle) = app {
                if let Some(settings_state) =
                    app_handle.try_state::<crate::app_settings::AppSettingsState>()
                {
                    crate::app_settings::update_saved_tool_status(
                        &settings_state,
                        "yt-dlp",
                        Some(verified_dest.to_string_lossy().into_owned()),
                        "verified".into(),
                    );
                }
            }
            if let Ok(mut inner) = self.inner.lock() {
                inner.active_downloading[0] = false;
            }
            if let Ok(mut g) = rows.lock() {
                g[0].phase = "verified".into();
                g[0].downloaded_bytes = crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES;
                g[0].total_bytes = crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES;
                g[0].detail = "ready".into();
            }
            emit_snapshot("downloading", completed_network_bytes, None);
            // Wake any discovery or muxed download waiting specifically for yt-dlp!
            self.notify.notify_waiters();
        }

        // Step 2: Download + verify BtbN LGPL FFmpeg 9.0.2 archive and extract ONLY ffmpeg.exe, ffprobe.exe, LICENSE.txt.
        if need_archive {
            if let Ok(mut g) = rows.lock() {
                if need_ffmpeg {
                    g[1].phase = "downloading".into();
                    g[1].downloaded_bytes = 0;
                    g[1].total_bytes = crate::media::ffmpeg::VERIFIED_FFMPEG_ARCHIVE_SIZE_BYTES;
                    g[1].detail = "downloading…".into();
                }
                if need_ffprobe {
                    g[2].phase = "downloading".into();
                    g[2].downloaded_bytes = 0;
                    g[2].total_bytes = crate::media::ffmpeg::VERIFIED_FFMPEG_ARCHIVE_SIZE_BYTES;
                    g[2].detail = "downloading…".into();
                }
            }
            emit_snapshot("downloading", completed_network_bytes, None);

            let archive_res = download_pinned_asset_to_temp(
                &client,
                crate::media::ffmpeg::FFMPEG_DOWNLOAD_URL,
                &clean_dir,
                "ffmpeg-9.0.2-lgpl.zip",
                "BtbN LGPL FFmpeg 9.0.2 archive",
                crate::media::ffmpeg::VERIFIED_FFMPEG_ARCHIVE_SIZE_BYTES,
                &crate::media::ffmpeg::VERIFIED_FFMPEG_ARCHIVE_SHA256,
                cancel_flag,
                |written, total| {
                    if let Ok(mut g) = rows.lock() {
                        if need_ffmpeg {
                            g[1].phase = "downloading".into();
                            g[1].downloaded_bytes = written;
                            g[1].total_bytes = total;
                            g[1].detail = "downloading…".into();
                        }
                        if need_ffprobe {
                            g[2].phase = "downloading".into();
                            g[2].downloaded_bytes = written;
                            g[2].total_bytes = total;
                            g[2].detail = "downloading…".into();
                        }
                    }
                    emit_snapshot("downloading", completed_network_bytes + written, None);
                },
            )
            .await;

            let temp_zip = match archive_res {
                Ok(p) => p,
                Err(err) => {
                    if let Ok(mut g) = rows.lock() {
                        let phase = if matches!(err, SetupError::Cancelled) {
                            "cancelled"
                        } else {
                            "failed"
                        };
                        if need_ffmpeg {
                            g[1].phase = phase.into();
                            g[1].detail = "missing".into();
                        }
                        if need_ffprobe {
                            g[2].phase = phase.into();
                            g[2].detail = "missing".into();
                        }
                    }
                    emit_snapshot("failed", completed_network_bytes, Some(err.to_string()));
                    return Err(err);
                }
            };

            completed_network_bytes += crate::media::ffmpeg::VERIFIED_FFMPEG_ARCHIVE_SIZE_BYTES;
            let clean_for_extract = clean_dir.clone();
            let rows_for_extract = Arc::clone(&rows);
            let app_for_extract = app.cloned();
            let cancel_for_extract = Arc::clone(cancel_flag);
            let net_done = completed_network_bytes;
            let net_total = overall_total;

            let extract_res = tauri::async_runtime::spawn_blocking(move || {
                let mut specs = Vec::with_capacity(3);
                if need_ffmpeg {
                    specs.push(ZipTargetSpec {
                        suffix: "bin/ffmpeg.exe",
                        output_filename: "ffmpeg.exe",
                        label: "FFmpeg 9.0.2 (ffmpeg.exe)",
                        expected_size: crate::media::ffmpeg::VERIFIED_FFMPEG_SIZE_BYTES,
                        expected_sha256: crate::media::ffmpeg::VERIFIED_FFMPEG_SHA256,
                    });
                }
                if need_ffprobe {
                    specs.push(ZipTargetSpec {
                        suffix: "bin/ffprobe.exe",
                        output_filename: "ffprobe.exe",
                        label: "FFprobe 9.0.2 (ffprobe.exe)",
                        expected_size: crate::media::ffmpeg::VERIFIED_FFPROBE_SIZE_BYTES,
                        expected_sha256: crate::media::ffmpeg::VERIFIED_FFPROBE_SHA256,
                    });
                }
                specs.push(ZipTargetSpec {
                    suffix: "LICENSE.txt",
                    output_filename: FFMPEG_LICENSE_FILENAME,
                    label: "FFmpeg LGPLv3 LICENSE.txt",
                    expected_size: crate::media::ffmpeg::VERIFIED_FFMPEG_LICENSE_SIZE_BYTES,
                    expected_sha256: crate::media::ffmpeg::VERIFIED_FFMPEG_LICENSE_SHA256,
                });

                let result = extract_verified_entries_from_zip(
                    &temp_zip,
                    &clean_for_extract,
                    &specs,
                    &cancel_for_extract,
                    |out_name, written, total| {
                        if let Ok(mut g) = rows_for_extract.lock() {
                            match out_name {
                                "ffmpeg.exe" => {
                                    g[1].phase = "extracting".into();
                                    g[1].downloaded_bytes = written;
                                    g[1].total_bytes = total;
                                    g[1].detail = "downloading…".into();
                                }
                                "ffprobe.exe" => {
                                    g[2].phase = "extracting".into();
                                    g[2].downloaded_bytes = written;
                                    g[2].total_bytes = total;
                                    g[2].detail = "downloading…".into();
                                }
                                _ => {}
                            }
                            if let Some(ref app_h) = app_for_extract {
                                let payload = ToolSetupProgressEvent {
                                    overall_phase: "verifying".into(),
                                    overall_downloaded_bytes: net_done,
                                    overall_total_bytes: net_total,
                                    rows: g.clone(),
                                    error: None,
                                };
                                let _ = app_h.emit(SETUP_PROGRESS_EVENT, &payload);
                            }
                        }
                    },
                );
                let _ = std::fs::remove_file(&temp_zip);
                result
            })
            .await
            .map_err(|_| SetupError::Filesystem("FFmpeg archive extraction worker failed.".into()))?;

            if let Err(err) = extract_res {
                if let Ok(mut g) = rows.lock() {
                    let phase = if matches!(err, SetupError::Cancelled) {
                        "cancelled"
                    } else {
                        "failed"
                    };
                    if need_ffmpeg {
                        g[1].phase = phase.into();
                        g[1].detail = "missing".into();
                    }
                    if need_ffprobe {
                        g[2].phase = phase.into();
                        g[2].detail = "missing".into();
                    }
                }
                emit_snapshot("failed", completed_network_bytes, Some(err.to_string()));
                return Err(err);
            }

            if let Some(app_handle) = app {
                if let Some(settings_state) =
                    app_handle.try_state::<crate::app_settings::AppSettingsState>()
                {
                    if need_ffmpeg {
                        let p = clean_dir.join("ffmpeg.exe");
                        crate::app_settings::update_saved_tool_status(
                            &settings_state,
                            "ffmpeg",
                            Some(p.to_string_lossy().into_owned()),
                            "verified".into(),
                        );
                    }
                    if need_ffprobe {
                        let p = clean_dir.join("ffprobe.exe");
                        crate::app_settings::update_saved_tool_status(
                            &settings_state,
                            "ffprobe",
                            Some(p.to_string_lossy().into_owned()),
                            "verified".into(),
                        );
                    }
                }
            }
            if let Ok(mut g) = rows.lock() {
                if need_ffmpeg {
                    g[1].phase = "verified".into();
                    g[1].downloaded_bytes = crate::media::ffmpeg::VERIFIED_FFMPEG_SIZE_BYTES;
                    g[1].total_bytes = crate::media::ffmpeg::VERIFIED_FFMPEG_SIZE_BYTES;
                    g[1].detail = "ready".into();
                }
                if need_ffprobe {
                    g[2].phase = "verified".into();
                    g[2].downloaded_bytes = crate::media::ffmpeg::VERIFIED_FFPROBE_SIZE_BYTES;
                    g[2].total_bytes = crate::media::ffmpeg::VERIFIED_FFPROBE_SIZE_BYTES;
                    g[2].detail = "ready".into();
                }
            }
        }

        emit_snapshot("completed", completed_network_bytes, None);
        Ok(())
    }

    /// Ensures `required` tools are verified before a discovery or download proceeds.
    /// If any tool is currently missing/downloading, invokes `on_preparing()` once,
    /// ensures the single-flight background setup is running (subject to backoff),
    /// and waits until all `required` tools verify, the task is cancelled/paused,
    /// or setup fails (returning the exact Part 45 tool guidance message).
    #[cfg(windows)]
    pub async fn await_required_tools(
        &self,
        app: Option<&tauri::AppHandle>,
        required: &[RequiredTool],
        task_control: Option<&crate::download_manager::DownloadTaskControl>,
        mut on_preparing: impl FnMut(),
    ) -> Result<(), String> {
        let tools_dir = self.resolve_tools_dir(app)?;
        let first_missing = |this: &Self| -> Option<RequiredTool> {
            required
                .iter()
                .copied()
                .find(|&tool| !this.is_required_tool_ready(app, &tools_dir, tool))
        };

        if first_missing(self).is_none() {
            return Ok(());
        }

        on_preparing();
        let _ = self.trigger_background_setup(app.cloned(), SetupTrigger::DownloadDemand, false);

        loop {
            if let Some(ctrl) = task_control {
                if ctrl.is_cancelled() || ctrl.is_pause_requested() || ctrl.is_shutdown_requested()
                {
                    return Err("cancelled".into());
                }
            }

            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            if let Some(missing_tool) = first_missing(self) {
                if !self.is_in_flight() {
                    return Err(missing_tool.unavailable_message().to_owned());
                }
            } else {
                return Ok(());
            }

            if let Some(ctrl) = task_control {
                let ctrl_wake = ctrl.wake_notified();
                tokio::pin!(ctrl_wake);
                ctrl_wake.as_mut().enable();
                if ctrl.is_cancelled() || ctrl.is_pause_requested() || ctrl.is_shutdown_requested()
                {
                    return Err("cancelled".into());
                }
                tokio::select! {
                    _ = &mut notified => {}
                    _ = &mut ctrl_wake => {}
                }
            } else {
                notified.await;
            }
        }
    }
}

#[cfg(windows)]
pub(crate) async fn await_required_tools_for_app(
    app: Option<&tauri::AppHandle>,
    required: &[RequiredTool],
    task_control: Option<&crate::download_manager::DownloadTaskControl>,
    on_preparing: impl FnMut(),
) -> Result<(), String> {
    use tauri::Manager;
    let Some(app_handle) = app else {
        return Ok(());
    };
    let Some(setup_ctrl) = app_handle.try_state::<ToolSetupControl>() else {
        return Ok(());
    };
    let cloned = setup_ctrl.inner().clone();
    cloned
        .await_required_tools(Some(app_handle), required, task_control, on_preparing)
        .await
}

/// Removes leftover `.*.tmp-*` files if a previous FluxNet session exited mid-download.
#[cfg(windows)]
pub(crate) fn cleanup_stale_tool_temp_files(tools_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(tools_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let is_stale_tmp = name_str.starts_with('.') && name_str.contains(".tmp-");
        if is_stale_tmp && entry.file_type().is_ok_and(|ft| ft.is_file()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SetupError {
    Cancelled,
    UntrustedUrl(String),
    Network(String),
    SizeMismatch {
        label: &'static str,
        expected: u64,
        actual: u64,
    },
    HashMismatch {
        label: &'static str,
    },
    InvalidArchive(String),
    Filesystem(String),
}

impl std::fmt::Display for SetupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cancelled => f.write_str("Component setup was cancelled."),
            Self::UntrustedUrl(msg) => write!(f, "Security check blocked download URL: {msg}"),
            Self::Network(msg) => write!(f, "{msg}"),
            Self::SizeMismatch {
                label,
                expected,
                actual,
            } => write!(
                f,
                "Verification failed for {label}: expected {expected} bytes, received {actual} bytes. Temporary file was deleted."
            ),
            Self::HashMismatch { label } => write!(
                f,
                "SHA-256 verification failed for {label}: downloaded file did not match the pinned release hash. Temporary file was deleted."
            ),
            Self::InvalidArchive(msg) => write!(f, "FFmpeg archive verification failed: {msg}"),
            Self::Filesystem(msg) => write!(f, "{msg}"),
        }
    }
}

pub(crate) fn is_allowed_github_release_host(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "github.com"
            | "release-assets.githubusercontent.com"
            | "objects.githubusercontent.com"
            | "github-releases.githubusercontent.com"
    )
}

#[cfg(windows)]
pub(crate) fn validate_pinned_initial_url(raw_url: &str) -> Result<reqwest::Url, SetupError> {
    if raw_url != crate::media::yt_dlp::YTDLP_ASSET_DOWNLOAD_URL
        && raw_url != crate::media::ffmpeg::FFMPEG_DOWNLOAD_URL
    {
        return Err(SetupError::UntrustedUrl(
            "URL is not one of FluxNet's pinned official release assets.".into(),
        ));
    }
    let parsed = reqwest::Url::parse(raw_url)
        .map_err(|_| SetupError::UntrustedUrl("Malformed release URL.".into()))?;
    if parsed.scheme() != "https"
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed
            .host_str()
            .is_none_or(|h| !h.eq_ignore_ascii_case("github.com"))
    {
        return Err(SetupError::UntrustedUrl(
            "Initial tool download URL must use HTTPS on github.com without credentials.".into(),
        ));
    }
    Ok(parsed)
}

pub(crate) fn validate_github_release_redirect_url(
    target: &reqwest::Url,
    previous_hops: usize,
) -> Result<(), SetupError> {
    if previous_hops >= MAX_REDIRECT_HOPS {
        return Err(SetupError::UntrustedUrl(
            "Too many HTTP redirects while fetching release asset.".into(),
        ));
    }
    if target.scheme() != "https" {
        return Err(SetupError::UntrustedUrl(
            "Blocked non-HTTPS redirect while fetching release asset.".into(),
        ));
    }
    if target.port().is_some() || !target.username().is_empty() || target.password().is_some() {
        return Err(SetupError::UntrustedUrl(
            "Blocked redirect with unexpected port or embedded credentials.".into(),
        ));
    }
    let Some(host) = target.host_str() else {
        return Err(SetupError::UntrustedUrl(
            "Blocked redirect without a valid hostname.".into(),
        ));
    };
    if !is_allowed_github_release_host(host) {
        return Err(SetupError::UntrustedUrl(format!(
            "Blocked redirect to untrusted host '{host}'."
        )));
    }
    Ok(())
}

/// Validates a ZIP entry path against path traversal, absolute paths, Windows
/// drive letters / Alternate Data Streams (`:`), and control characters.
pub(crate) fn validate_safe_zip_entry_path(entry_name: &str) -> Result<String, SetupError> {
    if entry_name.is_empty() || entry_name.len() > 512 {
        return Err(SetupError::InvalidArchive(
            "Archive contains an empty or oversized entry path.".into(),
        ));
    }
    if entry_name.starts_with('/')
        || entry_name.starts_with('\\')
        || entry_name.contains(':')
        || entry_name.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(SetupError::InvalidArchive(
            "Archive contains a disallowed absolute, drive-prefixed, or control-character path."
                .into(),
        ));
    }
    let normalized = entry_name.replace('\\', "/");
    for segment in normalized.split('/') {
        if segment == ".." || segment == "." {
            return Err(SetupError::InvalidArchive(
                "Archive contains a path-traversal ('..' or '.') entry.".into(),
            ));
        }
    }
    Ok(normalized)
}

#[cfg(windows)]
const SHA256_H0: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

#[cfg(windows)]
const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

#[cfg(windows)]
struct StreamingSha256 {
    state: [u32; 8],
    tail: [u8; 64],
    tail_len: usize,
    total_bytes: u64,
}

#[cfg(windows)]
impl StreamingSha256 {
    fn new() -> Self {
        Self {
            state: SHA256_H0,
            tail: [0u8; 64],
            tail_len: 0,
            total_bytes: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (i, chunk) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut slice: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(slice.len() as u64);
        if self.tail_len > 0 {
            let needed = 64 - self.tail_len;
            if slice.len() >= needed {
                self.tail[self.tail_len..64].copy_from_slice(&slice[..needed]);
                Self::compress(&mut self.state, &self.tail);
                self.tail_len = 0;
                slice = &slice[needed..];
            } else {
                self.tail[self.tail_len..self.tail_len + slice.len()].copy_from_slice(slice);
                self.tail_len += slice.len();
                return;
            }
        }
        let mut chunks = slice.chunks_exact(64);
        for chunk in &mut chunks {
            let block: &[u8; 64] = chunk.try_into().expect("64-byte chunk");
            Self::compress(&mut self.state, block);
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            self.tail[..rem.len()].copy_from_slice(rem);
            self.tail_len = rem.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        self.tail[self.tail_len] = 0x80;
        self.tail[self.tail_len + 1..].fill(0);
        if self.tail_len + 1 > 56 {
            Self::compress(&mut self.state, &self.tail);
            self.tail.fill(0);
        }
        let bit_len = self.total_bytes.wrapping_mul(8);
        self.tail[56..64].copy_from_slice(&bit_len.to_be_bytes());
        Self::compress(&mut self.state, &self.tail);

        let mut out = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }
}

#[cfg(windows)]
pub(crate) fn ensure_non_reparse_tools_dir(tools_dir: &Path) -> Result<PathBuf, SetupError> {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

    std::fs::create_dir_all(tools_dir).map_err(|err| {
        SetupError::Filesystem(format!(
            "Could not create FluxNet's trusted tools directory: {err}"
        ))
    })?;
    let meta = std::fs::symlink_metadata(tools_dir).map_err(|err| {
        SetupError::Filesystem(format!(
            "Could not inspect FluxNet's trusted tools directory: {err}"
        ))
    })?;
    if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(SetupError::Filesystem(
            "FluxNet's trusted tools path is not a regular non-reparse directory.".into(),
        ));
    }
    let canon = std::fs::canonicalize(tools_dir).map_err(|err| {
        SetupError::Filesystem(format!(
            "Could not canonicalize FluxNet's trusted tools directory: {err}"
        ))
    })?;
    let s = canon.to_string_lossy();
    Ok(PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s)))
}

#[cfg(windows)]
fn reserve_exclusive_temp_file(
    tools_dir: &Path,
    prefix: &str,
) -> Result<(PathBuf, std::fs::File), SetupError> {
    static NEXT_TMP_ID: AtomicU64 = AtomicU64::new(1);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    for _ in 0..32 {
        let id = NEXT_TMP_ID.fetch_add(1, Ordering::Relaxed);
        let candidate = tools_dir.join(format!(
            ".{prefix}.tmp-{}-{nanos}-{id}",
            std::process::id()
        ));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((candidate, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(SetupError::Filesystem(format!(
                    "Could not create temporary staging file in trusted tools directory: {err}"
                )));
            }
        }
    }
    Err(SetupError::Filesystem(
        "Could not reserve a unique temporary staging file.".into(),
    ))
}

#[cfg(windows)]
fn commit_verified_temp_file(
    temp_path: &Path,
    dest_path: &Path,
    label: &str,
) -> Result<(), SetupError> {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

    if let Ok(existing_meta) = std::fs::symlink_metadata(dest_path) {
        if !existing_meta.is_file()
            || existing_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            let _ = std::fs::remove_file(temp_path);
            return Err(SetupError::Filesystem(format!(
                "Refusing to replace non-regular destination for {label}."
            )));
        }
        std::fs::remove_file(dest_path).map_err(|err| {
            let _ = std::fs::remove_file(temp_path);
            SetupError::Filesystem(format!(
                "Could not replace existing {label} in trusted tools directory (`{label}` may be in use): {err}"
            ))
        })?;
    }
    std::fs::rename(temp_path, dest_path).map_err(|err| {
        let _ = std::fs::remove_file(temp_path);
        SetupError::Filesystem(format!(
            "Could not commit verified {label} into trusted tools directory: {err}"
        ))
    })
}

/// Writes byte chunks to an exclusive temp file, enforcing `expected_size`,
/// `expected_sha256`, and `cancel_flag`, and deleting the temp file on any error.
#[cfg(windows)]
#[allow(dead_code)]
pub(crate) fn write_and_verify_chunks_to_temp<I, E>(
    tools_dir: &Path,
    temp_prefix: &str,
    label: &'static str,
    expected_size: u64,
    expected_sha256: &[u8; 32],
    cancel_flag: &AtomicBool,
    chunks: I,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<PathBuf, SetupError>
where
    I: IntoIterator<Item = Result<Vec<u8>, E>>,
    E: std::fmt::Display,
{
    use std::io::Write;

    let clean_dir = ensure_non_reparse_tools_dir(tools_dir)?;
    let (temp_path, mut file) = reserve_exclusive_temp_file(&clean_dir, temp_prefix)?;
    let mut sha = StreamingSha256::new();
    let mut written: u64 = 0;

    let result: Result<(), SetupError> = (|| {
        for next in chunks {
            if cancel_flag.load(Ordering::Acquire) {
                return Err(SetupError::Cancelled);
            }
            let bytes = next.map_err(|err| {
                SetupError::Network(format!("Download interrupted while fetching {label}: {err}"))
            })?;
            if bytes.is_empty() {
                continue;
            }
            let next_total = written.saturating_add(bytes.len() as u64);
            if next_total > expected_size {
                return Err(SetupError::SizeMismatch {
                    label,
                    expected: expected_size,
                    actual: next_total,
                });
            }
            sha.update(&bytes);
            file.write_all(&bytes).map_err(|err| {
                SetupError::Filesystem(format!("Could not write temporary file for {label}: {err}"))
            })?;
            written = next_total;
            on_progress(written, expected_size);
        }
        if cancel_flag.load(Ordering::Acquire) {
            return Err(SetupError::Cancelled);
        }
        if written != expected_size {
            return Err(SetupError::SizeMismatch {
                label,
                expected: expected_size,
                actual: written,
            });
        }
        let digest = sha.finalize();
        if &digest != expected_sha256 {
            return Err(SetupError::HashMismatch { label });
        }
        file.sync_all().map_err(|err| {
            SetupError::Filesystem(format!("Could not flush temporary file for {label}: {err}"))
        })?;
        Ok(())
    })();

    drop(file);
    if let Err(err) = result {
        let _ = std::fs::remove_file(&temp_path);
        return Err(err);
    }
    Ok(temp_path)
}

#[cfg(windows)]
async fn download_pinned_asset_to_temp(
    client: &reqwest::Client,
    pinned_url: &str,
    tools_dir: &Path,
    temp_prefix: &str,
    label: &'static str,
    expected_size: u64,
    expected_sha256: &[u8; 32],
    cancel_flag: &AtomicBool,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<PathBuf, SetupError> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;

    let validated_url = validate_pinned_initial_url(pinned_url)?;
    if cancel_flag.load(Ordering::Acquire) {
        return Err(SetupError::Cancelled);
    }

    let response = client.get(validated_url).send().await.map_err(|err| {
        if err.is_redirect() {
            SetupError::UntrustedUrl(format!("Blocked unsafe redirect for {label}: {err}"))
        } else if err.is_connect() || err.is_timeout() {
            SetupError::Network(format!(
                "Could not connect to GitHub to download {label}. Check your internet connection and retry in Settings -> Tools."
            ))
        } else {
            SetupError::Network(format!("Could not download {label}: {err}"))
        }
    })?;

    validate_github_release_redirect_url(response.url(), 0)?;
    if !response.status().is_success() {
        return Err(SetupError::Network(format!(
            "Official release download for {label} returned HTTP {}. Retry later in Settings -> Tools.",
            response.status().as_u16()
        )));
    }
    if let Some(content_len) = response.content_length() {
        if content_len != expected_size {
            return Err(SetupError::SizeMismatch {
                label,
                expected: expected_size,
                actual: content_len,
            });
        }
    }

    let clean_dir = ensure_non_reparse_tools_dir(tools_dir)?;
    let (temp_path, std_file) = reserve_exclusive_temp_file(&clean_dir, temp_prefix)?;
    let mut file = tokio::fs::File::from_std(std_file);
    let mut stream = response.bytes_stream();
    let mut sha = StreamingSha256::new();
    let mut written: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    let outcome: Result<(), SetupError> = async {
        while let Some(chunk_res) = stream.next().await {
            if cancel_flag.load(Ordering::Acquire) {
                return Err(SetupError::Cancelled);
            }
            let chunk = chunk_res.map_err(|err| {
                SetupError::Network(format!(
                    "Network transfer interrupted while downloading {label}: {err}"
                ))
            })?;
            if chunk.is_empty() {
                continue;
            }
            let next_total = written.saturating_add(chunk.len() as u64);
            if next_total > expected_size {
                return Err(SetupError::SizeMismatch {
                    label,
                    expected: expected_size,
                    actual: next_total,
                });
            }
            sha.update(&chunk);
            file.write_all(&chunk).await.map_err(|err| {
                SetupError::Filesystem(format!(
                    "Could not write downloaded bytes for {label}: {err}"
                ))
            })?;
            written = next_total;
            if written == expected_size || last_emit.elapsed() >= Duration::from_millis(200) {
                last_emit = Instant::now();
                on_progress(written, expected_size);
            }
        }
        if cancel_flag.load(Ordering::Acquire) {
            return Err(SetupError::Cancelled);
        }
        if written != expected_size {
            return Err(SetupError::SizeMismatch {
                label,
                expected: expected_size,
                actual: written,
            });
        }
        let digest = sha.finalize();
        if &digest != expected_sha256 {
            return Err(SetupError::HashMismatch { label });
        }
        file.flush().await.map_err(|err| {
            SetupError::Filesystem(format!("Could not flush temporary file for {label}: {err}"))
        })?;
        file.sync_all().await.map_err(|err| {
            SetupError::Filesystem(format!("Could not sync temporary file for {label}: {err}"))
        })?;
        Ok(())
    }
    .await;

    drop(file);
    if let Err(err) = outcome {
        let _ = std::fs::remove_file(&temp_path);
        return Err(err);
    }
    Ok(temp_path)
}

#[cfg(windows)]
#[derive(Clone, Copy)]
pub(crate) struct ZipTargetSpec<'a> {
    pub suffix: &'a str,
    pub output_filename: &'a str,
    pub label: &'static str,
    pub expected_size: u64,
    pub expected_sha256: [u8; 32],
}

#[cfg(windows)]
#[derive(Clone, Debug)]
struct ZipCentralEntry {
    normalized_path: String,
    method: u16,
    crc32: u32,
    compressed_size: u64,
    uncompressed_size: u64,
    local_header_offset: u64,
}

#[cfg(windows)]
fn parse_zip_central_directory(
    file: &mut std::fs::File,
    file_len: u64,
) -> Result<(u64, Vec<ZipCentralEntry>), SetupError> {
    use std::io::{Read, Seek, SeekFrom};

    if file_len < 22 {
        return Err(SetupError::InvalidArchive(
            "Archive is too small to be a valid ZIP file.".into(),
        ));
    }
    let search_len = file_len.min(65_557) as usize;
    file.seek(SeekFrom::Start(file_len - search_len as u64))
        .map_err(|e| SetupError::InvalidArchive(format!("Could not seek ZIP trailer: {e}")))?;
    let mut tail = vec![0u8; search_len];
    file.read_exact(&mut tail)
        .map_err(|e| SetupError::InvalidArchive(format!("Could not read ZIP trailer: {e}")))?;

    let mut eocd_rel: Option<usize> = None;
    for pos in (0..=tail.len() - 22).rev() {
        if tail[pos..pos + 4] == [0x50, 0x4b, 0x05, 0x06] {
            let comment_len = u16::from_le_bytes([tail[pos + 20], tail[pos + 21]]) as usize;
            if pos + 22 + comment_len == tail.len() {
                eocd_rel = Some(pos);
                break;
            }
        }
    }
    let Some(pos) = eocd_rel else {
        return Err(SetupError::InvalidArchive(
            "End of Central Directory record not found.".into(),
        ));
    };
    let eocd = &tail[pos..pos + 22];
    let disk_num = u16::from_le_bytes([eocd[4], eocd[5]]);
    let cd_disk = u16::from_le_bytes([eocd[6], eocd[7]]);
    let disk_entries = u16::from_le_bytes([eocd[8], eocd[9]]);
    let total_entries = u16::from_le_bytes([eocd[10], eocd[11]]);
    let cd_size = u32::from_le_bytes([eocd[12], eocd[13], eocd[14], eocd[15]]) as u64;
    let cd_offset = u32::from_le_bytes([eocd[16], eocd[17], eocd[18], eocd[19]]) as u64;
    let eocd_abs = (file_len - search_len as u64) + pos as u64;

    if disk_num != 0 || cd_disk != 0 || disk_entries != total_entries {
        return Err(SetupError::InvalidArchive(
            "Multi-disk or ZIP64-split archives are not supported.".into(),
        ));
    }
    if total_entries > 4096
        || cd_size > 8 * 1024 * 1024
        || cd_offset.saturating_add(cd_size) > eocd_abs
    {
        return Err(SetupError::InvalidArchive(
            "ZIP Central Directory bounds are invalid.".into(),
        ));
    }

    file.seek(SeekFrom::Start(cd_offset)).map_err(|e| {
        SetupError::InvalidArchive(format!("Could not seek Central Directory: {e}"))
    })?;
    let mut cd_buf = vec![0u8; cd_size as usize];
    file.read_exact(&mut cd_buf).map_err(|e| {
        SetupError::InvalidArchive(format!("Could not read Central Directory: {e}"))
    })?;

    let mut entries = Vec::with_capacity(total_entries as usize);
    let mut cursor = 0usize;
    for _ in 0..total_entries {
        if cursor + 46 > cd_buf.len() || cd_buf[cursor..cursor + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return Err(SetupError::InvalidArchive(
                "Corrupt Central Directory entry header.".into(),
            ));
        }
        let version_made_by = u16::from_le_bytes([cd_buf[cursor + 4], cd_buf[cursor + 5]]);
        let flags = u16::from_le_bytes([cd_buf[cursor + 8], cd_buf[cursor + 9]]);
        if flags & 0x0001 != 0 {
            return Err(SetupError::InvalidArchive(
                "Encrypted ZIP entries are not permitted.".into(),
            ));
        }
        let method = u16::from_le_bytes([cd_buf[cursor + 10], cd_buf[cursor + 11]]);
        let crc32 = u32::from_le_bytes([
            cd_buf[cursor + 16],
            cd_buf[cursor + 17],
            cd_buf[cursor + 18],
            cd_buf[cursor + 19],
        ]);
        let compressed_size = u32::from_le_bytes([
            cd_buf[cursor + 20],
            cd_buf[cursor + 21],
            cd_buf[cursor + 22],
            cd_buf[cursor + 23],
        ]) as u64;
        let uncompressed_size = u32::from_le_bytes([
            cd_buf[cursor + 24],
            cd_buf[cursor + 25],
            cd_buf[cursor + 26],
            cd_buf[cursor + 27],
        ]) as u64;
        let name_len = u16::from_le_bytes([cd_buf[cursor + 28], cd_buf[cursor + 29]]) as usize;
        let extra_len = u16::from_le_bytes([cd_buf[cursor + 30], cd_buf[cursor + 31]]) as usize;
        let comment_len = u16::from_le_bytes([cd_buf[cursor + 32], cd_buf[cursor + 33]]) as usize;
        let external_attrs = u32::from_le_bytes([
            cd_buf[cursor + 38],
            cd_buf[cursor + 39],
            cd_buf[cursor + 40],
            cd_buf[cursor + 41],
        ]);
        let local_header_offset = u32::from_le_bytes([
            cd_buf[cursor + 42],
            cd_buf[cursor + 43],
            cd_buf[cursor + 44],
            cd_buf[cursor + 45],
        ]) as u64;

        let name_end = cursor + 46 + name_len;
        let entry_end = name_end + extra_len + comment_len;
        if entry_end > cd_buf.len() {
            return Err(SetupError::InvalidArchive(
                "Central Directory entry exceeds buffer bounds.".into(),
            ));
        }
        if (version_made_by >> 8) == 3 && ((external_attrs >> 16) & 0o170000) == 0o120000 {
            return Err(SetupError::InvalidArchive(
                "Symbolic-link entries in ZIP archives are forbidden.".into(),
            ));
        }
        let raw_name = std::str::from_utf8(&cd_buf[cursor + 46..name_end]).map_err(|_| {
            SetupError::InvalidArchive("Archive contains a non-UTF-8 entry name.".into())
        })?;
        let normalized_path = validate_safe_zip_entry_path(raw_name)?;

        entries.push(ZipCentralEntry {
            normalized_path,
            method,
            crc32,
            compressed_size,
            uncompressed_size,
            local_header_offset,
        });
        cursor = entry_end;
    }

    Ok((cd_offset, entries))
}

#[cfg(windows)]
fn matches_single_root_suffix(normalized_path: &str, suffix: &str) -> bool {
    if normalized_path == suffix {
        return true;
    }
    let Some((root, rest)) = normalized_path.split_once('/') else {
        return false;
    };
    !root.is_empty() && rest == suffix
}

#[cfg(windows)]
pub(crate) fn extract_verified_entries_from_zip(
    zip_path: &Path,
    tools_dir: &Path,
    targets: &[ZipTargetSpec<'_>],
    cancel_flag: &AtomicBool,
    mut on_entry_progress: impl FnMut(&str, u64, u64),
) -> Result<Vec<PathBuf>, SetupError> {
    use std::io::{Read, Seek, SeekFrom, Write};

    let clean_dir = ensure_non_reparse_tools_dir(tools_dir)?;
    let mut zip_file = std::fs::File::open(zip_path).map_err(|err| {
        SetupError::InvalidArchive(format!("Could not open verified archive: {err}"))
    })?;
    let file_len = zip_file
        .metadata()
        .map_err(|err| SetupError::InvalidArchive(format!("Could not stat archive: {err}")))?
        .len();

    let (cd_offset, entries) = parse_zip_central_directory(&mut zip_file, file_len)?;

    let mut matched: Vec<(&ZipTargetSpec<'_>, ZipCentralEntry)> = Vec::with_capacity(targets.len());
    for target in targets {
        let mut found: Option<ZipCentralEntry> = None;
        for entry in &entries {
            if entry.normalized_path.ends_with('/') {
                continue;
            }
            if matches_single_root_suffix(&entry.normalized_path, target.suffix) {
                if found.is_some() {
                    return Err(SetupError::InvalidArchive(format!(
                        "Archive contains duplicate entries matching '{}'.",
                        target.suffix
                    )));
                }
                found = Some(entry.clone());
            }
        }
        let Some(entry) = found else {
            return Err(SetupError::InvalidArchive(format!(
                "Expected entry '{}' was not found in archive.",
                target.suffix
            )));
        };
        if entry.uncompressed_size != target.expected_size {
            return Err(SetupError::SizeMismatch {
                label: target.label,
                expected: target.expected_size,
                actual: entry.uncompressed_size,
            });
        }
        if !matches!(entry.method, 0 | 8) {
            return Err(SetupError::InvalidArchive(format!(
                "Unsupported ZIP compression method {} for {}.",
                entry.method, target.label
            )));
        }
        matched.push((target, entry));
    }

    let mut staged: Vec<(&ZipTargetSpec<'_>, PathBuf)> = Vec::with_capacity(matched.len());
    for (target, entry) in &matched {
        if cancel_flag.load(Ordering::Acquire) {
            for (_, tmp) in &staged {
                let _ = std::fs::remove_file(tmp);
            }
            return Err(SetupError::Cancelled);
        }

        if entry.local_header_offset.saturating_add(30) > cd_offset {
            for (_, tmp) in &staged {
                let _ = std::fs::remove_file(tmp);
            }
            return Err(SetupError::InvalidArchive(
                "Local file header offset is out of bounds.".into(),
            ));
        }
        zip_file
            .seek(SeekFrom::Start(entry.local_header_offset))
            .map_err(|e| {
                for (_, tmp) in &staged {
                    let _ = std::fs::remove_file(tmp);
                }
                SetupError::InvalidArchive(format!("Could not seek local header: {e}"))
            })?;
        let mut lfh = [0u8; 30];
        zip_file.read_exact(&mut lfh).map_err(|e| {
            for (_, tmp) in &staged {
                let _ = std::fs::remove_file(tmp);
            }
            SetupError::InvalidArchive(format!("Could not read local header: {e}"))
        })?;
        if lfh[0..4] != [0x50, 0x4b, 0x03, 0x04] {
            for (_, tmp) in &staged {
                let _ = std::fs::remove_file(tmp);
            }
            return Err(SetupError::InvalidArchive(
                "Invalid local file header signature.".into(),
            ));
        }
        let local_method = u16::from_le_bytes([lfh[8], lfh[9]]);
        if local_method != entry.method {
            for (_, tmp) in &staged {
                let _ = std::fs::remove_file(tmp);
            }
            return Err(SetupError::InvalidArchive(
                "Local header compression method does not match Central Directory.".into(),
            ));
        }
        let local_name_len = u16::from_le_bytes([lfh[26], lfh[27]]) as u64;
        let local_extra_len = u16::from_le_bytes([lfh[28], lfh[29]]) as u64;
        let data_start = entry
            .local_header_offset
            .saturating_add(30)
            .saturating_add(local_name_len)
            .saturating_add(local_extra_len);
        if data_start.saturating_add(entry.compressed_size) > cd_offset {
            for (_, tmp) in &staged {
                let _ = std::fs::remove_file(tmp);
            }
            return Err(SetupError::InvalidArchive(
                "Compressed entry payload exceeds archive bounds.".into(),
            ));
        }

        zip_file.seek(SeekFrom::Start(data_start)).map_err(|e| {
            for (_, tmp) in &staged {
                let _ = std::fs::remove_file(tmp);
            }
            SetupError::InvalidArchive(format!("Could not seek entry data: {e}"))
        })?;

        let (temp_path, mut out_file) =
            match reserve_exclusive_temp_file(&clean_dir, target.output_filename) {
                Ok(pair) => pair,
                Err(err) => {
                    for (_, tmp) in &staged {
                        let _ = std::fs::remove_file(tmp);
                    }
                    return Err(err);
                }
            };

        let extract_res: Result<(), SetupError> = (|| {
            let limited = (&mut zip_file).take(entry.compressed_size);
            let mut reader: Box<dyn Read> = if entry.method == 0 {
                Box::new(limited)
            } else {
                Box::new(flate2::read::DeflateDecoder::new(limited))
            };

            let mut buf = vec![0u8; 64 * 1024];
            let mut written: u64 = 0;
            let mut crc = crc32fast::Hasher::new();
            let mut sha = StreamingSha256::new();
            let mut last_emit = Instant::now() - Duration::from_secs(1);

            loop {
                if cancel_flag.load(Ordering::Acquire) {
                    return Err(SetupError::Cancelled);
                }
                let n = reader.read(&mut buf).map_err(|e| {
                    SetupError::InvalidArchive(format!(
                        "Decompression error while extracting {}: {e}",
                        target.label
                    ))
                })?;
                if n == 0 {
                    break;
                }
                let next_written = written.saturating_add(n as u64);
                if next_written > target.expected_size {
                    return Err(SetupError::SizeMismatch {
                        label: target.label,
                        expected: target.expected_size,
                        actual: next_written,
                    });
                }
                let chunk = &buf[..n];
                crc.update(chunk);
                sha.update(chunk);
                out_file.write_all(chunk).map_err(|e| {
                    SetupError::Filesystem(format!(
                        "Could not write extracted bytes for {}: {e}",
                        target.label
                    ))
                })?;
                written = next_written;
                if written == target.expected_size
                    || last_emit.elapsed() >= Duration::from_millis(200)
                {
                    last_emit = Instant::now();
                    on_entry_progress(target.output_filename, written, target.expected_size);
                }
            }
            if cancel_flag.load(Ordering::Acquire) {
                return Err(SetupError::Cancelled);
            }
            if written != target.expected_size {
                return Err(SetupError::SizeMismatch {
                    label: target.label,
                    expected: target.expected_size,
                    actual: written,
                });
            }
            if crc.finalize() != entry.crc32 {
                return Err(SetupError::InvalidArchive(format!(
                    "CRC-32 mismatch while extracting {}.",
                    target.label
                )));
            }
            if sha.finalize() != target.expected_sha256 {
                return Err(SetupError::HashMismatch {
                    label: target.label,
                });
            }
            out_file.sync_all().map_err(|e| {
                SetupError::Filesystem(format!(
                    "Could not flush extracted file for {}: {e}",
                    target.label
                ))
            })?;
            Ok(())
        })();

        drop(out_file);
        if let Err(err) = extract_res {
            let _ = std::fs::remove_file(&temp_path);
            for (_, tmp) in &staged {
                let _ = std::fs::remove_file(tmp);
            }
            return Err(err);
        }

        let pre_verify = match target.output_filename {
            "ffmpeg.exe" => crate::media::ffmpeg::verify_ffmpeg_executable(&temp_path).map(|_| ()),
            "ffprobe.exe" => {
                crate::media::ffmpeg::verify_ffprobe_executable(&temp_path).map(|_| ())
            }
            _ => Ok(()),
        };
        if let Err(msg) = pre_verify {
            let _ = std::fs::remove_file(&temp_path);
            for (_, tmp) in &staged {
                let _ = std::fs::remove_file(tmp);
            }
            return Err(SetupError::InvalidArchive(msg));
        }

        staged.push((target, temp_path));
    }

    let mut committed_paths = Vec::with_capacity(staged.len());
    for (idx, (target, temp_path)) in staged.iter().enumerate() {
        let dest = clean_dir.join(target.output_filename);
        if let Err(err) = commit_verified_temp_file(temp_path, &dest, target.output_filename) {
            for (_, remaining_tmp) in &staged[idx + 1..] {
                let _ = std::fs::remove_file(remaining_tmp);
            }
            return Err(err);
        }
        match target.output_filename {
            "ffmpeg.exe" => {
                crate::media::ffmpeg::verify_ffmpeg_executable(&dest)
                    .map_err(|_| SetupError::HashMismatch { label: target.label })?;
            }
            "ffprobe.exe" => {
                crate::media::ffmpeg::verify_ffprobe_executable(&dest)
                    .map_err(|_| SetupError::HashMismatch { label: target.label })?;
            }
            _ => {}
        }
        committed_paths.push(dest);
    }

    Ok(committed_paths)
}

#[cfg(windows)]
pub(crate) fn inspect_tools_state(
    app: Option<&tauri::AppHandle>,
    tools_dir: &Path,
) -> (bool, bool, bool, bool, bool, bool) {
    let trusted_ytdlp =
        crate::media::yt_dlp::verify_ytdlp_executable(&tools_dir.join("yt-dlp.exe")).is_ok();
    let trusted_ffmpeg =
        crate::media::ffmpeg::verify_ffmpeg_executable(&tools_dir.join("ffmpeg.exe")).is_ok();
    let trusted_ffprobe =
        crate::media::ffmpeg::verify_ffprobe_executable(&tools_dir.join("ffprobe.exe")).is_ok();

    let skip_dev = std::env::var_os("FLUXNET_SKIP_DEV_TOOLS").is_some_and(|v| v == "1");
    let eff_ytdlp = if skip_dev {
        trusted_ytdlp
    } else {
        trusted_ytdlp || crate::media::yt_dlp::resolve_verified_executable(app).is_ok()
    };
    let eff_ffmpeg = if skip_dev {
        trusted_ffmpeg
    } else {
        trusted_ffmpeg || crate::media::ffmpeg::resolve_verified_ffmpeg_executable(app).is_ok()
    };
    let eff_ffprobe = if skip_dev {
        trusted_ffprobe
    } else {
        trusted_ffprobe || crate::media::ffmpeg::resolve_verified_ffprobe_executable(app).is_ok()
    };

    (
        trusted_ytdlp,
        trusted_ffmpeg,
        trusted_ffprobe,
        eff_ytdlp,
        eff_ffmpeg,
        eff_ffprobe,
    )
}

#[cfg(windows)]
pub(crate) fn compute_required_network_bytes(
    need_ytdlp: bool,
    need_ffmpeg_or_ffprobe: bool,
) -> u64 {
    let mut total = 0u64;
    if need_ytdlp {
        total += crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES;
    }
    if need_ffmpeg_or_ffprobe {
        total += crate::media::ffmpeg::VERIFIED_FFMPEG_ARCHIVE_SIZE_BYTES;
    }
    total
}

#[cfg(windows)]
fn build_initial_rows(
    ytdlp_ok: bool,
    ffmpeg_ok: bool,
    ffprobe_ok: bool,
) -> Vec<ToolSetupRowProgress> {
    vec![
        ToolSetupRowProgress {
            tool: "yt-dlp".into(),
            label: "yt-dlp 2026.10.26".into(),
            phase: if ytdlp_ok { "verified" } else { "pending" }.into(),
            downloaded_bytes: if ytdlp_ok {
                crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES
            } else {
                0
            },
            total_bytes: crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES,
            detail: if ytdlp_ok { "ready" } else { "missing" }.into(),
        },
        ToolSetupRowProgress {
            tool: "ffmpeg".into(),
            label: "FFmpeg 9.0.2 (LGPL)".into(),
            phase: if ffmpeg_ok { "verified" } else { "pending" }.into(),
            downloaded_bytes: if ffmpeg_ok {
                crate::media::ffmpeg::VERIFIED_FFMPEG_SIZE_BYTES
            } else {
                0
            },
            total_bytes: crate::media::ffmpeg::VERIFIED_FFMPEG_SIZE_BYTES,
            detail: if ffmpeg_ok { "ready" } else { "missing" }.into(),
        },
        ToolSetupRowProgress {
            tool: "ffprobe".into(),
            label: "FFprobe 9.0.2 (LGPL)".into(),
            phase: if ffprobe_ok { "verified" } else { "pending" }.into(),
            downloaded_bytes: if ffprobe_ok {
                crate::media::ffmpeg::VERIFIED_FFPROBE_SIZE_BYTES
            } else {
                0
            },
            total_bytes: crate::media::ffmpeg::VERIFIED_FFPROBE_SIZE_BYTES,
            detail: if ffprobe_ok { "ready" } else { "missing" }.into(),
        },
    ]
}

#[cfg(windows)]
fn build_secure_github_client() -> Result<reqwest::Client, SetupError> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        match validate_github_release_redirect_url(attempt.url(), attempt.previous().len()) {
            Ok(()) => attempt.follow(),
            Err(err) => attempt.error(err.to_string()),
        }
    });
    reqwest::Client::builder()
        .https_only(true)
        .redirect(redirect_policy)
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .user_agent(concat!("FluxNet/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|err| SetupError::Network(format!("Could not initialize HTTPS client: {err}")))
}

#[cfg(windows)]
#[tauri::command]
pub fn trigger_media_tools_setup(
    app: tauri::AppHandle,
    control: tauri::State<'_, ToolSetupControl>,
    target_trusted_dir_only: Option<bool>,
) -> Result<bool, String> {
    Ok(control.trigger_background_setup(
        Some(app),
        SetupTrigger::ManualRetry,
        target_trusted_dir_only.unwrap_or(true),
    ))
}

#[cfg(not(windows))]
#[tauri::command]
pub fn trigger_media_tools_setup(
    _app: tauri::AppHandle,
    _control: tauri::State<'_, ToolSetupControl>,
    _target_trusted_dir_only: Option<bool>,
) -> Result<bool, String> {
    Ok(false)
}

#[tauri::command]
pub fn cancel_media_tools_setup(control: tauri::State<'_, ToolSetupControl>) -> Result<(), String> {
    control.cancel();
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn build_test_zip(entries: &[(&str, u16, &[u8])]) -> Vec<u8> {
        use std::io::Write;
        let mut out = Vec::new();
        let mut cd = Vec::new();

        for &(name, method, data) in entries {
            let local_offset = out.len() as u32;
            let mut crc_hasher = crc32fast::Hasher::new();
            crc_hasher.update(data);
            let crc32 = crc_hasher.finalize();

            let compressed = if method == 8 {
                let mut enc =
                    flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
                enc.write_all(data).unwrap();
                enc.finish().unwrap()
            } else {
                data.to_vec()
            };

            let name_bytes = name.as_bytes();
            out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&method.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&crc32.to_le_bytes());
            out.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(&compressed);

            cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&crc32.to_le_bytes());
            cd.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&local_offset.to_le_bytes());
            cd.extend_from_slice(name_bytes);
        }

        let cd_offset = out.len() as u32;
        let cd_size = cd.len() as u32;
        out.extend_from_slice(&cd);

        out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    fn sha256_bytes(data: &[u8]) -> [u8; 32] {
        let mut h = StreamingSha256::new();
        h.update(data);
        h.finalize()
    }

    #[test]
    fn part46_url_and_redirect_policy_enforces_https_and_github_release_hosts() {
        assert!(validate_pinned_initial_url(crate::media::yt_dlp::YTDLP_ASSET_DOWNLOAD_URL).is_ok());
        assert!(validate_pinned_initial_url(crate::media::ffmpeg::FFMPEG_DOWNLOAD_URL).is_ok());
        assert!(validate_pinned_initial_url(
            "http://github.com/yt-dlp/yt-dlp/releases/download/2026.10.26/yt-dlp.exe"
        )
        .is_err());
        assert!(validate_pinned_initial_url("https://evil.example.com/yt-dlp.exe").is_err());

        let gh_cdn = reqwest::Url::parse(
            "https://release-assets.githubusercontent.com/github-production-release-asset/123/yt-dlp.exe",
        )
        .unwrap();
        assert!(validate_github_release_redirect_url(&gh_cdn, 1).is_ok());
        assert!(validate_github_release_redirect_url(&gh_cdn, MAX_REDIRECT_HOPS).is_err());

        let http_downgrade = reqwest::Url::parse(
            "http://release-assets.githubusercontent.com/github-production-release-asset/123/yt-dlp.exe",
        )
        .unwrap();
        assert!(validate_github_release_redirect_url(&http_downgrade, 1).is_err());

        let unknown_host = reqwest::Url::parse("https://cdn.attacker.example/yt-dlp.exe").unwrap();
        assert!(validate_github_release_redirect_url(&unknown_host, 1).is_err());

        let with_creds =
            reqwest::Url::parse("https://user:pass@release-assets.githubusercontent.com/a").unwrap();
        assert!(validate_github_release_redirect_url(&with_creds, 1).is_err());
    }

    #[test]
    fn part46_hash_mismatch_size_mismatch_cancel_and_offline_delete_temp_files() {
        let scratch = std::env::temp_dir().join(format!(
            "fluxnet-part46-stream-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&scratch).unwrap();

        let payload = b"verified-tool-binary-payload-bytes";
        let good_sha = sha256_bytes(payload);
        let cancel = AtomicBool::new(false);

        let ok_tmp = write_and_verify_chunks_to_temp(
            &scratch,
            "tool.exe",
            "test-tool",
            payload.len() as u64,
            &good_sha,
            &cancel,
            vec![
                Ok::<Vec<u8>, &str>(payload[..12].to_vec()),
                Ok(payload[12..].to_vec()),
            ],
            |_, _| {},
        )
        .expect("exact size + matching SHA-256 must succeed");
        assert!(ok_tmp.is_file());
        std::fs::remove_file(&ok_tmp).unwrap();

        let mut wrong_sha = good_sha;
        wrong_sha[0] ^= 0xff;
        let err = write_and_verify_chunks_to_temp(
            &scratch,
            "tool.exe",
            "test-tool",
            payload.len() as u64,
            &wrong_sha,
            &cancel,
            vec![Ok::<Vec<u8>, &str>(payload.to_vec())],
            |_, _| {},
        )
        .unwrap_err();
        assert!(matches!(err, SetupError::HashMismatch { .. }));
        assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0);

        let size_err = write_and_verify_chunks_to_temp(
            &scratch,
            "tool.exe",
            "test-tool",
            10,
            &good_sha,
            &cancel,
            vec![Ok::<Vec<u8>, &str>(payload.to_vec())],
            |_, _| {},
        )
        .unwrap_err();
        assert!(matches!(size_err, SetupError::SizeMismatch { .. }));
        assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0);

        let cancel_mid = AtomicBool::new(false);
        let mut seen = 0usize;
        let iter = std::iter::from_fn(|| {
            seen += 1;
            if seen == 1 {
                Some(Ok::<Vec<u8>, &str>(b"first-chunk".to_vec()))
            } else if seen == 2 {
                cancel_mid.store(true, Ordering::Release);
                Some(Ok(b"second-chunk".to_vec()))
            } else {
                None
            }
        });
        let cancel_err = write_and_verify_chunks_to_temp(
            &scratch,
            "tool.exe",
            "test-tool",
            payload.len() as u64,
            &good_sha,
            &cancel_mid,
            iter,
            |_, _| {},
        )
        .unwrap_err();
        assert_eq!(cancel_err, SetupError::Cancelled);
        assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0);

        let net_err = write_and_verify_chunks_to_temp(
            &scratch,
            "tool.exe",
            "test-tool",
            payload.len() as u64,
            &good_sha,
            &cancel,
            vec![
                Ok::<Vec<u8>, &str>(b"partial".to_vec()),
                Err("connection reset / offline"),
            ],
            |_, _| {},
        )
        .unwrap_err();
        assert!(matches!(net_err, SetupError::Network(_)));
        assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0);

        std::fs::remove_dir_all(&scratch).unwrap();
    }

    #[test]
    fn part46_zip_extraction_blocks_traversal_extracts_only_allowlisted_and_verifies_hashes() {
        let scratch = std::env::temp_dir().join(format!(
            "fluxnet-part46-zip-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let tools_dir = scratch.join("tools");
        std::fs::create_dir_all(&tools_dir).unwrap();

        assert!(validate_safe_zip_entry_path("../evil.exe").is_err());
        assert!(validate_safe_zip_entry_path("ffmpeg-9.0/../../evil.exe").is_err());
        assert!(validate_safe_zip_entry_path("ffmpeg-9.0\\..\\evil.exe").is_err());
        assert!(validate_safe_zip_entry_path("/etc/passwd").is_err());
        assert!(validate_safe_zip_entry_path("\\Windows\\System32\\cmd.exe").is_err());
        assert!(validate_safe_zip_entry_path("C:\\evil.exe").is_err());
        assert!(validate_safe_zip_entry_path("ffmpeg.exe:Zone.Identifier").is_err());
        assert!(validate_safe_zip_entry_path("ffmpeg-n9.0.2/bin/ffmpeg.exe").is_ok());

        let license_bytes = b"GNU LESSER GENERAL PUBLIC LICENSE Version 3";
        let bad_zip_bytes = build_test_zip(&[
            ("ffmpeg-9.0/LICENSE.txt", 8, license_bytes),
            ("ffmpeg-9.0/../../escaped.exe", 8, b"malicious"),
        ]);
        let bad_zip_path = scratch.join("bad.zip");
        std::fs::write(&bad_zip_path, &bad_zip_bytes).unwrap();
        let cancel = AtomicBool::new(false);
        let bad_res = extract_verified_entries_from_zip(
            &bad_zip_path,
            &tools_dir,
            &[ZipTargetSpec {
                suffix: "LICENSE.txt",
                output_filename: FFMPEG_LICENSE_FILENAME,
                label: "LICENSE.txt",
                expected_size: license_bytes.len() as u64,
                expected_sha256: sha256_bytes(license_bytes),
            }],
            &cancel,
            |_, _, _| {},
        );
        assert!(matches!(bad_res, Err(SetupError::InvalidArchive(_))));
        assert_eq!(std::fs::read_dir(&tools_dir).unwrap().count(), 0);

        let clean_zip_bytes = build_test_zip(&[
            ("ffmpeg-n9.0.2/bin/ffplay.exe", 8, b"unwanted-ffplay-binary"),
            ("ffmpeg-n9.0.2/doc/ffmpeg.html", 8, b"<html>docs</html>"),
            ("ffmpeg-n9.0.2/LICENSE.txt", 8, license_bytes),
        ]);
        let clean_zip_path = scratch.join("clean.zip");
        std::fs::write(&clean_zip_path, &clean_zip_bytes).unwrap();
        let extracted = extract_verified_entries_from_zip(
            &clean_zip_path,
            &tools_dir,
            &[ZipTargetSpec {
                suffix: "LICENSE.txt",
                output_filename: FFMPEG_LICENSE_FILENAME,
                label: "LICENSE.txt",
                expected_size: license_bytes.len() as u64,
                expected_sha256: sha256_bytes(license_bytes),
            }],
            &cancel,
            |_, _, _| {},
        )
        .expect("valid allowlisted entry should extract and pass CRC32 + SHA256");
        let clean_tools_dir = ensure_non_reparse_tools_dir(&tools_dir).unwrap();
        assert_eq!(extracted, vec![clean_tools_dir.join(FFMPEG_LICENSE_FILENAME)]);
        assert_eq!(
            std::fs::read(tools_dir.join(FFMPEG_LICENSE_FILENAME)).unwrap(),
            license_bytes
        );
        assert!(!tools_dir.join("ffplay.exe").exists());
        assert!(!tools_dir.join("ffmpeg.html").exists());

        std::fs::remove_file(tools_dir.join(FFMPEG_LICENSE_FILENAME)).unwrap();
        let mut wrong_hash = sha256_bytes(license_bytes);
        wrong_hash[31] ^= 1;
        let mismatch_res = extract_verified_entries_from_zip(
            &clean_zip_path,
            &tools_dir,
            &[ZipTargetSpec {
                suffix: "LICENSE.txt",
                output_filename: FFMPEG_LICENSE_FILENAME,
                label: "LICENSE.txt",
                expected_size: license_bytes.len() as u64,
                expected_sha256: wrong_hash,
            }],
            &cancel,
            |_, _, _| {},
        );
        assert!(matches!(mismatch_res, Err(SetupError::HashMismatch { .. })));
        assert_eq!(std::fs::read_dir(&tools_dir).unwrap().count(), 0);

        std::fs::remove_dir_all(&scratch).unwrap();
    }

    #[test]
    fn part46_missing_tool_detection_and_required_network_byte_calculation() {
        let scratch = std::env::temp_dir().join(format!(
            "fluxnet-part46-detect-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let tools_dir = scratch.join("tools");
        std::fs::create_dir_all(&tools_dir).unwrap();

        let (t_yt, t_ff, t_fp, _, _, _) = inspect_tools_state(None, &tools_dir);
        assert!(!t_yt && !t_ff && !t_fp);

        std::fs::write(tools_dir.join("ffmpeg.exe"), b"unverified").unwrap();
        let (_, t_ff_tampered, _, _, _, _) = inspect_tools_state(None, &tools_dir);
        assert!(!t_ff_tampered);

        assert_eq!(
            compute_required_network_bytes(true, true),
            crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES
                + crate::media::ffmpeg::VERIFIED_FFMPEG_ARCHIVE_SIZE_BYTES
        );
        assert_eq!(
            compute_required_network_bytes(false, true),
            crate::media::ffmpeg::VERIFIED_FFMPEG_ARCHIVE_SIZE_BYTES
        );
        assert_eq!(
            compute_required_network_bytes(true, false),
            crate::media::yt_dlp::VERIFIED_YTDLP_SIZE_BYTES
        );
        assert_eq!(compute_required_network_bytes(false, false), 0);

        std::fs::remove_dir_all(&scratch).unwrap();
    }

    #[test]
    fn part47_silent_startup_single_flight_cleanup_and_download_waits_then_proceeds() {
        let scratch = std::env::temp_dir().join(format!(
            "fluxnet-part47-wait-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let tools_dir = scratch.join("tools");
        std::fs::create_dir_all(&tools_dir).unwrap();

        // Plant a stale .tmp-* file from a simulated interrupted run.
        std::fs::write(tools_dir.join(".yt-dlp.exe.tmp-999-123"), b"interrupted").unwrap();

        let real_ytdlp = crate::media::yt_dlp::resolve_verified_executable(None)
            .expect("dev pinned yt-dlp binary should exist in experiments/");
        let invocation_count = Arc::new(AtomicU64::new(0));
        let inv_clone = Arc::clone(&invocation_count);
        let src_ytdlp = real_ytdlp.clone();

        let hook: CustomInstallerHook = Arc::new(move |dir, _cancel, notify| {
            let count = Arc::clone(&inv_clone);
            let src = src_ytdlp.clone();
            Box::pin(async move {
                count.fetch_add(1, Ordering::AcqRel);
                tokio::time::sleep(Duration::from_millis(120)).await;
                let tmp = dir.join(".yt-dlp.exe.tmp-test");
                // Hard-link or copy the verified 23 MB yt-dlp binary into tools_dir atomically
                if std::fs::hard_link(&src, &tmp).is_err() {
                    std::fs::copy(&src, &tmp).map_err(|e| e.to_string())?;
                }
                std::fs::rename(&tmp, dir.join("yt-dlp.exe")).map_err(|e| e.to_string())?;
                notify.notify_waiters();
                Ok(())
            })
        });

        let coordinator =
            ToolSetupControl::with_test_harness(tools_dir.clone(), Duration::from_secs(15), hook);

        tauri::async_runtime::block_on(async {
            // 1. Silent startup trigger cleans stale temp files and fires at most once per launch.
            let started =
                coordinator.trigger_background_setup(None, SetupTrigger::Startup, false);
            assert!(started, "first startup check with missing tools must start background setup");
            assert!(!tools_dir.join(".yt-dlp.exe.tmp-999-123").exists());

            // Second startup trigger on the same launch is a no-op (single-flight + one startup attempt).
            let duplicate_startup =
                coordinator.trigger_background_setup(None, SetupTrigger::Startup, false);
            assert!(!duplicate_startup, "startup trigger must fire at most once per launch");
            assert!(
                coordinator.trigger_background_setup(None, SetupTrigger::DownloadDemand, false),
                "download demand must join the in-flight setup instead of starting another"
            );

            // 2. Concurrent download requiring yt-dlp does NOT fail: it marks "Preparing…", waits
            // for single-flight background setup, and proceeds automatically as soon as yt-dlp verifies.
            let preparing_called = Arc::new(AtomicBool::new(false));
            let prep_flag = Arc::clone(&preparing_called);
            let wait_res = coordinator
                .await_required_tools(None, &[RequiredTool::YtDlp], None, || {
                    prep_flag.store(true, Ordering::Release);
                })
                .await;
            assert!(wait_res.is_ok(), "download must proceed once tool verifies: {wait_res:?}");
            assert!(
                preparing_called.load(Ordering::Acquire),
                "download must transition through Preparing… while waiting for background setup"
            );
            assert_eq!(
                invocation_count.load(Ordering::Acquire),
                1,
                "single-flight must run installer only once across startup + download demand"
            );

            // Subsequent download when tool is already verified skips Preparing… immediately (0ms).
            let second_prep = Arc::new(AtomicBool::new(false));
            let second_flag = Arc::clone(&second_prep);
            coordinator
                .await_required_tools(None, &[RequiredTool::YtDlp], None, || {
                    second_flag.store(true, Ordering::Release);
                })
                .await
                .expect("already-verified tool must resolve immediately");
            assert!(!second_prep.load(Ordering::Acquire));
        });

        std::fs::remove_dir_all(&scratch).unwrap();
    }

    #[test]
    fn part47_offline_failure_returns_part45_guidance_respects_backoff_and_retries_next_launch() {
        let scratch = std::env::temp_dir().join(format!(
            "fluxnet-part47-offline-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let tools_dir = scratch.join("tools");
        std::fs::create_dir_all(&tools_dir).unwrap();

        let attempts = Arc::new(AtomicU64::new(0));
        let attempts_for_offline = Arc::clone(&attempts);
        let offline_hook: CustomInstallerHook = Arc::new(move |_dir, _cancel, _notify| {
            let ctr = Arc::clone(&attempts_for_offline);
            Box::pin(async move {
                ctr.fetch_add(1, Ordering::AcqRel);
                tokio::time::sleep(Duration::from_millis(30)).await;
                Err("offline: DNS / connection failed".into())
            })
        });

        // Launch 1 (offline): 500ms base backoff for test speed
        let launch1 = ToolSetupControl::with_test_harness(
            tools_dir.clone(),
            Duration::from_millis(500),
            offline_hook,
        );

        tauri::async_runtime::block_on(async {
            assert!(launch1.trigger_background_setup(None, SetupTrigger::Startup, false));

            // Download requesting FFmpeg while offline waits for active attempt, then gets exact Part 45 guidance!
            let err = launch1
                .await_required_tools(None, &[RequiredTool::Ffmpeg], None, || {})
                .await
                .unwrap_err();
            assert_eq!(err, crate::media::ffmpeg::VERIFIED_FFMPEG_UNAVAILABLE_MSG);
            assert!(err.contains("Settings -> Tools"));
            assert!(!err.contains("The video could not be downloaded from this page."));
            assert_eq!(attempts.load(Ordering::Acquire), 1);

            // Immediate second download demand inside backoff window does NOT storm the network!
            let err2 = launch1
                .await_required_tools(None, &[RequiredTool::Ffmpeg], None, || {})
                .await
                .unwrap_err();
            assert_eq!(err2, crate::media::ffmpeg::VERIFIED_FFMPEG_UNAVAILABLE_MSG);
            assert_eq!(
                attempts.load(Ordering::Acquire),
                1,
                "backoff must prevent retry storms while offline"
            );
            assert_eq!(
                std::fs::read_dir(&tools_dir).unwrap().count(),
                0,
                "offline failure must leave zero temp files"
            );
        });

        // Launch 2 (user re-opens FluxNet back online): silent retry runs automatically and succeeds!
        let real_ytdlp = crate::media::yt_dlp::resolve_verified_executable(None).unwrap();
        let online_attempts = Arc::new(AtomicU64::new(0));
        let online_ctr = Arc::clone(&online_attempts);
        let online_hook: CustomInstallerHook = Arc::new(move |dir, _cancel, notify| {
            let ctr = Arc::clone(&online_ctr);
            let src = real_ytdlp.clone();
            Box::pin(async move {
                ctr.fetch_add(1, Ordering::AcqRel);
                let tmp = dir.join(".yt-dlp.exe.tmp-online");
                if std::fs::hard_link(&src, &tmp).is_err() {
                    std::fs::copy(&src, &tmp).map_err(|e| e.to_string())?;
                }
                std::fs::rename(&tmp, dir.join("yt-dlp.exe")).map_err(|e| e.to_string())?;
                notify.notify_waiters();
                Ok(())
            })
        });
        let launch2 = ToolSetupControl::with_test_harness(
            tools_dir.clone(),
            Duration::from_millis(500),
            online_hook,
        );

        tauri::async_runtime::block_on(async {
            assert!(
                launch2.trigger_background_setup(None, SetupTrigger::Startup, false),
                "next launch must retry silently when tools are still missing"
            );
            launch2
                .await_required_tools(None, &[RequiredTool::YtDlp], None, || {})
                .await
                .expect("silent retry on next launch must install and verify tool");
            assert_eq!(online_attempts.load(Ordering::Acquire), 1);
        });

        std::fs::remove_dir_all(&scratch).unwrap();
    }

    #[test]
    fn part47_no_setup_modal_rendered_anywhere_in_frontend_sources() {
        let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let src_dir = repo_root.join("src");
        assert!(
            !src_dir.join("ToolSetupModal.tsx").exists(),
            "ToolSetupModal.tsx must be completely removed"
        );
        for rel in ["App.tsx", "StandaloneDownloadDialog.tsx", "DownloadDialogs.tsx"] {
            let content = std::fs::read_to_string(src_dir.join(rel)).unwrap();
            assert!(
                !content.contains("ToolSetupModal"),
                "{rel} must not reference ToolSetupModal"
            );
            assert!(
                !content.contains("Setting up FluxNet"),
                "{rel} must not contain any 'Setting up FluxNet' setup screen"
            );
        }
    }
}
