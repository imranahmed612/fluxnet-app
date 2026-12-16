//! Supervised yt-dlp website discovery and muxed-only video download (`download_selected_video`), wired into `DownloadManager::start_website_download`.

use std::{
    collections::HashSet,
    net::IpAddr,
    path::{Path, PathBuf},
    time::Duration,
};

use serde::{Deserialize, Serialize};

use crate::download_manager::DownloadTaskControl;

const MAX_METADATA_BYTES: usize = 32 * 1024 * 1024;
const MAX_FORMATS: usize = 2048;
const MAX_TITLE_CHARS: usize = 512;
const MAX_TEXT_CHARS: usize = 128;
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(60);
pub(crate) const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const SOCKET_TIMEOUT_SECS: &str = "30";
const MAX_VIDEO_DOWNLOAD_BYTES: u64 = 1024 * 1024 * 1024;
const VIDEO_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(45 * 60);
const PROGRESS_PREFIX: &str = "FLUXNET_PROGRESS";
#[cfg(windows)]
pub(crate) const VERIFIED_YTDLP_SIZE_BYTES: u64 = 23_575_744;
#[cfg(windows)]
pub(crate) const VERIFIED_YTDLP_SHA256: [u8; 32] = [
    0xf5, 0x38, 0x9d, 0x36, 0x98, 0xec, 0xde, 0x4e, 0xf0, 0x6f, 0x4e, 0x6b, 0x1c, 0xe0, 0x29, 0x4f,
    0xe9, 0xac, 0x13, 0x96, 0x22, 0x8c, 0x89, 0x90, 0xb8, 0xd3, 0x41, 0x6d, 0x6d, 0x17, 0x7a, 0x7d,
];
#[cfg(windows)]
pub(crate) const YTDLP_DOWNLOAD_URL: &str =
    "https://github.com/yt-dlp/yt-dlp/releases/tag/2026.10.26";

#[cfg(windows)]
pub(crate) const YTDLP_ASSET_DOWNLOAD_URL: &str =
    "https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.26/yt-dlp.exe";

#[cfg(windows)]
pub(crate) const VERIFIED_YTDLP_SHA256_HEX: &str =
    "F5389D3698ECDE4EF06F4E6B1CE0294FE9AC1396228C8990B8D3416D6D177A7D";

#[cfg(windows)]
pub(crate) const VERIFIED_YTDLP_UNAVAILABLE_MSG: &str = "Missing or unverified yt-dlp tool. Download yt-dlp 2026.10.26 from https://github.com/yt-dlp/yt-dlp/releases/tag/2026.10.26 (expected SHA-256: F5389D3698ECDE4EF06F4E6B1CE0294FE9AC1396228C8990B8D3416D6D177A7D) and verify it in Settings -> Tools.";

#[cfg(windows)]
struct RuntimeTempDir {
    task_root: PathBuf,
    path: PathBuf,
    handled: bool,
}

#[cfg(windows)]
impl RuntimeTempDir {
    fn create(task_workspace: &Path) -> std::io::Result<Self> {
        use std::os::windows::fs::MetadataExt;
        use std::sync::atomic::{AtomicU64, Ordering};

        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

        let workspace_metadata = std::fs::symlink_metadata(task_workspace)?;
        if !workspace_metadata.is_dir()
            || workspace_metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "task workspace is not a non-reparse directory",
            ));
        }
        let task_root = std::fs::canonicalize(task_workspace)?;
        let ticks = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();

        for _ in 0..32 {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let name = format!(
                ".fluxnet-yt-dlp-runtime-{}-{ticks}-{id}",
                std::process::id()
            );
            let path = task_root.join(name);
            match std::fs::create_dir(&path) {
                Ok(()) => {
                    let mut runtime = Self {
                        task_root,
                        path,
                        handled: false,
                    };
                    let validation = (|| {
                        let metadata = std::fs::symlink_metadata(&runtime.path)?;
                        if !metadata.is_dir()
                            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
                        {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidInput,
                                "created runtime workspace failed path validation",
                            ));
                        }
                        let canonical = std::fs::canonicalize(&runtime.path)?;
                        if canonical.parent() != Some(runtime.task_root.as_path()) {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidInput,
                                "runtime workspace escaped task workspace",
                            ));
                        }
                        Ok(canonical)
                    })();
                    return match validation {
                        Ok(canonical) => {
                            runtime.path = canonical;
                            Ok(runtime)
                        }
                        Err(error) => {
                            runtime.preserve_with_evidence("runtime_workspace_validation_failed");
                            Err(error)
                        }
                    };
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "could not reserve a unique runtime workspace",
        ))
    }

    fn path(&self) -> &Path {
        &self.path
    }

    /// The exact per-task directory was created exclusively by this adapter.
    /// It is removed only after the supervisor confirms the Job Object has no
    /// active processes. `remove_dir_all` does not follow reparse points.
    fn cleanup(mut self) -> std::io::Result<()> {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

        let result = (|| {
            let parent = std::fs::canonicalize(&self.task_root)?;
            let metadata = std::fs::symlink_metadata(&self.path)?;
            if !metadata.is_dir()
                || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || self.path.parent() != Some(parent.as_path())
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "runtime cleanup path failed ownership validation",
                ));
            }
            std::fs::remove_dir_all(&self.path)
        })();
        if let Err(error) = &result {
            self.write_evidence(&format!("cleanup_failed={:?}", error.kind()));
        }
        self.handled = true;
        result
    }

    fn preserve_with_evidence(&mut self, reason: &str) {
        self.write_evidence(reason);
        self.handled = true;
    }

    fn write_evidence(&self, reason: &str) {
        use std::io::Write;
        let Some(name) = self.path.file_name().and_then(|name| name.to_str()) else {
            return;
        };
        // The generated directory basename and reason are allowlisted; this
        // marker contains no URL, title, account data, or absolute path.
        let marker = self.task_root.join(format!("{name}.cleanup-warning.txt"));
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(marker)
        {
            let safe_reason = if reason
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'=')
            {
                reason
            } else {
                "cleanup_warning"
            };
            let _ = writeln!(file, "runtime_workspace={name}\n{safe_reason}");
        }
    }
}

#[cfg(windows)]
impl Drop for RuntimeTempDir {
    fn drop(&mut self) {
        if !self.handled {
            self.write_evidence("cleanup_not_confirmed");
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VideoDiscovery {
    pub title: String,
    pub duration_seconds: Option<f64>,
    pub extractor: String,
    pub formats: Vec<DiscoveredFormat>,
    pub best_available: bool,
    #[serde(default)]
    pub anonymous_fallback: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredFormat {
    pub format_id: String,
    pub resolution: Option<String>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub container: Option<String>,
    pub file_size: Option<u64>,
    pub has_video: bool,
    pub has_audio: bool,
    pub requires_separate_audio: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FormatSelection {
    #[serde(alias = "BestAvailable", alias = "best_available")]
    BestAvailable,
    #[serde(alias = "Exact")]
    Exact(String),
    #[serde(alias = "TargetHeight", alias = "target_height")]
    TargetHeight(u32),
    #[serde(alias = "AudioMp3", alias = "audio_mp3")]
    AudioMp3,
    #[serde(alias = "AudioMp3High", alias = "audio_mp3_high", alias = "mp3-320")]
    AudioMp3High,
    #[serde(alias = "AudioOriginal", alias = "audio_original", alias = "audio-original")]
    AudioOriginal,
    #[serde(alias = "AudioFlac", alias = "audio_flac", alias = "flac")]
    AudioFlac,
    #[serde(alias = "AudioWav", alias = "audio_wav", alias = "wav")]
    AudioWav,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct VideoDownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub speed_bytes_per_second: Option<f64>,
    pub eta_seconds: Option<f64>,
    pub percent: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VideoDownloadResult {
    pub destination: PathBuf,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum VideoDownloadError {
    InvalidUrl,
    InvalidDestination,
    InvalidSelection,
    SplitStreamsUnsupported,
    NoMuxedMp4,
    MergeFailed,
    ToolUnavailable(String),
    ProcessFailed,
    ProcessFailedWithDetail { code: u32, reason: String },
    TimedOut,
    IdleTimedOut,
    Cancelled,
    Paused { downloaded_bytes: u64 },
    OutputTooLarge,
    #[allow(dead_code)]
    ProcessOutputTooLarge,
    InvalidMedia,
    DestinationExists,
    Filesystem,
    TemporaryCleanupFailed,
}

impl std::fmt::Display for VideoDownloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidUrl => "Enter a public HTTP or HTTPS video page URL.",
            Self::InvalidDestination => "Choose an absolute MP4 destination in an existing folder.",
            Self::InvalidSelection => "The selected format was not returned by discovery.",
            Self::SplitStreamsUnsupported => {
                "This prototype downloads muxed formats only; separate audio/video merging is not available yet."
            }
            Self::NoMuxedMp4 => "No muxed MP4 or WebM format is available for this video.",
            Self::MergeFailed => "Audio and video streams could not be merged.",
            Self::ToolUnavailable(msg) => return f.write_str(msg),
            Self::ProcessFailed => "The video could not be downloaded from this page.",
            Self::ProcessFailedWithDetail { reason, .. } => return f.write_str(reason),
            Self::TimedOut => "The video download timed out.",
            Self::IdleTimedOut => "The video download stalled without progress and timed out.",
            Self::Cancelled => "The video download was cancelled.",
            Self::Paused { .. } => "The video download was paused.",
            Self::OutputTooLarge => "The video exceeded the configured size limit.",
            Self::ProcessOutputTooLarge => {
                "The download process output exceeded the configured buffer limit."
            }
            Self::InvalidMedia => "The downloaded MP4 is incomplete or invalid.",
            Self::DestinationExists => "The destination appeared before the file could be committed.",
            Self::Filesystem => "A filesystem operation for the video download failed.",
            Self::TemporaryCleanupFailed => {
                "The video download could not safely clean up its task workspace."
            }
        })
    }
}

impl VideoDiscovery {
    /// Checks an explicit UI choice against the returned catalog. Missing
    /// formats are rejected; this prototype never substitutes another ID.
    pub(crate) fn validate_selection(
        &self,
        selection: &FormatSelection,
    ) -> Result<(), DiscoveryError> {
        match selection {
            FormatSelection::BestAvailable if self.best_available => Ok(()),
            FormatSelection::Exact(id)
                if self.formats.iter().any(|format| &format.format_id == id) =>
            {
                Ok(())
            }
            FormatSelection::TargetHeight(height) if (144..=2160).contains(height) => Ok(()),
            FormatSelection::AudioMp3
            | FormatSelection::AudioMp3High
            | FormatSelection::AudioOriginal
            | FormatSelection::AudioFlac
            | FormatSelection::AudioWav
                if !self.formats.is_empty() =>
            {
                Ok(())
            }
            _ => Err(DiscoveryError::NoFormats),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DiscoveryError {
    InvalidUrl,
    ProcessFailed,
    ProcessFailedWithDetail { code: u32, stderr_tail: String },
    TimedOut,
    IdleTimedOut,
    Cancelled,
    OutputTooLarge,
    InvalidJson,
    PlaylistNotSupported,
    NoFormats,
    TemporaryWorkspaceUnavailable,
    TemporaryCleanupFailed,
}

impl std::fmt::Display for DiscoveryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidUrl => f.write_str("Enter a public HTTP or HTTPS video page URL."),
            Self::ProcessFailed => {
                f.write_str("Video information could not be retrieved from this page.")
            }
            Self::ProcessFailedWithDetail { code, stderr_tail } => {
                if stderr_tail.is_empty() {
                    write!(
                        f,
                        "Video information could not be retrieved (yt-dlp exit code {code})."
                    )
                } else {
                    write!(
                        f,
                        "Video information could not be retrieved (yt-dlp exit code {code}): {stderr_tail}"
                    )
                }
            }
            Self::TimedOut => f.write_str("Video information retrieval timed out."),
            Self::IdleTimedOut => {
                f.write_str("Video information retrieval stalled without progress and timed out.")
            }
            Self::Cancelled => f.write_str("Video information retrieval was cancelled."),
            Self::OutputTooLarge => {
                f.write_str("The video information response exceeded the safe size limit.")
            }
            Self::InvalidJson => f.write_str("The video information response was invalid."),
            Self::PlaylistNotSupported => {
                f.write_str("Playlist discovery is disabled; provide one video page.")
            }
            Self::NoFormats => f.write_str("No available media formats were returned for this page."),
            Self::TemporaryWorkspaceUnavailable => {
                f.write_str("A private temporary workspace could not be prepared for video information.")
            }
            Self::TemporaryCleanupFailed => {
                f.write_str("Video information could not be safely cleaned up after processing.")
            }
        }
    }
}

/// Metadata-only discovery using the existing contained process supervisor.
/// `working_directory` must be a private task workspace created by the caller.
#[cfg(windows)]
pub(crate) fn discover(
    executable: &Path,
    working_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
) -> Result<VideoDiscovery, DiscoveryError> {
    discover_with_limits(
        executable,
        working_directory,
        page_url,
        control,
        DISCOVERY_TIMEOUT,
        MAX_METADATA_BYTES,
        Vec::new(),
        None,
    )
}

pub(crate) fn is_muxed_mp4_or_webm(format: &DiscoveredFormat) -> bool {
    let container = format.container.as_deref().map(str::to_ascii_lowercase);
    matches!(container.as_deref(), Some("mp4" | "webm"))
        && format.video_codec.as_deref() != Some("none")
        && format.audio_codec.as_deref() != Some("none")
        && !format.requires_separate_audio
}

pub(crate) fn retain_muxed_formats(
    mut discovery: VideoDiscovery,
) -> Result<VideoDiscovery, VideoDownloadError> {
    discovery.formats.retain(is_muxed_mp4_or_webm);
    if discovery.formats.is_empty() {
        return Err(VideoDownloadError::NoMuxedMp4);
    }
    discovery.best_available = true;
    Ok(discovery)
}

/// Returns true when a yt-dlp / discovery error specifically indicates that no
/// matching format was returned (as opposed to login-gating, network, or
/// process failures). Used to trigger graceful format/cookie fallbacks.
pub(crate) fn is_format_unavailable_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("requested format is not available")
        || lower.contains("no video formats found")
        || lower.contains("no muxed mp4 or webm format is available")
        || lower.contains("no downloadable video format")
        || lower.contains("format is not available")
}

/// Runs a discovery closure with optional cookies. If discovery WITH cookies
/// fails specifically with a format-unavailable error (e.g. YouTube returning
/// restricted formats for an authenticated web client), retries ONCE without
/// cookies (anonymous) and marks `anonymous_fallback = true` on success.
/// Login-gated errors do NOT skip cookies.
pub(crate) fn discover_with_cookie_fallback_runner<F>(
    has_cookies: bool,
    mut run_attempt: F,
) -> Result<VideoDiscovery, String>
where
    F: FnMut(bool) -> Result<VideoDiscovery, String>,
{
    match run_attempt(has_cookies) {
        Ok(discovery) => Ok(discovery),
        Err(err) if has_cookies && is_format_unavailable_error(&err) => {
            let mut anonymous = run_attempt(false)?;
            anonymous.anonymous_fallback = true;
            Ok(anonymous)
        }
        Err(err) => Err(err),
    }
}

/// Retains muxed MP4/WebM formats AND valid split video/audio streams when
/// available (so a 360p muxed format never discards higher-resolution split
/// formats). Falls back to any valid video format if neither muxed MP4/WebM
/// nor split video+audio is present.
pub(crate) fn retain_downloadable_formats(
    mut discovery: VideoDiscovery,
) -> Result<VideoDiscovery, VideoDownloadError> {
    let has_muxed = discovery.formats.iter().any(is_muxed_mp4_or_webm);
    let has_split = select_split_format(&discovery, &FormatSelection::BestAvailable).is_ok();
    if has_muxed || has_split {
        discovery.formats.retain(|format| {
            is_muxed_mp4_or_webm(format)
                || (has_split && (is_video_only_format(format) || is_audio_only_format(format)))
        });
        discovery.best_available = true;
        return Ok(discovery);
    }
    let has_any_muxed_video = discovery
        .formats
        .iter()
        .any(|format| valid_format_id(&format.format_id) && format.has_video && format.has_audio);
    if has_any_muxed_video {
        discovery
            .formats
            .retain(|format| valid_format_id(&format.format_id) && format.has_video && format.has_audio);
        discovery.best_available = true;
        return Ok(discovery);
    }
    Err(VideoDownloadError::NoMuxedMp4)
}

/// A single browser session cookie exported strictly for one user-approved download.
/// Custom Debug redacts `value` so cookie secrets never appear in logs or errors.
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserCookie {
    pub domain: String,
    #[serde(default)]
    pub include_subdomains: bool,
    pub path: String,
    #[serde(default)]
    pub secure: bool,
    #[serde(default)]
    pub expiration_date: u64,
    pub name: String,
    pub value: String,
}

impl std::fmt::Debug for BrowserCookie {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BrowserCookie")
            .field("domain", &self.domain)
            .field("path", &self.path)
            .field("name", &self.name)
            .field("value", &"[REDACTED]")
            .finish()
    }
}

fn cookie_field_safe(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && !value.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\t' | 0))
}

fn cookie_domain_matches_host(cookie_domain: &str, target_host: &str) -> bool {
    let cd = cookie_domain.trim().trim_start_matches('.').to_ascii_lowercase();
    let th = target_host.trim().trim_end_matches('.').to_ascii_lowercase();
    if cd.is_empty() || th.is_empty() || !cd.contains('.') {
        return false;
    }
    th == cd || th.ends_with(&format!(".{cd}"))
}

/// Filters incoming browser cookies strictly to the target URL's host/domain and
/// rejects malformed or control-character-bearing entries.
pub(crate) fn filter_cookies_for_url(
    cookies: Vec<BrowserCookie>,
    target_url: &str,
) -> Vec<BrowserCookie> {
    let Ok(parsed) = reqwest::Url::parse(target_url) else {
        return Vec::new();
    };
    let Some(host) = parsed.host_str() else {
        return Vec::new();
    };
    cookies
        .into_iter()
        .filter(|c| {
            cookie_field_safe(&c.domain)
                && cookie_field_safe(&c.path)
                && cookie_field_safe(&c.name)
                && !c.value.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\t' | 0))
                && c.value.len() <= 8192
                && cookie_domain_matches_host(&c.domain, host)
        })
        .take(256)
        .collect()
}

/// RAII guard for a per-job Netscape cookies file written inside the job's private
/// staging/runtime directory. Always overwrites and deletes the file on cleanup and
/// verifies deletion (`!path.exists()`).
#[cfg(windows)]
pub(crate) struct ScopedCookiesFile {
    path: PathBuf,
    cleaned: bool,
}

#[cfg(windows)]
impl ScopedCookiesFile {
    pub(crate) fn create_in_dir(
        dir: &Path,
        cookies: &[BrowserCookie],
    ) -> Result<Self, std::io::Error> {
        use std::io::Write;
        let path = dir.join("fluxnet-cookies.txt");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        writeln!(file, "# Netscape HTTP Cookie File")?;
        for cookie in cookies {
            if !cookie_field_safe(&cookie.domain)
                || !cookie_field_safe(&cookie.path)
                || !cookie_field_safe(&cookie.name)
                || cookie
                    .value
                    .bytes()
                    .any(|b| matches!(b, b'\r' | b'\n' | b'\t' | 0))
            {
                continue;
            }
            let include_sub = if cookie.include_subdomains || cookie.domain.starts_with('.') {
                "TRUE"
            } else {
                "FALSE"
            };
            let secure = if cookie.secure { "TRUE" } else { "FALSE" };
            writeln!(
                file,
                "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                cookie.domain,
                include_sub,
                cookie.path,
                secure,
                cookie.expiration_date,
                cookie.name,
                cookie.value
            )?;
        }
        file.flush()?;
        Ok(Self {
            path,
            cleaned: false,
        })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// Overwrites, deletes, and verifies removal (`!path.exists()`) of the temp cookies file.
    pub(crate) fn cleanup(mut self) -> Result<(), std::io::Error> {
        self.cleaned = true;
        if self.path.exists() {
            if let Ok(meta) = std::fs::metadata(&self.path) {
                let len = meta.len().min(65_536) as usize;
                let _ = std::fs::write(&self.path, vec![0_u8; len]);
            }
            std::fs::remove_file(&self.path)?;
            if self.path.exists() {
                return Err(std::io::Error::other(
                    "Temporary cookies file still exists after deletion.",
                ));
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for ScopedCookiesFile {
    fn drop(&mut self) {
        if !self.cleaned && self.path.exists() {
            if let Ok(meta) = std::fs::metadata(&self.path) {
                let len = meta.len().min(65_536) as usize;
                let _ = std::fs::write(&self.path, vec![0_u8; len]);
            }
            let _ = std::fs::remove_file(&self.path);
            self.cleaned = true;
        }
    }
}

/// Maximum raw `yt-dlp --dump-single-json` payload kept in memory for `--load-info-json`
/// download reuse (skips redundant YouTube extraction on Start Download).
/// Sized at 16 MiB based on real multi-dub/4K YouTube videos (e.g. Bz5BR-ysC9s = 11.12 MiB).
/// Payloads above this bound (up to MAX_METADATA_BYTES) still succeed discovery and simply
/// skip caching so download falls back cleanly to the live-URL chain.
pub(crate) const MAX_CACHED_INFO_JSON_BYTES: usize = 16 * 1024 * 1024;

pub(crate) fn select_cacheable_info_json(raw_json: Vec<u8>, max_bytes: usize) -> Option<Vec<u8>> {
    if raw_json.is_empty() || raw_json.len() > max_bytes {
        None
    } else {
        Some(raw_json)
    }
}

/// RAII guard for a per-job cached info-json file written inside the job's private
/// runtime temp directory so `yt-dlp --load-info-json` skips re-extraction.
/// Always deleted immediately after `yt-dlp` exits and on Drop.
#[cfg(windows)]
pub(crate) struct ScopedInfoJsonFile {
    path: PathBuf,
    cleaned: bool,
}

#[cfg(windows)]
impl ScopedInfoJsonFile {
    pub(crate) fn create_in_dir(dir: &Path, json_bytes: &[u8]) -> Result<Self, std::io::Error> {
        use std::io::Write;
        if json_bytes.is_empty() || json_bytes.len() > MAX_CACHED_INFO_JSON_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Cached info JSON is empty or exceeds size limit.",
            ));
        }
        let path = dir.join("fluxnet-info.json");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        file.write_all(json_bytes)?;
        file.flush()?;
        Ok(Self {
            path,
            cleaned: false,
        })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn cleanup(mut self) -> Result<(), std::io::Error> {
        self.cleaned = true;
        if self.path.exists() {
            std::fs::remove_file(&self.path)?;
            if self.path.exists() {
                return Err(std::io::Error::other(
                    "Temporary info-json file still exists after deletion.",
                ));
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for ScopedInfoJsonFile {
    fn drop(&mut self) {
        if !self.cleaned && self.path.exists() {
            let _ = std::fs::remove_file(&self.path);
            self.cleaned = true;
        }
    }
}

/// Runs metadata-only discovery inside an exclusively created per-call task
/// workspace and returns downloadable formats (muxed preferred, split fallback).
#[cfg(windows)]
pub(crate) fn discover_in_workspace(
    executable: &Path,
    base_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
) -> Result<VideoDiscovery, String> {
    discover_in_workspace_with_cookies(executable, base_directory, page_url, control, None)
}

#[cfg(windows)]
pub(crate) fn discover_in_workspace_with_cookies(
    executable: &Path,
    base_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
) -> Result<VideoDiscovery, String> {
    discover_in_workspace_with_cookies_and_raw_json(
        executable,
        base_directory,
        page_url,
        control,
        cookies,
    )
    .map(|(discovery, _)| discovery)
}

#[cfg(windows)]
pub(crate) fn discover_in_workspace_with_cookies_and_raw_json(
    executable: &Path,
    base_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
) -> Result<(VideoDiscovery, Option<Vec<u8>>), String> {
    let has_cookies = cookies.is_some_and(|list| !list.is_empty());
    let winning_raw_json: std::cell::RefCell<Option<Vec<u8>>> = std::cell::RefCell::new(None);
    let discovery = discover_with_cookie_fallback_runner(has_cookies, |use_cookies| {
        let attempt_cookies = if use_cookies { cookies } else { None };
        let run_once = |ignore_no_formats_error: bool| -> Result<(VideoDiscovery, Vec<u8>), DiscoveryError> {
            let mut task_workspace = RuntimeTempDir::create(base_directory)
                .map_err(|_| DiscoveryError::TemporaryWorkspaceUnavailable)?;
            let discovery = discover_with_limits_and_cookies_opts_raw(
                executable,
                task_workspace.path(),
                page_url,
                control,
                DISCOVERY_TIMEOUT,
                MAX_METADATA_BYTES,
                Vec::new(),
                None,
                attempt_cookies,
                ignore_no_formats_error,
            );
            if matches!(discovery, Err(DiscoveryError::TemporaryCleanupFailed)) {
                task_workspace.preserve_with_evidence("discovery_task_cleanup_failed");
                return Err(DiscoveryError::TemporaryCleanupFailed);
            }
            task_workspace
                .cleanup()
                .map_err(|_| DiscoveryError::TemporaryCleanupFailed)?;
            discovery
        };
        let (discovery, raw_json) = match run_once(false) {
            Ok(d) => d,
            Err(DiscoveryError::ProcessFailedWithDetail { ref stderr_tail, .. })
                if is_format_unavailable_error(stderr_tail) && !control.is_cancelled() =>
            {
                run_once(true).map_err(|error| error.to_string())?
            }
            Err(error) => return Err(error.to_string()),
        };
        let filtered = retain_downloadable_formats(discovery).map_err(|error| error.to_string())?;
        *winning_raw_json.borrow_mut() =
            select_cacheable_info_json(raw_json, MAX_CACHED_INFO_JSON_BYTES);
        Ok(filtered)
    })?;
    Ok((discovery, winning_raw_json.into_inner()))
}

/// Runs metadata-only discovery inside an exclusively created per-call task
/// workspace and returns only available muxed MP4/WebM formats.
#[cfg(windows)]
pub(crate) fn discover_muxed_in_workspace(
    executable: &Path,
    base_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
) -> Result<VideoDiscovery, String> {
    discover_muxed_in_workspace_with_test_hooks(
        executable,
        base_directory,
        page_url,
        control,
        DISCOVERY_TIMEOUT,
        MAX_METADATA_BYTES,
        Vec::new(),
        None,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn discover_muxed_in_workspace_with_test_hooks(
    executable: &Path,
    base_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
    timeout: Duration,
    output_limit: usize,
    test_prefix: Vec<std::ffi::OsString>,
    test_mode: Option<&str>,
) -> Result<VideoDiscovery, String> {
    let mut task_workspace = RuntimeTempDir::create(base_directory)
        .map_err(|_| DiscoveryError::TemporaryWorkspaceUnavailable.to_string())?;
    let discovery = discover_with_limits(
        executable,
        task_workspace.path(),
        page_url,
        control,
        timeout,
        output_limit,
        test_prefix,
        test_mode,
    );
    if matches!(discovery, Err(DiscoveryError::TemporaryCleanupFailed)) {
        task_workspace.preserve_with_evidence("discovery_task_cleanup_failed");
        return Err(DiscoveryError::TemporaryCleanupFailed.to_string());
    }
    task_workspace
        .cleanup()
        .map_err(|_| DiscoveryError::TemporaryCleanupFailed.to_string())?;
    let discovery = discovery.map_err(|error| error.to_string())?;
    retain_muxed_formats(discovery).map_err(|error| error.to_string())
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn discover_with_limits(
    executable: &Path,
    working_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
    timeout: Duration,
    output_limit: usize,
    test_prefix: Vec<std::ffi::OsString>,
    test_mode: Option<&str>,
) -> Result<VideoDiscovery, DiscoveryError> {
    discover_with_limits_and_cookies(
        executable,
        working_directory,
        page_url,
        control,
        timeout,
        output_limit,
        test_prefix,
        test_mode,
        None,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn discover_with_limits_and_cookies(
    executable: &Path,
    working_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
    timeout: Duration,
    output_limit: usize,
    test_prefix: Vec<std::ffi::OsString>,
    test_mode: Option<&str>,
    cookies: Option<&[BrowserCookie]>,
) -> Result<VideoDiscovery, DiscoveryError> {
    discover_with_limits_and_cookies_opts(
        executable,
        working_directory,
        page_url,
        control,
        timeout,
        output_limit,
        test_prefix,
        test_mode,
        cookies,
        false,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn discover_with_limits_and_cookies_opts(
    executable: &Path,
    working_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
    timeout: Duration,
    output_limit: usize,
    test_prefix: Vec<std::ffi::OsString>,
    test_mode: Option<&str>,
    cookies: Option<&[BrowserCookie]>,
    ignore_no_formats_error: bool,
) -> Result<VideoDiscovery, DiscoveryError> {
    discover_with_limits_and_cookies_opts_raw(
        executable,
        working_directory,
        page_url,
        control,
        timeout,
        output_limit,
        test_prefix,
        test_mode,
        cookies,
        ignore_no_formats_error,
    )
    .map(|(discovery, _)| discovery)
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn discover_with_limits_and_cookies_opts_raw(
    executable: &Path,
    working_directory: &Path,
    page_url: &str,
    control: &DownloadTaskControl,
    timeout: Duration,
    output_limit: usize,
    test_prefix: Vec<std::ffi::OsString>,
    test_mode: Option<&str>,
    cookies: Option<&[BrowserCookie]>,
    ignore_no_formats_error: bool,
) -> Result<(VideoDiscovery, Vec<u8>), DiscoveryError> {
    use crate::process::{ProcessOutcome, ProcessSpec, run_supervised};
    use std::ffi::OsString;

    let normalized_url = validate_public_page_url(page_url)?;
    if output_limit == 0 || output_limit > MAX_METADATA_BYTES {
        return Err(DiscoveryError::OutputTooLarge);
    }
    let mut runtime_temp = RuntimeTempDir::create(working_directory)
        .map_err(|_| DiscoveryError::TemporaryWorkspaceUnavailable)?;
    let cookies_guard = match cookies.filter(|list| !list.is_empty()) {
        Some(list) => Some(
            ScopedCookiesFile::create_in_dir(runtime_temp.path(), list)
                .map_err(|_| DiscoveryError::TemporaryWorkspaceUnavailable)?,
        ),
        None => None,
    };
    let mut args = test_prefix;
    if test_mode.is_none() {
        args.extend(yt_dlp_metadata_args_with_cookies_opts(
            &normalized_url,
            cookies_guard.as_ref().map(ScopedCookiesFile::path),
            ignore_no_formats_error,
        ));
    }
    #[cfg(not(test))]
    let _ = test_mode;
    let mut environment = Vec::new();
    for name in ["SystemRoot", "WINDIR"] {
        if let Some(value) = std::env::var_os(name) {
            environment.push((OsString::from(name), value));
        }
    }
    environment.extend([
        (
            OsString::from("TEMP"),
            runtime_temp.path().as_os_str().to_owned(),
        ),
        (
            OsString::from("TMP"),
            runtime_temp.path().as_os_str().to_owned(),
        ),
        (OsString::from("PYTHONNOUSERSITE"), OsString::from("1")),
        (
            OsString::from("PYTHONDONTWRITEBYTECODE"),
            OsString::from("1"),
        ),
    ]);
    #[cfg(test)]
    if let Some(mode) = test_mode {
        environment.push((
            OsString::from("FLUXNET_JOB_OBJECT_TEST_CHILD"),
            OsString::from("1"),
        ));
        environment.push((
            OsString::from("FLUXNET_JOB_OBJECT_TEST_MODE"),
            OsString::from(mode),
        ));
    }
    let spec = ProcessSpec {
        executable: executable.to_path_buf(),
        args,
        working_directory: working_directory.to_path_buf(),
        environment,
        timeout,
        idle_timeout: Some(IDLE_TIMEOUT),
        stdout_limit: output_limit,
        stderr_limit: 16 * 1024,
    };
    let outcome = match run_supervised(&spec, control) {
        Ok(outcome) => {
            if let Some(guard) = cookies_guard {
                guard
                    .cleanup()
                    .map_err(|_| DiscoveryError::TemporaryCleanupFailed)?;
            }
            outcome
        }
        Err(_) => {
            if let Some(guard) = cookies_guard {
                let _ = guard.cleanup();
            }
            runtime_temp.preserve_with_evidence("process_tree_shutdown_unconfirmed");
            return Err(DiscoveryError::TemporaryCleanupFailed);
        }
    };
    runtime_temp
        .cleanup()
        .map_err(|_| DiscoveryError::TemporaryCleanupFailed)?;
    let stdout = match outcome {
        ProcessOutcome::Exited {
            code: 0, stdout, ..
        } => stdout,
        ProcessOutcome::Exited { code, stderr, .. } => {
            let raw_stderr = String::from_utf8_lossy(&stderr.bytes);
            let last_lines: Vec<&str> = raw_stderr
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .collect();
            let tail_joined = last_lines
                .iter()
                .rev()
                .take(4)
                .rev()
                .copied()
                .collect::<Vec<_>>()
                .join(" | ");
            let stderr_tail = redact_metadata_text(&tail_joined, 400);
            #[cfg(debug_assertions)]
            eprintln!(
                "[FluxNet][yt-dlp-discover-failed] exit_code={code} stderr_truncated={} stderr={stderr_tail}",
                stderr.truncated,
            );
            return Err(DiscoveryError::ProcessFailedWithDetail { code, stderr_tail });
        }
        ProcessOutcome::Cancelled { .. } | ProcessOutcome::Paused { .. } => {
            return Err(DiscoveryError::Cancelled);
        }
        ProcessOutcome::TimedOut { .. } => return Err(DiscoveryError::TimedOut),
        ProcessOutcome::IdleTimedOut { .. } => return Err(DiscoveryError::IdleTimedOut),
        ProcessOutcome::OutputLimitExceeded { .. } => return Err(DiscoveryError::OutputTooLarge),
    };
    if stdout.truncated || stdout.bytes.len() > output_limit {
        return Err(DiscoveryError::OutputTooLarge);
    }
    #[cfg(test)]
    if test_mode.is_some() {
        let start = stdout
            .bytes
            .windows(b"FXJSONSTART".len())
            .position(|window| window == b"FXJSONSTART")
            .ok_or(DiscoveryError::InvalidJson)?
            + b"FXJSONSTART".len();
        let tail = &stdout.bytes[start..];
        let end = tail
            .windows(b"FXJSONEND".len())
            .position(|window| window == b"FXJSONEND")
            .ok_or(DiscoveryError::InvalidJson)?;
        let slice = &tail[..end];
        let parsed = parse_discovery_json(slice)?;
        return Ok((parsed, slice.to_vec()));
    }
    let parsed = parse_discovery_json(&stdout.bytes)?;
    Ok((parsed, stdout.bytes))
}

fn yt_dlp_metadata_args(url: &str) -> Vec<std::ffi::OsString> {
    yt_dlp_metadata_args_with_cookies(url, None)
}

fn yt_dlp_metadata_args_with_cookies(
    url: &str,
    cookies_file: Option<&Path>,
) -> Vec<std::ffi::OsString> {
    yt_dlp_metadata_args_with_cookies_opts(url, cookies_file, false)
}

fn yt_dlp_metadata_args_with_cookies_opts(
    url: &str,
    cookies_file: Option<&Path>,
    ignore_no_formats_error: bool,
) -> Vec<std::ffi::OsString> {
    use std::ffi::OsString;
    let mut args = vec![
        OsString::from("--ignore-config"),
        OsString::from("--no-update"),
        OsString::from("--no-cache-dir"),
    ];
    if let Some(path) = cookies_file {
        args.push(OsString::from("--cookies"));
        args.push(path.as_os_str().to_owned());
    } else {
        args.push(OsString::from("--no-cookies"));
    }
    args.extend([
        OsString::from("--no-cookies-from-browser"),
        OsString::from("--no-playlist"),
        OsString::from("--socket-timeout"),
        OsString::from(SOCKET_TIMEOUT_SECS),
        OsString::from("--retries"),
        OsString::from("0"),
        OsString::from("--fragment-retries"),
        OsString::from("0"),
        OsString::from("--skip-download"),
        OsString::from("--dump-single-json"),
    ]);
    if ignore_no_formats_error {
        args.push(OsString::from("--ignore-no-formats-error"));
    }
    args.extend([
        OsString::from("--no-write-info-json"),
        OsString::from("--no-write-thumbnail"),
        OsString::from("--no-write-subs"),
        OsString::from("--no-write-auto-subs"),
        OsString::from("--no-write-description"),
        OsString::from("--no-write-playlist-metafiles"),
        OsString::from("--no-progress"),
        OsString::from("--no-warnings"),
        OsString::from("--"),
        OsString::from(url),
    ]);
    args
}

#[cfg(windows)]
pub(crate) fn download_video(
    executable: &Path,
    page_url: &str,
    destination: &Path,
    catalog: &VideoDiscovery,
    selection: &FormatSelection,
    control: &DownloadTaskControl,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_video_with_limits(
        executable,
        page_url,
        destination,
        catalog,
        selection,
        control,
        MAX_VIDEO_DOWNLOAD_BYTES,
        VIDEO_DOWNLOAD_TIMEOUT,
        on_progress,
    )
}

#[cfg(windows)]
pub(crate) fn download_selected_video(
    executable: &Path,
    page_url: &str,
    destination: &Path,
    selected_format: &SelectedFormat,
    control: &DownloadTaskControl,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_selected_video_with_test_hooks(
        executable,
        page_url,
        destination,
        selected_format,
        control,
        MAX_VIDEO_DOWNLOAD_BYTES,
        VIDEO_DOWNLOAD_TIMEOUT,
        Vec::new(),
        None,
        on_progress,
    )
}

#[cfg(windows)]
fn download_video_with_limits(
    executable: &Path,
    page_url: &str,
    destination: &Path,
    catalog: &VideoDiscovery,
    selection: &FormatSelection,
    control: &DownloadTaskControl,
    maximum_bytes: u64,
    timeout: Duration,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_video_with_test_hooks(
        executable,
        page_url,
        destination,
        catalog,
        selection,
        control,
        maximum_bytes,
        timeout,
        Vec::new(),
        None,
        on_progress,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn download_video_with_test_hooks(
    executable: &Path,
    page_url: &str,
    destination: &Path,
    catalog: &VideoDiscovery,
    selection: &FormatSelection,
    control: &DownloadTaskControl,
    maximum_bytes: u64,
    timeout: Duration,
    test_prefix: Vec<std::ffi::OsString>,
    test_mode: Option<&str>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    let selected_format = select_muxed_format(catalog, selection)?;
    download_selected_video_with_test_hooks(
        executable,
        page_url,
        destination,
        &selected_format,
        control,
        maximum_bytes,
        timeout,
        test_prefix,
        test_mode,
        on_progress,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_selected_video_with_cookies(
    executable: &Path,
    page_url: &str,
    destination: &Path,
    selected_format: &SelectedFormat,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_selected_video_with_cookies_and_info(
        executable,
        page_url,
        destination,
        selected_format,
        control,
        cookies,
        None,
        on_progress,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_selected_video_with_cookies_and_info(
    executable: &Path,
    page_url: &str,
    destination: &Path,
    selected_format: &SelectedFormat,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    cached_info_json: Option<&[u8]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    let has_cookies = cookies.is_some_and(|list| !list.is_empty());
    // Fast path: reuse cached discovery info JSON via --load-info-json to skip re-extraction.
    if let Some(info_json) = cached_info_json.filter(|bytes| !bytes.is_empty()) {
        match download_selected_video_with_test_hooks_and_cookies(
            executable,
            page_url,
            destination,
            selected_format,
            control,
            MAX_VIDEO_DOWNLOAD_BYTES,
            VIDEO_DOWNLOAD_TIMEOUT,
            Vec::new(),
            None,
            cookies,
            Some(info_json),
            std::sync::Arc::clone(&on_progress),
        ) {
            Ok(val) => return Ok(val),
            Err(err)
                if !control.is_cancelled()
                    && !control.is_pause_requested()
                    && (is_retryable_download_error(&err)
                        || matches!(err, VideoDownloadError::InvalidMedia)) =>
            {
                #[cfg(debug_assertions)]
                eprintln!("[FluxNet][start-timing] cached_info_json_fallback_to_live_url reason={err}");
            }
            Err(err) => return Err(err),
        }
    }
    let fallback_selector = format!("best[ext={}]", selected_format.extension);
    let fallbacks = [fallback_selector.as_str()];
    run_download_with_fallback_chain(
        has_cookies,
        &selected_format.selector,
        &fallbacks,
        |selector, use_cookies| {
            let attempt_format = SelectedFormat {
                selector: selector.to_owned(),
                extension: selected_format.extension,
            };
            let attempt_cookies = if use_cookies { cookies } else { None };
            download_selected_video_with_test_hooks_and_cookies(
                executable,
                page_url,
                destination,
                &attempt_format,
                control,
                MAX_VIDEO_DOWNLOAD_BYTES,
                VIDEO_DOWNLOAD_TIMEOUT,
                Vec::new(),
                None,
                attempt_cookies,
                None,
                std::sync::Arc::clone(&on_progress),
            )
        },
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_selected_video_with_test_hooks(
    executable: &Path,
    page_url: &str,
    destination: &Path,
    selected_format: &SelectedFormat,
    control: &DownloadTaskControl,
    maximum_bytes: u64,
    timeout: Duration,
    test_prefix: Vec<std::ffi::OsString>,
    test_mode: Option<&str>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_selected_video_with_test_hooks_and_cookies(
        executable,
        page_url,
        destination,
        selected_format,
        control,
        maximum_bytes,
        timeout,
        test_prefix,
        test_mode,
        None,
        None,
        on_progress,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn download_selected_video_with_test_hooks_and_cookies(
    executable: &Path,
    page_url: &str,
    destination: &Path,
    selected_format: &SelectedFormat,
    control: &DownloadTaskControl,
    maximum_bytes: u64,
    timeout: Duration,
    test_prefix: Vec<std::ffi::OsString>,
    test_mode: Option<&str>,
    cookies: Option<&[BrowserCookie]>,
    cached_info_json: Option<&[u8]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    use crate::process::{
        MonitoredOutput, OutputHandler, ProcessOutcome, ProcessSpec, ProcessStream,
        run_supervised_with_output,
    };
    use std::ffi::OsString;

    let normalized_url =
        validate_public_page_url(page_url).map_err(|_| VideoDownloadError::InvalidUrl)?;
    if maximum_bytes == 0 || maximum_bytes > MAX_VIDEO_DOWNLOAD_BYTES || timeout.is_zero() {
        return Err(VideoDownloadError::OutputTooLarge);
    }
    validate_selected_format(selected_format)?;
    let destination_text = destination
        .to_str()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let (validated_destination, filename) =
        crate::download_manager::validate_resumable_download_destination(destination_text)
            .map_err(|_| VideoDownloadError::InvalidDestination)?;
    if validated_destination
        .extension()
        .and_then(|value| value.to_str())
        .is_none_or(|ext| !ext.eq_ignore_ascii_case(selected_format.extension))
    {
        return Err(VideoDownloadError::InvalidDestination);
    }
    let parent = validated_destination
        .parent()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let parent =
        std::fs::canonicalize(parent).map_err(|_| VideoDownloadError::InvalidDestination)?;
    let final_destination = parent.join(filename);
    if final_destination.exists() {
        return Err(VideoDownloadError::DestinationExists);
    }
    let partial_destination = crate::download_manager::partial_path(&final_destination);

    let mut stage =
        RuntimeTempDir::create(&parent).map_err(|_| VideoDownloadError::TemporaryCleanupFailed)?;
    let staged_part_path = stage
        .path()
        .join(format!("fluxnet-media.{}.part", selected_format.extension));
    let mut restored_partial_bytes = 0u64;
    if let Err(error) = restore_partial_into_stage(
        &partial_destination,
        &staged_part_path,
        maximum_bytes,
        &mut restored_partial_bytes,
    ) {
        return cleanup_stage_with_error(stage, error);
    }

    let mut runtime = match RuntimeTempDir::create(stage.path()) {
        Ok(runtime) => runtime,
        Err(_) => {
            if restored_partial_bytes > 0 {
                let _ = std::fs::rename(&staged_part_path, &partial_destination);
            }
            stage.preserve_with_evidence("runtime_workspace_create_failed");
            return Err(VideoDownloadError::TemporaryCleanupFailed);
        }
    };
    let cookies_guard = match cookies.filter(|list| !list.is_empty()) {
        Some(list) => match ScopedCookiesFile::create_in_dir(runtime.path(), list) {
            Ok(guard) => Some(guard),
            Err(_) => {
                let _ = runtime.cleanup();
                return cleanup_stage_with_error(stage, VideoDownloadError::TemporaryCleanupFailed);
            }
        },
        None => None,
    };
    let info_json_guard = match cached_info_json.filter(|bytes| !bytes.is_empty()) {
        Some(bytes) => ScopedInfoJsonFile::create_in_dir(runtime.path(), bytes).ok(),
        None => None,
    };
    let mut args = test_prefix;
    #[cfg(test)]
    let url_fixture_mode = if test_mode.is_none() && args.is_empty() {
        normalized_url
            .starts_with("https://example.test/fixture-")
            .then_some(normalized_url.as_str())
    } else {
        None
    };
    #[cfg(not(test))]
    let url_fixture_mode: Option<&str> = None;
    if let Some(_fixture_url) = url_fixture_mode {
        args.extend([
            OsString::from("--exact"),
            OsString::from("process::tests::job_object_test_child_fixture"),
            OsString::from("--nocapture"),
        ]);
    } else if test_mode.is_none() {
        args.extend(yt_dlp_download_args_with_cookies_and_info(
            &normalized_url,
            &selected_format.selector,
            maximum_bytes,
            cookies_guard.as_ref().map(ScopedCookiesFile::path),
            info_json_guard.as_ref().map(ScopedInfoJsonFile::path),
        ));
    }
    #[cfg(not(test))]
    let _ = test_mode;
    let mut environment = Vec::new();
    for name in ["SystemRoot", "WINDIR"] {
        if let Some(value) = std::env::var_os(name) {
            environment.push((OsString::from(name), value));
        }
    }
    environment.extend([
        (
            OsString::from("TEMP"),
            runtime.path().as_os_str().to_owned(),
        ),
        (OsString::from("TMP"), runtime.path().as_os_str().to_owned()),
        (OsString::from("PYTHONNOUSERSITE"), OsString::from("1")),
        (
            OsString::from("PYTHONDONTWRITEBYTECODE"),
            OsString::from("1"),
        ),
    ]);
    #[cfg(test)]
    if let Some(mode) = test_mode {
        environment.push((
            OsString::from("FLUXNET_JOB_OBJECT_TEST_CHILD"),
            OsString::from("1"),
        ));
        environment.push((
            OsString::from("FLUXNET_JOB_OBJECT_TEST_MODE"),
            OsString::from(mode),
        ));
    } else if let Some(fixture_url) = url_fixture_mode {
        environment.push((
            OsString::from("FLUXNET_JOB_OBJECT_TEST_CHILD"),
            OsString::from("1"),
        ));
        environment.push((
            OsString::from("FLUXNET_JOB_OBJECT_TEST_FIXTURE_URL"),
            OsString::from(fixture_url),
        ));
    }
    #[cfg(test)]
    let effective_idle_timeout = if url_fixture_mode == Some("https://example.test/fixture-stall-idle") {
        Some(Duration::from_millis(200))
    } else {
        Some(IDLE_TIMEOUT)
    };
    #[cfg(not(test))]
    let effective_idle_timeout = Some(IDLE_TIMEOUT);
    let spec = ProcessSpec {
        executable: executable.to_path_buf(),
        args,
        working_directory: stage.path().to_path_buf(),
        environment,
        timeout,
        idle_timeout: effective_idle_timeout,
        stdout_limit: 64 * 1024,
        stderr_limit: 64 * 1024,
    };
    let progress_buffers =
        std::sync::Arc::new(std::sync::Mutex::new(ProgressLineBuffers::default()));
    let callback_buffers = std::sync::Arc::clone(&progress_buffers);
    let progress_callback = std::sync::Arc::clone(&on_progress);
    let handler: OutputHandler = std::sync::Arc::new(move |stream: ProcessStream, bytes: &[u8]| {
        let lines = match callback_buffers.lock() {
            Ok(mut buffers) => buffers.feed(stream, bytes),
            Err(_) => Vec::new(),
        };
        for line in lines {
            if let Some(progress) = parse_download_progress_line(&line) {
                progress_callback(progress);
            }
        }
    });
    let monitored = MonitoredOutput {
        directory: stage.path().to_path_buf(),
        filename_prefix: "fluxnet-media.".into(),
        maximum_bytes,
    };
    let process_outcome = match run_supervised_with_output(&spec, control, handler, Some(monitored))
    {
        Ok(outcome) => {
            if let Some(guard) = info_json_guard {
                let _ = guard.cleanup();
            }
            if let Some(guard) = cookies_guard {
                if guard.cleanup().is_err() {
                    let _ = runtime.cleanup();
                    return cleanup_stage_with_error(
                        stage,
                        VideoDownloadError::TemporaryCleanupFailed,
                    );
                }
            }
            outcome
        }
        Err(_) => {
            if let Some(guard) = info_json_guard {
                let _ = guard.cleanup();
            }
            if let Some(guard) = cookies_guard {
                let _ = guard.cleanup();
            }
            runtime.preserve_with_evidence("process_tree_shutdown_unconfirmed");
            stage.preserve_with_evidence("process_tree_shutdown_unconfirmed");
            return Err(VideoDownloadError::TemporaryCleanupFailed);
        }
    };
    if runtime.cleanup().is_err() {
        stage.preserve_with_evidence("runtime_cleanup_failed");
        return Err(VideoDownloadError::TemporaryCleanupFailed);
    }

    if matches!(process_outcome, ProcessOutcome::Paused { .. }) && !control.is_cancelled() {
        let paused_bytes = match persist_paused_partial_file(
            stage.path(),
            &partial_destination,
            maximum_bytes,
            selected_format.extension,
        ) {
            Ok(bytes) => bytes,
            Err(error) => return cleanup_stage_with_error(stage, error),
        };
        if stage.cleanup().is_err() {
            return Err(VideoDownloadError::TemporaryCleanupFailed);
        }
        return Err(VideoDownloadError::Paused {
            downloaded_bytes: paused_bytes,
        });
    }

    if matches!(process_outcome, ProcessOutcome::IdleTimedOut { .. }) && !control.is_cancelled() {
        let _ = persist_paused_partial_file(
            stage.path(),
            &partial_destination,
            maximum_bytes,
            selected_format.extension,
        );
        return cleanup_stage_with_error(stage, VideoDownloadError::IdleTimedOut);
    }

    let prepared = prepare_download_file(
        process_outcome,
        stage.path(),
        maximum_bytes,
        selected_format.extension,
    );
    let (staged_file, bytes) = match prepared {
        Ok(result) => result,
        Err(error) => {
            if control.is_cancelled() || matches!(error, VideoDownloadError::Cancelled) {
                let _ = std::fs::remove_file(&partial_destination);
            }
            return cleanup_stage_with_error(stage, error);
        }
    };
    let transfer_path = match create_transfer_link(&staged_file, &parent) {
        Ok(path) => path,
        Err(error) => return cleanup_stage_with_error(stage, error),
    };
    if staged_file.exists() && std::fs::remove_file(&staged_file).is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return cleanup_stage_with_error(stage, VideoDownloadError::Filesystem);
    }
    if stage.cleanup().is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::TemporaryCleanupFailed);
    }
    if control.is_cancelled() {
        let _ = std::fs::remove_file(&transfer_path);
        let _ = std::fs::remove_file(&partial_destination);
        return Err(VideoDownloadError::Cancelled);
    }
    if control.is_pause_requested() {
        if let Err(error) = move_file_replacing(&transfer_path, &partial_destination) {
            let _ = std::fs::remove_file(&transfer_path);
            return Err(error);
        }
        return Err(VideoDownloadError::Paused {
            downloaded_bytes: bytes,
        });
    }
    if final_destination.exists() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::DestinationExists);
    }
    let committed = if std::fs::hard_link(&transfer_path, &final_destination).is_ok() {
        if std::fs::remove_file(&transfer_path).is_err() {
            return Err(VideoDownloadError::TemporaryCleanupFailed);
        }
        Ok(())
    } else if !final_destination.exists()
        && std::fs::rename(&transfer_path, &final_destination).is_ok()
    {
        Ok(())
    } else {
        let _ = std::fs::remove_file(&transfer_path);
        Err(if final_destination.exists() {
            VideoDownloadError::DestinationExists
        } else {
            VideoDownloadError::Filesystem
        })
    };
    committed?;
    on_progress(VideoDownloadProgress {
        downloaded_bytes: bytes,
        total_bytes: Some(bytes),
        speed_bytes_per_second: None,
        eta_seconds: Some(0.0),
        percent: Some(100.0),
    });
    Ok(VideoDownloadResult {
        destination: final_destination,
        bytes,
    })
}

#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SelectedFormat {
    pub(crate) selector: String,
    pub(crate) extension: &'static str,
}

#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SplitFormatSelection {
    pub(crate) video_format_id: String,
    pub(crate) audio_format_id: String,
    pub(crate) container: &'static str,
}

#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DownloadPlan {
    Muxed(SelectedFormat),
    Split(SplitFormatSelection),
    ScaledMuxed {
        selected: SelectedFormat,
        target_height: u32,
    },
    ScaledSplit {
        split: SplitFormatSelection,
        target_height: u32,
    },
    AudioMp3 {
        format_id: String,
    },
    AudioConvert {
        format_id: String,
        output_format: crate::media::ffmpeg::AudioOutputFormat,
    },
    AudioOriginal {
        format_id: String,
        extension: &'static str,
    },
}

#[cfg(windows)]
impl DownloadPlan {
    pub(crate) fn extension(&self) -> &'static str {
        match self {
            Self::Muxed(m) => m.extension,
            Self::Split(s) => s.container,
            Self::ScaledMuxed { .. } | Self::ScaledSplit { .. } => "mp4",
            Self::AudioMp3 { .. } => "mp3",
            Self::AudioConvert { output_format, .. } => output_format.extension(),
            Self::AudioOriginal { extension, .. } => extension,
        }
    }

    pub(crate) fn primary_format_id(&self) -> &str {
        match self {
            Self::Muxed(m) => &m.selector,
            Self::Split(s) => &s.video_format_id,
            Self::ScaledMuxed { selected, .. } => &selected.selector,
            Self::ScaledSplit { split, .. } => &split.video_format_id,
            Self::AudioMp3 { format_id }
            | Self::AudioConvert { format_id, .. }
            | Self::AudioOriginal { format_id, .. } => format_id,
        }
    }

    pub(crate) fn audio_format_id(&self) -> Option<&str> {
        match self {
            Self::Muxed(_)
            | Self::ScaledMuxed { .. }
            | Self::AudioMp3 { .. }
            | Self::AudioConvert { .. }
            | Self::AudioOriginal { .. } => None,
            Self::Split(s) => Some(&s.audio_format_id),
            Self::ScaledSplit { split, .. } => Some(&split.audio_format_id),
        }
    }
}

#[cfg(windows)]
pub(crate) fn download_plan_from_info(
    format_id: &str,
    audio_format_id: Option<&str>,
    container: &str,
) -> Result<DownloadPlan, VideoDownloadError> {
    let valid_audio_id = |id: &str| {
        id == "bestaudio/best" || id.starts_with("best[") || valid_format_id(id)
    };
    if container.eq_ignore_ascii_case("mp3") {
        if !valid_audio_id(format_id) {
            return Err(VideoDownloadError::InvalidSelection);
        }
        return Ok(DownloadPlan::AudioMp3 {
            format_id: format_id.to_owned(),
        });
    }
    if container.eq_ignore_ascii_case("flac") {
        if !valid_audio_id(format_id) {
            return Err(VideoDownloadError::InvalidSelection);
        }
        return Ok(DownloadPlan::AudioConvert {
            format_id: format_id.to_owned(),
            output_format: crate::media::ffmpeg::AudioOutputFormat::Flac,
        });
    }
    if container.eq_ignore_ascii_case("wav") {
        if !valid_audio_id(format_id) {
            return Err(VideoDownloadError::InvalidSelection);
        }
        return Ok(DownloadPlan::AudioConvert {
            format_id: format_id.to_owned(),
            output_format: crate::media::ffmpeg::AudioOutputFormat::Wav,
        });
    }
    if container.eq_ignore_ascii_case("m4a") || container.eq_ignore_ascii_case("opus") {
        if !valid_audio_id(format_id) {
            return Err(VideoDownloadError::InvalidSelection);
        }
        let ext = if container.eq_ignore_ascii_case("opus") { "opus" } else { "m4a" };
        return Ok(DownloadPlan::AudioOriginal {
            format_id: format_id.to_owned(),
            extension: ext,
        });
    }
    if let Some(audio_id) = audio_format_id {
        if !valid_format_id(format_id) || !valid_format_id(audio_id) {
            return Err(VideoDownloadError::InvalidSelection);
        }
        let ext = if container.eq_ignore_ascii_case("mp4") {
            "mp4"
        } else if container.eq_ignore_ascii_case("webm") {
            "webm"
        } else {
            return Err(VideoDownloadError::NoMuxedMp4);
        };
        Ok(DownloadPlan::Split(SplitFormatSelection {
            video_format_id: format_id.to_owned(),
            audio_format_id: audio_id.to_owned(),
            container: ext,
        }))
    } else {
        Ok(DownloadPlan::Muxed(selected_format_from_info(
            format_id, container,
        )?))
    }
}

#[cfg(windows)]
fn is_video_only_format(format: &DiscoveredFormat) -> bool {
    valid_format_id(&format.format_id)
        && format.has_video
        && !format.has_audio
        && format.video_codec.as_deref() != Some("none")
        && format.audio_codec.as_deref() == Some("none")
}

#[cfg(windows)]
fn is_audio_only_format(format: &DiscoveredFormat) -> bool {
    valid_format_id(&format.format_id)
        && format.has_audio
        && !format.has_video
        && format.audio_codec.as_deref() != Some("none")
        && format.video_codec.as_deref() == Some("none")
}

#[cfg(windows)]
fn is_mp4_friendly_audio(format: &DiscoveredFormat) -> bool {
    let ext = format.container.as_deref().map(str::to_ascii_lowercase);
    matches!(ext.as_deref(), Some("m4a" | "mp4"))
}

#[cfg(windows)]
fn is_mp4_friendly_video(format: &DiscoveredFormat) -> bool {
    let ext = format.container.as_deref().map(str::to_ascii_lowercase);
    matches!(ext.as_deref(), Some("mp4"))
}

#[cfg(windows)]
fn best_audio_for_container<'a>(
    formats: &'a [DiscoveredFormat],
    prefer_mp4: bool,
) -> Option<&'a DiscoveredFormat> {
    let audio_candidates = formats
        .iter()
        .filter(|f| is_audio_only_format(f))
        .collect::<Vec<_>>();
    if audio_candidates.is_empty() {
        return None;
    }
    let pick_best = |list: &[&'a DiscoveredFormat]| -> Option<&'a DiscoveredFormat> {
        list.iter()
            .copied()
            .max_by_key(|f| f.file_size.unwrap_or(0))
    };
    if prefer_mp4 {
        let mp4_audio = audio_candidates
            .iter()
            .copied()
            .filter(|f| is_mp4_friendly_audio(f))
            .collect::<Vec<_>>();
        if let Some(best) = pick_best(&mp4_audio) {
            return Some(best);
        }
    } else {
        let webm_audio = audio_candidates
            .iter()
            .copied()
            .filter(|f| {
                f.container
                    .as_deref()
                    .is_some_and(|c| c.eq_ignore_ascii_case("webm"))
            })
            .collect::<Vec<_>>();
        if let Some(best) = pick_best(&webm_audio) {
            return Some(best);
        }
    }
    pick_best(&audio_candidates)
}

#[cfg(windows)]
pub(crate) fn select_split_format(
    catalog: &VideoDiscovery,
    selection: &FormatSelection,
) -> Result<SplitFormatSelection, VideoDownloadError> {
    match selection {
        FormatSelection::BestAvailable => {
            let videos = catalog
                .formats
                .iter()
                .filter(|f| is_video_only_format(f))
                .collect::<Vec<_>>();
            if videos.is_empty() {
                return Err(VideoDownloadError::NoMuxedMp4);
            }
            let mp4_videos = videos
                .iter()
                .copied()
                .filter(|f| is_mp4_friendly_video(f))
                .collect::<Vec<_>>();
            let (chosen_video, prefer_mp4) = if !mp4_videos.is_empty() {
                let v = mp4_videos
                    .into_iter()
                    .max_by_key(|f| {
                        (
                            f.height.unwrap_or(0),
                            f.fps.map(|v| (v * 100.0) as u64).unwrap_or(0),
                            f.file_size.unwrap_or(0),
                        )
                    })
                    .ok_or(VideoDownloadError::NoMuxedMp4)?;
                (v, true)
            } else {
                let v = videos
                    .into_iter()
                    .max_by_key(|f| {
                        (
                            f.height.unwrap_or(0),
                            f.fps.map(|v| (v * 100.0) as u64).unwrap_or(0),
                            f.file_size.unwrap_or(0),
                        )
                    })
                    .ok_or(VideoDownloadError::NoMuxedMp4)?;
                (v, false)
            };
            let chosen_audio = best_audio_for_container(&catalog.formats, prefer_mp4)
                .ok_or(VideoDownloadError::NoMuxedMp4)?;
            let container = if prefer_mp4 && is_mp4_friendly_audio(chosen_audio) {
                "mp4"
            } else if chosen_video
                .container
                .as_deref()
                .is_some_and(|c| c.eq_ignore_ascii_case("webm"))
                && chosen_audio
                    .container
                    .as_deref()
                    .is_some_and(|c| c.eq_ignore_ascii_case("webm"))
            {
                "webm"
            } else {
                "mp4"
            };
            Ok(SplitFormatSelection {
                video_format_id: chosen_video.format_id.clone(),
                audio_format_id: chosen_audio.format_id.clone(),
                container,
            })
        }
        FormatSelection::Exact(id) => {
            if !valid_format_id(id) {
                return Err(VideoDownloadError::InvalidSelection);
            }
            let format = catalog
                .formats
                .iter()
                .find(|format| &format.format_id == id)
                .ok_or(VideoDownloadError::InvalidSelection)?;
            if !is_video_only_format(format) {
                return Err(VideoDownloadError::InvalidSelection);
            }
            let prefer_mp4 = is_mp4_friendly_video(format);
            let chosen_audio = best_audio_for_container(&catalog.formats, prefer_mp4)
                .ok_or(VideoDownloadError::NoMuxedMp4)?;
            let container = if prefer_mp4 && is_mp4_friendly_audio(chosen_audio) {
                "mp4"
            } else if format
                .container
                .as_deref()
                .is_some_and(|c| c.eq_ignore_ascii_case("webm"))
                && chosen_audio
                    .container
                    .as_deref()
                    .is_some_and(|c| c.eq_ignore_ascii_case("webm"))
            {
                "webm"
            } else {
                "mp4"
            };
            Ok(SplitFormatSelection {
                video_format_id: format.format_id.clone(),
                audio_format_id: chosen_audio.format_id.clone(),
                container,
            })
        }
        FormatSelection::TargetHeight(_)
        | FormatSelection::AudioMp3
        | FormatSelection::AudioMp3High
        | FormatSelection::AudioOriginal
        | FormatSelection::AudioFlac
        | FormatSelection::AudioWav => {
            Err(VideoDownloadError::InvalidSelection)
        }
    }
}

/// Prefers muxed MP4/WebM when available; falls back to split video+audio
/// selection (validated IDs, no leading '-') when no muxed format exists.
/// Supports `TargetHeight(h)` (native match or downscale-only) and `AudioMp3`.
#[cfg(windows)]
pub(crate) fn select_download_plan(
    catalog: &VideoDiscovery,
    selection: &FormatSelection,
) -> Result<DownloadPlan, VideoDownloadError> {
    match selection {
        FormatSelection::AudioMp3
        | FormatSelection::AudioMp3High
        | FormatSelection::AudioFlac
        | FormatSelection::AudioWav => {
            let best_id = if let Some(audio) = best_audio_for_container(&catalog.formats, true) {
                audio.format_id.clone()
            } else if let Ok(muxed) = select_muxed_format(catalog, &FormatSelection::BestAvailable)
            {
                muxed.selector
            } else if let Some(any_valid) =
                catalog.formats.iter().find(|f| valid_format_id(&f.format_id))
            {
                any_valid.format_id.clone()
            } else {
                return Err(VideoDownloadError::NoMuxedMp4);
            };
            match selection {
                FormatSelection::AudioMp3 => Ok(DownloadPlan::AudioMp3 { format_id: best_id }),
                FormatSelection::AudioMp3High => Ok(DownloadPlan::AudioConvert {
                    format_id: best_id,
                    output_format: crate::media::ffmpeg::AudioOutputFormat::Mp3High320,
                }),
                FormatSelection::AudioFlac => Ok(DownloadPlan::AudioConvert {
                    format_id: best_id,
                    output_format: crate::media::ffmpeg::AudioOutputFormat::Flac,
                }),
                FormatSelection::AudioWav => Ok(DownloadPlan::AudioConvert {
                    format_id: best_id,
                    output_format: crate::media::ffmpeg::AudioOutputFormat::Wav,
                }),
                _ => unreachable!(),
            }
        }
        FormatSelection::AudioOriginal => {
            // Prefer highest-bitrate audio-only stream without re-encoding (m4a / opus / webm).
            let best_audio = catalog
                .formats
                .iter()
                .filter(|f| is_audio_only_format(f))
                .max_by_key(|f| {
                    let container_rank = match f.container.as_deref().map(str::to_ascii_lowercase).as_deref() {
                        Some("m4a") => 2u8,
                        Some("opus" | "webm") => 2u8,
                        _ => 1u8,
                    };
                    (container_rank, f.file_size.unwrap_or(0))
                });
            if let Some(audio) = best_audio {
                let ext = match audio.container.as_deref().map(str::to_ascii_lowercase).as_deref() {
                    Some("opus") => "opus",
                    Some("webm") => "webm",
                    _ => "m4a",
                };
                return Ok(DownloadPlan::AudioOriginal {
                    format_id: audio.format_id.clone(),
                    extension: ext,
                });
            }
            if let Ok(muxed) = select_muxed_format(catalog, &FormatSelection::BestAvailable) {
                return Ok(DownloadPlan::AudioOriginal {
                    format_id: muxed.selector,
                    extension: if muxed.extension == "webm" { "webm" } else { "m4a" },
                });
            }
            Err(VideoDownloadError::NoMuxedMp4)
        }
        FormatSelection::TargetHeight(target) => {
            if !(144..=2160).contains(target) {
                return Err(VideoDownloadError::InvalidSelection);
            }
            let target = *target;
            let is_muxed_mp4_webm = |f: &&DiscoveredFormat| {
                let c = f.container.as_deref().map(str::to_ascii_lowercase);
                matches!(c.as_deref(), Some("mp4" | "webm"))
                    && f.video_codec.as_deref() != Some("none")
                    && f.audio_codec.as_deref() != Some("none")
                    && valid_format_id(&f.format_id)
            };
            let is_mp4_container = |f: &DiscoveredFormat| {
                f.container
                    .as_deref()
                    .is_some_and(|c| c.eq_ignore_ascii_case("mp4"))
            };
            let muxed_plan_for_target = |f: &DiscoveredFormat| -> DownloadPlan {
                let ext = if f
                    .container
                    .as_deref()
                    .is_some_and(|c| c.eq_ignore_ascii_case("webm"))
                {
                    "webm"
                } else {
                    "mp4"
                };
                if ext == "mp4" && f.height.is_some_and(|h| h <= target) {
                    DownloadPlan::Muxed(SelectedFormat {
                        selector: f.format_id.clone(),
                        extension: "mp4",
                    })
                } else {
                    DownloadPlan::ScaledMuxed {
                        selected: SelectedFormat {
                            selector: f.format_id.clone(),
                            extension: ext,
                        },
                        target_height: target,
                    }
                }
            };

            // Tier 1: Exact native match at target height (preferring MP4 muxed, then any-codec split, then WebM muxed).
            if let Some(exact_muxed) = catalog
                .formats
                .iter()
                .filter(|f| is_muxed_mp4_webm(f) && is_mp4_container(f) && f.height == Some(target))
                .max_by_key(|f| f.file_size.unwrap_or(0))
            {
                return Ok(DownloadPlan::Muxed(SelectedFormat {
                    selector: exact_muxed.format_id.clone(),
                    extension: "mp4",
                }));
            }
            if let Some(exact_video) = catalog
                .formats
                .iter()
                .filter(|f| is_video_only_format(f) && f.height == Some(target))
                .max_by_key(|f| (is_mp4_friendly_video(f), f.file_size.unwrap_or(0)))
            {
                let prefer_mp4 = is_mp4_friendly_video(exact_video);
                if let Some(audio) = best_audio_for_container(&catalog.formats, prefer_mp4) {
                    return Ok(DownloadPlan::Split(SplitFormatSelection {
                        video_format_id: exact_video.format_id.clone(),
                        audio_format_id: audio.format_id.clone(),
                        container: "mp4",
                    }));
                }
            }
            if let Some(exact_webm_muxed) = catalog
                .formats
                .iter()
                .filter(|f| is_muxed_mp4_webm(f) && f.height == Some(target))
                .max_by_key(|f| f.file_size.unwrap_or(0))
            {
                return Ok(muxed_plan_for_target(exact_webm_muxed));
            }

            // Tier 1b: Near-target ultrawide / aspect-ratio match (85%..=100% of target height,
            // e.g. 1280x640 for 720p or 1920x960 for 1080p) — direct download without re-encoding.
            let near_floor = target.saturating_mul(85) / 100;
            let near_muxed = catalog
                .formats
                .iter()
                .filter(|f| {
                    is_muxed_mp4_webm(f)
                        && f.height.is_some_and(|h| h >= near_floor && h <= target)
                })
                .max_by_key(|f| (f.height.unwrap_or(0), is_mp4_container(f), f.file_size.unwrap_or(0)));
            let near_split = catalog
                .formats
                .iter()
                .filter(|f| {
                    is_video_only_format(f)
                        && f.height.is_some_and(|h| h >= near_floor && h <= target)
                })
                .max_by_key(|f| (f.height.unwrap_or(0), is_mp4_friendly_video(f), f.file_size.unwrap_or(0)))
                .and_then(|video| {
                    let prefer_mp4 = is_mp4_friendly_video(video);
                    best_audio_for_container(&catalog.formats, prefer_mp4).map(|audio| (video, audio))
                });
            match (near_muxed, near_split) {
                (Some(muxed), Some((video, audio))) => {
                    if video.height.unwrap_or(0) > muxed.height.unwrap_or(0) {
                        return Ok(DownloadPlan::Split(SplitFormatSelection {
                            video_format_id: video.format_id.clone(),
                            audio_format_id: audio.format_id.clone(),
                            container: "mp4",
                        }));
                    }
                    return Ok(muxed_plan_for_target(muxed));
                }
                (Some(muxed), None) => return Ok(muxed_plan_for_target(muxed)),
                (None, Some((video, audio))) => {
                    return Ok(DownloadPlan::Split(SplitFormatSelection {
                        video_format_id: video.format_id.clone(),
                        audio_format_id: audio.format_id.clone(),
                        container: "mp4",
                    }));
                }
                (None, None) => {}
            }

            // Tier 2 (Part 52): Missing intermediate rung with a higher source available ->
            // downscale the smallest higher source to exact target_height via FFmpeg (never upscale).
            let higher_muxed = catalog
                .formats
                .iter()
                .filter(|f| is_muxed_mp4_webm(f) && f.height.is_some_and(|h| h > target))
                .min_by_key(|f| (f.height.unwrap_or(u32::MAX), !is_mp4_container(f)));
            let higher_split = catalog
                .formats
                .iter()
                .filter(|f| is_video_only_format(f) && f.height.is_some_and(|h| h > target))
                .min_by_key(|f| (f.height.unwrap_or(u32::MAX), !is_mp4_friendly_video(f)))
                .and_then(|video| {
                    let prefer_mp4 = is_mp4_friendly_video(video);
                    best_audio_for_container(&catalog.formats, prefer_mp4).map(|audio| (video, audio))
                });
            match (higher_muxed, higher_split) {
                (Some(muxed), Some((video, audio))) => {
                    if video.height.unwrap_or(u32::MAX) < muxed.height.unwrap_or(u32::MAX) {
                        return Ok(DownloadPlan::ScaledSplit {
                            split: SplitFormatSelection {
                                video_format_id: video.format_id.clone(),
                                audio_format_id: audio.format_id.clone(),
                                container: "mp4",
                            },
                            target_height: target,
                        });
                    }
                    return Ok(muxed_plan_for_target(muxed));
                }
                (Some(muxed), None) => return Ok(muxed_plan_for_target(muxed)),
                (None, Some((video, audio))) => {
                    return Ok(DownloadPlan::ScaledSplit {
                        split: SplitFormatSelection {
                            video_format_id: video.format_id.clone(),
                            audio_format_id: audio.format_id.clone(),
                            container: "mp4",
                        },
                        target_height: target,
                    });
                }
                (None, None) => {}
            }

            // Tier 3: No higher source exists (never upscale!) -> highest available <= target.
            let best_muxed_below = catalog
                .formats
                .iter()
                .filter(|f| is_muxed_mp4_webm(f) && f.height.is_some_and(|h| h <= target))
                .max_by_key(|f| (f.height.unwrap_or(0), is_mp4_container(f), f.file_size.unwrap_or(0)));
            let best_split_below = catalog
                .formats
                .iter()
                .filter(|f| is_video_only_format(f) && f.height.is_some_and(|h| h <= target))
                .max_by_key(|f| (f.height.unwrap_or(0), is_mp4_friendly_video(f), f.file_size.unwrap_or(0)))
                .and_then(|video| {
                    let prefer_mp4 = is_mp4_friendly_video(video);
                    best_audio_for_container(&catalog.formats, prefer_mp4).map(|audio| (video, audio))
                });
            match (best_muxed_below, best_split_below) {
                (Some(muxed), Some((video, audio))) => {
                    let mh = muxed.height.unwrap_or(0);
                    let vh = video.height.unwrap_or(0);
                    if vh > mh {
                        return Ok(DownloadPlan::Split(SplitFormatSelection {
                            video_format_id: video.format_id.clone(),
                            audio_format_id: audio.format_id.clone(),
                            container: "mp4",
                        }));
                    }
                    return Ok(muxed_plan_for_target(muxed));
                }
                (Some(muxed), None) => return Ok(muxed_plan_for_target(muxed)),
                (None, Some((video, audio))) => {
                    return Ok(DownloadPlan::Split(SplitFormatSelection {
                        video_format_id: video.format_id.clone(),
                        audio_format_id: audio.format_id.clone(),
                        container: "mp4",
                    }));
                }
                (None, None) => {}
            }

            // Tier 4: Best available overall (unknown heights like Facebook sd/hd, or any remaining video format).
            match select_download_plan(catalog, &FormatSelection::BestAvailable)? {
                DownloadPlan::Muxed(selected) => Ok(DownloadPlan::ScaledMuxed {
                    selected,
                    target_height: target,
                }),
                DownloadPlan::Split(split) => Ok(DownloadPlan::ScaledSplit {
                    split,
                    target_height: target,
                }),
                other => Ok(other),
            }
        }
        _ => match select_muxed_format(catalog, selection) {
            Ok(muxed) => Ok(DownloadPlan::Muxed(muxed)),
            Err(VideoDownloadError::InvalidSelection) => Err(VideoDownloadError::InvalidSelection),
            Err(VideoDownloadError::NoMuxedMp4 | VideoDownloadError::SplitStreamsUnsupported) => {
                match select_split_format(catalog, selection) {
                    Ok(split) => Ok(DownloadPlan::Split(split)),
                    Err(err) if matches!(selection, FormatSelection::BestAvailable) => {
                        // Final graceful fallback: if ANY valid downloadable video format exists,
                        // select it instead of dead-ending with NoMuxedMp4.
                        if let Some(any_video) = catalog
                            .formats
                            .iter()
                            .filter(|f| valid_format_id(&f.format_id) && f.has_video)
                            .max_by_key(|f| (f.has_audio, f.height.unwrap_or(0), f.file_size.unwrap_or(0)))
                        {
                            let ext = if any_video
                                .container
                                .as_deref()
                                .is_some_and(|c| c.eq_ignore_ascii_case("webm"))
                            {
                                "webm"
                            } else {
                                "mp4"
                            };
                            Ok(DownloadPlan::Muxed(SelectedFormat {
                                selector: any_video.format_id.clone(),
                                extension: ext,
                            }))
                        } else {
                            Err(err)
                        }
                    }
                    Err(err) => Err(err),
                }
            }
            Err(other) => Err(other),
        },
    }
}

/// Downloads a video (muxed or split), probes its actual height, downscales via
/// verified LGPL `ffmpeg.exe` ONLY if `actual_height > target_height` (never upscales),
/// and commits atomically to `destination`.
#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_scaled_video_with_cookies(
    ytdlp_executable: &Path,
    ffmpeg_executable: &Path,
    ffprobe_executable: &Path,
    page_url: &str,
    destination: &Path,
    source_plan: &DownloadPlan,
    target_height: u32,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_scaled_video_with_cookies_and_info(
        ytdlp_executable,
        ffmpeg_executable,
        ffprobe_executable,
        page_url,
        destination,
        source_plan,
        target_height,
        control,
        cookies,
        None,
        on_progress,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_scaled_video_with_cookies_and_info(
    ytdlp_executable: &Path,
    ffmpeg_executable: &Path,
    ffprobe_executable: &Path,
    page_url: &str,
    destination: &Path,
    source_plan: &DownloadPlan,
    target_height: u32,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    cached_info_json: Option<&[u8]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    let destination_text = destination
        .to_str()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let (validated_destination, filename) =
        crate::download_manager::validate_resumable_download_destination(destination_text)
            .map_err(|_| VideoDownloadError::InvalidDestination)?;
    let parent = validated_destination
        .parent()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let parent =
        std::fs::canonicalize(parent).map_err(|_| VideoDownloadError::InvalidDestination)?;
    let final_destination = parent.join(filename);
    if final_destination.exists() {
        return Err(VideoDownloadError::DestinationExists);
    }

    let job_stage =
        RuntimeTempDir::create(&parent).map_err(|_| VideoDownloadError::TemporaryCleanupFailed)?;
    let raw_ext = match source_plan {
        DownloadPlan::ScaledMuxed { selected, .. } => selected.extension,
        DownloadPlan::ScaledSplit { split, .. } => split.container,
        _ => "mp4",
    };
    let stage_clean = {
        let s = job_stage.path().to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            PathBuf::from(stripped)
        } else {
            job_stage.path().to_path_buf()
        }
    };
    let raw_path = stage_clean.join(format!("source.{raw_ext}"));
    let raw_result = match source_plan {
        DownloadPlan::ScaledMuxed { selected, .. } => download_selected_video_with_cookies_and_info(
            ytdlp_executable,
            page_url,
            &raw_path,
            selected,
            control,
            cookies,
            cached_info_json,
            std::sync::Arc::clone(&on_progress),
        ),
        DownloadPlan::ScaledSplit { split, .. } => download_split_video_with_cookies_and_info(
            ytdlp_executable,
            ffmpeg_executable,
            ffprobe_executable,
            page_url,
            &raw_path,
            split,
            control,
            cookies,
            cached_info_json,
            None,
            None,
            std::sync::Arc::clone(&on_progress),
        ),
        _ => Err(VideoDownloadError::InvalidSelection),
    };
    let raw_downloaded = match raw_result {
        Ok(res) => res,
        Err(err) => {
            let _ = job_stage.cleanup();
            return Err(err);
        }
    };

    let probe = match crate::media::ffmpeg::probe_local_media(
        ffprobe_executable,
        &raw_downloaded.destination,
        job_stage.path(),
        control,
    ) {
        Ok(p) => p,
        Err(_) => {
            let _ = job_stage.cleanup();
            return Err(VideoDownloadError::InvalidMedia);
        }
    };

    let (commit_source, final_bytes) = if probe.video_height.is_some_and(|h| h > target_height) {
        let scaled_path = stage_clean.join("scaled.mp4");
        match crate::media::ffmpeg::downscale_local_video(
            ffmpeg_executable,
            ffprobe_executable,
            &raw_downloaded.destination,
            &scaled_path,
            target_height,
            job_stage.path(),
            control,
        ) {
            Ok((bytes, _)) => (scaled_path, bytes),
            Err(err) => {
                let _ = job_stage.cleanup();
                return Err(match err {
                    crate::media::ffmpeg::EngineError::Cancelled => VideoDownloadError::Cancelled,
                    crate::media::ffmpeg::EngineError::TimedOut => VideoDownloadError::TimedOut,
                    crate::media::ffmpeg::EngineError::IdleTimedOut => {
                        VideoDownloadError::IdleTimedOut
                    }
                    crate::media::ffmpeg::EngineError::OutputTooLarge => {
                        VideoDownloadError::OutputTooLarge
                    }
                    _ => VideoDownloadError::MergeFailed,
                });
            }
        }
    } else {
        // Never upscale: source is already <= target_height.
        (raw_downloaded.destination, raw_downloaded.bytes)
    };

    let transfer_path = match create_transfer_link(&commit_source, &parent) {
        Ok(path) => path,
        Err(err) => {
            let _ = job_stage.cleanup();
            return Err(err);
        }
    };
    if job_stage.cleanup().is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::TemporaryCleanupFailed);
    }
    if final_destination.exists() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::DestinationExists);
    }
    if std::fs::rename(&transfer_path, &final_destination).is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::Filesystem);
    }
    on_progress(VideoDownloadProgress {
        downloaded_bytes: final_bytes,
        total_bytes: Some(final_bytes),
        speed_bytes_per_second: None,
        eta_seconds: Some(0.0),
        percent: Some(100.0),
    });
    Ok(VideoDownloadResult {
        destination: final_destination,
        bytes: final_bytes,
    })
}

/// Downloads audio via supervised `yt-dlp` and converts it to a validated playable `.mp3`
/// using verified LGPL `ffmpeg.exe` (`libmp3lame`) + `ffprobe.exe`, committing atomically.
#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_audio_mp3_with_cookies(
    ytdlp_executable: &Path,
    ffmpeg_executable: &Path,
    ffprobe_executable: &Path,
    page_url: &str,
    destination: &Path,
    format_id: &str,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_audio_mp3_with_cookies_and_info(
        ytdlp_executable,
        ffmpeg_executable,
        ffprobe_executable,
        page_url,
        destination,
        format_id,
        control,
        cookies,
        None,
        on_progress,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_audio_mp3_with_cookies_and_info(
    ytdlp_executable: &Path,
    ffmpeg_executable: &Path,
    ffprobe_executable: &Path,
    page_url: &str,
    destination: &Path,
    format_id: &str,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    cached_info_json: Option<&[u8]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_audio_converted_with_cookies_and_info(
        ytdlp_executable,
        ffmpeg_executable,
        ffprobe_executable,
        page_url,
        destination,
        format_id,
        crate::media::ffmpeg::AudioOutputFormat::Mp3Standard,
        control,
        cookies,
        cached_info_json,
        on_progress,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_audio_converted_with_cookies_and_info(
    ytdlp_executable: &Path,
    ffmpeg_executable: &Path,
    ffprobe_executable: &Path,
    page_url: &str,
    destination: &Path,
    format_id: &str,
    output_format: crate::media::ffmpeg::AudioOutputFormat,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    cached_info_json: Option<&[u8]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    let expected_ext = output_format.extension();
    let normalized_url =
        validate_public_page_url(page_url).map_err(|_| VideoDownloadError::InvalidUrl)?;
    let destination_text = destination
        .to_str()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let (validated_destination, filename) =
        crate::download_manager::validate_resumable_download_destination(destination_text)
            .map_err(|_| VideoDownloadError::InvalidDestination)?;
    if validated_destination
        .extension()
        .and_then(|v| v.to_str())
        .is_none_or(|ext| !ext.eq_ignore_ascii_case(expected_ext))
    {
        return Err(VideoDownloadError::InvalidDestination);
    }
    let parent = validated_destination
        .parent()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let parent =
        std::fs::canonicalize(parent).map_err(|_| VideoDownloadError::InvalidDestination)?;
    let final_destination = parent.join(filename);
    if final_destination.exists() {
        return Err(VideoDownloadError::DestinationExists);
    }

    let job_stage =
        RuntimeTempDir::create(&parent).map_err(|_| VideoDownloadError::TemporaryCleanupFailed)?;
    let audio_stage = match RuntimeTempDir::create(job_stage.path()) {
        Ok(dir) => dir,
        Err(_) => {
            let _ = job_stage.cleanup();
            return Err(VideoDownloadError::TemporaryCleanupFailed);
        }
    };
    let audio_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync> = {
        let cb = std::sync::Arc::clone(&on_progress);
        std::sync::Arc::new(move |mut p: VideoDownloadProgress| {
            // Keep transfer progress <= 99% until MP3 conversion starts ("Finishing...").
            if p.percent.is_some_and(|pct| pct >= 100.0) {
                p.percent = Some(99.0);
            }
            if let Some(total) = p.total_bytes {
                if total > 0 && p.downloaded_bytes >= total {
                    p.downloaded_bytes = total.saturating_sub(1);
                }
            }
            cb(p);
        })
    };
    let (raw_audio_path, raw_audio_bytes) = match run_ytdlp_stream_into_dir(
        ytdlp_executable,
        &normalized_url,
        format_id,
        "audio",
        audio_stage.path(),
        MAX_VIDEO_DOWNLOAD_BYTES,
        control,
        cookies,
        cached_info_json,
        audio_progress,
    ) {
        Ok(res) => res,
        Err(err) => {
            let _ = audio_stage.cleanup();
            let _ = job_stage.cleanup();
            return Err(err);
        }
    };

    // Signal 100% downloaded -> UI displays "Finishing..." while FFmpeg converts to MP3.
    let finish_started = std::time::Instant::now();
    on_progress(VideoDownloadProgress {
        downloaded_bytes: raw_audio_bytes,
        total_bytes: Some(raw_audio_bytes.max(1)),
        speed_bytes_per_second: None,
        eta_seconds: Some(0.0),
        percent: Some(100.0),
    });

    let stage_clean = {
        let s = job_stage.path().to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            PathBuf::from(stripped)
        } else {
            job_stage.path().to_path_buf()
        }
    };
    let converted_out = stage_clean.join(format!("output.{expected_ext}"));
    let converted_bytes = match crate::media::ffmpeg::convert_local_audio(
        ffmpeg_executable,
        ffprobe_executable,
        &raw_audio_path,
        &converted_out,
        output_format,
        job_stage.path(),
        control,
    ) {
        Ok((bytes, _)) => bytes,
        Err(err) => {
            let _ = audio_stage.cleanup();
            let _ = job_stage.cleanup();
            return Err(match err {
                crate::media::ffmpeg::EngineError::Cancelled => VideoDownloadError::Cancelled,
                crate::media::ffmpeg::EngineError::TimedOut => VideoDownloadError::TimedOut,
                crate::media::ffmpeg::EngineError::IdleTimedOut => VideoDownloadError::IdleTimedOut,
                crate::media::ffmpeg::EngineError::OutputTooLarge => {
                    VideoDownloadError::OutputTooLarge
                }
                _ => VideoDownloadError::MergeFailed,
            });
        }
    };
    #[cfg(debug_assertions)]
    eprintln!(
        "[FluxNet][finish-timing] audio_convert_ext={expected_ext} ms={} bytes={converted_bytes}",
        finish_started.elapsed().as_millis()
    );
    let _ = finish_started;
    let _ = audio_stage.cleanup();

    let transfer_path = match create_transfer_link(&converted_out, &parent) {
        Ok(path) => path,
        Err(err) => {
            let _ = job_stage.cleanup();
            return Err(err);
        }
    };
    if job_stage.cleanup().is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::TemporaryCleanupFailed);
    }
    if final_destination.exists() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::DestinationExists);
    }
    if std::fs::rename(&transfer_path, &final_destination).is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::Filesystem);
    }
    on_progress(VideoDownloadProgress {
        downloaded_bytes: converted_bytes,
        total_bytes: Some(converted_bytes),
        speed_bytes_per_second: None,
        eta_seconds: Some(0.0),
        percent: Some(100.0),
    });
    Ok(VideoDownloadResult {
        destination: final_destination,
        bytes: converted_bytes,
    })
}

/// Downloads the best source audio stream WITHOUT re-encoding, validates it fail-closed
/// with verified `ffprobe` + full decode, and commits atomically to `destination`.
#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_audio_original_with_cookies_and_info(
    ytdlp_executable: &Path,
    ffmpeg_executable: &Path,
    ffprobe_executable: &Path,
    page_url: &str,
    destination: &Path,
    format_id: &str,
    expected_ext: &str,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    cached_info_json: Option<&[u8]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    let normalized_url =
        validate_public_page_url(page_url).map_err(|_| VideoDownloadError::InvalidUrl)?;
    let destination_text = destination
        .to_str()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let (validated_destination, filename) =
        crate::download_manager::validate_resumable_download_destination(destination_text)
            .map_err(|_| VideoDownloadError::InvalidDestination)?;
    if validated_destination
        .extension()
        .and_then(|v| v.to_str())
        .is_none_or(|ext| !ext.eq_ignore_ascii_case(expected_ext))
    {
        return Err(VideoDownloadError::InvalidDestination);
    }
    let parent = validated_destination
        .parent()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let parent =
        std::fs::canonicalize(parent).map_err(|_| VideoDownloadError::InvalidDestination)?;
    let final_destination = parent.join(filename);
    if final_destination.exists() {
        return Err(VideoDownloadError::DestinationExists);
    }

    let job_stage =
        RuntimeTempDir::create(&parent).map_err(|_| VideoDownloadError::TemporaryCleanupFailed)?;
    let audio_stage = match RuntimeTempDir::create(job_stage.path()) {
        Ok(dir) => dir,
        Err(_) => {
            let _ = job_stage.cleanup();
            return Err(VideoDownloadError::TemporaryCleanupFailed);
        }
    };
    let audio_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync> = {
        let cb = std::sync::Arc::clone(&on_progress);
        std::sync::Arc::new(move |mut p: VideoDownloadProgress| {
            if p.percent.is_some_and(|pct| pct >= 100.0) {
                p.percent = Some(99.0);
            }
            if let Some(total) = p.total_bytes {
                if total > 0 && p.downloaded_bytes >= total {
                    p.downloaded_bytes = total.saturating_sub(1);
                }
            }
            cb(p);
        })
    };
    let (raw_audio_path, raw_audio_bytes) = match run_ytdlp_stream_into_dir(
        ytdlp_executable,
        &normalized_url,
        format_id,
        "audio",
        audio_stage.path(),
        MAX_VIDEO_DOWNLOAD_BYTES,
        control,
        cookies,
        cached_info_json,
        audio_progress,
    ) {
        Ok(res) => res,
        Err(err) => {
            let _ = audio_stage.cleanup();
            let _ = job_stage.cleanup();
            return Err(err);
        }
    };

    // Signal 100% -> UI shows "Finishing..." while ffprobe validates the stream.
    on_progress(VideoDownloadProgress {
        downloaded_bytes: raw_audio_bytes,
        total_bytes: Some(raw_audio_bytes.max(1)),
        speed_bytes_per_second: None,
        eta_seconds: Some(0.0),
        percent: Some(100.0),
    });

    if let Err(err) = crate::media::ffmpeg::validate_local_audio_file(
        ffmpeg_executable,
        ffprobe_executable,
        &raw_audio_path,
        job_stage.path(),
        control,
    ) {
        let _ = audio_stage.cleanup();
        let _ = job_stage.cleanup();
        return Err(match err {
            crate::media::ffmpeg::EngineError::Cancelled => VideoDownloadError::Cancelled,
            crate::media::ffmpeg::EngineError::TimedOut => VideoDownloadError::TimedOut,
            crate::media::ffmpeg::EngineError::IdleTimedOut => VideoDownloadError::IdleTimedOut,
            _ => VideoDownloadError::InvalidMedia,
        });
    }

    let transfer_path = match create_transfer_link(&raw_audio_path, &parent) {
        Ok(path) => path,
        Err(err) => {
            let _ = audio_stage.cleanup();
            let _ = job_stage.cleanup();
            return Err(err);
        }
    };
    let _ = audio_stage.cleanup();
    if job_stage.cleanup().is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::TemporaryCleanupFailed);
    }
    if final_destination.exists() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::DestinationExists);
    }
    if std::fs::rename(&transfer_path, &final_destination).is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::Filesystem);
    }
    on_progress(VideoDownloadProgress {
        downloaded_bytes: raw_audio_bytes,
        total_bytes: Some(raw_audio_bytes),
        speed_bytes_per_second: None,
        eta_seconds: Some(0.0),
        percent: Some(100.0),
    });
    Ok(VideoDownloadResult {
        destination: final_destination,
        bytes: raw_audio_bytes,
    })
}

/// Downloads a split video-only + audio-only pair via supervised `yt-dlp`,
/// merges them locally via verified LGPL `ffmpeg.exe` + `ffprobe.exe`,
/// validates 1 video + 1 audio stream + full decode, and commits atomically.
#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_split_video(
    ytdlp_executable: &Path,
    ffmpeg_executable: &Path,
    ffprobe_executable: &Path,
    page_url: &str,
    destination: &Path,
    split: &SplitFormatSelection,
    control: &DownloadTaskControl,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_split_video_with_cookies(
        ytdlp_executable,
        ffmpeg_executable,
        ffprobe_executable,
        page_url,
        destination,
        split,
        control,
        None,
        on_progress,
    )
}

/// Tracks combined progress across the video and audio legs of a split DASH download
/// so the UI shows ONE monotonic transfer (0% -> 99%) instead of resetting to 0% when
/// the second stream starts.
#[derive(Debug, Default)]
pub(crate) struct SplitStreamProgressTracker {
    video_downloaded: u64,
    video_total: Option<u64>,
    video_speed: Option<f64>,
    video_done: bool,
    audio_downloaded: u64,
    audio_total: Option<u64>,
    audio_speed: Option<f64>,
    audio_done: bool,
    high_water_downloaded: u64,
    high_water_percent: f64,
}

impl SplitStreamProgressTracker {
    pub(crate) fn new(expected_video_total: Option<u64>, expected_audio_total: Option<u64>) -> Self {
        Self {
            video_total: expected_video_total.filter(|v| *v > 0),
            audio_total: expected_audio_total.filter(|a| *a > 0),
            ..Self::default()
        }
    }

    pub(crate) fn update(&mut self, is_audio: bool, progress: VideoDownloadProgress) -> VideoDownloadProgress {
        if is_audio {
            self.audio_downloaded = self.audio_downloaded.max(progress.downloaded_bytes);
            if let Some(total) = progress.total_bytes.filter(|v| *v > 0) {
                self.audio_total = Some(total.max(self.audio_downloaded));
            }
            if !self.audio_done {
                self.audio_speed = progress.speed_bytes_per_second;
            }
        } else {
            self.video_downloaded = self.video_downloaded.max(progress.downloaded_bytes);
            if let Some(total) = progress.total_bytes.filter(|v| *v > 0) {
                self.video_total = Some(total.max(self.video_downloaded));
            }
            if !self.video_done {
                self.video_speed = progress.speed_bytes_per_second;
            }
        }
        self.snapshot()
    }

    pub(crate) fn mark_leg_done(&mut self, is_audio: bool, final_bytes: u64) -> VideoDownloadProgress {
        if is_audio {
            self.audio_downloaded = final_bytes;
            self.audio_total = Some(final_bytes.max(1));
            self.audio_speed = None;
            self.audio_done = true;
        } else {
            self.video_downloaded = final_bytes;
            self.video_total = Some(final_bytes.max(1));
            self.video_speed = None;
            self.video_done = true;
        }
        self.snapshot()
    }

    fn snapshot(&mut self) -> VideoDownloadProgress {
        let raw_downloaded = self.video_downloaded.saturating_add(self.audio_downloaded);
        let downloaded = raw_downloaded.max(self.high_water_downloaded);
        self.high_water_downloaded = downloaded;

        let combined_total = match (self.video_total, self.audio_total) {
            (Some(v), Some(a)) => Some(v.saturating_add(a).max(downloaded)),
            (Some(v), None) => Some(v.saturating_add(self.audio_downloaded).max(downloaded)),
            (None, Some(a)) => Some(self.video_downloaded.saturating_add(a).max(downloaded)),
            (None, None) => None,
        };

        let speed = match (
            if self.video_done { None } else { self.video_speed },
            if self.audio_done { None } else { self.audio_speed },
        ) {
            (Some(vs), Some(as_)) => Some(vs + as_),
            (Some(vs), None) => Some(vs),
            (None, Some(as_)) => Some(as_),
            (None, None) => None,
        };

        let percent = combined_total.filter(|t| *t > 0).map(|total| {
            let pct = ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 99.0);
            let mono = pct.max(self.high_water_percent).min(99.0);
            self.high_water_percent = mono;
            mono
        });

        let eta_seconds = match (combined_total, speed) {
            (Some(total), Some(spd)) if spd > 0.0 => {
                Some(total.saturating_sub(downloaded) as f64 / spd)
            }
            _ => None,
        };

        // Keep downloaded_bytes < total_bytes until both legs finish and FFmpeg merge begins
        // so the UI doesn't flash "Finishing..." prematurely.
        let emitted_downloaded = match combined_total {
            Some(total) if total > 0 && downloaded >= total => total.saturating_sub(1),
            _ => downloaded,
        };

        VideoDownloadProgress {
            downloaded_bytes: emitted_downloaded,
            total_bytes: combined_total,
            speed_bytes_per_second: speed,
            eta_seconds,
            percent,
        }
    }
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_split_video_with_cookies(
    ytdlp_executable: &Path,
    ffmpeg_executable: &Path,
    ffprobe_executable: &Path,
    page_url: &str,
    destination: &Path,
    split: &SplitFormatSelection,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    download_split_video_with_cookies_and_info(
        ytdlp_executable,
        ffmpeg_executable,
        ffprobe_executable,
        page_url,
        destination,
        split,
        control,
        cookies,
        None,
        None,
        None,
        on_progress,
    )
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn download_split_video_with_cookies_and_info(
    ytdlp_executable: &Path,
    ffmpeg_executable: &Path,
    ffprobe_executable: &Path,
    page_url: &str,
    destination: &Path,
    split: &SplitFormatSelection,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    cached_info_json: Option<&[u8]>,
    expected_video_bytes: Option<u64>,
    expected_audio_bytes: Option<u64>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    use crate::media::ffmpeg::{
        EngineError, FfmpegAdapter, MediaProcessor, OutputContainer, StagedInput,
    };

    let normalized_url =
        validate_public_page_url(page_url).map_err(|_| VideoDownloadError::InvalidUrl)?;
    if !valid_format_id(&split.video_format_id) || !valid_format_id(&split.audio_format_id) {
        return Err(VideoDownloadError::InvalidSelection);
    }
    let output_container = match split.container {
        "mp4" => OutputContainer::Mp4,
        "webm" => OutputContainer::Webm,
        _ => return Err(VideoDownloadError::NoMuxedMp4),
    };
    let destination_text = destination
        .to_str()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let (validated_destination, filename) =
        crate::download_manager::validate_resumable_download_destination(destination_text)
            .map_err(|_| VideoDownloadError::InvalidDestination)?;
    if validated_destination
        .extension()
        .and_then(|value| value.to_str())
        .is_none_or(|ext| !ext.eq_ignore_ascii_case(split.container))
    {
        return Err(VideoDownloadError::InvalidDestination);
    }
    let parent = validated_destination
        .parent()
        .ok_or(VideoDownloadError::InvalidDestination)?;
    let parent =
        std::fs::canonicalize(parent).map_err(|_| VideoDownloadError::InvalidDestination)?;
    let final_destination = parent.join(filename);
    if final_destination.exists() {
        return Err(VideoDownloadError::DestinationExists);
    }

    let job_stage =
        RuntimeTempDir::create(&parent).map_err(|_| VideoDownloadError::TemporaryCleanupFailed)?;

    let video_stage = match RuntimeTempDir::create(job_stage.path()) {
        Ok(dir) => dir,
        Err(_) => return cleanup_stage_with_error(job_stage, VideoDownloadError::TemporaryCleanupFailed),
    };
    let audio_stage = match RuntimeTempDir::create(job_stage.path()) {
        Ok(dir) => dir,
        Err(_) => {
            let _ = video_stage.cleanup();
            return cleanup_stage_with_error(job_stage, VideoDownloadError::TemporaryCleanupFailed);
        }
    };

    // Part 49: Download video and audio legs IN PARALLEL with ONE monotonic combined progress
    // tracker so the user never sees a second 0% -> 100% download pass.
    let tracker = std::sync::Arc::new(std::sync::Mutex::new(SplitStreamProgressTracker::new(
        expected_video_bytes,
        expected_audio_bytes,
    )));
    let make_leg_progress = |is_audio: bool| -> std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync> {
        let tracker = std::sync::Arc::clone(&tracker);
        let cb = std::sync::Arc::clone(&on_progress);
        std::sync::Arc::new(move |p: VideoDownloadProgress| {
            let combined = match tracker.lock() {
                Ok(mut guard) => guard.update(is_audio, p),
                Err(_) => return,
            };
            cb(combined);
        })
    };
    let video_progress = make_leg_progress(false);
    let audio_progress = make_leg_progress(true);
    let split_started = std::time::Instant::now();

    let (video_res, audio_res) = std::thread::scope(|scope| {
        let normalized_url_ref = normalized_url.as_str();
        let video_stage_path = video_stage.path();
        let audio_stage_path = audio_stage.path();
        let video_format_id = split.video_format_id.as_str();
        let audio_format_id = split.audio_format_id.as_str();

        let tracker_v = std::sync::Arc::clone(&tracker);
        let on_progress_v = std::sync::Arc::clone(&on_progress);
        let video_handle = scope.spawn(move || {
            let res = run_ytdlp_stream_into_dir(
                ytdlp_executable,
                normalized_url_ref,
                video_format_id,
                "video",
                video_stage_path,
                MAX_VIDEO_DOWNLOAD_BYTES,
                control,
                cookies,
                cached_info_json,
                video_progress,
            );
            if let Ok((_, bytes)) = &res {
                if let Ok(mut guard) = tracker_v.lock() {
                    let combined = guard.mark_leg_done(false, *bytes);
                    drop(guard);
                    on_progress_v(combined);
                }
            }
            res
        });

        let tracker_a = std::sync::Arc::clone(&tracker);
        let on_progress_a = std::sync::Arc::clone(&on_progress);
        let audio_handle = scope.spawn(move || {
            let res = run_ytdlp_stream_into_dir(
                ytdlp_executable,
                normalized_url_ref,
                audio_format_id,
                "audio",
                audio_stage_path,
                MAX_VIDEO_DOWNLOAD_BYTES,
                control,
                cookies,
                cached_info_json,
                audio_progress,
            );
            if let Ok((_, bytes)) = &res {
                if let Ok(mut guard) = tracker_a.lock() {
                    let combined = guard.mark_leg_done(true, *bytes);
                    drop(guard);
                    on_progress_a(combined);
                }
            }
            res
        });

        let v = video_handle
            .join()
            .unwrap_or(Err(VideoDownloadError::ProcessFailed));
        let a = audio_handle
            .join()
            .unwrap_or(Err(VideoDownloadError::ProcessFailed));
        (v, a)
    });

    let (video_file, video_bytes) = match video_res {
        Ok(res) => res,
        Err(err) => {
            let _ = audio_stage.cleanup();
            let _ = video_stage.cleanup();
            return cleanup_stage_with_error(job_stage, err);
        }
    };
    let (audio_file, audio_bytes) = match audio_res {
        Ok(res) => res,
        Err(err) => {
            let _ = audio_stage.cleanup();
            let _ = video_stage.cleanup();
            return cleanup_stage_with_error(job_stage, err);
        }
    };

    if control.is_cancelled() {
        let _ = audio_stage.cleanup();
        let _ = video_stage.cleanup();
        return cleanup_stage_with_error(job_stage, VideoDownloadError::Cancelled);
    }
    if video_bytes.saturating_add(audio_bytes) > MAX_VIDEO_DOWNLOAD_BYTES {
        let _ = audio_stage.cleanup();
        let _ = video_stage.cleanup();
        return cleanup_stage_with_error(job_stage, VideoDownloadError::OutputTooLarge);
    }
    #[cfg(debug_assertions)]
    eprintln!(
        "[FluxNet][start-timing] split_transfer_done_ms={} video_bytes={} audio_bytes={} combined_bytes={}",
        split_started.elapsed().as_millis(),
        video_bytes,
        audio_bytes,
        video_bytes.saturating_add(audio_bytes)
    );
    let _ = split_started;

    // Signal 100% downloaded -> UI displays "Finishing..." while FFmpeg merges & commits.
    let finish_started = std::time::Instant::now();
    let combined_downloaded = video_bytes.saturating_add(audio_bytes);
    on_progress(VideoDownloadProgress {
        downloaded_bytes: combined_downloaded,
        total_bytes: Some(combined_downloaded.max(1)),
        speed_bytes_per_second: None,
        eta_seconds: Some(0.0),
        percent: Some(100.0),
    });

    let adapter = FfmpegAdapter {
        ffmpeg_executable: ffmpeg_executable.to_path_buf(),
        ffprobe_executable: ffprobe_executable.to_path_buf(),
    };
    let merged = match adapter.merge(
        &StagedInput {
            primary_path: video_file,
            secondary_path: Some(audio_file),
            working_directory: job_stage.path().to_path_buf(),
        },
        output_container,
        control,
    ) {
        Ok(out) => out,
        Err(err) => {
            let _ = audio_stage.cleanup();
            let _ = video_stage.cleanup();
            let mapped = match err {
                EngineError::Cancelled => VideoDownloadError::Cancelled,
                EngineError::TimedOut => VideoDownloadError::TimedOut,
                EngineError::IdleTimedOut => VideoDownloadError::IdleTimedOut,
                EngineError::OutputTooLarge => VideoDownloadError::OutputTooLarge,
                EngineError::ValidationFailed => VideoDownloadError::InvalidMedia,
                _ => VideoDownloadError::MergeFailed,
            };
            return cleanup_stage_with_error(job_stage, mapped);
        }
    };

    let _ = audio_stage.cleanup();
    let _ = video_stage.cleanup();
    #[cfg(debug_assertions)]
    eprintln!(
        "[FluxNet][finish-timing] split_merge_ms={} bytes={}",
        finish_started.elapsed().as_millis(),
        merged.bytes
    );
    let _ = finish_started;

    let transfer_path = match create_transfer_link(&merged.path, &parent) {
        Ok(path) => path,
        Err(err) => return cleanup_stage_with_error(job_stage, err),
    };
    if merged.path.exists() && std::fs::remove_file(&merged.path).is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return cleanup_stage_with_error(job_stage, VideoDownloadError::Filesystem);
    }
    if job_stage.cleanup().is_err() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::TemporaryCleanupFailed);
    }
    if control.is_cancelled() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::Cancelled);
    }
    if final_destination.exists() {
        let _ = std::fs::remove_file(&transfer_path);
        return Err(VideoDownloadError::DestinationExists);
    }
    let committed = if std::fs::hard_link(&transfer_path, &final_destination).is_ok() {
        if std::fs::remove_file(&transfer_path).is_err() {
            return Err(VideoDownloadError::TemporaryCleanupFailed);
        }
        Ok(())
    } else if !final_destination.exists()
        && std::fs::rename(&transfer_path, &final_destination).is_ok()
    {
        Ok(())
    } else {
        let _ = std::fs::remove_file(&transfer_path);
        Err(if final_destination.exists() {
            VideoDownloadError::DestinationExists
        } else {
            VideoDownloadError::Filesystem
        })
    };
    committed?;
    on_progress(VideoDownloadProgress {
        downloaded_bytes: merged.bytes,
        total_bytes: Some(merged.bytes),
        speed_bytes_per_second: None,
        eta_seconds: Some(0.0),
        percent: Some(100.0),
    });
    Ok(VideoDownloadResult {
        destination: final_destination,
        bytes: merged.bytes,
    })
}

#[cfg(windows)]
/// Formats a non-zero yt-dlp download exit into an honest, redacted user-facing
/// message (never echoing raw cookie values or signed URLs) and reports whether
/// the failure is a 403/format-class error eligible for download-time fallback.
pub(crate) fn format_ytdlp_download_failure(code: u32, raw_stderr: &[u8]) -> (String, bool) {
    let text = String::from_utf8_lossy(raw_stderr);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let tail_joined = lines
        .iter()
        .rev()
        .take(4)
        .rev()
        .copied()
        .collect::<Vec<_>>()
        .join(" | ");
    let detail = redact_metadata_text(&tail_joined, 360);
    #[cfg(debug_assertions)]
    eprintln!("[FluxNet][yt-dlp-download-failed] exit_code={code} stderr={detail}");

    let lower = detail.to_ascii_lowercase();
    if lower.contains("403") || lower.contains("forbidden") {
        return (
            format!("The site refused the media stream (HTTP 403): {detail}"),
            true,
        );
    }
    if is_format_unavailable_error(&detail) {
        return (
            format!("Requested format was not available for download: {detail}"),
            true,
        );
    }
    if lower.contains("sign in")
        || lower.contains("login")
        || lower.contains("private video")
        || lower.contains("members-only")
        || lower.contains("confirm you're not a bot")
        || lower.contains("age-restricted")
    {
        return (
            format!("This video requires browser login or verification: {detail}"),
            false,
        );
    }
    if lower.contains("video is unavailable")
        || lower.contains("has been removed")
        || lower.contains("no longer available")
    {
        return (
            format!("This video is unavailable on the source site: {detail}"),
            false,
        );
    }
    if detail.is_empty() {
        return (
            format!("The video download process exited with code {code}."),
            false,
        );
    }
    (format!("Download failed (exit code {code}): {detail}"), false)
}

pub(crate) fn is_retryable_download_error(err: &VideoDownloadError) -> bool {
    match err {
        VideoDownloadError::ProcessFailedWithDetail { reason, .. } => {
            let lower = reason.to_ascii_lowercase();
            // Never drop cookies on explicit login-gating or unavailable/removed videos.
            if lower.contains("browser login")
                || lower.contains("sign in")
                || lower.contains("private video")
                || lower.contains("members-only")
                || lower.contains("age-restricted")
                || lower.contains("unavailable on the source site")
            {
                return false;
            }
            lower.contains("http 403")
                || lower.contains("http error 4")
                || lower.contains("http error 5")
                || lower.contains("forbidden")
                || lower.contains("unable to download video data")
                || lower.contains("sabr")
                || lower.contains("po token")
                || lower.contains("fragment")
                || is_format_unavailable_error(reason)
        }
        _ => false,
    }
}

/// Download-time fallback chain mirroring Part 35:
/// 1. Primary selector with initial cookie mode.
/// 2. On 403/format-unavailable when cookies were used: retry ONCE anonymously (no cookies).
/// 3. If still failing with 403/format-unavailable: try progressively looser fallback selectors.
/// Login-gated errors never drop cookies.
pub(crate) fn run_download_with_fallback_chain<T, F>(
    has_cookies: bool,
    primary_selector: &str,
    fallback_selectors: &[&str],
    mut run_attempt: F,
) -> Result<T, VideoDownloadError>
where
    F: FnMut(&str, bool) -> Result<T, VideoDownloadError>,
{
    let first = run_attempt(primary_selector, has_cookies);
    let mut last_err = match first {
        Ok(val) => return Ok(val),
        Err(err) if is_retryable_download_error(&err) => err,
        Err(err) => return Err(err),
    };

    let mut effective_cookies = has_cookies;
    if has_cookies {
        // Retry once anonymously without cookies (public videos often fail 403/SABR with web cookies)
        match run_attempt(primary_selector, false) {
            Ok(val) => return Ok(val),
            Err(err) if is_retryable_download_error(&err) => {
                effective_cookies = false;
                last_err = err;
            }
            Err(err) => return Err(err),
        }
    }

    for selector in fallback_selectors {
        if *selector == primary_selector {
            continue;
        }
        match run_attempt(selector, effective_cookies) {
            Ok(val) => return Ok(val),
            Err(err) if is_retryable_download_error(&err) => {
                last_err = err;
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err)
}

#[cfg(windows)]
fn clear_stage_files_for_retry(stage_dir: &Path) {
    if let Ok(entries) = std::fs::read_dir(stage_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(&path);
            } else {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn run_ytdlp_stream_into_dir(
    executable: &Path,
    normalized_url: &str,
    format_id: &str,
    stream_role: &str,
    stream_stage: &Path,
    maximum_bytes: u64,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    cached_info_json: Option<&[u8]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<(PathBuf, u64), VideoDownloadError> {
    let has_cookies = cookies.is_some_and(|list| !list.is_empty());
    // Fast path: reuse cached discovery info JSON via --load-info-json to skip re-extraction.
    if let Some(info_json) = cached_info_json.filter(|bytes| !bytes.is_empty()) {
        match run_ytdlp_stream_into_dir_once(
            executable,
            normalized_url,
            format_id,
            stream_role,
            stream_stage,
            maximum_bytes,
            control,
            cookies,
            Some(info_json),
            std::sync::Arc::clone(&on_progress),
        ) {
            Ok(res) => return Ok(res),
            Err(err)
                if !control.is_cancelled()
                    && !control.is_pause_requested()
                    && (is_retryable_download_error(&err)
                        || matches!(err, VideoDownloadError::InvalidMedia)) =>
            {
                #[cfg(debug_assertions)]
                eprintln!(
                    "[FluxNet][start-timing] stream={stream_role} cached_info_json_fallback_to_live_url reason={err}"
                );
                clear_stage_files_for_retry(stream_stage);
            }
            Err(err) => return Err(err),
        }
    }
    let fallbacks: &[&str] = if stream_role == "audio" {
        &["bestaudio[ext=m4a]/bestaudio/best"]
    } else {
        &["bestvideo[ext=mp4]/bestvideo", "best[ext=mp4]/best"]
    };
    let mut attempt_idx = 0usize;
    run_download_with_fallback_chain(has_cookies, format_id, fallbacks, |selector, use_cookies| {
        if attempt_idx > 0 {
            clear_stage_files_for_retry(stream_stage);
        }
        attempt_idx += 1;
        let attempt_cookies = if use_cookies { cookies } else { None };
        run_ytdlp_stream_into_dir_once(
            executable,
            normalized_url,
            selector,
            stream_role,
            stream_stage,
            maximum_bytes,
            control,
            attempt_cookies,
            None,
            std::sync::Arc::clone(&on_progress),
        )
    })
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn run_ytdlp_stream_into_dir_once(
    executable: &Path,
    normalized_url: &str,
    format_id: &str,
    stream_role: &str,
    stream_stage: &Path,
    maximum_bytes: u64,
    control: &DownloadTaskControl,
    cookies: Option<&[BrowserCookie]>,
    cached_info_json: Option<&[u8]>,
    on_progress: std::sync::Arc<dyn Fn(VideoDownloadProgress) + Send + Sync>,
) -> Result<(PathBuf, u64), VideoDownloadError> {
    use crate::process::{
        MonitoredOutput, OutputHandler, ProcessOutcome, ProcessSpec, ProcessStream,
        run_supervised_with_output,
    };
    use std::ffi::OsString;

    let mut runtime = RuntimeTempDir::create(stream_stage)
        .map_err(|_| VideoDownloadError::TemporaryCleanupFailed)?;
    let cookies_guard = match cookies.filter(|list| !list.is_empty()) {
        Some(list) => match ScopedCookiesFile::create_in_dir(runtime.path(), list) {
            Ok(guard) => Some(guard),
            Err(_) => {
                let _ = runtime.cleanup();
                return Err(VideoDownloadError::TemporaryCleanupFailed);
            }
        },
        None => None,
    };
    let info_json_guard = match cached_info_json.filter(|bytes| !bytes.is_empty()) {
        Some(bytes) => ScopedInfoJsonFile::create_in_dir(runtime.path(), bytes).ok(),
        None => None,
    };

    #[cfg(test)]
    let url_fixture_mode = normalized_url
        .starts_with("https://example.test/fixture-")
        .then_some(normalized_url);
    #[cfg(not(test))]
    let url_fixture_mode: Option<&str> = None;

    let args = if url_fixture_mode.is_some() {
        vec![
            OsString::from("--exact"),
            OsString::from("process::tests::job_object_test_child_fixture"),
            OsString::from("--nocapture"),
        ]
    } else {
        yt_dlp_download_args_with_cookies_and_info(
            normalized_url,
            format_id,
            maximum_bytes,
            cookies_guard.as_ref().map(ScopedCookiesFile::path),
            info_json_guard.as_ref().map(ScopedInfoJsonFile::path),
        )
    };

    let mut environment = Vec::new();
    for name in ["SystemRoot", "WINDIR"] {
        if let Some(value) = std::env::var_os(name) {
            environment.push((OsString::from(name), value));
        }
    }
    environment.extend([
        (OsString::from("TEMP"), runtime.path().as_os_str().to_owned()),
        (OsString::from("TMP"), runtime.path().as_os_str().to_owned()),
        (OsString::from("PYTHONNOUSERSITE"), OsString::from("1")),
        (OsString::from("PYTHONDONTWRITEBYTECODE"), OsString::from("1")),
    ]);
    #[cfg(test)]
    if let Some(fixture_url) = url_fixture_mode {
        environment.push((OsString::from("FLUXNET_JOB_OBJECT_TEST_CHILD"), OsString::from("1")));
        environment.push((
            OsString::from("FLUXNET_JOB_OBJECT_TEST_FIXTURE_URL"),
            OsString::from(fixture_url),
        ));
        environment.push((
            OsString::from("FLUXNET_JOB_OBJECT_TEST_STREAM_ROLE"),
            OsString::from(stream_role),
        ));
    }
    #[cfg(not(test))]
    let _ = stream_role;

    let spec = ProcessSpec {
        executable: executable.to_path_buf(),
        args,
        working_directory: stream_stage.to_path_buf(),
        environment,
        timeout: VIDEO_DOWNLOAD_TIMEOUT,
        idle_timeout: Some(IDLE_TIMEOUT),
        stdout_limit: 64 * 1024,
        stderr_limit: 64 * 1024,
    };
    let progress_buffers =
        std::sync::Arc::new(std::sync::Mutex::new(ProgressLineBuffers::default()));
    let callback_buffers = std::sync::Arc::clone(&progress_buffers);
    let progress_callback = std::sync::Arc::clone(&on_progress);
    let handler: OutputHandler = std::sync::Arc::new(move |stream: ProcessStream, bytes: &[u8]| {
        let lines = match callback_buffers.lock() {
            Ok(mut buffers) => buffers.feed(stream, bytes),
            Err(_) => Vec::new(),
        };
        for line in lines {
            if let Some(progress) = parse_download_progress_line(&line) {
                progress_callback(progress);
            }
        }
    });
    let monitored = MonitoredOutput {
        directory: stream_stage.to_path_buf(),
        filename_prefix: "fluxnet-media.".into(),
        maximum_bytes,
    };
    let outcome = match run_supervised_with_output(&spec, control, handler, Some(monitored)) {
        Ok(outcome) => {
            if let Some(guard) = info_json_guard {
                let _ = guard.cleanup();
            }
            if let Some(guard) = cookies_guard {
                if guard.cleanup().is_err() {
                    let _ = runtime.cleanup();
                    return Err(VideoDownloadError::TemporaryCleanupFailed);
                }
            }
            outcome
        }
        Err(_) => {
            if let Some(guard) = info_json_guard {
                let _ = guard.cleanup();
            }
            if let Some(guard) = cookies_guard {
                let _ = guard.cleanup();
            }
            runtime.preserve_with_evidence("process_tree_shutdown_unconfirmed");
            return Err(VideoDownloadError::TemporaryCleanupFailed);
        }
    };
    if runtime.cleanup().is_err() {
        return Err(VideoDownloadError::TemporaryCleanupFailed);
    }
    match outcome {
        ProcessOutcome::Exited { code: 0, .. } => {}
        ProcessOutcome::Exited { code, stderr, .. } => {
            let (reason, _) = format_ytdlp_download_failure(code, &stderr.bytes);
            return Err(VideoDownloadError::ProcessFailedWithDetail { code, reason });
        }
        ProcessOutcome::Cancelled { .. } | ProcessOutcome::Paused { .. } => {
            return Err(VideoDownloadError::Cancelled);
        }
        ProcessOutcome::TimedOut { .. } => return Err(VideoDownloadError::TimedOut),
        ProcessOutcome::IdleTimedOut { .. } => return Err(VideoDownloadError::IdleTimedOut),
        ProcessOutcome::OutputLimitExceeded { .. } => {
            return Err(VideoDownloadError::OutputTooLarge);
        }
    }

    let entries = std::fs::read_dir(stream_stage).map_err(|_| VideoDownloadError::Filesystem)?;
    let files = entries
        .map(|entry| entry.map_err(|_| VideoDownloadError::Filesystem))
        .collect::<Result<Vec<_>, _>>()?;
    if files.len() != 1 {
        return Err(VideoDownloadError::InvalidMedia);
    }
    let file = &files[0];
    if !file
        .file_name()
        .to_string_lossy()
        .starts_with("fluxnet-media.")
    {
        return Err(VideoDownloadError::InvalidMedia);
    }
    let bytes = validate_regular_non_reparse_file(&file.path(), maximum_bytes)?;
    if bytes == 0 {
        return Err(VideoDownloadError::InvalidMedia);
    }
    Ok((file.path(), bytes))
}

#[cfg(windows)]
pub(crate) fn validate_selected_format(
    selected: &SelectedFormat,
) -> Result<(), VideoDownloadError> {
    if !matches!(selected.extension, "mp4" | "webm") {
        return Err(VideoDownloadError::NoMuxedMp4);
    }
    let expected_best = format!("best[ext={}]", selected.extension);
    if selected.selector == expected_best || valid_format_id(&selected.selector) {
        Ok(())
    } else {
        Err(VideoDownloadError::InvalidSelection)
    }
}

#[cfg(windows)]
pub(crate) fn selected_format_from_info(
    format_id: &str,
    container: &str,
) -> Result<SelectedFormat, VideoDownloadError> {
    let extension = if container.eq_ignore_ascii_case("mp4") {
        "mp4"
    } else if container.eq_ignore_ascii_case("webm") {
        "webm"
    } else {
        return Err(VideoDownloadError::NoMuxedMp4);
    };
    let selected = SelectedFormat {
        selector: format_id.to_owned(),
        extension,
    };
    validate_selected_format(&selected)?;
    Ok(selected)
}

#[cfg(windows)]
pub(crate) fn select_muxed_format(
    catalog: &VideoDiscovery,
    selection: &FormatSelection,
) -> Result<SelectedFormat, VideoDownloadError> {
    let compatible = |format: &DiscoveredFormat| {
        let container = format.container.as_deref().map(str::to_ascii_lowercase);
        matches!(container.as_deref(), Some("mp4" | "webm"))
            && format.video_codec.as_deref() != Some("none")
            && format.audio_codec.as_deref() != Some("none")
    };
    match selection {
        FormatSelection::BestAvailable => {
            for extension in ["mp4", "webm"] {
                if catalog.formats.iter().any(|format| {
                    compatible(format)
                        && format
                            .container
                            .as_deref()
                            .is_some_and(|container| container.eq_ignore_ascii_case(extension))
                }) {
                    return Ok(SelectedFormat {
                        selector: format!("best[ext={extension}]"),
                        extension,
                    });
                }
            }
            Err(VideoDownloadError::NoMuxedMp4)
        }
        FormatSelection::Exact(id) => {
            let format = catalog
                .formats
                .iter()
                .find(|format| &format.format_id == id)
                .ok_or(VideoDownloadError::InvalidSelection)?;
            if format.video_codec.as_deref() == Some("none")
                || format.audio_codec.as_deref() == Some("none")
            {
                return Err(VideoDownloadError::SplitStreamsUnsupported);
            }
            let extension = if format
                .container
                .as_deref()
                .is_some_and(|container| container.eq_ignore_ascii_case("mp4"))
            {
                "mp4"
            } else if format
                .container
                .as_deref()
                .is_some_and(|container| container.eq_ignore_ascii_case("webm"))
            {
                "webm"
            } else {
                return Err(VideoDownloadError::NoMuxedMp4);
            };
            if !valid_format_id(id) {
                return Err(VideoDownloadError::InvalidSelection);
            }
            Ok(SelectedFormat {
                selector: id.clone(),
                extension,
            })
        }
        FormatSelection::TargetHeight(_)
        | FormatSelection::AudioMp3
        | FormatSelection::AudioMp3High
        | FormatSelection::AudioOriginal
        | FormatSelection::AudioFlac
        | FormatSelection::AudioWav => {
            Err(VideoDownloadError::InvalidSelection)
        }
    }
}

#[cfg(windows)]
fn yt_dlp_download_args(
    url: &str,
    format_selector: &str,
    maximum_bytes: u64,
) -> Vec<std::ffi::OsString> {
    yt_dlp_download_args_with_cookies(url, format_selector, maximum_bytes, None)
}

#[cfg(windows)]
fn yt_dlp_download_args_with_cookies(
    url: &str,
    format_selector: &str,
    maximum_bytes: u64,
    cookies_file: Option<&Path>,
) -> Vec<std::ffi::OsString> {
    yt_dlp_download_args_with_cookies_and_info(url, format_selector, maximum_bytes, cookies_file, None)
}

#[cfg(windows)]
fn yt_dlp_download_args_with_cookies_and_info(
    url: &str,
    format_selector: &str,
    maximum_bytes: u64,
    cookies_file: Option<&Path>,
    info_json_file: Option<&Path>,
) -> Vec<std::ffi::OsString> {
    use std::ffi::OsString;
    let mut args = vec![
        OsString::from("--ignore-config"),
        OsString::from("--no-update"),
        OsString::from("--no-cache-dir"),
    ];
    if let Some(path) = cookies_file {
        args.push(OsString::from("--cookies"));
        args.push(path.as_os_str().to_owned());
    } else {
        args.push(OsString::from("--no-cookies"));
    }
    args.extend([
        OsString::from("--no-cookies-from-browser"),
        OsString::from("--no-playlist"),
        OsString::from("--socket-timeout"),
        OsString::from(SOCKET_TIMEOUT_SECS),
        OsString::from("--retries"),
        OsString::from("0"),
        OsString::from("--fragment-retries"),
        OsString::from("0"),
        OsString::from("--continue"),
        OsString::from("--part"),
        OsString::from("--no-write-info-json"),
        OsString::from("--no-write-thumbnail"),
        OsString::from("--no-write-subs"),
        OsString::from("--no-write-auto-subs"),
        OsString::from("--no-write-description"),
        OsString::from("--no-write-playlist-metafiles"),
        OsString::from("--quiet"),
        OsString::from("--newline"),
        OsString::from("--progress"),
        OsString::from("--progress-delta"),
        OsString::from("0.25"),
        OsString::from("--progress-template"),
        OsString::from(format!(
            "download:{PROGRESS_PREFIX}\t%(progress.status)s\t%(progress.downloaded_bytes)s\t%(progress.total_bytes)s\t%(progress.total_bytes_estimate)s\t%(progress.speed)s\t%(progress.eta)s"
        )),
        OsString::from("--max-filesize"),
        OsString::from(maximum_bytes.to_string()),
        OsString::from("--format"),
        OsString::from(format_selector),
        OsString::from("--output"),
        OsString::from("fluxnet-media.%(ext)s"),
    ]);
    if let Some(info_path) = info_json_file {
        args.push(OsString::from("--load-info-json"));
        args.push(info_path.as_os_str().to_owned());
    } else {
        args.push(OsString::from("--"));
        args.push(OsString::from(url));
    }
    args
}

fn parse_download_progress_line(line: &str) -> Option<VideoDownloadProgress> {
    let fields = line
        .strip_prefix(PROGRESS_PREFIX)?
        .strip_prefix('\t')?
        .split('\t')
        .collect::<Vec<_>>();
    if fields.len() != 6 {
        return None;
    }
    let downloaded_bytes = fields[1].parse::<u64>().ok()?;
    let total_bytes = fields[2]
        .parse::<u64>()
        .ok()
        .or_else(|| fields[3].parse::<u64>().ok())
        .filter(|value| *value > 0);
    let speed_bytes_per_second = parse_finite_nonnegative(fields[4]);
    let eta_seconds = parse_finite_nonnegative(fields[5]);
    let percent = total_bytes
        .map(|total| ((downloaded_bytes as f64 / total as f64) * 100.0).clamp(0.0, 99.9));
    Some(VideoDownloadProgress {
        downloaded_bytes,
        total_bytes,
        speed_bytes_per_second,
        eta_seconds,
        percent,
    })
}

fn parse_finite_nonnegative(value: &str) -> Option<f64> {
    value
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite() && *value >= 0.0)
}

#[cfg(windows)]
#[derive(Default)]
struct ProgressLineBuffers {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

#[cfg(windows)]
impl ProgressLineBuffers {
    fn feed(&mut self, stream: crate::process::ProcessStream, bytes: &[u8]) -> Vec<String> {
        let buffer = match stream {
            crate::process::ProcessStream::Stdout => &mut self.stdout,
            crate::process::ProcessStream::Stderr => &mut self.stderr,
        };
        let mut lines = Vec::new();
        for byte in bytes {
            if *byte == b'\n' {
                let line = String::from_utf8_lossy(buffer)
                    .trim_end_matches('\r')
                    .to_owned();
                if line.starts_with(PROGRESS_PREFIX) {
                    lines.push(line);
                }
                buffer.clear();
            } else if buffer.len() < 4096 {
                buffer.push(*byte);
            } else {
                buffer.clear();
            }
        }
        lines
    }
}

#[cfg(windows)]
fn prepare_download_file(
    outcome: crate::process::ProcessOutcome,
    stage: &Path,
    maximum_bytes: u64,
    expected_extension: &str,
) -> Result<(PathBuf, u64), VideoDownloadError> {
    use crate::process::ProcessOutcome;
    match outcome {
        ProcessOutcome::Exited { code: 0, .. } => {}
        ProcessOutcome::Exited { code, stderr, .. } => {
            let (reason, _) = format_ytdlp_download_failure(code, &stderr.bytes);
            return Err(VideoDownloadError::ProcessFailedWithDetail { code, reason });
        }
        ProcessOutcome::Cancelled { .. } | ProcessOutcome::Paused { .. } => {
            return Err(VideoDownloadError::Cancelled);
        }
        ProcessOutcome::TimedOut { .. } => return Err(VideoDownloadError::TimedOut),
        ProcessOutcome::IdleTimedOut { .. } => return Err(VideoDownloadError::IdleTimedOut),
        ProcessOutcome::OutputLimitExceeded { .. } => {
            return Err(VideoDownloadError::OutputTooLarge);
        }
    }
    let entries = std::fs::read_dir(stage).map_err(|_| VideoDownloadError::Filesystem)?;
    let files = entries
        .map(|entry| entry.map_err(|_| VideoDownloadError::Filesystem))
        .collect::<Result<Vec<_>, _>>()?;
    if files.len() != 1 {
        return Err(VideoDownloadError::InvalidMedia);
    }
    let file = &files[0];
    if !file
        .file_name()
        .to_string_lossy()
        .starts_with("fluxnet-media.")
    {
        return Err(VideoDownloadError::InvalidMedia);
    }
    let metadata =
        std::fs::symlink_metadata(file.path()).map_err(|_| VideoDownloadError::Filesystem)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x0400 != 0 {
            return Err(VideoDownloadError::InvalidMedia);
        }
    }
    if !metadata.is_file() || metadata.len() == 0 {
        return Err(VideoDownloadError::InvalidMedia);
    }
    if metadata.len() > maximum_bytes {
        return Err(VideoDownloadError::OutputTooLarge);
    }
    if file
        .path()
        .extension()
        .and_then(|value| value.to_str())
        .is_none_or(|ext| !ext.eq_ignore_ascii_case(expected_extension))
    {
        return Err(VideoDownloadError::InvalidMedia);
    }
    crate::download_manager::validate_ytdlp_media(&file.path())
        .map_err(|_| VideoDownloadError::InvalidMedia)?;
    Ok((file.path(), metadata.len()))
}

#[cfg(windows)]
fn create_transfer_link(source: &Path, parent: &Path) -> Result<PathBuf, VideoDownloadError> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    for _ in 0..32 {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let name = format!(".fluxnet-video-transfer-{}-{id}.tmp", std::process::id());
        let path = parent.join(name);
        match std::fs::hard_link(source, &path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => {
                if !path.exists() && std::fs::rename(source, &path).is_ok() {
                    return Ok(path);
                }
                return Err(VideoDownloadError::Filesystem);
            }
        }
    }
    Err(VideoDownloadError::Filesystem)
}

#[cfg(windows)]
fn validate_regular_non_reparse_file(
    path: &Path,
    maximum_bytes: u64,
) -> Result<u64, VideoDownloadError> {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

    let metadata = std::fs::symlink_metadata(path).map_err(|_| VideoDownloadError::Filesystem)?;
    if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(VideoDownloadError::InvalidMedia);
    }
    if metadata.len() > maximum_bytes {
        return Err(VideoDownloadError::OutputTooLarge);
    }
    Ok(metadata.len())
}

#[cfg(windows)]
fn move_file_replacing(source: &Path, target: &Path) -> Result<(), VideoDownloadError> {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

    if let Ok(metadata) = std::fs::symlink_metadata(target) {
        if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(VideoDownloadError::InvalidMedia);
        }
        std::fs::remove_file(target).map_err(|_| VideoDownloadError::Filesystem)?;
    }
    std::fs::rename(source, target).map_err(|_| VideoDownloadError::Filesystem)
}

#[cfg(windows)]
fn restore_partial_into_stage(
    partial_destination: &Path,
    staged_part_path: &Path,
    maximum_bytes: u64,
    restored_bytes: &mut u64,
) -> Result<(), VideoDownloadError> {
    match std::fs::symlink_metadata(partial_destination) {
        Ok(_) => {
            let bytes = validate_regular_non_reparse_file(partial_destination, maximum_bytes)?;
            if bytes == 0 {
                std::fs::remove_file(partial_destination)
                    .map_err(|_| VideoDownloadError::Filesystem)?;
                *restored_bytes = 0;
                return Ok(());
            }
            std::fs::rename(partial_destination, staged_part_path)
                .map_err(|_| VideoDownloadError::Filesystem)?;
            *restored_bytes = bytes;
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            *restored_bytes = 0;
            Ok(())
        }
        Err(_) => Err(VideoDownloadError::Filesystem),
    }
}

#[cfg(windows)]
fn persist_paused_partial_file(
    stage: &Path,
    partial_destination: &Path,
    maximum_bytes: u64,
    expected_extension: &str,
) -> Result<u64, VideoDownloadError> {
    let expected_part_name = format!("fluxnet-media.{expected_extension}.part");
    let expected_full_name = format!("fluxnet-media.{expected_extension}");
    let mut candidate: Option<PathBuf> = None;

    let entries = std::fs::read_dir(stage).map_err(|_| VideoDownloadError::Filesystem)?;
    for entry in entries {
        let entry = entry.map_err(|_| VideoDownloadError::Filesystem)?;
        let file_name = entry.file_name();
        let file_name = file_name.to_string_lossy();
        if file_name.eq_ignore_ascii_case(&expected_part_name)
            || file_name.eq_ignore_ascii_case(&expected_full_name)
        {
            if candidate.is_some() {
                return Err(VideoDownloadError::InvalidMedia);
            }
            candidate = Some(entry.path());
        } else {
            return Err(VideoDownloadError::InvalidMedia);
        }
    }

    let Some(staged_file) = candidate else {
        return Ok(0);
    };
    let bytes = validate_regular_non_reparse_file(&staged_file, maximum_bytes)?;
    if bytes == 0 {
        std::fs::remove_file(&staged_file).map_err(|_| VideoDownloadError::Filesystem)?;
        return Ok(0);
    }
    move_file_replacing(&staged_file, partial_destination)?;
    Ok(bytes)
}

#[cfg(windows)]
fn cleanup_stage_with_error(
    stage: RuntimeTempDir,
    error: VideoDownloadError,
) -> Result<VideoDownloadResult, VideoDownloadError> {
    if stage.cleanup().is_err() {
        Err(VideoDownloadError::TemporaryCleanupFailed)
    } else {
        Err(error)
    }
}

pub(crate) fn validate_public_page_url(raw: &str) -> Result<String, DiscoveryError> {
    let parsed = reqwest::Url::parse(raw).map_err(|_| DiscoveryError::InvalidUrl)?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(DiscoveryError::InvalidUrl);
    }
    let host = parsed
        .host_str()
        .unwrap_or_default()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return Err(DiscoveryError::InvalidUrl);
    }
    if let Ok(address) = host.parse::<IpAddr>() {
        let private = match address {
            IpAddr::V4(ip) => {
                ip.is_private()
                    || ip.is_loopback()
                    || ip.is_link_local()
                    || ip.is_unspecified()
                    || ip.is_multicast()
                    || ip.is_broadcast()
            }
            IpAddr::V6(ip) => {
                ip.is_loopback()
                    || ip.is_unspecified()
                    || ip.is_unique_local()
                    || ip.is_unicast_link_local()
                    || ip.is_multicast()
            }
        };
        if private {
            return Err(DiscoveryError::InvalidUrl);
        }
    }
    let mut parsed = parsed;
    strip_youtube_watch_playlist_params(&mut parsed, &host);
    Ok(parsed.to_string())
}

/// Strips single-video YouTube radio/playlist parameters (`list`, `index`,
/// `start_radio`, `pp`) from `/watch?v=...` URLs so yt-dlp does not spend extra
/// time parsing Mix/Radio metadata and pre-discovery cache keys stay stable.
fn strip_youtube_watch_playlist_params(parsed: &mut reqwest::Url, host: &str) {
    let is_youtube = host == "youtube.com" || host.ends_with(".youtube.com");
    if !is_youtube || !parsed.path().eq_ignore_ascii_case("/watch") {
        return;
    }
    let pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let has_video_id = pairs.iter().any(|(k, v)| k == "v" && !v.is_empty());
    if !has_video_id {
        return;
    }
    let had_playlist_param = pairs.iter().any(|(k, _)| {
        matches!(k.as_str(), "list" | "index" | "start_radio" | "pp")
    });
    if !had_playlist_param {
        return;
    }
    let kept: Vec<(String, String)> = pairs
        .into_iter()
        .filter(|(k, _)| !matches!(k.as_str(), "list" | "index" | "start_radio" | "pp"))
        .collect();
    parsed.query_pairs_mut().clear().extend_pairs(kept);
}

pub(crate) fn parse_discovery_json(bytes: &[u8]) -> Result<VideoDiscovery, DiscoveryError> {
    if bytes.len() > MAX_METADATA_BYTES {
        return Err(DiscoveryError::OutputTooLarge);
    }
    let root: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| DiscoveryError::InvalidJson)?;
    let object = root.as_object().ok_or(DiscoveryError::InvalidJson)?;
    if matches!(
        object.get("_type").and_then(|v| v.as_str()),
        Some("playlist" | "multi_video")
    ) {
        return Err(DiscoveryError::PlaylistNotSupported);
    }
    let raw_formats = object
        .get("formats")
        .and_then(|v| v.as_array())
        .ok_or(DiscoveryError::NoFormats)?;
    if raw_formats.is_empty() {
        return Err(DiscoveryError::NoFormats);
    }
    let bounded_formats = &raw_formats[..raw_formats.len().min(MAX_FORMATS)];
    let audio_exists = bounded_formats.iter().any(|format| {
        codec(format.get("vcodec")) == Some("none")
            && codec(format.get("acodec")).is_some_and(|v| v != "none")
    });
    let mut formats = Vec::with_capacity(bounded_formats.len());
    let mut ids = HashSet::with_capacity(bounded_formats.len());
    for format in bounded_formats {
        let Some(id) = format
            .get("format_id")
            .and_then(|v| v.as_str())
            .filter(|s| valid_format_id(s))
        else {
            continue;
        };
        if !ids.insert(id.to_owned()) {
            continue;
        }
        let width = format
            .get("width")
            .and_then(|v| v.as_u64())
            .and_then(|v| u32::try_from(v).ok());
        let height = format
            .get("height")
            .and_then(|v| v.as_u64())
            .and_then(|v| u32::try_from(v).ok());
        let video_codec = codec(format.get("vcodec"));
        let audio_codec = codec(format.get("acodec"));
        let has_video = video_codec.is_some_and(|v| v != "none");
        let has_audio = audio_codec.is_some_and(|v| v != "none");
        formats.push(DiscoveredFormat {
            format_id: id.chars().take(MAX_TEXT_CHARS).collect(),
            resolution: match (width, height) {
                (Some(w), Some(h)) => Some(format!("{w}x{h}")),
                _ => format
                    .get("resolution")
                    .and_then(|v| v.as_str())
                    .map(safe_text),
            },
            height,
            fps: format
                .get("fps")
                .and_then(|v| v.as_f64())
                .filter(|v| v.is_finite() && *v > 0.0),
            video_codec: video_codec.map(safe_text),
            audio_codec: audio_codec.map(safe_text),
            container: format.get("ext").and_then(|v| v.as_str()).map(safe_text),
            file_size: format
                .get("filesize")
                .or_else(|| format.get("filesize_approx"))
                .and_then(|v| v.as_u64()),
            has_video,
            has_audio,
            requires_separate_audio: has_video && !has_audio && audio_exists,
        });
    }
    if formats.is_empty() {
        return Err(DiscoveryError::NoFormats);
    }
    let title = object
        .get("title")
        .and_then(|v| v.as_str())
        .map(safe_title)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Untitled video".into());
    let extractor = object
        .get("extractor_key")
        .or_else(|| object.get("extractor"))
        .and_then(|v| v.as_str())
        .map(safe_text)
        .unwrap_or_else(|| "Unknown site".into());
    let duration_seconds = object
        .get("duration")
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite() && *v >= 0.0);
    Ok(VideoDiscovery {
        title,
        duration_seconds,
        extractor,
        formats,
        best_available: true,
        anonymous_fallback: false,
    })
}

fn codec(value: Option<&serde_json::Value>) -> Option<&str> {
    value
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())
}
fn valid_format_id(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && value.len() <= MAX_TEXT_CHARS
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
}
fn safe_text(value: &str) -> String {
    redact_metadata_text(value, MAX_TEXT_CHARS)
}
fn safe_title(value: &str) -> String {
    redact_metadata_text(value, MAX_TITLE_CHARS)
}

#[cfg(windows)]
fn strip_verbatim_drive_prefix(path: &Path) -> PathBuf {
    if let Some(text) = path.to_str() {
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            let bytes = rest.as_bytes();
            if bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && (bytes[2] == b'\\' || bytes[2] == b'/')
            {
                let stripped = PathBuf::from(rest);
                if stripped.is_absolute() {
                    return stripped;
                }
            }
        }
    }
    path.to_path_buf()
}

#[cfg(windows)]
#[derive(Clone, PartialEq, Eq)]
struct VerifiedYtdlpStamp {
    size: u64,
    last_write_time: u64,
    creation_time: u64,
}

#[cfg(windows)]
fn verified_ytdlp_cache()
-> &'static std::sync::Mutex<std::collections::HashMap<PathBuf, VerifiedYtdlpStamp>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<PathBuf, VerifiedYtdlpStamp>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

#[cfg(windows)]
pub(crate) fn verify_ytdlp_executable(candidate: &Path) -> Result<PathBuf, String> {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

    let initial_meta = std::fs::symlink_metadata(candidate)
        .map_err(|_| VERIFIED_YTDLP_UNAVAILABLE_MSG.to_owned())?;
    if !initial_meta.is_file()
        || initial_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || initial_meta.len() != VERIFIED_YTDLP_SIZE_BYTES
    {
        return Err(VERIFIED_YTDLP_UNAVAILABLE_MSG.into());
    }
    let canonical =
        std::fs::canonicalize(candidate).map_err(|_| VERIFIED_YTDLP_UNAVAILABLE_MSG.to_owned())?;
    let normalized = strip_verbatim_drive_prefix(&canonical);
    if !normalized.is_absolute() {
        return Err(VERIFIED_YTDLP_UNAVAILABLE_MSG.into());
    }
    let canonical_meta = std::fs::symlink_metadata(&normalized)
        .map_err(|_| VERIFIED_YTDLP_UNAVAILABLE_MSG.to_owned())?;
    if !canonical_meta.is_file()
        || canonical_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || canonical_meta.len() != VERIFIED_YTDLP_SIZE_BYTES
    {
        return Err(VERIFIED_YTDLP_UNAVAILABLE_MSG.into());
    }
    let stamp = VerifiedYtdlpStamp {
        size: canonical_meta.len(),
        last_write_time: canonical_meta.last_write_time(),
        creation_time: canonical_meta.creation_time(),
    };
    if let Ok(cache) = verified_ytdlp_cache().lock() {
        if cache.get(&normalized).is_some_and(|cached| cached == &stamp) {
            return Ok(normalized);
        }
    }
    let digest = sha256_file(&normalized, VERIFIED_YTDLP_SIZE_BYTES)
        .map_err(|_| VERIFIED_YTDLP_UNAVAILABLE_MSG.to_owned())?;
    if digest != VERIFIED_YTDLP_SHA256 {
        return Err(VERIFIED_YTDLP_UNAVAILABLE_MSG.into());
    }
    if let Ok(mut cache) = verified_ytdlp_cache().lock() {
        cache.insert(normalized.clone(), stamp);
    }
    Ok(normalized)
}

#[cfg(windows)]
pub(crate) fn trusted_tools_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("tools")
}

#[cfg(windows)]
pub(crate) fn collect_release_candidates_with_app_data(
    app_data_dir: Option<&Path>,
    resource_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(app_data_dir) = app_data_dir {
        candidates.push(trusted_tools_dir(app_data_dir).join("yt-dlp.exe"));
        candidates.push(app_data_dir.join("yt-dlp.exe"));
    }
    if let Some(resource_dir) = resource_dir {
        candidates.push(resource_dir.join("yt-dlp.exe"));
        candidates.push(resource_dir.join("binaries").join("yt-dlp.exe"));
        candidates.push(resource_dir.join("tools").join("yt-dlp.exe"));
    }
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(exe_dir) = current_exe.parent() {
            candidates.push(exe_dir.join("yt-dlp.exe"));
            candidates.push(exe_dir.join("tools").join("yt-dlp.exe"));
        }
    }
    candidates
}

#[cfg(windows)]
fn collect_trusted_release_candidates(app: Option<&tauri::AppHandle>) -> Vec<PathBuf> {
    use tauri::Manager;

    let app_data_dir = app.and_then(|app| app.path().app_data_dir().ok());
    let resource_dir = app.and_then(|app| app.path().resource_dir().ok());
    collect_release_candidates_with_app_data(app_data_dir.as_deref(), resource_dir.as_deref())
}

#[cfg(windows)]
fn collect_executable_candidates_for_profile(
    app: Option<&tauri::AppHandle>,
    allow_dev_candidates: bool,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(any(test, debug_assertions))]
    if allow_dev_candidates {
        for env_name in ["FLUXNET_YTDLP_REAL_EXE", "FLUXNET_YTDLP_EXE"] {
            if let Some(value) = std::env::var_os(env_name).filter(|v| !v.is_empty()) {
                candidates.push(PathBuf::from(value));
            }
        }
    }
    candidates.extend(collect_trusted_release_candidates(app));
    #[cfg(any(test, debug_assertions))]
    if allow_dev_candidates {
        if let Some(repo_root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
            candidates.push(
                repo_root
                    .join("experiments")
                    .join("media-engine-poc")
                    .join("test-tools")
                    .join("yt-dlp-2026.10.26")
                    .join("yt-dlp.exe"),
            );
            candidates.push(
                repo_root
                    .join("experiments")
                    .join("media-engine-poc")
                    .join("yt-dlp-2026.10.26.exe"),
            );
        }
    }
    #[cfg(not(any(test, debug_assertions)))]
    let _ = allow_dev_candidates;
    candidates
}

#[cfg(windows)]
pub(crate) fn resolve_verified_executable(
    app: Option<&tauri::AppHandle>,
) -> Result<PathBuf, String> {
    let candidates =
        collect_executable_candidates_for_profile(app, cfg!(any(test, debug_assertions)));
    resolve_verified_executable_from_candidates(&candidates)
}

#[cfg(windows)]
pub(crate) fn resolve_verified_executable_from_candidates(
    candidates: &[PathBuf],
) -> Result<PathBuf, String> {
    for candidate in candidates {
        if let Ok(verified) = verify_ytdlp_executable(candidate) {
            return Ok(verified);
        }
    }
    Err(VERIFIED_YTDLP_UNAVAILABLE_MSG.into())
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
fn sha256_compress(state: &mut [u32; 8], block: &[u8; 64]) {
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

#[cfg(windows)]
fn sha256_file(path: &Path, expected_bytes: u64) -> std::io::Result<[u8; 32]> {
    use std::io::Read;

    let mut file = std::fs::File::open(path)?;
    let mut state = SHA256_H0;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut tail = [0u8; 64];
    let mut tail_len = 0usize;
    let mut total_bytes = 0u64;

    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        total_bytes = total_bytes.saturating_add(read as u64);
        if total_bytes > expected_bytes {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "file exceeded expected size",
            ));
        }
        let mut slice = &buffer[..read];
        if tail_len > 0 {
            let needed = 64 - tail_len;
            if slice.len() >= needed {
                tail[tail_len..64].copy_from_slice(&slice[..needed]);
                sha256_compress(&mut state, &tail);
                tail_len = 0;
                slice = &slice[needed..];
            } else {
                tail[tail_len..tail_len + slice.len()].copy_from_slice(slice);
                tail_len += slice.len();
                slice = &[];
            }
        }
        let mut chunks = slice.chunks_exact(64);
        for chunk in &mut chunks {
            let block: &[u8; 64] = chunk.try_into().expect("64-byte chunk");
            sha256_compress(&mut state, block);
        }
        let remainder = chunks.remainder();
        if !remainder.is_empty() {
            tail[..remainder.len()].copy_from_slice(remainder);
            tail_len = remainder.len();
        }
    }

    if total_bytes != expected_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "file size did not match expected size",
        ));
    }

    tail[tail_len] = 0x80;
    tail[tail_len + 1..].fill(0);
    if tail_len + 1 > 56 {
        sha256_compress(&mut state, &tail);
        tail.fill(0);
    }
    let bit_len = total_bytes.wrapping_mul(8);
    tail[56..64].copy_from_slice(&bit_len.to_be_bytes());
    sha256_compress(&mut state, &tail);

    let mut out = [0u8; 32];
    for (i, word) in state.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    Ok(out)
}

fn redact_metadata_text(value: &str, max_chars: usize) -> String {
    const SECRET_KEYS: [&str; 9] = [
        "token=",
        "signature=",
        "sig=",
        "auth=",
        "authorization=",
        "expires=",
        "policy=",
        "jwt=",
        "key=",
    ];
    value
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .split_whitespace()
        .map(|word| {
            let lower = word.to_ascii_lowercase();
            if lower.contains("http://") || lower.contains("https://") {
                return "[URL redacted]".to_owned();
            }
            if let Some((key, _)) = word.split_once('=') {
                let normalized = key
                    .trim_matches(|c: char| matches!(c, '?' | '&' | ';' | ':'))
                    .to_ascii_lowercase();
                if SECRET_KEYS
                    .iter()
                    .any(|secret| secret.trim_end_matches('=') == normalized)
                {
                    return format!("{key}=[redacted]");
                }
            }
            word.to_owned()
        })
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    fn test_task_workspace(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "fluxnet-runtime-test-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&path).unwrap();
        path
    }

    #[cfg(windows)]
    #[test]
    fn runtime_cleanup_is_scoped_to_the_exclusively_created_task_directory() {
        let task_workspace = test_task_workspace("scope");
        let unrelated = task_workspace.join("_MEI123456");
        std::fs::create_dir(&unrelated).unwrap();
        std::fs::write(unrelated.join("keep.txt"), b"owned elsewhere").unwrap();

        let runtime = RuntimeTempDir::create(&task_workspace).unwrap();
        assert!(
            runtime
                .path()
                .starts_with(std::fs::canonicalize(&task_workspace).unwrap())
        );
        let mei = runtime.path().join("_MEI654321");
        std::fs::create_dir(&mei).unwrap();
        std::fs::write(mei.join("payload.bin"), b"fixture extraction").unwrap();
        runtime.cleanup().unwrap();

        assert!(unrelated.join("keep.txt").is_file());
        assert_eq!(std::fs::read_dir(&task_workspace).unwrap().count(), 1);
        std::fs::remove_dir_all(task_workspace).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn runtime_cleanup_fails_closed_and_retains_safe_evidence_if_path_changes() {
        let task_workspace = test_task_workspace("evidence");
        let runtime = RuntimeTempDir::create(&task_workspace).unwrap();
        let path = runtime.path().to_path_buf();
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, b"replacement owned by test").unwrap();

        assert!(runtime.cleanup().is_err());
        let entries = std::fs::read_dir(&task_workspace)
            .unwrap()
            .map(Result::unwrap)
            .collect::<Vec<_>>();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().any(|entry| {
            std::fs::canonicalize(entry.path()).unwrap_or_else(|_| entry.path()) == path
        }));
        let marker = entries
            .iter()
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".cleanup-warning.txt")
            })
            .expect("cleanup warning evidence should be retained");
        let content = std::fs::read_to_string(marker.path()).unwrap();
        assert!(content.contains("runtime_workspace=.fluxnet-yt-dlp-runtime-"));
        assert!(content.contains("cleanup_failed=InvalidInput"));
        std::fs::remove_dir_all(task_workspace).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn unconfirmed_process_tree_shutdown_preserves_runtime_and_warning_evidence() {
        let task_workspace = test_task_workspace("unconfirmed");
        let mut runtime = RuntimeTempDir::create(&task_workspace).unwrap();
        let mei = runtime.path().join("_MEI123456");
        std::fs::create_dir(&mei).unwrap();
        std::fs::write(mei.join("payload.bin"), b"fixture extraction").unwrap();
        runtime.preserve_with_evidence("process_tree_shutdown_unconfirmed");

        assert!(mei.join("payload.bin").is_file());
        let marker = std::fs::read_dir(&task_workspace)
            .unwrap()
            .map(Result::unwrap)
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".cleanup-warning.txt")
            })
            .expect("shutdown uncertainty evidence should be retained");
        let content = std::fs::read_to_string(marker.path()).unwrap();
        assert!(content.contains("process_tree_shutdown_unconfirmed"));
        std::fs::remove_dir_all(task_workspace).unwrap();
    }

    #[test]
    fn discovery_and_format_selection_types_round_trip_through_tauri_ipc_json() {
        let catalog = parse_discovery_json(SAMPLE).unwrap();
        let muxed = retain_muxed_formats(catalog).unwrap();
        assert_eq!(muxed.formats.len(), 1);
        assert_eq!(muxed.formats[0].format_id, "muxed");
        assert!(muxed.best_available);

        let serialized_catalog = serde_json::to_string(&muxed).unwrap();
        assert!(serialized_catalog.contains("\"formatId\":\"muxed\""));
        assert!(serialized_catalog.contains("\"bestAvailable\":true"));
        assert!(!serialized_catalog.contains("yt-dlp"));
        let deserialized_catalog: VideoDiscovery =
            serde_json::from_str(&serialized_catalog).unwrap();
        assert_eq!(deserialized_catalog, muxed);

        let best_json = serde_json::to_string(&FormatSelection::BestAvailable).unwrap();
        assert_eq!(best_json, "\"bestAvailable\"");
        assert_eq!(
            serde_json::from_str::<FormatSelection>(&best_json).unwrap(),
            FormatSelection::BestAvailable
        );
        assert_eq!(
            serde_json::from_str::<FormatSelection>("\"BestAvailable\"").unwrap(),
            FormatSelection::BestAvailable
        );

        let exact = FormatSelection::Exact("muxed".into());
        let exact_json = serde_json::to_string(&exact).unwrap();
        assert_eq!(exact_json, "{\"exact\":\"muxed\"}");
        assert_eq!(
            serde_json::from_str::<FormatSelection>(&exact_json).unwrap(),
            exact
        );
        assert_eq!(
            serde_json::from_str::<FormatSelection>("{\"Exact\":\"muxed\"}").unwrap(),
            exact
        );
    }

    #[cfg(windows)]
    #[test]
    fn discover_muxed_in_workspace_filters_split_streams_and_cleans_private_task_dir() {
        let exe = std::env::current_exe().unwrap();
        let base_dir = unique_workspace("muxed-command");
        let prefix = [
            "--exact",
            "process::tests::job_object_test_child_fixture",
            "--nocapture",
        ]
        .into_iter()
        .map(std::ffi::OsString::from)
        .collect::<Vec<_>>();

        let split_only_err = discover_muxed_in_workspace_with_test_hooks(
            &exe,
            &base_dir,
            "https://example.test/video",
            &DownloadTaskControl::default(),
            Duration::from_secs(5),
            MAX_METADATA_BYTES,
            prefix.clone(),
            Some("yt-dlp-json"),
        )
        .unwrap_err();
        assert_eq!(split_only_err, VideoDownloadError::NoMuxedMp4.to_string());
        assert_eq!(std::fs::read_dir(&base_dir).unwrap().count(), 0);

        let discovered = discover_muxed_in_workspace_with_test_hooks(
            &exe,
            &base_dir,
            "https://example.test/video",
            &DownloadTaskControl::default(),
            Duration::from_secs(5),
            MAX_METADATA_BYTES,
            prefix,
            Some("yt-dlp-json-muxed"),
        )
        .expect("muxed workspace discovery should succeed");

        assert_eq!(discovered.title, "Fixture video");
        assert_eq!(discovered.formats.len(), 1);
        assert_eq!(discovered.formats[0].format_id, "muxed720");
        assert!(discovered.formats.iter().all(is_muxed_mp4_or_webm));
        assert!(!discovered.formats.iter().any(|f| f.requires_separate_audio));
        assert_eq!(
            std::fs::read_dir(&base_dir).unwrap().count(),
            0,
            "private per-discovery task workspace must be cleaned up"
        );
        std::fs::remove_dir(base_dir).unwrap();
    }

    #[test]
    fn retain_downloadable_formats_accepts_split_only_catalog_and_selects_split_plan() {
        let split_only_json = r#"{
            "title": "Split DASH Video",
            "duration": 19.06,
            "formats": [
                {
                    "format_id": "133",
                    "ext": "mp4",
                    "height": 240,
                    "vcodec": "avc1.4D400C",
                    "acodec": "none",
                    "filesize": 422930
                },
                {
                    "format_id": "140",
                    "ext": "m4a",
                    "vcodec": "none",
                    "acodec": "mp4a.40.2",
                    "filesize": 302040
                }
            ]
        }"#;
        let parsed =
            parse_discovery_json(split_only_json.as_bytes()).expect("valid split-only JSON");
        let retained = retain_downloadable_formats(parsed)
            .expect("split-only catalog with valid bestvideo+bestaudio must pass discovery");
        assert!(retained.best_available);
        assert_eq!(retained.formats.len(), 2);

        let plan = select_download_plan(&retained, &FormatSelection::BestAvailable)
            .expect("retained split-only catalog must select a split download plan");
        assert_eq!(
            plan,
            DownloadPlan::Split(SplitFormatSelection {
                video_format_id: "133".into(),
                audio_format_id: "140".into(),
                container: "mp4".into(),
            })
        );

        // Catalog with video-only and no audio stream must still fail closed.
        let video_only_json = r#"{
            "title": "Video Only",
            "formats": [
                {
                    "format_id": "133",
                    "ext": "mp4",
                    "height": 240,
                    "vcodec": "avc1.4D400C",
                    "acodec": "none"
                }
            ]
        }"#;
        let video_only = parse_discovery_json(video_only_json.as_bytes()).unwrap();
        assert_eq!(
            retain_downloadable_formats(video_only).unwrap_err(),
            VideoDownloadError::NoMuxedMp4
        );
    }

    #[cfg(windows)]
    #[test]
    fn verified_executable_resolver_rejects_unverified_binaries_and_never_leaks_paths() {
        let dir = unique_workspace("verify-exe");
        let fake_exe = dir.join("yt-dlp.exe");
        std::fs::write(&fake_exe, b"unverified binary bytes").unwrap();

        let err = verify_ytdlp_executable(&fake_exe).unwrap_err();
        assert_eq!(err, VERIFIED_YTDLP_UNAVAILABLE_MSG);
        assert!(!err.contains("yt-dlp.exe"));
        assert!(
            !err.contains(&dir.to_string_lossy().as_ref()),
            "error must not expose filesystem paths"
        );

        let missing_err =
            resolve_verified_executable_from_candidates(&[fake_exe, dir.join("missing.exe")])
                .unwrap_err();
        assert_eq!(missing_err, VERIFIED_YTDLP_UNAVAILABLE_MSG);
        std::fs::remove_dir_all(dir).unwrap();

        // Part 10: Release-profile trusted tools directory resolves a valid pinned binary
        // and fails closed on a tampered binary (never falls back to unverified).
        let app_data = unique_workspace("trusted-tools-release");
        let tools_dir = trusted_tools_dir(&app_data);
        std::fs::create_dir_all(&tools_dir).unwrap();
        let release_candidates_with_tools =
            collect_release_candidates_with_app_data(Some(&app_data), None);
        assert_eq!(release_candidates_with_tools[0], tools_dir.join("yt-dlp.exe"));
        assert!(release_candidates_with_tools.iter().all(|path| {
            let lower = path.to_string_lossy().to_ascii_lowercase();
            !lower.contains("experiments") && !lower.contains("media-engine-poc")
        }));

        if let Ok(real_pinned) = resolve_verified_executable(None) {
            let installed = tools_dir.join("yt-dlp.exe");
            std::fs::copy(&real_pinned, &installed).unwrap();
            let resolved =
                resolve_verified_executable_from_candidates(&release_candidates_with_tools)
                    .expect("valid pinned yt-dlp in trusted tools dir must resolve in release profile");
            assert_eq!(
                resolved,
                strip_verbatim_drive_prefix(&std::fs::canonicalize(&installed).unwrap())
            );

            // Tamper with the binary in the trusted tools directory -> must fail closed.
            std::fs::write(&installed, b"tampered-ytdlp-binary").unwrap();
            let tampered_err =
                resolve_verified_executable_from_candidates(&release_candidates_with_tools)
                    .unwrap_err();
            assert_eq!(tampered_err, VERIFIED_YTDLP_UNAVAILABLE_MSG);
            assert!(tampered_err.contains("yt-dlp"));
            assert!(tampered_err.contains(YTDLP_DOWNLOAD_URL));
            assert!(tampered_err.contains(VERIFIED_YTDLP_SHA256_HEX));
        }
        std::fs::remove_dir_all(&app_data).unwrap();

        if let Ok(resolved) = resolve_verified_executable(None) {
            assert!(resolved.is_absolute());
            assert!(resolved.is_file());
            assert_eq!(
                std::fs::metadata(&resolved).unwrap().len(),
                VERIFIED_YTDLP_SIZE_BYTES
            );
        }

        // Gap 3: Release-profile candidate list excludes experiments/PoC and env overrides,
        // whereas test/debug candidate list retains them.
        let release_candidates = collect_executable_candidates_for_profile(None, false);
        assert!(
            !release_candidates.is_empty(),
            "release profile should still check exe-adjacent trusted paths"
        );
        assert!(
            release_candidates.iter().all(|path| {
                let text = path.to_string_lossy().to_ascii_lowercase();
                !text.contains("experiments") && !text.contains("media-engine-poc")
            }),
            "release candidates must not contain dev/PoC experiments paths: {release_candidates:?}"
        );

        let dev_candidates = collect_executable_candidates_for_profile(None, true);
        assert!(
            dev_candidates.iter().any(|path| {
                let text = path.to_string_lossy();
                text.contains("experiments") && text.contains("media-engine-poc")
            }),
            "test/debug candidates must retain experiments/media-engine-poc paths"
        );
    }

    const SAMPLE: &[u8] = br#"{"title":"Demo","duration":12.5,"extractor":"Example","extractor_key":"ExampleSite","webpage_url":"https://example.test/v?token=SECRET","formats":[{"format_id":"v1080","width":1920,"height":1080,"fps":60,"vcodec":"avc1.640028","acodec":"none","ext":"mp4","filesize":1234,"url":"https://cdn.test/a?signature=SECRET"},{"format_id":"a","vcodec":"none","acodec":"mp4a.40.2","ext":"m4a"},{"format_id":"muxed","height":720,"vcodec":"vp9","acodec":"opus","ext":"webm"}]}"#;

    #[test]
    fn parses_dynamic_formats_and_does_not_expose_signed_urls() {
        let result = parse_discovery_json(SAMPLE).unwrap();
        assert_eq!(result.title, "Demo");
        assert_eq!(result.extractor, "ExampleSite");
        assert!(result.best_available);
        assert!(
            result
                .validate_selection(&FormatSelection::BestAvailable)
                .is_ok()
        );
        assert!(
            result
                .validate_selection(&FormatSelection::Exact("v1080".into()))
                .is_ok()
        );
        assert!(
            result
                .validate_selection(&FormatSelection::Exact("missing".into()))
                .is_err()
        );
        assert_eq!(result.formats.len(), 3);
        assert_eq!(result.formats[0].height, Some(1080));
        assert_eq!(result.formats[0].fps, Some(60.0));
        assert_eq!(result.formats[0].file_size, Some(1234));
        assert!(result.formats[0].requires_separate_audio);
        assert!(!result.formats[2].requires_separate_audio);
        let public_json = serde_json::to_string(&result).unwrap();
        assert!(!public_json.contains("SECRET"));
        assert!(!public_json.contains("signature"));
        assert!(!public_json.contains("webpage_url"));
    }

    #[test]
    fn metadata_text_redacts_embedded_urls_and_signature_parameters() {
        let input = br#"{"title":"Clip https://cdn.test/v?signature=SECRET token=ABC","formats":[{"format_id":"1","vcodec":"avc1","acodec":"aac"}]}"#;
        let parsed = parse_discovery_json(input).unwrap();
        assert!(!parsed.title.contains("SECRET"));
        assert!(!parsed.title.contains("ABC"));
        assert!(parsed.title.contains("[URL redacted]"));
    }

    #[test]
    fn parses_machine_readable_progress_and_normalizes_unknown_estimates() {
        let parsed =
            parse_download_progress_line("FLUXNET_PROGRESS\tdownloading\t25\t100\t120\t12.5\t6")
                .unwrap();
        assert_eq!(parsed.downloaded_bytes, 25);
        assert_eq!(parsed.total_bytes, Some(100));
        assert_eq!(parsed.speed_bytes_per_second, Some(12.5));
        assert_eq!(parsed.eta_seconds, Some(6.0));
        assert_eq!(parsed.percent, Some(25.0));

        let unknown =
            parse_download_progress_line("FLUXNET_PROGRESS\tdownloading\t7\tNA\tNA\tNA\tNA")
                .unwrap();
        assert_eq!(unknown.downloaded_bytes, 7);
        assert_eq!(unknown.total_bytes, None);
        assert_eq!(unknown.percent, None);
        assert!(parse_download_progress_line("ordinary yt-dlp output").is_none());
        assert!(parse_download_progress_line("FLUXNET_PROGRESS\tbad").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn media_download_selection_never_substitutes_or_uses_split_streams() {
        let catalog = parse_discovery_json(SAMPLE).unwrap();
        let mut without_muxed = catalog.clone();
        without_muxed
            .formats
            .retain(|format| format.format_id != "muxed");
        assert_eq!(
            select_muxed_format(&without_muxed, &FormatSelection::BestAvailable),
            Err(VideoDownloadError::NoMuxedMp4)
        );
        assert_eq!(
            select_muxed_format(&catalog, &FormatSelection::Exact("v1080".into())),
            Err(VideoDownloadError::SplitStreamsUnsupported)
        );
        assert_eq!(
            select_muxed_format(&catalog, &FormatSelection::Exact("missing".into())),
            Err(VideoDownloadError::InvalidSelection)
        );
        let mut with_muxed_mp4 = catalog.clone();
        with_muxed_mp4.formats.push(DiscoveredFormat {
            format_id: "muxed-mp4".into(),
            resolution: Some("640x360".into()),
            height: Some(360),
            fps: Some(30.0),
            video_codec: Some("avc1".into()),
            audio_codec: Some("mp4a".into()),
            container: Some("mp4".into()),
            file_size: None,
            has_video: true,
            has_audio: true,
            requires_separate_audio: false,
        });
        assert_eq!(
            select_muxed_format(&with_muxed_mp4, &FormatSelection::BestAvailable)
                .unwrap()
                .selector,
            "best[ext=mp4]"
        );
        assert_eq!(
            select_muxed_format(&catalog, &FormatSelection::BestAvailable)
                .unwrap()
                .selector,
            "best[ext=webm]"
        );
        assert_eq!(
            select_muxed_format(&with_muxed_mp4, &FormatSelection::Exact("muxed-mp4".into()))
                .unwrap(),
            SelectedFormat {
                selector: "muxed-mp4".into(),
                extension: "mp4"
            }
        );

        // Gap 4: Reject any format_id starting with '-' (option-like strings) across all entry points.
        for bad_id in ["-best", "--help", "--cookies", "-f", "-"] {
            assert!(
                !valid_format_id(bad_id),
                "format_id starting with '-' must be rejected: {bad_id}"
            );
            assert_eq!(
                selected_format_from_info(bad_id, "mp4"),
                Err(VideoDownloadError::InvalidSelection)
            );
            let mut injected = with_muxed_mp4.clone();
            injected.formats.push(DiscoveredFormat {
                format_id: bad_id.into(),
                resolution: Some("1280x720".into()),
                height: Some(720),
                fps: Some(30.0),
                video_codec: Some("avc1".into()),
                audio_codec: Some("mp4a".into()),
                container: Some("mp4".into()),
                file_size: None,
                has_video: true,
                has_audio: true,
                requires_separate_audio: false,
            });
            assert_eq!(
                select_muxed_format(&injected, &FormatSelection::Exact(bad_id.into())),
                Err(VideoDownloadError::InvalidSelection)
            );
        }
        let dash_json = br#"{"title":"OptionId","formats":[{"format_id":"-best","vcodec":"avc1","acodec":"mp4a","ext":"mp4"},{"format_id":"--help","vcodec":"avc1","acodec":"mp4a","ext":"mp4"}]}"#;
        assert_eq!(
            parse_discovery_json(dash_json).unwrap_err(),
            DiscoveryError::NoFormats
        );
    }

    #[cfg(windows)]
    #[test]
    fn split_format_selection_falls_back_when_no_muxed_and_rejects_option_ids() {
        let split_only_json = br#"{"title":"DASH Reel","duration":18.0,"extractor_key":"Instagram","formats":[
            {"format_id":"-evil","width":3840,"height":2160,"vcodec":"avc1","acodec":"none","ext":"mp4","filesize":99999},
            {"format_id":"--help","vcodec":"none","acodec":"mp4a.40.2","ext":"m4a","filesize":99999},
            {"format_id":"136","width":1280,"height":720,"fps":30,"vcodec":"avc1.64001f","acodec":"none","ext":"mp4","filesize":2000},
            {"format_id":"137","width":1920,"height":1080,"fps":60,"vcodec":"avc1.640028","acodec":"none","ext":"mp4","filesize":5000},
            {"format_id":"140","vcodec":"none","acodec":"mp4a.40.2","ext":"m4a","filesize":1200}
        ]}"#;
        let catalog = parse_discovery_json(split_only_json).unwrap();
        assert_eq!(
            select_muxed_format(&catalog, &FormatSelection::BestAvailable),
            Err(VideoDownloadError::NoMuxedMp4)
        );
        assert_eq!(
            select_download_plan(&catalog, &FormatSelection::BestAvailable).unwrap(),
            DownloadPlan::Split(SplitFormatSelection {
                video_format_id: "137".into(),
                audio_format_id: "140".into(),
                container: "mp4",
            })
        );
        assert_eq!(
            select_download_plan(&catalog, &FormatSelection::Exact("136".into())).unwrap(),
            DownloadPlan::Split(SplitFormatSelection {
                video_format_id: "136".into(),
                audio_format_id: "140".into(),
                container: "mp4",
            })
        );
        assert_eq!(
            select_download_plan(&catalog, &FormatSelection::Exact("-evil".into())),
            Err(VideoDownloadError::InvalidSelection)
        );
        assert_eq!(
            select_download_plan(&catalog, &FormatSelection::Exact("--help".into())),
            Err(VideoDownloadError::InvalidSelection)
        );

        // When a muxed format exists, muxed remains preferred over split fallback.
        let mut with_muxed = catalog;
        with_muxed.formats.push(DiscoveredFormat {
            format_id: "18".into(),
            resolution: Some("640x360".into()),
            height: Some(360),
            fps: Some(30.0),
            video_codec: Some("avc1".into()),
            audio_codec: Some("mp4a".into()),
            container: Some("mp4".into()),
            file_size: Some(1500),
            has_video: true,
            has_audio: true,
            requires_separate_audio: false,
        });
        assert_eq!(
            select_download_plan(&with_muxed, &FormatSelection::BestAvailable).unwrap(),
            DownloadPlan::Muxed(SelectedFormat {
                selector: "best[ext=mp4]".into(),
                extension: "mp4",
            })
        );
    }

    #[test]
    fn rejects_malformed_missing_formats_and_playlists() {
        assert_eq!(
            parse_discovery_json(b"{").unwrap_err(),
            DiscoveryError::InvalidJson
        );
        assert_eq!(
            parse_discovery_json(br#"{"title":"x"}"#).unwrap_err(),
            DiscoveryError::NoFormats
        );
        assert_eq!(
            parse_discovery_json(br#"{"_type":"playlist","formats":[{}]}"#).unwrap_err(),
            DiscoveryError::PlaylistNotSupported
        );
        assert_eq!(
            parse_discovery_json(&vec![b'x'; MAX_METADATA_BYTES + 1]).unwrap_err(),
            DiscoveryError::OutputTooLarge
        );
    }

    #[test]
    fn rejects_non_public_url_forms_without_echoing_input() {
        for url in [
            "file:///video.mp4",
            "https://user:pass@example.test/v",
            "http://127.0.0.1/video",
            "http://localhost/v",
            "http://192.168.1.2/v",
        ] {
            assert_eq!(
                validate_public_page_url(url).unwrap_err(),
                DiscoveryError::InvalidUrl
            );
        }
        assert!(validate_public_page_url("https://example.test/watch?v=123&sig=secret").is_ok());
    }

    #[test]
    fn yt_dlp_invocation_is_explicitly_metadata_only_and_uncredentialed() {
        let args = yt_dlp_metadata_args("https://example.test/watch?v=1");
        let args = args
            .iter()
            .map(|arg| arg.to_string_lossy())
            .collect::<Vec<_>>();
        for required in [
            "--ignore-config",
            "--no-update",
            "--no-cache-dir",
            "--no-cookies",
            "--no-cookies-from-browser",
            "--no-playlist",
            "--socket-timeout",
            "30",
            "--retries",
            "--fragment-retries",
            "--skip-download",
            "--dump-single-json",
            "--no-write-info-json",
            "--no-write-thumbnail",
            "--no-write-subs",
            "--no-write-auto-subs",
            "--no-write-description",
            "--no-write-playlist-metafiles",
            "--",
        ] {
            assert!(
                args.iter().any(|arg| arg == required),
                "missing safety option {required}"
            );
        }
        assert!(
            args.windows(2)
                .any(|pair| pair[0] == "--retries" && pair[1] == "0"),
            "metadata args must pass --retries 0"
        );
        assert!(
            args.windows(2)
                .any(|pair| pair[0] == "--fragment-retries" && pair[1] == "0"),
            "metadata args must pass --fragment-retries 0"
        );
        assert_eq!(
            args.last().map(|s| s.as_ref()),
            Some("https://example.test/watch?v=1")
        );
        assert_eq!(args.iter().filter(|arg| arg.as_ref() == "--").count(), 1);
        assert!(!args.iter().any(|arg| arg.starts_with("--cookies")));
    }

    #[cfg(windows)]
    #[test]
    fn yt_dlp_download_args_enable_continue_and_part_without_sidecars() {
        let args = yt_dlp_download_args("https://example.test/watch?v=1", "best[ext=mp4]", 1024);
        let args = args
            .iter()
            .map(|arg| arg.to_string_lossy())
            .collect::<Vec<_>>();
        for required in [
            "--ignore-config",
            "--no-update",
            "--no-cache-dir",
            "--no-cookies",
            "--no-cookies-from-browser",
            "--no-playlist",
            "--socket-timeout",
            "30",
            "--retries",
            "--fragment-retries",
            "--continue",
            "--part",
            "--no-write-info-json",
            "--no-write-thumbnail",
            "--no-write-subs",
            "--no-write-auto-subs",
            "--no-write-description",
            "--no-write-playlist-metafiles",
            "--",
        ] {
            assert!(
                args.iter().any(|arg| arg == required),
                "missing required download option {required}"
            );
        }
        assert!(
            args.windows(2)
                .any(|pair| pair[0] == "--retries" && pair[1] == "0"),
            "download args must pass --retries 0"
        );
        assert!(
            args.windows(2)
                .any(|pair| pair[0] == "--fragment-retries" && pair[1] == "0"),
            "download args must pass --fragment-retries 0"
        );
        assert_eq!(
            args.last().map(|s| s.as_ref()),
            Some("https://example.test/watch?v=1")
        );
    }

    #[cfg(windows)]
    fn muxed_mp4_catalog() -> VideoDiscovery {
        let mut catalog = parse_discovery_json(SAMPLE).unwrap();
        catalog.formats.push(DiscoveredFormat {
            format_id: "muxed-mp4".into(),
            resolution: Some("1280x720".into()),
            height: Some(720),
            fps: Some(30.0),
            video_codec: Some("avc1".into()),
            audio_codec: Some("mp4a".into()),
            container: Some("mp4".into()),
            file_size: Some(1024),
            has_video: true,
            has_audio: true,
            requires_separate_audio: false,
        });
        catalog
    }

    #[cfg(windows)]
    #[test]
    fn pause_persists_partial_file_cleans_mei_runtime_and_resumes_to_valid_mp4() {
        use std::sync::{Arc, Mutex};

        let exe = std::env::current_exe().unwrap();
        let workspace = unique_workspace("pause-resume");
        let destination = workspace.join("video.mp4");
        let partial = crate::download_manager::partial_path(&destination);
        let catalog = muxed_mp4_catalog();
        let prefix = vec![
            std::ffi::OsString::from("--exact"),
            std::ffi::OsString::from("process::tests::job_object_test_child_fixture"),
            std::ffi::OsString::from("--nocapture"),
        ];

        // 1. Run download until first progress callback (after child writes 32-byte .part and _MEI dir), then request pause.
        let control = Arc::new(DownloadTaskControl::default());
        let control_for_progress = Arc::clone(&control);
        let seen_progress = Arc::new(Mutex::new(Vec::new()));
        let seen_for_cb = Arc::clone(&seen_progress);
        let pause_prefix = prefix.clone();
        let pause_result = download_video_with_test_hooks(
            &exe,
            "https://example.test/video",
            &destination,
            &catalog,
            &FormatSelection::Exact("muxed-mp4".into()),
            &control,
            1024 * 1024,
            Duration::from_secs(10),
            pause_prefix,
            Some("yt-dlp-download-pause"),
            Arc::new(move |progress| {
                seen_for_cb.lock().unwrap().push(progress);
                control_for_progress.request_pause();
            }),
        );

        assert_eq!(
            pause_result,
            Err(VideoDownloadError::Paused {
                downloaded_bytes: 32
            })
        );
        assert!(!destination.exists());
        assert!(partial.is_file());
        assert_eq!(
            std::fs::read(&partial).unwrap(),
            b"PARTIAL_MP4_PREFIX_BYTES_32_____"
        );

        // Verify no stage or _MEI runtime directory remains in workspace—only the partial file.
        let remaining_entries = std::fs::read_dir(&workspace)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(remaining_entries, vec![partial.clone()]);

        // 2. Resume download: retained partial file is moved into fresh stage as fluxnet-media.mp4.part,
        // completed by child, strictly validated as a muxed MP4, and committed to destination.
        let resume_control = DownloadTaskControl::default();
        let resume_result = download_video_with_test_hooks(
            &exe,
            "https://example.test/video",
            &destination,
            &catalog,
            &FormatSelection::Exact("muxed-mp4".into()),
            &resume_control,
            1024 * 1024,
            Duration::from_secs(10),
            prefix,
            Some("yt-dlp-download-resume"),
            Arc::new(|_| {}),
        )
        .expect("resumed download should complete and pass strict MP4 validation");

        assert!(destination.is_file());
        assert!(!partial.exists());
        assert_eq!(
            resume_result.bytes,
            std::fs::metadata(&destination).unwrap().len()
        );
        crate::download_manager::validate_ytdlp_media(&destination).unwrap();

        let final_entries = std::fs::read_dir(&workspace)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(final_entries, vec!["video.mp4".to_owned()]);

        std::fs::remove_dir_all(workspace).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn rejects_invalid_or_oversized_partial_files_and_corrupted_range_resumes() {
        use std::sync::Arc;

        let exe = std::env::current_exe().unwrap();
        let workspace = unique_workspace("invalid-partial");
        let destination = workspace.join("video.mp4");
        let partial = crate::download_manager::partial_path(&destination);
        let catalog = muxed_mp4_catalog();
        let prefix = vec![
            std::ffi::OsString::from("--exact"),
            std::ffi::OsString::from("process::tests::job_object_test_child_fixture"),
            std::ffi::OsString::from("--nocapture"),
        ];

        // 1. Oversized partial file on resume is rejected before spawning yt-dlp.
        std::fs::write(&partial, [b'A'; 65]).unwrap();
        let err = download_video_with_test_hooks(
            &exe,
            "https://example.test/video",
            &destination,
            &catalog,
            &FormatSelection::Exact("muxed-mp4".into()),
            &DownloadTaskControl::default(),
            64,
            Duration::from_secs(5),
            prefix.clone(),
            Some("yt-dlp-download-resume"),
            Arc::new(|_| {}),
        )
        .unwrap_err();
        assert_eq!(err, VideoDownloadError::OutputTooLarge);
        std::fs::remove_file(&partial).unwrap();

        // 2. Directory at partial_path is rejected as InvalidMedia.
        std::fs::create_dir(&partial).unwrap();
        let err = download_video_with_test_hooks(
            &exe,
            "https://example.test/video",
            &destination,
            &catalog,
            &FormatSelection::Exact("muxed-mp4".into()),
            &DownloadTaskControl::default(),
            1024 * 1024,
            Duration::from_secs(5),
            prefix.clone(),
            Some("yt-dlp-download-resume"),
            Arc::new(|_| {}),
        )
        .unwrap_err();
        assert_eq!(err, VideoDownloadError::InvalidMedia);
        std::fs::remove_dir(&partial).unwrap();

        // 3. Corrupted range resume (incompatible bytes appended) fails strict MP4 validation
        // and never commits a corrupted file to destination.
        std::fs::write(&partial, b"PARTIAL_MP4_PREFIX_BYTES_32_____").unwrap();
        let err = download_video_with_test_hooks(
            &exe,
            "https://example.test/video",
            &destination,
            &catalog,
            &FormatSelection::Exact("muxed-mp4".into()),
            &DownloadTaskControl::default(),
            1024 * 1024,
            Duration::from_secs(10),
            prefix,
            Some("yt-dlp-download-corrupt-resume"),
            Arc::new(|_| {}),
        )
        .unwrap_err();
        assert_eq!(err, VideoDownloadError::InvalidMedia);
        assert!(!destination.exists());
        assert_eq!(std::fs::read_dir(&workspace).unwrap().count(), 0);

        std::fs::remove_dir_all(workspace).unwrap();
    }

    #[cfg(windows)]
    fn fixture(
        mode: &str,
        limit: usize,
        timeout: Duration,
    ) -> Result<VideoDiscovery, DiscoveryError> {
        let exe = std::env::current_exe().unwrap();
        let cwd = std::env::temp_dir().join(format!(
            "fluxnet-ytdlp-poc-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&cwd).unwrap();
        let prefix = [
            "--exact",
            "process::tests::job_object_test_child_fixture",
            "--nocapture",
        ]
        .into_iter()
        .map(std::ffi::OsString::from)
        .collect();
        let control = DownloadTaskControl::default();
        let result = discover_with_limits(
            &exe,
            &cwd,
            "https://example.test/video",
            &control,
            timeout,
            limit,
            prefix,
            Some(mode),
        );
        let remaining = std::fs::read_dir(&cwd).unwrap().count();
        std::fs::remove_dir(&cwd).unwrap();
        assert_eq!(
            remaining, 0,
            "discovery must not create media or sidecar files"
        );
        result
    }

    #[cfg(windows)]
    #[test]
    fn supervisor_backed_discovery_handles_json_limits_and_timeout_without_files() {
        let discovered =
            fixture("yt-dlp-json", MAX_METADATA_BYTES, Duration::from_secs(5)).unwrap();
        assert_eq!(discovered.title, "Fixture video");
        assert!(
            discovered
                .formats
                .iter()
                .any(|format| format.requires_separate_audio)
        );
        assert_eq!(
            fixture(
                "yt-dlp-malformed",
                MAX_METADATA_BYTES,
                Duration::from_secs(5)
            )
            .unwrap_err(),
            DiscoveryError::InvalidJson
        );
        assert_eq!(
            fixture(
                "yt-dlp-no-formats",
                MAX_METADATA_BYTES,
                Duration::from_secs(5)
            )
            .unwrap_err(),
            DiscoveryError::NoFormats
        );
        assert_eq!(
            fixture("yt-dlp-large", 1024, Duration::from_secs(5)).unwrap_err(),
            DiscoveryError::OutputTooLarge
        );
        assert_eq!(
            fixture(
                "yt-dlp-wait",
                MAX_METADATA_BYTES,
                Duration::from_millis(100)
            )
            .unwrap_err(),
            DiscoveryError::TimedOut
        );
    }

    #[cfg(windows)]
    #[test]
    fn supervisor_backed_discovery_observes_manager_cancellation() {
        let exe = std::env::current_exe().unwrap();
        let cwd = std::env::temp_dir().join(format!("fluxnet-ytdlp-cancel-{}", std::process::id()));
        std::fs::create_dir_all(&cwd).unwrap();
        let prefix = [
            "--exact",
            "process::tests::job_object_test_child_fixture",
            "--nocapture",
        ]
        .into_iter()
        .map(std::ffi::OsString::from)
        .collect();
        let control = std::sync::Arc::new(DownloadTaskControl::default());
        let worker_control = control.clone();
        let worker_cwd = cwd.clone();
        let worker = std::thread::spawn(move || {
            discover_with_limits(
                &exe,
                &worker_cwd,
                "https://example.test/video",
                &worker_control,
                Duration::from_secs(10),
                MAX_METADATA_BYTES,
                prefix,
                Some("yt-dlp-wait"),
            )
        });
        std::thread::sleep(Duration::from_millis(150));
        control.request_cancel();
        assert_eq!(
            worker.join().unwrap().unwrap_err(),
            DiscoveryError::Cancelled
        );
        assert_eq!(std::fs::read_dir(&cwd).unwrap().count(), 0);
        std::fs::remove_dir(&cwd).unwrap();
    }

    #[cfg(windows)]
    fn real_tool_path() -> std::path::PathBuf {
        std::env::var_os("FLUXNET_YTDLP_REAL_EXE")
            .expect("set FLUXNET_YTDLP_REAL_EXE to the verified local tool")
            .into()
    }

    #[cfg(windows)]
    fn unique_workspace(label: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "fluxnet-ytdlp-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[cfg(windows)]
    fn assert_no_media_outputs(workspace: &std::path::Path) {
        let entries = std::fs::read_dir(workspace).unwrap().count();
        assert_eq!(entries, 0, "task workspace retained files after discovery");
    }

    /// Opt-in real-site smoke test. It returns only allowlisted metadata to
    /// the test log and fails if discovery created a file in its task workspace.
    #[cfg(windows)]
    #[test]
    #[ignore = "manual network test; requires the verified yt-dlp release and FLUXNET_YTDLP_TEST_URL"]
    fn real_yt_dlp_public_url_discovery_smoke() {
        let executable = real_tool_path();
        let page_url = std::env::var("FLUXNET_YTDLP_TEST_URL").expect("set a public test URL");
        let workspace = unique_workspace("real-site");
        let result = discover(
            &executable,
            &workspace,
            &page_url,
            &DownloadTaskControl::default(),
        )
        .unwrap();
        assert!(!result.formats.is_empty());
        result
            .validate_selection(&FormatSelection::BestAvailable)
            .unwrap();
        result
            .validate_selection(&FormatSelection::Exact(result.formats[0].format_id.clone()))
            .unwrap();
        let serialized = serde_json::to_string(&result).unwrap();
        assert!(!serialized.contains("http://") && !serialized.contains("https://"));
        assert_no_media_outputs(&workspace);
        eprintln!(
            "yt-dlp discovery: site={}, title={}, formats={}, heights={:?}, separate_av={}",
            result.extractor,
            result.title,
            result.formats.len(),
            result
                .formats
                .iter()
                .filter_map(|format| format.height)
                .collect::<Vec<_>>(),
            result
                .formats
                .iter()
                .any(|format| format.requires_separate_audio),
        );
        std::fs::remove_dir(workspace).unwrap();
    }

    #[cfg(windows)]
    fn decode_one_video_frame(path: &std::path::Path) {
        use windows::{
            Win32::Media::MediaFoundation::{
                MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_SOURCE_READER_FIRST_VIDEO_STREAM, MF_VERSION,
                MFCreateMediaType, MFCreateSourceReaderFromURL, MFMediaType_Video, MFSTARTUP_FULL,
                MFShutdown, MFStartup, MFVideoFormat_RGB32,
            },
            core::PCWSTR,
        };

        unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) }.expect("Media Foundation should start");
        struct Shutdown;
        impl Drop for Shutdown {
            fn drop(&mut self) {
                unsafe { MFShutdown() }.expect("Media Foundation should shut down");
            }
        }
        let _shutdown = Shutdown;
        let file_url = reqwest::Url::from_file_path(path)
            .expect("local test media path should form a file URL")
            .to_string();
        let path = file_url.encode_utf16().chain([0]).collect::<Vec<_>>();
        let reader = unsafe { MFCreateSourceReaderFromURL(PCWSTR(path.as_ptr()), None) }
            .expect("Windows Media Foundation should open the downloaded video");
        let video_type = unsafe { MFCreateMediaType() }.expect("media type should be created");
        unsafe { video_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video) }
            .expect("video major type should be set");
        unsafe { video_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32) }
            .expect("uncompressed RGB output type should be set");
        unsafe {
            reader.SetCurrentMediaType(
                MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                None,
                &video_type,
            )
        }
        .expect("Media Foundation should configure an RGB video decoder");
        let mut flags = 0;
        let mut sample = None;
        unsafe {
            reader.ReadSample(
                MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                0,
                None,
                Some(&mut flags),
                None,
                Some(&mut sample),
            )
        }
        .expect("Media Foundation should decode a video sample");
        assert!(
            sample.is_some(),
            "decoder returned no video sample (flags={flags})"
        );
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "manual public-network test; requires verified yt-dlp executable and Media Foundation codecs"]
    fn real_yt_dlp_download_exact_and_best_is_validated_decodable_and_atomic() {
        use std::sync::{Arc, Mutex};

        let executable = real_tool_path();
        let url = "https://commons.wikimedia.org/wiki/File:Big_buck_bunny_720p_5mb.webm";
        let workspace = unique_workspace("real-download");
        let catalog = discover(
            &executable,
            &workspace,
            url,
            &DownloadTaskControl::default(),
        )
        .expect("public Wikimedia test-media discovery should succeed");
        eprintln!(
            "Wikimedia test-media format metadata: {:?}",
            catalog
                .formats
                .iter()
                .map(|format| (
                    &format.format_id,
                    &format.container,
                    format.height,
                    &format.video_codec,
                    &format.audio_codec,
                    format.has_video,
                    format.has_audio,
                ))
                .collect::<Vec<_>>()
        );
        let exact_id = catalog
            .formats
            .iter()
            .find(|format| {
                matches!(format.container.as_deref(), Some("mp4" | "webm"))
                    && format.video_codec.as_deref() != Some("none")
                    && format.audio_codec.as_deref() != Some("none")
            })
            .expect("test media should provide a muxed MP4 or WebM format");
        let exact_extension = exact_id.container.as_deref().unwrap().to_ascii_lowercase();
        let exact_id = exact_id.format_id.clone();
        let control = DownloadTaskControl::default();
        let exact_progress = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&exact_progress);
        let exact = download_video_with_limits(
            &executable,
            url,
            &workspace.join(format!("exact.{exact_extension}")),
            &catalog,
            &FormatSelection::Exact(exact_id),
            &control,
            50 * 1024 * 1024,
            Duration::from_secs(180),
            Arc::new(move |progress| captured.lock().unwrap().push(progress)),
        )
        .expect("exact muxed format download should succeed");
        assert_eq!(
            exact.bytes,
            std::fs::metadata(&exact.destination).unwrap().len()
        );
        assert!(exact.bytes > 0 && exact.bytes <= 50 * 1024 * 1024);
        crate::download_manager::validate_ytdlp_media(&exact.destination).unwrap();
        decode_one_video_frame(&exact.destination);
        assert!(
            exact_progress
                .lock()
                .unwrap()
                .iter()
                .any(|progress| progress.downloaded_bytes > 0)
        );
        assert_eq!(
            exact_progress.lock().unwrap().last().unwrap().percent,
            Some(100.0)
        );

        let best = download_video_with_limits(
            &executable,
            url,
            &workspace.join(format!("best.{exact_extension}")),
            &catalog,
            &FormatSelection::BestAvailable,
            &DownloadTaskControl::default(),
            50 * 1024 * 1024,
            Duration::from_secs(180),
            Arc::new(|_| {}),
        )
        .expect("Best Available muxed MP4 download should succeed");
        crate::download_manager::validate_ytdlp_media(&best.destination).unwrap();
        decode_one_video_frame(&best.destination);
        assert!(
            std::fs::read_dir(&workspace).unwrap().all(|entry| entry
                .unwrap()
                .file_type()
                .unwrap()
                .is_file())
        );
        std::fs::remove_file(exact.destination).unwrap();
        std::fs::remove_file(best.destination).unwrap();
        std::fs::remove_dir(workspace).unwrap();
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "manual network/process test; requires the verified yt-dlp release"]
    fn real_yt_dlp_timeout_and_cancel_kill_the_contained_process() {
        let executable = real_tool_path();
        let url = "https://example.invalid/fluxnet-timeout-test";
        let workspace = unique_workspace("real-timeout");
        assert_eq!(
            discover_with_limits(
                &executable,
                &workspace,
                url,
                &DownloadTaskControl::default(),
                Duration::from_millis(1),
                MAX_METADATA_BYTES,
                Vec::new(),
                None,
            )
            .unwrap_err(),
            DiscoveryError::TimedOut
        );
        assert_no_media_outputs(&workspace);
        std::fs::remove_dir(&workspace).unwrap();

        let workspace = unique_workspace("real-cancel");
        let control = std::sync::Arc::new(DownloadTaskControl::default());
        let child_control = std::sync::Arc::clone(&control);
        let child_workspace = workspace.clone();
        let child_executable = executable.clone();
        let worker = std::thread::spawn(move || {
            discover_with_limits(
                &child_executable,
                &child_workspace,
                url,
                &child_control,
                Duration::from_secs(20),
                MAX_METADATA_BYTES,
                Vec::new(),
                None,
            )
        });
        std::thread::sleep(Duration::from_millis(10));
        control.request_cancel();
        assert_eq!(
            worker.join().unwrap().unwrap_err(),
            DiscoveryError::Cancelled
        );
        assert_no_media_outputs(&workspace);
        std::fs::remove_dir(workspace).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn scoped_cookies_file_deleted_on_success_failure_and_cancel_and_never_logged() {
        let workspace = unique_workspace("cookies-lifecycle");
        let secret = "SUPER_SECRET_SESSION_COOKIE_VALUE_XYZ";
        let cookies = vec![
            BrowserCookie {
                domain: ".facebook.com".into(),
                include_subdomains: true,
                path: "/".into(),
                secure: true,
                expiration_date: 1_900_000_000,
                name: "xs".into(),
                value: secret.into(),
            },
            BrowserCookie {
                domain: ".other-site.example".into(),
                include_subdomains: true,
                path: "/".into(),
                secure: true,
                expiration_date: 1_900_000_000,
                name: "leaked".into(),
                value: "SHOULD_BE_FILTERED_OUT".into(),
            },
        ];

        // 1. Cookie Debug redaction: value must never appear in Debug output
        let debug_str = format!("{cookies:?}");
        assert!(!debug_str.contains(secret));
        assert!(!debug_str.contains("SHOULD_BE_FILTERED_OUT"));
        assert!(debug_str.contains("[REDACTED]"));

        // 2. Per-site domain filtering: only matching domain survives
        let filtered =
            filter_cookies_for_url(cookies.clone(), "https://www.facebook.com/watch/?v=123456");
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "xs");
        assert_eq!(filtered[0].domain, ".facebook.com");

        // 3. Success path: ScopedCookiesFile creates inside job dir, cleanup() deletes and verifies !exists()
        let guard = ScopedCookiesFile::create_in_dir(&workspace, &filtered).unwrap();
        let path_success = guard.path().to_path_buf();
        assert!(path_success.starts_with(&workspace));
        assert!(path_success.exists());
        let content = std::fs::read_to_string(&path_success).unwrap();
        assert!(content.starts_with("# Netscape HTTP Cookie File\n"));
        assert!(content.contains("\txs\t"));
        guard.cleanup().unwrap();
        assert!(!path_success.exists());

        // 4. Failure / cancel / early-return path: Drop deletes the file even if cleanup() wasn't called
        let path_drop = {
            let guard = ScopedCookiesFile::create_in_dir(&workspace, &filtered).unwrap();
            let p = guard.path().to_path_buf();
            assert!(p.exists());
            p
        };
        assert!(!path_drop.exists());

        // 5. Discover error strings never leak cookie values and zero cookie files remain
        let fail_err = discover_with_limits_and_cookies(
            &workspace.join("nonexistent-yt-dlp.exe"),
            &workspace,
            "https://www.facebook.com/watch/?v=123456",
            &DownloadTaskControl::default(),
            Duration::from_secs(5),
            MAX_METADATA_BYTES,
            Vec::new(),
            None,
            Some(&cookies),
        )
        .unwrap_err();
        let err_text = format!("{fail_err} | {fail_err:?}");
        assert!(!err_text.contains(secret));
        fn assert_no_cookie_files(dir: &std::path::Path) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                if path.is_dir() {
                    assert_no_cookie_files(&path);
                } else {
                    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                    assert!(
                        !name.contains("cookie"),
                        "cookie file was not cleaned up: {path:?}"
                    );
                }
            }
        }
        assert_no_cookie_files(&workspace);

        std::fs::remove_dir_all(workspace).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn cookies_toggle_off_passes_no_cookies_and_never_uses_cookies_from_browser() {
        let meta_off = yt_dlp_metadata_args_with_cookies("https://example.com/watch?v=1", None);
        assert!(meta_off.iter().any(|a| a == "--no-cookies"));
        assert!(meta_off.iter().any(|a| a == "--no-cookies-from-browser"));
        assert!(!meta_off.iter().any(|a| a == "--cookies"));
        assert!(!meta_off.iter().any(|a| a == "--cookies-from-browser"));

        let cookie_path = std::path::PathBuf::from(r"C:\temp\job\cookies.txt");
        let meta_on = yt_dlp_metadata_args_with_cookies(
            "https://www.facebook.com/watch/?v=1",
            Some(&cookie_path),
        );
        assert!(meta_on.iter().any(|a| a == "--cookies"));
        assert!(meta_on.iter().any(|a| a == "--no-cookies-from-browser"));
        assert!(!meta_on.iter().any(|a| a == "--no-cookies"));
        assert!(!meta_on.iter().any(|a| a == "--cookies-from-browser"));

        let dl_off = yt_dlp_download_args_with_cookies(
            "https://example.com/watch?v=1",
            "18",
            1024 * 1024,
            None,
        );
        assert!(dl_off.iter().any(|a| a == "--no-cookies"));
        assert!(dl_off.iter().any(|a| a == "--no-cookies-from-browser"));
        assert!(!dl_off.iter().any(|a| a == "--cookies"));
        assert!(!dl_off.iter().any(|a| a == "--cookies-from-browser"));

        let dl_on = yt_dlp_download_args_with_cookies(
            "https://www.facebook.com/watch/?v=1",
            "18",
            1024 * 1024,
            Some(&cookie_path),
        );
        assert!(dl_on.iter().any(|a| a == "--cookies"));
        assert!(dl_on.iter().any(|a| a == "--no-cookies-from-browser"));
        assert!(!dl_on.iter().any(|a| a == "--no-cookies"));
        assert!(!dl_on.iter().any(|a| a == "--cookies-from-browser"));
    }

    #[cfg(windows)]
    #[test]
    fn part35_selector_fallback_chain_vp9_av1_above_360p_and_ultrawide() {
        // Fixture A: VP9/AV1-only above 360p (360p muxed H.264 + 720p VP9 webm + 1080p AV1 mp4 + audio)
        let vp9_av1_raw = VideoDiscovery {
            title: "VP9 AV1 Mix".into(),
            duration_seconds: Some(120.0),
            extractor: "youtube".into(),
            best_available: true,
            anonymous_fallback: false,
            formats: vec![
                DiscoveredFormat {
                    format_id: "18".into(),
                    resolution: Some("640x360".into()),
                    height: Some(360),
                    fps: Some(30.0),
                    video_codec: Some("avc1.42001E".into()),
                    audio_codec: Some("mp4a.40.2".into()),
                    container: Some("mp4".into()),
                    file_size: Some(4_000_000),
                    has_video: true,
                    has_audio: true,
                    requires_separate_audio: false,
                },
                DiscoveredFormat {
                    format_id: "247".into(),
                    resolution: Some("1280x720".into()),
                    height: Some(720),
                    fps: Some(30.0),
                    video_codec: Some("vp09.00.31.08".into()),
                    audio_codec: Some("none".into()),
                    container: Some("webm".into()),
                    file_size: Some(12_000_000),
                    has_video: true,
                    has_audio: false,
                    requires_separate_audio: true,
                },
                DiscoveredFormat {
                    format_id: "399".into(),
                    resolution: Some("1920x1080".into()),
                    height: Some(1080),
                    fps: Some(30.0),
                    video_codec: Some("av01.0.08M.08".into()),
                    audio_codec: Some("none".into()),
                    container: Some("mp4".into()),
                    file_size: Some(20_000_000),
                    has_video: true,
                    has_audio: false,
                    requires_separate_audio: true,
                },
                DiscoveredFormat {
                    format_id: "140".into(),
                    resolution: None,
                    height: None,
                    fps: None,
                    video_codec: Some("none".into()),
                    audio_codec: Some("mp4a.40.2".into()),
                    container: Some("m4a".into()),
                    file_size: Some(2_000_000),
                    has_video: false,
                    has_audio: true,
                    requires_separate_audio: false,
                },
                DiscoveredFormat {
                    format_id: "251".into(),
                    resolution: None,
                    height: None,
                    fps: None,
                    video_codec: Some("none".into()),
                    audio_codec: Some("opus".into()),
                    container: Some("webm".into()),
                    file_size: Some(2_200_000),
                    has_video: false,
                    has_audio: true,
                    requires_separate_audio: false,
                },
            ],
        };
        let retained = retain_downloadable_formats(vp9_av1_raw).unwrap();
        // Must NOT drop 720p/1080p split formats just because 360p muxed exists
        assert!(retained.formats.iter().any(|f| f.format_id == "18"));
        assert!(retained.formats.iter().any(|f| f.format_id == "247"));
        assert!(retained.formats.iter().any(|f| f.format_id == "399"));
        assert!(retained.formats.iter().any(|f| f.format_id == "140"));

        // Exact muxed 360p
        let p360 = select_download_plan(&retained, &FormatSelection::TargetHeight(360)).unwrap();
        assert_eq!(p360.primary_format_id(), "18");
        assert!(matches!(p360, DownloadPlan::Muxed(_)));

        // Exact split 720p (VP9 webm + audio)
        let p720 = select_download_plan(&retained, &FormatSelection::TargetHeight(720)).unwrap();
        assert_eq!(p720.primary_format_id(), "247");
        assert!(p720.audio_format_id().is_some());
        assert!(matches!(p720, DownloadPlan::Split(_)));

        // Exact split 1080p (AV1 mp4 + m4a audio)
        let p1080 = select_download_plan(&retained, &FormatSelection::TargetHeight(1080)).unwrap();
        assert_eq!(p1080.primary_format_id(), "399");
        assert_eq!(p1080.audio_format_id(), Some("140"));
        assert!(matches!(p1080, DownloadPlan::Split(_)));

        // Below smallest available (240p when min is 360p) -> downscale from 360p
        let p240 = select_download_plan(&retained, &FormatSelection::TargetHeight(240)).unwrap();
        assert_eq!(p240.primary_format_id(), "18");
        assert!(matches!(
            p240,
            DownloadPlan::ScaledMuxed {
                target_height: 240,
                ..
            }
        ));

        // Fixture B: Ultrawide split-only (like CPM-xtdY7TI: heights 320, 640, 960; zero muxed)
        let ultrawide = VideoDiscovery {
            title: "Ultrawide Split".into(),
            duration_seconds: Some(200.0),
            extractor: "youtube".into(),
            best_available: true,
            anonymous_fallback: false,
            formats: vec![
                DiscoveredFormat {
                    format_id: "134".into(),
                    resolution: Some("640x320".into()),
                    height: Some(320),
                    fps: Some(24.0),
                    video_codec: Some("avc1.4d401e".into()),
                    audio_codec: Some("none".into()),
                    container: Some("mp4".into()),
                    file_size: Some(3_000_000),
                    has_video: true,
                    has_audio: false,
                    requires_separate_audio: true,
                },
                DiscoveredFormat {
                    format_id: "247".into(),
                    resolution: Some("1280x640".into()),
                    height: Some(640),
                    fps: Some(24.0),
                    video_codec: Some("vp09.00.31.08".into()),
                    audio_codec: Some("none".into()),
                    container: Some("webm".into()),
                    file_size: Some(8_000_000),
                    has_video: true,
                    has_audio: false,
                    requires_separate_audio: true,
                },
                DiscoveredFormat {
                    format_id: "399".into(),
                    resolution: Some("1920x960".into()),
                    height: Some(960),
                    fps: Some(24.0),
                    video_codec: Some("av01.0.08M.08".into()),
                    audio_codec: Some("none".into()),
                    container: Some("mp4".into()),
                    file_size: Some(15_000_000),
                    has_video: true,
                    has_audio: false,
                    requires_separate_audio: true,
                },
                DiscoveredFormat {
                    format_id: "140".into(),
                    resolution: None,
                    height: None,
                    fps: None,
                    video_codec: Some("none".into()),
                    audio_codec: Some("mp4a.40.2".into()),
                    container: Some("m4a".into()),
                    file_size: Some(1_500_000),
                    has_video: false,
                    has_audio: true,
                    requires_separate_audio: false,
                },
            ],
        };
        // 720p target picks best-below-target (640p VP9) without upscaling
        let uw720 = select_download_plan(&ultrawide, &FormatSelection::TargetHeight(720)).unwrap();
        assert_eq!(uw720.primary_format_id(), "247");
        assert!(matches!(uw720, DownloadPlan::Split(_)));

        // 1080p target picks best-below-target (960p AV1) without upscaling
        let uw1080 = select_download_plan(&ultrawide, &FormatSelection::TargetHeight(1080)).unwrap();
        assert_eq!(uw1080.primary_format_id(), "399");
        assert!(matches!(uw1080, DownloadPlan::Split(_)));

        // 144p target (lower than 320p) downscales from 320p
        let uw144 = select_download_plan(&ultrawide, &FormatSelection::TargetHeight(144)).unwrap();
        assert_eq!(uw144.primary_format_id(), "134");
        assert!(matches!(
            uw144,
            DownloadPlan::ScaledSplit {
                target_height: 144,
                ..
            }
        ));

        // Fixture C: Best muxed overall fallback when height is unknown (e.g. Facebook sd/hd)
        let unknown_height = VideoDiscovery {
            title: "Unknown Height".into(),
            duration_seconds: Some(30.0),
            extractor: "facebook".into(),
            best_available: true,
            anonymous_fallback: false,
            formats: vec![DiscoveredFormat {
                format_id: "hd".into(),
                resolution: None,
                height: None,
                fps: None,
                video_codec: Some("avc1".into()),
                audio_codec: Some("mp4a".into()),
                container: Some("mp4".into()),
                file_size: Some(5_000_000),
                has_video: true,
                has_audio: true,
                requires_separate_audio: false,
            }],
        };
        let fallback_plan =
            select_download_plan(&unknown_height, &FormatSelection::TargetHeight(720)).unwrap();
        assert!(matches!(
            fallback_plan,
            DownloadPlan::ScaledMuxed {
                target_height: 720,
                ..
            }
        ));
    }

    #[test]
    fn part35_cookie_fallback_retries_once_without_cookies_only_on_format_unavailable() {
        let sample = || VideoDiscovery {
            title: "Public YouTube Video".into(),
            duration_seconds: Some(60.0),
            extractor: "youtube".into(),
            formats: Vec::new(),
            best_available: true,
            anonymous_fallback: false,
        };

        // 1. Format-unavailable WITH cookies -> retries ONCE anonymously and sets anonymous_fallback=true
        let mut attempts = Vec::new();
        let res = discover_with_cookie_fallback_runner(true, |use_cookies| {
            attempts.push(use_cookies);
            if use_cookies {
                Err("Video information could not be retrieved (yt-dlp exit code 1): ERROR: [youtube] CPM-xtdY7TI: Requested format is not available.".into())
            } else {
                Ok(sample())
            }
        })
        .unwrap();
        assert_eq!(attempts, vec![true, false]);
        assert!(res.anonymous_fallback);

        // 2. Login-gated error WITH cookies -> does NOT retry anonymously
        let mut login_attempts = Vec::new();
        let login_err = discover_with_cookie_fallback_runner(true, |use_cookies| {
            login_attempts.push(use_cookies);
            Err("ERROR: [youtube] xyz: Sign in to confirm you're not a bot".into())
        })
        .unwrap_err();
        assert_eq!(login_attempts, vec![true]);
        assert!(login_err.contains("Sign in"));

        // 3. Format-unavailable WITHOUT cookies -> does NOT retry
        let mut anon_attempts = Vec::new();
        let anon_err = discover_with_cookie_fallback_runner(false, |use_cookies| {
            anon_attempts.push(use_cookies);
            Err("ERROR: Requested format is not available.".into())
        })
        .unwrap_err();
        assert_eq!(anon_attempts, vec![false]);
        assert!(anon_err.contains("Requested format is not available"));
    }

    #[test]
    fn part35_is_format_unavailable_error_classification() {
        assert!(is_format_unavailable_error(
            "Video information could not be retrieved (yt-dlp exit code 1): ERROR: [youtube] CPM-xtdY7TI: Requested format is not available."
        ));
        assert!(is_format_unavailable_error("ERROR: No video formats found"));
        assert!(!is_format_unavailable_error(
            "ERROR: Sign in to confirm you're not a bot"
        ));
        assert!(!is_format_unavailable_error("The video download timed out."));
    }

    #[test]
    fn part41_strips_youtube_radio_list_params_on_single_video_watch_urls() {
        let stripped = validate_public_page_url(
            "https://www.youtube.com/watch?v=f419vqAt8PU&list=RDf419vqAt8PU&start_radio=1&index=2",
        )
        .unwrap();
        assert_eq!(stripped, "https://www.youtube.com/watch?v=f419vqAt8PU");

        // Preserves non-playlist params like timestamp `t`
        let with_time = validate_public_page_url(
            "https://www.youtube.com/watch?v=f419vqAt8PU&t=42s&list=RDf419vqAt8PU",
        )
        .unwrap();
        assert_eq!(with_time, "https://www.youtube.com/watch?v=f419vqAt8PU&t=42s");

        // Does NOT strip playlist-only URLs without a `v` parameter
        let playlist_only =
            validate_public_page_url("https://www.youtube.com/playlist?list=PL12345").unwrap();
        assert_eq!(
            playlist_only,
            "https://www.youtube.com/playlist?list=PL12345"
        );
    }

    #[test]
    fn part42_download_fallback_chain_and_honest_error_formatting() {
        // 1. HTTP 403 formatting is honest and retryable
        let (msg_403, retry_403) = format_ytdlp_download_failure(
            1,
            b"ERROR: unable to download video data: HTTP Error 403: Forbidden",
        );
        assert!(retry_403);
        assert!(msg_403.contains("HTTP 403"));

        // 2. Login-gated error is honest and NOT retryable for dropping cookies
        let (msg_login, retry_login) = format_ytdlp_download_failure(
            1,
            b"ERROR: [youtube] xyz: Sign in to confirm you're not a bot",
        );
        assert!(!retry_login);
        assert!(msg_login.contains("browser login"));

        // 3. Fallback chain: cookies + 403 -> retries anonymously with same selector and succeeds
        let mut trace = Vec::new();
        let res = run_download_with_fallback_chain(
            true,
            "136",
            &["bestvideo[ext=mp4]/bestvideo", "best[ext=mp4]/best"],
            |sel, use_cookies| {
                trace.push((sel.to_owned(), use_cookies));
                if use_cookies {
                    Err(VideoDownloadError::ProcessFailedWithDetail {
                        code: 1,
                        reason: "The site refused the media stream (HTTP 403): Forbidden".into(),
                    })
                } else {
                    Ok("downloaded-ok")
                }
            },
        )
        .unwrap();
        assert_eq!(res, "downloaded-ok");
        assert_eq!(
            trace,
            vec![("136".to_owned(), true), ("136".to_owned(), false)]
        );

        // 4. Fallback chain: if primary selector still fails format-unavailable anonymously, tries looser selector
        let mut trace2 = Vec::new();
        let res2 = run_download_with_fallback_chain(
            false,
            "136",
            &["bestvideo[ext=mp4]/bestvideo", "best[ext=mp4]/best"],
            |sel, use_cookies| {
                trace2.push((sel.to_owned(), use_cookies));
                if sel == "136" {
                    Err(VideoDownloadError::ProcessFailedWithDetail {
                        code: 1,
                        reason: "Requested format was not available for download: Requested format is not available".into(),
                    })
                } else {
                    Ok("fallback-ok")
                }
            },
        )
        .unwrap();
        assert_eq!(res2, "fallback-ok");
        assert_eq!(
            trace2,
            vec![
                ("136".to_owned(), false),
                ("bestvideo[ext=mp4]/bestvideo".to_owned(), false)
            ]
        );

        // 5. Login-gated error with cookies NEVER drops cookies
        let mut trace3 = Vec::new();
        let err3 = run_download_with_fallback_chain(
            true,
            "136",
            &["bestvideo[ext=mp4]/bestvideo"],
            |sel, use_cookies| {
                trace3.push((sel.to_owned(), use_cookies));
                Err::<(), _>(VideoDownloadError::ProcessFailedWithDetail {
                    code: 1,
                    reason: "This video requires browser login or verification: Sign in".into(),
                })
            },
        )
        .unwrap_err();
        assert_eq!(trace3, vec![("136".to_owned(), true)]);
        assert!(err3.to_string().contains("browser login"));
    }

    #[test]
    fn part45_tool_unavailable_preserves_exact_guidance_and_widened_fallback_retries_sabr_and_4xx() {
        // 1. ToolUnavailable must preserve exact actionable FFmpeg guidance (never generic ProcessFailed)
        let tool_err = VideoDownloadError::ToolUnavailable(
            crate::media::ffmpeg::VERIFIED_FFMPEG_UNAVAILABLE_MSG.to_owned(),
        );
        let msg = tool_err.to_string();
        assert!(msg.contains("FFmpeg"));
        assert!(msg.contains("Settings"));
        assert!(!msg.contains("The video could not be downloaded from this page."));
        assert!(!is_retryable_download_error(&tool_err));

        // 2. Widened fallback triggers on SABR / HTTP 4xx / unable-to-download-video-data
        let sabr_err = VideoDownloadError::ProcessFailedWithDetail {
            code: 1,
            reason: "Download failed (exit code 1): ERROR: [youtube] EWIay_vyFMk: SABR stream requires PO token".into(),
        };
        assert!(is_retryable_download_error(&sabr_err));

        let http_410_err = VideoDownloadError::ProcessFailedWithDetail {
            code: 1,
            reason: "Download failed (exit code 1): ERROR: unable to download video data: HTTP Error 410: Gone".into(),
        };
        assert!(is_retryable_download_error(&http_410_err));

        // 3. Login-gated errors still NEVER trigger anonymous cookie drop
        let login_err = VideoDownloadError::ProcessFailedWithDetail {
            code: 1,
            reason: "This video requires browser login or verification: Sign in".into(),
        };
        assert!(!is_retryable_download_error(&login_err));
    }

    #[test]
    fn part49_split_progress_tracker_is_monotonic_combined_and_never_resets_to_zero() {
        let mut tracker = SplitStreamProgressTracker::new(Some(20_000_000), Some(5_000_000));
        let mut prev_downloaded = 0u64;
        let mut prev_percent = 0.0f64;

        let updates = [
            // Video leg starts downloading
            (false, 4_000_000, Some(20_000_000), Some(2_000_000.0)),
            // Audio leg starts concurrently at 0 bytes -> must NOT reset combined progress to 0!
            (true, 0, Some(5_000_000), Some(500_000.0)),
            (false, 12_000_000, Some(20_000_000), Some(2_500_000.0)),
            (true, 2_500_000, Some(5_000_000), Some(1_000_000.0)),
            // Video leg finishes while audio leg is still mid-way
            (false, 20_000_000, Some(20_000_000), Some(2_500_000.0)),
            (true, 4_500_000, Some(5_000_000), Some(1_000_000.0)),
            (true, 5_000_000, Some(5_000_000), Some(1_000_000.0)),
        ];

        for (is_audio, dl, total, speed) in updates {
            let snap = tracker.update(
                is_audio,
                VideoDownloadProgress {
                    downloaded_bytes: dl,
                    total_bytes: total,
                    speed_bytes_per_second: speed,
                    eta_seconds: None,
                    percent: None,
                },
            );
            assert_eq!(snap.total_bytes, Some(25_000_000));
            assert!(
                snap.downloaded_bytes >= prev_downloaded,
                "downloaded_bytes regressed: {} < {}",
                snap.downloaded_bytes,
                prev_downloaded
            );
            let pct = snap.percent.unwrap();
            assert!(
                pct >= prev_percent && pct <= 99.0,
                "percent regressed or exceeded 99%: {pct} vs {prev_percent}"
            );
            prev_downloaded = snap.downloaded_bytes;
            prev_percent = pct;
        }

        let after_video = tracker.mark_leg_done(false, 20_000_000);
        assert!(after_video.downloaded_bytes >= prev_downloaded);
        let after_audio = tracker.mark_leg_done(true, 5_000_000);
        assert_eq!(after_audio.total_bytes, Some(25_000_000));
        assert_eq!(after_audio.downloaded_bytes, 24_999_999);
        assert_eq!(after_audio.percent, Some(99.0));
    }

    #[test]
    fn part49_cached_info_json_args_use_load_info_json_and_scoped_file_cleans_up() {
        let temp_root = std::env::temp_dir().join(format!(
            "fluxnet-part49-info-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&temp_root);
        let payload = br#"{"id":"abc","title":"Test"}"#;
        let guard = ScopedInfoJsonFile::create_in_dir(&temp_root, payload).unwrap();
        let info_path = guard.path().to_path_buf();
        assert!(info_path.exists());

        let args = yt_dlp_download_args_with_cookies_and_info(
            "https://www.youtube.com/watch?v=abc",
            "140",
            MAX_VIDEO_DOWNLOAD_BYTES,
            None,
            Some(&info_path),
        );
        let arg_strs: Vec<String> = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(arg_strs.iter().any(|a| a == "--load-info-json"));
        assert!(!arg_strs.iter().any(|a| a == "https://www.youtube.com/watch?v=abc"));
        assert!(arg_strs.iter().any(|a| a == "--no-cookies-from-browser"));

        guard.cleanup().unwrap();
        assert!(!info_path.exists());
        let _ = std::fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn part50_oversize_info_json_succeeds_discovery_skips_cache_and_falls_back_to_live_url() {
        // 1. Construct a valid ~17 MiB discovery JSON (> MAX_CACHED_INFO_JSON_BYTES = 16 MiB,
        //    <= MAX_METADATA_BYTES = 32 MiB) simulating a huge multi-dub/caption YouTube video.
        let pad_len = MAX_CACHED_INFO_JSON_BYTES + 256 * 1024;
        let pad = "a".repeat(pad_len);
        let huge_json = format!(
            r#"{{"title":"Large Multi-Dub Video","duration":600,"extractor":"youtube","formats":[{{"format_id":"136","ext":"mp4","width":1280,"height":720,"vcodec":"avc1","acodec":"none","filesize":25000000}},{{"format_id":"140","ext":"m4a","vcodec":"none","acodec":"mp4a.40.2","filesize":4200000}}],"automatic_captions_pad":"{pad}"}}"#
        );
        let huge_bytes = huge_json.into_bytes();
        assert!(huge_bytes.len() > MAX_CACHED_INFO_JSON_BYTES);
        assert!(huge_bytes.len() <= MAX_METADATA_BYTES);

        // Discovery MUST succeed with full catalog + file sizes (no OutputTooLarge error).
        let catalog = parse_discovery_json(&huge_bytes).expect("oversize cache JSON must still parse");
        assert_eq!(catalog.title, "Large Multi-Dub Video");
        assert_eq!(catalog.formats.len(), 2);
        assert_eq!(catalog.formats[0].file_size, Some(25_000_000));
        assert_eq!(catalog.formats[1].file_size, Some(4_200_000));

        // Cache selection skips storing oversize raw JSON so download falls back to live URL.
        assert!(select_cacheable_info_json(huge_bytes, MAX_CACHED_INFO_JSON_BYTES).is_none());

        // Normal JSON (including ~11.12 MiB Bz5BR-ysC9s size) IS cached for fast-path reuse.
        let normal_bytes = vec![b' '; 11 * 1024 * 1024 + 200 * 1024];
        assert!(select_cacheable_info_json(normal_bytes, MAX_CACHED_INFO_JSON_BYTES).is_some());

        // When no cache is stored (None), download args fall back to the live-URL chain.
        let live_args = yt_dlp_download_args_with_cookies_and_info(
            "https://www.youtube.com/watch?v=Bz5BR-ysC9s",
            "136",
            MAX_VIDEO_DOWNLOAD_BYTES,
            None,
            None,
        );
        let arg_strs: Vec<String> = live_args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(!arg_strs.iter().any(|a| a == "--load-info-json"));
        assert!(arg_strs.iter().any(|a| a == "https://www.youtube.com/watch?v=Bz5BR-ysC9s"));
    }

    #[test]
    fn part50_excess_format_list_degrades_gracefully_without_hard_failing() {
        let mut formats = Vec::with_capacity(MAX_FORMATS + 50);
        for i in 0..(MAX_FORMATS + 50) {
            formats.push(format!(
                r#"{{"format_id":"f{i}","ext":"mp4","width":1280,"height":720,"vcodec":"avc1","acodec":"mp4a","filesize":1000000}}"#
            ));
        }
        let json = format!(
            r#"{{"title":"Many Formats","duration":120,"extractor":"youtube","formats":[{}]}}"#,
            formats.join(",")
        );
        let catalog = parse_discovery_json(json.as_bytes())
            .expect("excess format list should cap gracefully rather than hard-fail");
        assert_eq!(catalog.formats.len(), MAX_FORMATS);
    }

    #[test]
    fn part52_quality_ladder_downscales_missing_rung_and_selects_all_five_audio_plans() {
        let mk = |id: &str, h: Option<u32>, ext: &str, vc: &str, ac: &str, sz: u64| DiscoveredFormat {
            format_id: id.into(),
            resolution: h.map(|hh| format!("{}x{hh}", hh * 16 / 9)),
            height: h,
            fps: Some(30.0),
            video_codec: Some(vc.into()),
            audio_codec: Some(ac.into()),
            container: Some(ext.into()),
            file_size: Some(sz),
            has_video: vc != "none",
            has_audio: ac != "none",
            requires_separate_audio: vc != "none" && ac == "none",
        };

        // 1. Missing intermediate rung: source has 1080p + 360p (no 480p) -> 480p MUST downscale 1080p -> 480p
        let missing_480 = VideoDiscovery {
            title: "Missing 480p".into(),
            duration_seconds: Some(120.0),
            extractor: "youtube".into(),
            formats: vec![
                mk("137", Some(1080), "mp4", "avc1", "none", 40_000_000),
                mk("18", Some(360), "mp4", "avc1", "mp4a", 8_000_000),
                mk("140", None, "m4a", "none", "mp4a.40.2", 3_000_000),
            ],
            best_available: true,
            anonymous_fallback: false,
        };
        let plan_480 = select_download_plan(&missing_480, &FormatSelection::TargetHeight(480)).unwrap();
        assert!(
            matches!(
                plan_480,
                DownloadPlan::ScaledSplit { ref split, target_height: 480 }
                    if split.video_format_id == "137" && split.audio_format_id == "140"
            ),
            "expected ScaledSplit 137->480p, got {plan_480:?}"
        );

        // 2. 4K source (2160p + 1440p only) asking for 1080p -> downscales smallest higher (1440p) to 1080p
        let four_k = VideoDiscovery {
            title: "4K Demo".into(),
            duration_seconds: Some(180.0),
            extractor: "youtube".into(),
            formats: vec![
                mk("313", Some(2160), "webm", "vp9", "none", 200_000_000),
                mk("271", Some(1440), "webm", "vp9", "none", 110_000_000),
                mk("140", None, "m4a", "none", "mp4a.40.2", 4_000_000),
            ],
            best_available: true,
            anonymous_fallback: false,
        };
        let plan_1080 = select_download_plan(&four_k, &FormatSelection::TargetHeight(1080)).unwrap();
        assert!(
            matches!(
                plan_1080,
                DownloadPlan::ScaledSplit { ref split, target_height: 1080 }
                    if split.video_format_id == "271"
            ),
            "expected ScaledSplit 271->1080p, got {plan_1080:?}"
        );

        // 3. All 5 audio plans
        assert_eq!(
            select_download_plan(&missing_480, &FormatSelection::AudioMp3).unwrap().extension(),
            "mp3"
        );
        assert_eq!(
            select_download_plan(&missing_480, &FormatSelection::AudioMp3High).unwrap(),
            DownloadPlan::AudioConvert {
                format_id: "140".into(),
                output_format: crate::media::ffmpeg::AudioOutputFormat::Mp3High320,
            }
        );
        assert_eq!(
            select_download_plan(&missing_480, &FormatSelection::AudioOriginal).unwrap(),
            DownloadPlan::AudioOriginal {
                format_id: "140".into(),
                extension: "m4a",
            }
        );
        assert_eq!(
            select_download_plan(&missing_480, &FormatSelection::AudioFlac).unwrap(),
            DownloadPlan::AudioConvert {
                format_id: "140".into(),
                output_format: crate::media::ffmpeg::AudioOutputFormat::Flac,
            }
        );

        // 4. Part 52c: 640p non-standard source rung selects exact 640p without downscale, while 480p downscales 640->480
        let source_640 = VideoDiscovery {
            title: "640p Source".into(),
            duration_seconds: Some(100.0),
            extractor: "facebook".into(),
            formats: vec![
                mk("v640", Some(640), "mp4", "avc1", "none", 18_000_000),
                mk("a140", None, "m4a", "none", "mp4a.40.2", 2_000_000),
            ],
            best_available: true,
            anonymous_fallback: false,
        };
        let plan_640 = select_download_plan(&source_640, &FormatSelection::TargetHeight(640)).unwrap();
        assert!(
            matches!(plan_640, DownloadPlan::Split(ref split) if split.video_format_id == "v640"),
            "expected exact Split v640 without downscale, got {plan_640:?}"
        );
        let plan_640_to_480 = select_download_plan(&source_640, &FormatSelection::TargetHeight(480)).unwrap();
        assert!(
            matches!(
                plan_640_to_480,
                DownloadPlan::ScaledSplit { ref split, target_height: 480 }
                    if split.video_format_id == "v640"
            ),
            "expected ScaledSplit v640->480p, got {plan_640_to_480:?}"
        );
        assert_eq!(
            select_download_plan(&missing_480, &FormatSelection::AudioWav).unwrap(),
            DownloadPlan::AudioConvert {
                format_id: "140".into(),
                output_format: crate::media::ffmpeg::AudioOutputFormat::Wav,
            }
        );
    }
}
