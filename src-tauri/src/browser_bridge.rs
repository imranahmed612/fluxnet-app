use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use tauri::{AppHandle, Emitter, Manager};

const MAX_MESSAGE_BYTES: usize = 64 * 1024;
const MAX_URL_LENGTH: usize = 8 * 1024;
const MAX_TEXT_LENGTH: usize = 512;
pub(crate) const MAX_HLS_MANIFEST_BYTES: u64 = 1_048_576;
pub(crate) const MAX_HLS_SEGMENTS: usize = 64;
pub(crate) const MAX_HLS_EXPECTED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const CONNECTION_FRESHNESS_MS: u64 = 150_000;
const TRUSTED_EXTENSION_ID: &str = "clgiddogjgpjllmjgpffopnmighkmhae";
const TRUSTED_EXTENSION_ORIGIN: &str = "chrome-extension://clgiddogjgpjllmjgpffopnmighkmhae/";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBridgeStatus {
    pub pairing_code: String,
    pub connection_status: String,
    pub last_handshake_at_ms: Option<u64>,
    pub native_host_status: String,
    pub registered_browsers: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HlsByteRange {
    pub length: u64,
    pub offset: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HlsResource {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub byte_range: Option<HlsByteRange>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HlsPlaylist {
    pub version: u8,
    pub container: String,
    pub manifest_size_bytes: u64,
    pub init: HlsResource,
    pub segments: Vec<HlsResource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_bytes: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserMediaResource {
    pub url: String,
    pub media_type: String,
    pub page_title: String,
    pub page_domain: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desired_quality: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cookie_token: Option<String>,
    #[serde(default, skip_serializing)]
    pub cookies: Option<Vec<crate::media::yt_dlp::BrowserCookie>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    pub observed_bytes: Option<u64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hls_playlist: Option<HlsPlaylist>,
    #[serde(default)]
    pub received_at_ms: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeMessage {
    action: String,
    pairing_code: Option<String>,
    extension_id: Option<String>,
    resource: Option<BrowserMediaResource>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeResponse {
    ok: bool,
    message: String,
    #[serde(default)]
    use_browser_login: bool,
    #[serde(default)]
    handoff_ack: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preferred_quality: Option<String>,
}

pub struct BrowserBridge {
    pairing_code: String,
    connected: AtomicBool,
    connection_attempted: AtomicBool,
    last_handshake_at_ms: AtomicU64,
    resources: Mutex<Vec<BrowserMediaResource>>,
    ephemeral_cookies: Mutex<std::collections::HashMap<String, (u64, Vec<crate::media::yt_dlp::BrowserCookie>)>>,
}

impl Default for BrowserBridge {
    fn default() -> Self {
        let mut bytes = [0_u8; 16];
        rand::rng().fill_bytes(&mut bytes);
        Self {
            pairing_code: bytes.iter().map(|byte| format!("{byte:02x}")).collect(),
            connected: AtomicBool::new(false),
            connection_attempted: AtomicBool::new(false),
            last_handshake_at_ms: AtomicU64::new(0),
            resources: Mutex::new(Vec::new()),
            ephemeral_cookies: Mutex::new(std::collections::HashMap::new()),
        }
    }
}

impl BrowserBridge {
    pub fn initialize(&self, app: AppHandle) -> Result<(), String> {
        #[cfg(windows)]
        {
            let config_dir = app.path().app_config_dir().map_err(|error| {
                format!("Could not find FluxNet's configuration directory: {error}")
            })?;
            std::fs::create_dir_all(&config_dir).map_err(|error| {
                format!("Could not create FluxNet's configuration directory: {error}")
            })?;
            let mut pipe_bytes = [0_u8; 16];
            rand::rng().fill_bytes(&mut pipe_bytes);
            let pipe_name = format!(
                r"\\.\pipe\fluxnet-browser-{}",
                pipe_bytes
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect::<String>()
            );
            let host_config = config_dir.join("browser-bridge.json");
            let config_json = serde_json::json!({ "pipeName": pipe_name });
            std::fs::write(
                &host_config,
                serde_json::to_vec(&config_json).map_err(|error| error.to_string())?,
            )
            .map_err(|error| {
                format!("Could not write the browser bridge configuration: {error}")
            })?;
            eprintln!(
                "[FluxNet][startup] pid={} profile={} exe={} pipe={}",
                std::process::id(),
                if cfg!(debug_assertions) { "dev" } else { "release" },
                std::env::current_exe()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|_| "<unknown>".into()),
                pipe_name
            );
            let app_for_thread = app.clone();
            std::thread::Builder::new()
                .name("fluxnet-browser-bridge".into())
                .spawn(move || {
                    if let Err(error) = run_pipe_server(&pipe_name, app_for_thread) {
                        eprintln!("FluxNet browser bridge stopped: {error}");
                    }
                })
                .map_err(|error| format!("Could not start the browser bridge: {error}"))?;
            app.emit("browser-bridge-status", self.status())
                .map_err(|error| format!("Could not publish browser bridge status: {error}"))?;
        }
        #[cfg(not(windows))]
        let _ = app;
        Ok(())
    }

    fn status(&self) -> BrowserBridgeStatus {
        let (native_host_status, registered_browsers) = Self::native_host_installation();
        let last_handshake_at_ms = self.last_handshake_at_ms.load(Ordering::Acquire);
        let now_ms = current_timestamp_ms();
        let connection_attempted =
            self.connection_attempted.load(Ordering::Acquire) || native_host_status == "installed";
        let connected = connection_status(
            connection_attempted,
            self.connected.load(Ordering::Acquire),
            last_handshake_at_ms,
            now_ms,
        ) == "connected";
        self.connected.store(connected, Ordering::Release);
        BrowserBridgeStatus {
            pairing_code: self.pairing_code.clone(),
            connection_status: connection_status(
                connection_attempted,
                connected,
                last_handshake_at_ms,
                now_ms,
            )
            .into(),
            last_handshake_at_ms: (last_handshake_at_ms > 0).then_some(last_handshake_at_ms),
            native_host_status,
            registered_browsers,
        }
    }

    #[cfg(windows)]
    fn native_host_installation() -> (String, Vec<String>) {
        use std::{ffi::OsStr, os::windows::ffi::OsStrExt};
        use windows_sys::Win32::{
            Foundation::ERROR_SUCCESS,
            System::Registry::{
                HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, RegCloseKey, RegOpenKeyExW,
            },
        };

        let host = "com.fluxnet.browser";
        let roots = [
            ("Chrome", "Software\\Google\\Chrome\\NativeMessagingHosts"),
            ("Edge", "Software\\Microsoft\\Edge\\NativeMessagingHosts"),
        ];
        let mut installed = Vec::new();
        for (browser, root) in roots {
            let key_path = format!("{root}\\{host}");
            let wide = OsStr::new(&key_path)
                .encode_wide()
                .chain(Some(0))
                .collect::<Vec<_>>();
            let mut key: HKEY = std::ptr::null_mut();
            let result = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    wide.as_ptr(),
                    0,
                    KEY_QUERY_VALUE,
                    &mut key,
                )
            };
            if result != ERROR_SUCCESS {
                continue;
            }
            let manifest = Self::read_native_host_manifest(key);
            unsafe { RegCloseKey(key) };
            if manifest.is_some_and(|path| Self::native_host_manifest_is_usable(&path)) {
                installed.push(browser.to_owned());
            }
        }
        (
            if installed.is_empty() {
                "notInstalled"
            } else {
                "installed"
            }
            .into(),
            installed,
        )
    }

    #[cfg(windows)]
    fn read_native_host_manifest(
        key: windows_sys::Win32::System::Registry::HKEY,
    ) -> Option<String> {
        use windows_sys::Win32::{
            Foundation::ERROR_SUCCESS,
            System::Registry::{REG_SZ, RegQueryValueExW},
        };

        let mut value_type = 0u32;
        let mut byte_count = 0u32;
        let result = unsafe {
            RegQueryValueExW(
                key,
                std::ptr::null(),
                std::ptr::null(),
                &mut value_type,
                std::ptr::null_mut(),
                &mut byte_count,
            )
        };
        if result != ERROR_SUCCESS || value_type != REG_SZ || byte_count < 2 {
            return None;
        }
        let mut buffer = vec![0u16; byte_count as usize / 2];
        let result = unsafe {
            RegQueryValueExW(
                key,
                std::ptr::null(),
                std::ptr::null(),
                &mut value_type,
                buffer.as_mut_ptr().cast(),
                &mut byte_count,
            )
        };
        if result != ERROR_SUCCESS {
            return None;
        }
        let length = buffer
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(buffer.len());
        String::from_utf16(&buffer[..length]).ok()
    }

    #[cfg(windows)]
    fn native_host_manifest_is_usable(path: &str) -> bool {
        let Ok(contents) = std::fs::read_to_string(path) else {
            return false;
        };
        let Ok(manifest) = serde_json::from_str::<serde_json::Value>(&contents) else {
            return false;
        };
        let valid_origins = manifest
            .get("allowed_origins")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|origins| {
                origins.len() == 1 && origins[0].as_str() == Some(TRUSTED_EXTENSION_ORIGIN)
            });
        manifest.get("name").and_then(serde_json::Value::as_str) == Some("com.fluxnet.browser")
            && manifest.get("type").and_then(serde_json::Value::as_str) == Some("stdio")
            && manifest
                .get("path")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|executable| std::path::Path::new(executable).is_file())
            && valid_origins
    }

    #[cfg(not(windows))]
    fn native_host_installation() -> (String, Vec<String>) {
        ("unsupported".into(), Vec::new())
    }

    fn add_resource(&self, resource: BrowserMediaResource) -> Result<(), String> {
        let mut resources = self
            .resources
            .lock()
            .map_err(|_| "Browser media history state lock was poisoned.".to_owned())?;
        if let Some(existing) = resources.iter_mut().find(|entry| {
            Self::browser_media_identity(entry) == Self::browser_media_identity(&resource)
        }) {
            *existing = resource;
            return Ok(());
        }
        resources.push(resource);
        if resources.len() > 100 {
            resources.remove(0);
        }
        Ok(())
    }

    fn browser_media_identity(resource: &BrowserMediaResource) -> Option<String> {
        let mut url = reqwest::Url::parse(&resource.url).ok()?;
        let hostname = url.host_str()?.to_ascii_lowercase();
        if hostname == "cdninstagram.com"
            || hostname.ends_with(".cdninstagram.com")
            || hostname == "fbcdn.net"
            || hostname.ends_with(".fbcdn.net")
        {
            url.set_query(None);
        }
        url.set_fragment(None);
        Some(format!("{}\n{}", resource.media_type, url))
    }

    fn resources(&self) -> Result<Vec<BrowserMediaResource>, String> {
        self.resources
            .lock()
            .map(|resources| resources.clone())
            .map_err(|_| "Browser media history state lock was poisoned.".to_owned())
    }

    fn clear_resources(&self) -> Result<(), String> {
        self.resources
            .lock()
            .map(|mut resources| resources.clear())
            .map_err(|_| "Browser media history state lock was poisoned.".to_owned())
    }

    fn store_ephemeral_cookies(
        &self,
        cookies: Vec<crate::media::yt_dlp::BrowserCookie>,
    ) -> Option<String> {
        if cookies.is_empty() {
            return None;
        }
        let now = current_timestamp_ms();
        let mut bytes = [0_u8; 16];
        rand::rng().fill_bytes(&mut bytes);
        let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        if let Ok(mut map) = self.ephemeral_cookies.lock() {
            map.retain(|_, (ts, _)| now.saturating_sub(*ts) < 300_000);
            if map.len() >= 16 {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, (ts, _))| *ts)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_key);
                }
            }
            map.insert(token.clone(), (now, cookies));
            Some(token)
        } else {
            None
        }
    }

    pub(crate) fn peek_cookies(
        &self,
        token: &str,
    ) -> Option<Vec<crate::media::yt_dlp::BrowserCookie>> {
        let now = current_timestamp_ms();
        let mut map = self.ephemeral_cookies.lock().ok()?;
        map.retain(|_, (ts, _)| now.saturating_sub(*ts) < 300_000);
        map.get(token).map(|(_, cookies)| cookies.clone())
    }

    pub(crate) fn take_cookies(
        &self,
        token: &str,
    ) -> Option<Vec<crate::media::yt_dlp::BrowserCookie>> {
        let now = current_timestamp_ms();
        let mut map = self.ephemeral_cookies.lock().ok()?;
        map.retain(|_, (ts, _)| now.saturating_sub(*ts) < 300_000);
        map.remove(token).map(|(_, cookies)| cookies)
    }
}

fn connection_status(
    connection_attempted: bool,
    authenticated: bool,
    last_handshake_at_ms: u64,
    now_ms: u64,
) -> &'static str {
    if authenticated
        && last_handshake_at_ms > 0
        && now_ms.saturating_sub(last_handshake_at_ms) <= CONNECTION_FRESHNESS_MS
    {
        "connected"
    } else if connection_attempted {
        "disconnected"
    } else {
        "awaitingPairing"
    }
}

#[cfg(windows)]
fn copy_windows_clipboard_text(
    value: &str,
    owner: windows_sys::Win32::Foundation::HWND,
) -> Result<(), String> {
    use std::{mem::size_of, ptr};
    use windows_sys::Win32::{
        Foundation::GlobalFree,
        System::{
            DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
            Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock},
        },
    };

    let wide = value.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let bytes = wide
        .len()
        .checked_mul(size_of::<u16>())
        .ok_or_else(|| "Pairing code is too large for the Windows clipboard.".to_owned())?;
    let memory = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes) };
    if memory.is_null() {
        return Err(format!(
            "Could not allocate Windows clipboard memory: {}",
            std::io::Error::last_os_error()
        ));
    }
    let buffer = unsafe { GlobalLock(memory) }.cast::<u16>();
    if buffer.is_null() {
        unsafe { GlobalFree(memory) };
        return Err(format!(
            "Could not access Windows clipboard memory: {}",
            std::io::Error::last_os_error()
        ));
    }
    unsafe {
        ptr::copy_nonoverlapping(wide.as_ptr(), buffer, wide.len());
        GlobalUnlock(memory);
    }
    if unsafe { OpenClipboard(owner) } == 0 {
        unsafe { GlobalFree(memory) };
        return Err(format!(
            "Could not open the Windows clipboard: {}",
            std::io::Error::last_os_error()
        ));
    }
    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe { CloseClipboard() };
        }
    }
    let _clipboard_guard = ClipboardGuard;
    if unsafe { EmptyClipboard() } == 0 {
        unsafe { GlobalFree(memory) };
        return Err(format!(
            "Could not clear the Windows clipboard: {}",
            std::io::Error::last_os_error()
        ));
    }
    if unsafe { SetClipboardData(13, memory) }.is_null() {
        unsafe { GlobalFree(memory) };
        return Err(format!(
            "Could not set the Windows clipboard text: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[tauri::command]
pub fn copy_browser_pairing_code(
    app: tauri::AppHandle,
    bridge: tauri::State<'_, BrowserBridge>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let window = app.get_webview_window("main").ok_or_else(|| {
            "FluxNet's main window is unavailable for clipboard access.".to_owned()
        })?;
        let owner = window
            .hwnd()
            .map_err(|error| format!("Could not access FluxNet's Windows window: {error}"))?
            .0;
        copy_windows_clipboard_text(&bridge.pairing_code, owner)
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        let _ = bridge;
        Err("Pairing-code clipboard support is available on Windows only.".into())
    }
}

#[tauri::command]
pub fn get_browser_bridge_status(bridge: tauri::State<'_, BrowserBridge>) -> BrowserBridgeStatus {
    bridge.status()
}

#[tauri::command]
pub fn get_browser_media_resources(
    bridge: tauri::State<'_, BrowserBridge>,
) -> Result<Vec<BrowserMediaResource>, String> {
    bridge.resources()
}

#[tauri::command]
pub fn clear_browser_media_resources(
    bridge: tauri::State<'_, BrowserBridge>,
) -> Result<(), String> {
    bridge.clear_resources()
}

fn current_timestamp_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn validate_hls_resource(resource: &mut HlsResource) -> Result<(), String> {
    if resource.url.len() > MAX_URL_LENGTH {
        return Err("An HLS segment URL is too long.".into());
    }
    let url = reqwest::Url::parse(&resource.url).map_err(|_| "An HLS segment URL is invalid.")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "HLS initialization and segment URLs must be credential-free HTTP or HTTPS URLs without fragments."
                .into(),
        );
    }
    if let Some(range) = &resource.byte_range {
        if range.length == 0 || range.offset.checked_add(range.length).is_none() {
            return Err("An HLS byte range has an invalid length or offset.".into());
        }
    }
    resource.url = url.to_string();
    Ok(())
}

pub(crate) fn validate_hls_playlist(
    mut playlist: HlsPlaylist,
    manifest_url: &reqwest::Url,
) -> Result<HlsPlaylist, String> {
    if playlist.version != 1 || playlist.container != "fmp4" {
        return Err("The HLS playlist model or media container is unsupported.".into());
    }
    if playlist.manifest_size_bytes == 0 || playlist.manifest_size_bytes > MAX_HLS_MANIFEST_BYTES {
        return Err(
            "The HLS media playlist is empty or exceeds the 1 MiB inspection limit.".into(),
        );
    }
    if playlist.segments.is_empty() || playlist.segments.len() > MAX_HLS_SEGMENTS {
        return Err(format!(
            "The HLS playlist must contain between 1 and {MAX_HLS_SEGMENTS} media segments."
        ));
    }
    let manifest_path = manifest_url.path().to_ascii_lowercase();
    if !manifest_path.ends_with(".m3u8") {
        return Err("An HLS media playlist must be identified by a .m3u8 URL.".into());
    }
    validate_hls_resource(&mut playlist.init)?;
    if reqwest::Url::parse(&playlist.init.url)
        .map_err(|_| "The HLS initialization URL is invalid.")?
        .path()
        .to_ascii_lowercase()
        .ends_with(".m3u8")
    {
        return Err("An HLS playlist cannot be used as its own initialization segment.".into());
    }
    for segment in &mut playlist.segments {
        validate_hls_resource(segment)?;
        let segment_url =
            reqwest::Url::parse(&segment.url).map_err(|_| "An HLS segment URL is invalid.")?;
        if segment_url.path().to_ascii_lowercase().ends_with(".m3u8") {
            return Err("Nested HLS playlists cannot be used as media segments.".into());
        }
    }
    let all_ranges_known = playlist
        .segments
        .iter()
        .all(|segment| segment.byte_range.is_some())
        && playlist.init.byte_range.is_some();
    let expected_bytes = if all_ranges_known {
        let total = playlist
            .segments
            .iter()
            .filter_map(|segment| segment.byte_range.as_ref())
            .try_fold(
                playlist
                    .init
                    .byte_range
                    .as_ref()
                    .map_or(0, |range| range.length),
                |sum, range| sum.checked_add(range.length),
            )
            .ok_or_else(|| "The HLS expected byte count overflowed.".to_owned())?;
        if total > MAX_HLS_EXPECTED_BYTES {
            return Err("The HLS playlist exceeds the 2 GiB download limit.".into());
        }
        Some(total)
    } else {
        None
    };
    if playlist.expected_bytes != expected_bytes {
        return Err("The HLS expected byte count does not match its declared byte ranges.".into());
    }
    Ok(playlist)
}

fn validate_resource(resource: BrowserMediaResource) -> Result<BrowserMediaResource, String> {
    if resource.url.len() > MAX_URL_LENGTH {
        return Err("The media URL is too long.".into());
    }
    let url = reqwest::Url::parse(&resource.url).map_err(|_| "The media URL is invalid.")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Only credential-free HTTP or HTTPS media URLs are accepted.".into());
    }
    let path = url.path().to_ascii_lowercase();
    if path.ends_with(".mpd") {
        return Err("DASH manifests are not supported as direct downloads.".into());
    }
    if resource.media_type == "hls" {
        if !path.ends_with(".m3u8") {
            return Err("An HLS media playlist must use a .m3u8 URL.".into());
        }
        let playlist = resource
            .hls_playlist
            .ok_or_else(|| "This HLS playlist is not safe to download.".to_owned())?;
        return validate_resource_metadata(
            BrowserMediaResource {
                hls_playlist: Some(validate_hls_playlist(playlist, &url)?),
                ..resource
            },
            url,
        );
    }
    if resource.hls_playlist.is_some() {
        return Err("An HLS playlist model cannot be used with this media type.".into());
    }
    let supported_video_type = matches!(resource.media_type.as_str(), "mp4" | "webm");
    if !supported_video_type {
        return Err("The media type is not supported.".into());
    }
    let expected_mime = format!("video/{}", resource.media_type);
    let path_has_supported_extension = path.ends_with(".mp4") || path.ends_with(".webm");
    let path_matches_type = path.ends_with(&format!(".{}", resource.media_type));
    let mime_matches_type = resource.mime_type.as_deref().is_some_and(|mime_type| {
        mime_type
            .split(';')
            .next()
            .is_some_and(|media_type| media_type.trim().eq_ignore_ascii_case(&expected_mime))
    });
    if (path_has_supported_extension && !path_matches_type)
        || (!path_has_supported_extension && !mime_matches_type)
    {
        return Err("The media type does not match the URL.".into());
    }
    validate_resource_metadata(resource, url)
}

fn validate_download_resource(
    resource: BrowserMediaResource,
) -> Result<BrowserMediaResource, String> {
    if resource.url.len() > MAX_URL_LENGTH {
        return Err("The download URL is too long.".into());
    }
    let url = reqwest::Url::parse(&resource.url).map_err(|_| "The download URL is invalid.")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Only credential-free HTTP or HTTPS download URLs are accepted.".into());
    }
    if resource.media_type.is_empty()
        || resource.media_type.len() > 32
        || !resource.media_type.as_bytes()[0].is_ascii_alphanumeric()
        || !resource
            .media_type
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
    {
        return Err("The browser download file type is invalid.".into());
    }
    if resource
        .mime_type
        .as_ref()
        .is_some_and(|value| value.len() > 128)
        || resource
            .filename
            .as_ref()
            .is_some_and(|value| value.len() > MAX_TEXT_LENGTH)
    {
        return Err("The browser download metadata is too long.".into());
    }
    if let Some(fallback_url) = resource.fallback_url.as_deref() {
        if fallback_url.len() > MAX_URL_LENGTH {
            return Err("The fallback media URL is too long.".into());
        }
        let parsed_fb = reqwest::Url::parse(fallback_url)
            .map_err(|_| "The fallback media URL is invalid.")?;
        if !matches!(parsed_fb.scheme(), "http" | "https")
            || parsed_fb.host_str().is_none()
            || !parsed_fb.username().is_empty()
            || parsed_fb.password().is_some()
        {
            return Err("Only credential-free HTTP or HTTPS fallback URLs are accepted.".into());
        }
    }
    if resource.media_type == "hls" {
        let playlist = resource
            .hls_playlist
            .clone()
            .ok_or_else(|| "This HLS playlist is not safe to download.".to_owned())?;
        return validate_resource_metadata(
            BrowserMediaResource {
                hls_playlist: Some(validate_hls_playlist(playlist, &url)?),
                ..resource
            },
            url,
        );
    }
    if resource.hls_playlist.is_some() {
        return Err("An HLS playlist model cannot be used with this media type.".into());
    }
    validate_resource_metadata(resource, url)
}

fn validate_resource_metadata(
    resource: BrowserMediaResource,
    url: reqwest::Url,
) -> Result<BrowserMediaResource, String> {
    let url = if resource.media_type == "mp4" {
        crate::download_manager::normalize_instagram_media_url(&url)?
    } else {
        url
    };
    if resource.page_title.len() > MAX_TEXT_LENGTH || resource.page_domain.len() > MAX_TEXT_LENGTH {
        return Err("The source page information is too long.".into());
    }
    if resource.filename.as_ref().is_some_and(|filename| {
        filename.len() > MAX_TEXT_LENGTH
            || filename
                .chars()
                .any(|character| matches!(character, '/' | '\\' | '\0'))
            || filename == "."
            || filename == ".."
    }) || resource
        .mime_type
        .as_ref()
        .is_some_and(|mime_type| mime_type.len() > 128)
    {
        return Err("The browser resource metadata is invalid or too long.".into());
    }
    if resource.width.is_some_and(|width| width > 16_384)
        || resource.height.is_some_and(|height| height > 16_384)
        || resource.tab_id.is_some_and(|tab_id| tab_id < 0)
        || resource
            .video_id
            .as_ref()
            .is_some_and(|value| value.len() > 128)
        || resource
            .source_id
            .as_ref()
            .is_some_and(|value| value.len() > MAX_URL_LENGTH + 32)
        || resource
            .page_url
            .as_ref()
            .is_some_and(|value| value.len() > MAX_URL_LENGTH)
    {
        return Err("The browser resource metadata is outside the accepted range.".into());
    }
    Ok(BrowserMediaResource {
        url: url.to_string(),
        page_title: resource.page_title.trim().to_owned(),
        page_domain: resource.page_domain.trim().to_owned(),
        received_at_ms: current_timestamp_ms(),
        ..resource
    })
}

#[allow(dead_code)]
fn is_instagram_byte_range_url(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    let instagram_cdn = host == "cdninstagram.com"
        || host.ends_with(".cdninstagram.com")
        || host == "fbcdn.net"
        || host.ends_with(".fbcdn.net");
    instagram_cdn
        && url
            .query_pairs()
            .any(|(name, _)| name == "bytestart" || name == "byteend")
}

fn handle_native_message(
    bytes: &[u8],
    bridge: &BrowserBridge,
    app: &AppHandle,
) -> Result<NativeResponse, String> {
    let message = match parse_native_message(bytes, &bridge.pairing_code) {
        Ok(message) => message,
        Err(error) => {
            record_bridge_connection(bridge, app, false)?;
            return Err(error);
        }
    };
    let app_settings_snapshot = app
        .try_state::<crate::app_settings::AppSettingsState>()
        .and_then(|state| state.get().ok());
    let use_browser_login = app_settings_snapshot
        .as_ref()
        .is_some_and(|s| s.use_browser_login_for_downloads);
    let preferred_quality = app_settings_snapshot
        .as_ref()
        .and_then(|s| s.preferred_quality.clone());
    let response = if message.action == "ping" {
        Ok(NativeResponse {
            ok: true,
            message: "FluxNet is connected.".into(),
            use_browser_login,
            handoff_ack: false,
            preferred_quality,
        })
    } else if message.action == "preDiscover" {
        handle_pre_discover_message(message, app, use_browser_login, preferred_quality)
    } else {
        handle_resource_message(message, bridge, app, use_browser_login, preferred_quality)
    };
    match response {
        Ok(response) => {
            record_bridge_connection(bridge, app, true)?;
            Ok(response)
        }
        Err(error) => {
            record_bridge_connection(bridge, app, false)?;
            Err(error)
        }
    }
}

fn record_bridge_connection(
    bridge: &BrowserBridge,
    app: &AppHandle,
    authenticated: bool,
) -> Result<(), String> {
    bridge.connection_attempted.store(true, Ordering::Release);
    bridge.connected.store(authenticated, Ordering::Release);
    if authenticated {
        bridge
            .last_handshake_at_ms
            .store(current_timestamp_ms(), Ordering::Release);
    }
    app.emit("browser-bridge-status", bridge.status())
        .map_err(|error| error.to_string())
}

fn handle_pre_discover_message(
    message: NativeMessage,
    app: &AppHandle,
    use_browser_login: bool,
    preferred_quality: Option<String>,
) -> Result<NativeResponse, String> {
    let mut resource = message.resource.ok_or_else(|| {
        "The browser message did not include a media resource.".to_owned()
    })?;
    let normalized_url = crate::media::yt_dlp::validate_public_page_url(&resource.url)
        .map_err(|error| error.to_string())?;
    let incoming_cookies = resource.cookies.take();
    let scoped_cookies = if use_browser_login {
        incoming_cookies.and_then(|raw| {
            let scoped = crate::media::yt_dlp::filter_cookies_for_url(raw, &normalized_url);
            if scoped.is_empty() { None } else { Some(scoped) }
        })
    } else {
        None
    };
    #[cfg(windows)]
    if let Some(manager) = app.try_state::<crate::download_manager::DownloadManager>() {
        manager.spawn_pre_discovery(app.clone(), normalized_url, scoped_cookies);
    }
    #[cfg(not(windows))]
    let _ = (app, normalized_url, scoped_cookies);
    Ok(NativeResponse {
        ok: true,
        message: "Pre-discovery started.".into(),
        use_browser_login,
        handoff_ack: false,
        preferred_quality,
    })
}

fn handle_resource_message(
    message: NativeMessage,
    bridge: &BrowserBridge,
    app: &AppHandle,
    use_browser_login: bool,
    preferred_quality: Option<String>,
) -> Result<NativeResponse, String> {
    let is_download = message.action == "sendDownload";
    let mut resource =
        if message.action == "sendMedia" {
            validate_resource(message.resource.ok_or_else(|| {
                "The browser message did not include a media resource.".to_owned()
            })?)?
        } else if is_download {
            validate_download_resource(message.resource.ok_or_else(|| {
                "The browser message did not include a download resource.".to_owned()
            })?)?
        } else if message.action == "reportUnsupported" {
            validate_unsupported_resource(message.resource.ok_or_else(|| {
                "The browser message did not include a media resource.".to_owned()
            })?)?
        } else {
            return Err("The browser action is not supported.".into());
        };
    // Ephemeral per-site cookie handling: ONLY when opt-in toggle is ON and user clicked Download.
    // Raw cookie values are stripped immediately and never stored in resources, history, or emitted events.
    let incoming_cookies = resource.cookies.take();
    resource.cookie_token = None;
    let mut cookies_for_prediscovery: Option<Vec<crate::media::yt_dlp::BrowserCookie>> = None;
    if is_download && use_browser_login {
        if let Some(raw_cookies) = incoming_cookies {
            let scoped =
                crate::media::yt_dlp::filter_cookies_for_url(raw_cookies, &resource.url);
            if !scoped.is_empty() {
                cookies_for_prediscovery = Some(scoped.clone());
                resource.cookie_token = bridge.store_ephemeral_cookies(scoped);
            }
        }
    }
    // Part 49: Kick off deduplicated pre-discovery immediately when sendDownload arrives
    // so discovery runs in parallel with dialog window opening/mounting (t = 0 ms).
    #[cfg(windows)]
    if is_download && resource.media_type == "website-video" {
        if let Ok(normalized_url) = crate::media::yt_dlp::validate_public_page_url(&resource.url) {
            if let Some(manager) = app.try_state::<crate::download_manager::DownloadManager>() {
                manager.spawn_pre_discovery(app.clone(), normalized_url, cookies_for_prediscovery);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = cookies_for_prediscovery;
    if is_download {
        eprintln!(
            "[FluxNet][handoff] ts={} pid={} url={} format={} login_toggle={} cookie_token={}",
            current_timestamp_ms(),
            std::process::id(),
            resource.url,
            resource.media_type,
            if use_browser_login { "ON" } else { "OFF" },
            if resource.cookie_token.is_some() {
                "present"
            } else {
                "absent"
            },
        );
    }
    bridge.add_resource(resource.clone())?;
    app.emit("browser-media-detected", &resource)
        .map_err(|error| format!("Could not send media to FluxNet: {error}"))?;
    if is_download {
        // Open and foreground ONLY the dedicated standalone download dialog window so the
        // main FluxNet window stays minimized/hidden in the system tray (IDM-like behavior).
        crate::open_download_dialog_window(app, resource.clone())?;
    }
    Ok(NativeResponse {
        ok: true,
        message: if is_download {
            "Browser download accepted by FluxNet.".into()
        } else if resource.media_type == "hls" || resource.media_type == "dash" {
            "Unsupported manifest reported to FluxNet.".into()
        } else {
            "Media resource sent to FluxNet for review.".into()
        },
        use_browser_login,
        handoff_ack: is_download,
        preferred_quality,
    })
}

fn validate_unsupported_resource(
    resource: BrowserMediaResource,
) -> Result<BrowserMediaResource, String> {
    if resource.url.len() > MAX_URL_LENGTH {
        return Err("The media URL is too long.".into());
    }
    let url = reqwest::Url::parse(&resource.url).map_err(|_| "The media URL is invalid.")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Only credential-free HTTP or HTTPS media URLs are accepted.".into());
    }
    let path = url.path().to_ascii_lowercase();
    let is_manifest = (path.ends_with(".m3u8") && resource.media_type == "hls")
        || (path.ends_with(".mpd") && resource.media_type == "dash");
    let is_confirmed_unsupported_video = resource.media_type == "unsupported-video"
        && resource.width.is_some_and(|width| width > 0)
        && resource.height.is_some_and(|height| height > 0)
        && !path.ends_with(".m3u8")
        && !path.ends_with(".mpd")
        && ![
            ".aac", ".aiff", ".amr", ".apk", ".ac3", ".csv", ".dmg", ".doc", ".docx", ".exe",
            ".flac", ".gif", ".gz", ".iso", ".jpeg", ".jpg", ".m4a", ".m4b", ".mid", ".midi",
            ".mp2", ".mp3", ".msi", ".opus", ".pdf", ".png", ".ppt", ".pptx", ".rar", ".7z",
            ".tar", ".txt", ".wav", ".webp", ".wma", ".xls", ".xlsx", ".zip",
        ]
        .iter()
        .any(|extension| path.ends_with(extension))
        && resource.mime_type.as_deref().is_none_or(|mime_type| {
            let mime = mime_type
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            mime.is_empty()
                || mime.starts_with("video/")
                || mime == "application/octet-stream"
                || mime == "binary/octet-stream"
        });
    if !is_manifest && !is_confirmed_unsupported_video {
        return Err(
            "Only recognized manifests or confirmed unsupported video sources can be reported."
                .into(),
        );
    }
    if resource.page_title.len() > MAX_TEXT_LENGTH || resource.page_domain.len() > MAX_TEXT_LENGTH {
        return Err("The source page information is too long.".into());
    }
    if resource.width.is_some_and(|width| width > 16_384)
        || resource.height.is_some_and(|height| height > 16_384)
    {
        return Err("The media dimensions are outside the accepted range.".into());
    }
    Ok(BrowserMediaResource {
        url: url.to_string(),
        page_title: resource.page_title.trim().to_owned(),
        page_domain: resource.page_domain.trim().to_owned(),
        received_at_ms: current_timestamp_ms(),
        ..resource
    })
}

fn parse_native_message(bytes: &[u8], pairing_code: &str) -> Result<NativeMessage, String> {
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err("The browser message exceeded the size limit.".into());
    }
    let message: NativeMessage =
        serde_json::from_slice(bytes).map_err(|_| "The browser message is invalid.")?;
    let trusted_extension = message.extension_id.as_deref() == Some(TRUSTED_EXTENSION_ID);
    let paired_extension = message.pairing_code.as_deref() == Some(pairing_code);
    if !trusted_extension && !paired_extension {
        return Err("The Native Messaging caller is not the installed FluxNet extension.".into());
    }
    Ok(message)
}

#[cfg(windows)]
fn run_pipe_server(pipe_name: &str, app: AppHandle) -> Result<(), String> {
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt, os::windows::io::FromRawHandle};
    use windows_sys::Win32::{
        Foundation::{ERROR_PIPE_CONNECTED, GetLastError, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{FILE_FLAGS_AND_ATTRIBUTES, FlushFileBuffers},
        System::Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
            PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
        },
    };

    let bridge = app.state::<BrowserBridge>();
    let name: Vec<u16> = OsStr::new(pipe_name).encode_wide().chain(Some(0)).collect();
    // Create a persistent pipe handle and reuse it via DisconnectNamedPipe so the pipe name
    // never briefly vanishes between rapid sequential messages (e.g. ping + sendDownload).
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            0x00000003 as FILE_FLAGS_AND_ATTRIBUTES,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            16,
            MAX_MESSAGE_BYTES as u32,
            MAX_MESSAGE_BYTES as u32,
            0,
            std::ptr::null(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let mut stream = std::mem::ManuallyDrop::new(unsafe { std::fs::File::from_raw_handle(handle as _) });
    loop {
        let connected = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) } != 0
            || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED;
        if connected {
            if let Err(error) = process_pipe_message(&mut stream, &bridge, &app) {
                eprintln!("Rejected browser bridge message: {error}");
            }
            unsafe {
                FlushFileBuffers(handle);
                DisconnectNamedPipe(handle);
            }
        } else {
            unsafe {
                DisconnectNamedPipe(handle);
            }
        }
    }
}

#[cfg(windows)]
fn process_pipe_message(
    stream: &mut std::fs::File,
    bridge: &BrowserBridge,
    app: &AppHandle,
) -> Result<(), String> {
    use std::io::{Read, Write};
    let mut length_bytes = [0_u8; 4];
    stream
        .read_exact(&mut length_bytes)
        .map_err(|error| error.to_string())?;
    let length = u32::from_le_bytes(length_bytes) as usize;
    if length > MAX_MESSAGE_BYTES {
        return Err("The browser message exceeded the size limit.".into());
    }
    let mut payload = vec![0; length];
    stream
        .read_exact(&mut payload)
        .map_err(|error| error.to_string())?;
    let response = match handle_native_message(&payload, bridge, app) {
        Ok(response) => response,
        Err(message) => NativeResponse {
            ok: false,
            message,
            use_browser_login: false,
            handoff_ack: false,
            preferred_quality: None,
        },
    };
    let response = serde_json::to_vec(&response).map_err(|error| error.to_string())?;
    stream
        .write_all(&(response.len() as u32).to_le_bytes())
        .and_then(|_| stream.write_all(&response))
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_state_requires_a_recent_authenticated_request() {
        assert_eq!(
            connection_status(false, false, 0, 100_000),
            "awaitingPairing"
        );
        assert_eq!(connection_status(true, false, 0, 100_000), "disconnected");
        assert_eq!(connection_status(true, true, 80_001, 100_000), "connected");
        assert_eq!(
            connection_status(true, true, 10_000, 160_001),
            "disconnected"
        );
        assert_eq!(connection_status(true, true, 100_001, 100_000), "connected");
    }

    fn resource(url: &str, media_type: &str) -> BrowserMediaResource {
        BrowserMediaResource {
            url: url.into(),
            media_type: media_type.into(),
            page_title: "Example".into(),
            page_domain: "example.com".into(),
            handoff_id: None,
            tab_id: None,
            video_id: None,
            source_id: None,
            page_url: None,
            fallback_url: None,
            desired_quality: None,
            cookie_token: None,
            cookies: None,
            filename: None,
            mime_type: None,
            total_bytes: None,
            observed_bytes: None,
            width: None,
            height: None,
            hls_playlist: None,
            received_at_ms: 0,
        }
    }

    fn hls_playlist() -> HlsPlaylist {
        HlsPlaylist {
            version: 1,
            container: "fmp4".into(),
            manifest_size_bytes: 128,
            init: HlsResource {
                url: "https://cdn.example/init.mp4".into(),
                byte_range: None,
            },
            segments: vec![HlsResource {
                url: "https://cdn.example/segment-1.m4s".into(),
                byte_range: None,
            }],
            expected_bytes: None,
        }
    }

    #[test]
    fn accepts_direct_media_and_preserves_query_parameters() {
        let valid = validate_resource(resource(
            "https://cdn.example/video.mp4?token=short-lived",
            "mp4",
        ))
        .unwrap();
        assert!(valid.url.contains("?token=short-lived"));
    }

    #[test]
    fn accepts_only_mp4_webm_and_matching_video_mime_urls() {
        assert!(validate_resource(resource("https://cdn.example/clip.webm", "webm")).is_ok());
        assert!(validate_resource(resource("https://cdn.example/clip.mkv", "mkv")).is_err());
        let mut extensionless = resource("https://cdn.example/stream?id=8", "mp4");
        extensionless.mime_type = Some("video/mp4; codecs=\"avc1.42E01E\"".into());
        assert!(validate_resource(extensionless).is_ok());
        let mut mismatched = resource("https://cdn.example/clip.webm", "mp4");
        mismatched.mime_type = Some("video/mp4".into());
        assert!(validate_resource(mismatched).is_err());
    }

    #[test]
    fn validates_finite_hls_fmp4_handoff_models_and_preserves_source_urls() {
        let mut candidate = resource("https://cdn.example/playlist.m3u8?token=short-lived", "hls");
        candidate.hls_playlist = Some(hls_playlist());
        let validated = validate_resource(candidate.clone()).unwrap();
        assert_eq!(
            validated.url,
            "https://cdn.example/playlist.m3u8?token=short-lived"
        );
        assert!(validated.hls_playlist.is_some());

        candidate.hls_playlist.as_mut().unwrap().init.url =
            "https://user:password@cdn.example/init.mp4".into();
        assert!(validate_resource(candidate).is_err());
    }

    #[test]
    fn normalizes_instagram_byte_range_video_handoffs_and_rejects_audio_only_tracks() {
        let reel = validate_resource(resource(
            "https://scontent.cdninstagram.com/v/t51/reel.mp4?bytestart=0&byteend=10399&token=private",
            "mp4",
        ))
        .unwrap();
        assert_eq!(
            reel.url,
            "https://scontent.cdninstagram.com/v/t51/reel.mp4?token=private"
        );

        let story = validate_download_resource(resource(
            "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/story.mp4?signature=private&efg=eyJ2ZW5jb2RlX3RhZyI6ImlnLXhwdmRzLnN0b3J5Lmlnd3d3LUMzLmRhc2hfdnA5LWJhc2ljLWdlbjJfMTA4MHAifQ%3D%3D&bytestart=12446925&byteend=13553649",
            "mp4",
        ))
        .unwrap();
        assert_eq!(
            story.url,
            "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/story.mp4?signature=private&efg=eyJ2ZW5jb2RlX3RhZyI6ImlnLXhwdmRzLnN0b3J5Lmlnd3d3LUMzLmRhc2hfdnA5LWJhc2ljLWdlbjJfMTA4MHAifQ%3D%3D"
        );

        let audio_track = resource(
            "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m78/audio.mp4?efg=eyJ2ZW5jb2RlX3RhZyI6ImlnLXhwdmRzLmNsaXBzLmMyLUMzLmRhc2hfbG5faGVhYWNfdmJyM19hdWRpbyJ9&oh=sig&oe=6AF1109C&bytestart=1012&byteend=20367",
            "mp4",
        );
        assert!(validate_resource(audio_track.clone()).is_err());
        assert!(validate_download_resource(audio_track).is_err());

        let malformed_range = resource(
            "https://scontent.cdninstagram.com/v/t51/reel.mp4?bytestart=500&byteend=100&token=private",
            "mp4",
        );
        assert!(validate_resource(malformed_range).is_err());

        assert!(
            validate_resource(resource(
                "https://scontent.cdninstagram.com/v/t51/reel.mp4?signature=private",
                "mp4",
            ))
            .is_ok()
        );
    }

    #[test]
    fn validates_hls_ranges_counts_and_expected_bytes() {
        let manifest = reqwest::Url::parse("https://cdn.example/playlist.m3u8").unwrap();
        let mut playlist = hls_playlist();
        playlist.init.byte_range = Some(HlsByteRange {
            length: 10,
            offset: 0,
        });
        playlist.segments[0].byte_range = Some(HlsByteRange {
            length: 20,
            offset: 10,
        });
        playlist.expected_bytes = Some(30);
        assert!(validate_hls_playlist(playlist.clone(), &manifest).is_ok());

        playlist.expected_bytes = Some(31);
        assert!(validate_hls_playlist(playlist.clone(), &manifest).is_err());

        playlist.expected_bytes = Some(30);
        let segment = playlist.segments[0].clone();
        playlist.segments.resize(MAX_HLS_SEGMENTS + 1, segment);
        assert!(validate_hls_playlist(playlist, &manifest).is_err());
    }

    #[test]
    fn rejects_hls_credentials_fragments_and_overflowing_byte_ranges() {
        let manifest = reqwest::Url::parse("https://cdn.example/playlist.m3u8").unwrap();
        let mut playlist = hls_playlist();

        playlist.init.url = "https://user:password@cdn.example/init.mp4".into();
        assert!(validate_hls_playlist(playlist.clone(), &manifest).is_err());

        playlist.init.url = "https://cdn.example/init.mp4#fragment".into();
        assert!(validate_hls_playlist(playlist.clone(), &manifest).is_err());

        playlist.init.url = "https://cdn.example/init.mp4".into();
        playlist.init.byte_range = Some(HlsByteRange {
            length: 1,
            offset: u64::MAX,
        });
        assert!(validate_hls_playlist(playlist, &manifest).is_err());
    }

    #[test]
    fn validated_media_uses_the_existing_download_filename_path() {
        let mut candidate = resource(
            "https://cdn.example/path/clip.webm?token=short-lived",
            "webm",
        );
        candidate.page_title = "Clip title".into();
        let valid = validate_resource(candidate).unwrap();
        let filename = crate::download_manager::suggested_filename_with_metadata(
            &valid.url,
            Some(&valid.page_title),
            Some(&valid.page_domain),
            Some(&valid.media_type),
            valid.filename.as_deref(),
        )
        .unwrap();
        assert_eq!(filename, "Clip title.webm");
    }

    #[test]
    fn rejects_credentials_and_manifests() {
        assert!(
            validate_resource(resource("https://user:pass@cdn.example/video.mp4", "mp4")).is_err()
        );
        assert!(validate_resource(resource("https://cdn.example/list.m3u8", "mp4")).is_err());
    }

    #[test]
    fn rejects_non_media_paths() {
        assert!(validate_resource(resource("https://cdn.example/file.zip", "mp4")).is_err());
    }

    #[test]
    fn validates_browser_download_handoffs_without_credentials() {
        let mut download = resource("https://files.example/archive.zip?token=short-lived", "zip");
        download.filename = Some("archive.zip".into());
        download.mime_type = Some("application/zip".into());
        download.total_bytes = Some(4096);
        assert!(
            validate_download_resource(download.clone())
                .unwrap()
                .url
                .contains("?token=short-lived")
        );

        download.url = "https://user:pass@files.example/archive.zip".into();
        assert!(validate_download_resource(download).is_err());

        let mut invalid_name = resource("https://files.example/archive.zip", "zip");
        invalid_name.filename = Some("..\\archive.zip".into());
        assert!(validate_download_resource(invalid_name).is_err());
    }

    #[test]
    fn browser_video_handoff_filename_prefers_page_title_over_cdn_filename() {
        let mut download = resource(
            "https://scontent.cdninstagram.com/long-hash-generated-name.mp4?token=private#clip",
            "mp4",
        );
        download.page_title = "My Instagram video".into();
        download.page_domain = "www.instagram.com".into();
        download.filename = Some(format!("{}.mp4", "a".repeat(240)));
        let validated = validate_download_resource(download).unwrap();
        let filename = crate::download_manager::suggested_filename_with_metadata(
            &validated.url,
            Some(&validated.page_title),
            Some(&validated.page_domain),
            Some(&validated.media_type),
            validated.filename.as_deref(),
        )
        .unwrap();

        assert_eq!(filename, "My Instagram video.mp4");
        assert_eq!(
            validated.url,
            "https://scontent.cdninstagram.com/long-hash-generated-name.mp4?token=private#clip"
        );
    }

    #[test]
    fn accepts_manifests_only_as_unsupported_resources() {
        assert!(
            validate_unsupported_resource(resource("https://cdn.example/list.m3u8", "hls")).is_ok()
        );
        assert!(validate_resource(resource("https://cdn.example/list.m3u8", "hls")).is_err());
        assert!(
            validate_unsupported_resource(resource("https://cdn.example/list.mpd", "mp4")).is_err()
        );
    }

    #[test]
    fn accepts_only_confirmed_http_video_as_unsupported_media() {
        let mut video = resource("https://cdn.example/stream?id=1", "unsupported-video");
        video.mime_type = Some("application/octet-stream".into());
        video.width = Some(1280);
        video.height = Some(720);
        assert!(validate_unsupported_resource(video.clone()).is_ok());

        video.url = "blob:https://cdn.example/stream-id".into();
        assert!(validate_unsupported_resource(video.clone()).is_err());

        video.url = "https://cdn.example/audio.mp3".into();
        assert!(validate_unsupported_resource(video.clone()).is_err());

        video.url = "https://cdn.example/image.jpg".into();
        assert!(validate_unsupported_resource(video.clone()).is_err());

        video.url = "https://cdn.example/media?id=1".into();
        video.mime_type = Some("application/pdf".into());
        assert!(validate_unsupported_resource(video.clone()).is_err());

        video.mime_type = Some("application/octet-stream".into());
        video.url = "https://cdn.example/manifest.mpd".into();
        assert!(validate_unsupported_resource(video.clone()).is_err());

        video.url = "https://cdn.example/stream?id=1".into();
        video.width = None;
        assert!(validate_unsupported_resource(video).is_err());
    }

    #[test]
    fn validates_pairing_code_and_message_shape() {
        let payload = br#"{"action":"ping","pairingCode":"secret"}"#;
        assert!(parse_native_message(payload, "secret").is_ok());
        assert!(parse_native_message(payload, "other").is_err());
        assert!(parse_native_message(b"not json", "secret").is_err());
    }

    #[test]
    fn accepts_the_exact_installed_extension_identity_without_manual_pairing() {
        let payload = br#"{"action":"ping","extensionId":"clgiddogjgpjllmjgpffopnmighkmhae"}"#;
        assert!(parse_native_message(payload, "secret").is_ok());
        let unauthorized = br#"{"action":"ping","extensionId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#;
        assert!(parse_native_message(unauthorized, "secret").is_err());
    }

    #[test]
    fn retains_a_bounded_deduplicated_resource_snapshot() {
        let bridge = BrowserBridge::default();
        for index in 0..101 {
            bridge
                .add_resource(resource(&format!("https://cdn.example/{index}.mp4"), "mp4"))
                .unwrap();
        }
        bridge
            .add_resource(resource("https://cdn.example/100.mp4", "mp4"))
            .unwrap();
        let resources = bridge.resources().unwrap();
        assert_eq!(resources.len(), 100);
        assert_eq!(resources[0].url, "https://cdn.example/1.mp4");
    }

    #[test]
    fn deduplicates_instagram_media_with_rotating_signatures_and_keeps_latest_url() {
        let bridge = BrowserBridge::default();
        bridge
            .add_resource(resource(
                "https://scontent.cdninstagram.com/v/t51/clip.mp4?_nc_sid=old",
                "mp4",
            ))
            .unwrap();
        bridge
            .add_resource(resource(
                "https://scontent.cdninstagram.com/v/t51/clip.mp4?_nc_sid=new",
                "mp4",
            ))
            .unwrap();
        bridge
            .add_resource(resource(
                "https://scontent.cdninstagram.com/v/t51/other.mp4?_nc_sid=new",
                "mp4",
            ))
            .unwrap();
        let resources = bridge.resources().unwrap();
        assert_eq!(resources.len(), 2);
        assert_eq!(
            resources[0].url,
            "https://scontent.cdninstagram.com/v/t51/clip.mp4?_nc_sid=new"
        );
    }

    #[cfg(windows)]
    #[test]
    fn copies_pairing_code_to_the_windows_clipboard() {
        use windows_sys::Win32::{
            System::DataExchange::{
                CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
                OpenClipboard,
            },
            System::Memory::{GlobalLock, GlobalSize, GlobalUnlock},
            UI::WindowsAndMessaging::GetDesktopWindow,
        };

        fn clipboard_formats() -> Result<Vec<u32>, String> {
            if unsafe { OpenClipboard(std::ptr::null_mut()) } == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            struct Guard;
            impl Drop for Guard {
                fn drop(&mut self) {
                    unsafe { CloseClipboard() };
                }
            }
            let _guard = Guard;
            let mut formats = Vec::new();
            let mut current = 0;
            loop {
                current = unsafe { EnumClipboardFormats(current) };
                if current == 0 {
                    break;
                }
                formats.push(current);
            }
            Ok(formats)
        }

        fn clipboard_text() -> Option<String> {
            if unsafe { OpenClipboard(std::ptr::null_mut()) } == 0 {
                return None;
            }
            struct Guard;
            impl Drop for Guard {
                fn drop(&mut self) {
                    unsafe { CloseClipboard() };
                }
            }
            let _guard = Guard;
            let memory = unsafe { GetClipboardData(13) };
            if memory.is_null() {
                return None;
            }
            let bytes = unsafe { GlobalSize(memory) };
            let pointer = unsafe { GlobalLock(memory) }.cast::<u16>();
            if pointer.is_null() {
                return None;
            }
            let units = bytes / std::mem::size_of::<u16>();
            let text = unsafe { std::slice::from_raw_parts(pointer, units) };
            let length = text.iter().position(|unit| *unit == 0).unwrap_or(units);
            let result = String::from_utf16(&text[..length]).ok();
            unsafe { GlobalUnlock(memory) };
            result
        }

        let formats = match clipboard_formats() {
            Ok(formats) if formats.iter().all(|format| *format == 13) => formats,
            Ok(_) => {
                eprintln!("Skipping clipboard test to preserve non-text clipboard data.");
                return;
            }
            Err(error) => {
                eprintln!("Skipping clipboard test because the clipboard is unavailable: {error}");
                return;
            }
        };
        let previous_text = clipboard_text();
        if formats.contains(&13) && previous_text.is_none() {
            eprintln!("Skipping clipboard test because existing text could not be preserved.");
            return;
        }
        struct RestoreClipboard(Option<String>);
        impl Drop for RestoreClipboard {
            fn drop(&mut self) {
                let owner = unsafe { GetDesktopWindow() };
                if let Some(text) = &self.0 {
                    if let Err(error) = copy_windows_clipboard_text(text, owner) {
                        eprintln!("Could not restore previous Windows clipboard text: {error}");
                    }
                } else if unsafe { OpenClipboard(owner) } != 0 {
                    unsafe {
                        EmptyClipboard();
                        CloseClipboard();
                    }
                }
            }
        }
        let _restore = RestoreClipboard(previous_text);
        let owner = unsafe { GetDesktopWindow() };
        let value = "fluxnet-clipboard-integration-test";
        copy_windows_clipboard_text(value, owner)
            .expect("text should copy to the Windows clipboard");
        assert_eq!(
            clipboard_text().as_deref(),
            Some(value),
            "the Windows clipboard should contain the copied text"
        );
    }

    #[test]
    fn preserves_selected_video_identity_and_unique_filename_end_to_end() {
        let mut res_a = resource(
            "https://scontent.cdninstagram.com/v/t50.2886-16/video_a.mp4?efg=video_a&bytestart=0&byteend=1023&oe=1",
            "mp4",
        );
        res_a.page_title = "Instagram".into();
        res_a.page_domain = "www.instagram.com".into();
        res_a.tab_id = Some(42);
        res_a.video_id = Some("vid-1".into());
        res_a.source_id = Some("mp4:https://scontent.cdninstagram.com/v/t50.2886-16/video_a.mp4?efg=video_a&oe=1".into());
        res_a.page_url = Some("https://www.instagram.com/alice/reel/C8reelAAA11/".into());
        res_a.filename = Some("alice_C8reelAAA11.mp4".into());
        res_a.width = Some(720);
        res_a.height = Some(1280);

        let mut res_b = resource(
            "https://scontent.cdninstagram.com/v/t50.2886-16/video_b.mp4?efg=video_b&oe=2",
            "mp4",
        );
        res_b.page_title = "Instagram".into();
        res_b.page_domain = "www.instagram.com".into();
        res_b.tab_id = Some(42);
        res_b.video_id = Some("vid-2".into());
        res_b.source_id = Some("mp4:https://scontent.cdninstagram.com/v/t50.2886-16/video_b.mp4?efg=video_b&oe=2".into());
        res_b.page_url = Some("https://www.instagram.com/bob/reel/C8reelBBB22/".into());
        res_b.filename = Some("bob_C8reelBBB22.mp4".into());
        res_b.width = Some(720);
        res_b.height = Some(1280);

        let validated_a = validate_download_resource(res_a).unwrap();
        let validated_b = validate_download_resource(res_b).unwrap();

        assert_eq!(
            validated_a.url,
            "https://scontent.cdninstagram.com/v/t50.2886-16/video_a.mp4?efg=video_a&oe=1"
        );
        assert_eq!(
            validated_b.url,
            "https://scontent.cdninstagram.com/v/t50.2886-16/video_b.mp4?efg=video_b&oe=2"
        );
        assert_eq!(validated_a.video_id.as_deref(), Some("vid-1"));
        assert_eq!(validated_b.video_id.as_deref(), Some("vid-2"));
        assert_ne!(validated_a.source_id, validated_b.source_id);
        assert_eq!(validated_a.width, Some(720));
        assert_eq!(validated_a.height, Some(1280));

        let name_a = crate::download_manager::suggested_filename_with_metadata(
            &validated_a.url,
            Some(&validated_a.page_title),
            Some(&validated_a.page_domain),
            Some(&validated_a.media_type),
            validated_a.filename.as_deref(),
        )
        .unwrap();
        let name_b = crate::download_manager::suggested_filename_with_metadata(
            &validated_b.url,
            Some(&validated_b.page_title),
            Some(&validated_b.page_domain),
            Some(&validated_b.media_type),
            validated_b.filename.as_deref(),
        )
        .unwrap();
        assert_eq!(name_a, "alice_C8reelAAA11.mp4");
        assert_eq!(name_b, "bob_C8reelBBB22.mp4");
        assert_ne!(name_a, name_b);
    }

    #[test]
    fn ephemeral_cookies_are_never_serialized_and_consumed_once() {
        let secret_val = "fb_super_secret_session_987654321";
        let mut res = resource("https://www.facebook.com/watch/?v=12345", "website-video");
        res.cookies = Some(vec![crate::media::yt_dlp::BrowserCookie {
            domain: ".facebook.com".into(),
            include_subdomains: true,
            path: "/".into(),
            secure: true,
            expiration_date: 1_900_000_000,
            name: "c_user".into(),
            value: secret_val.into(),
        }]);

        // BrowserMediaResource serialization MUST omit raw cookies (skip_serializing)
        let serialized = serde_json::to_string(&res).unwrap();
        assert!(!serialized.contains(secret_val));
        assert!(!serialized.contains("\"cookies\""));

        // Debug representation MUST redact cookie values
        let debug_str = format!("{res:?}");
        assert!(!debug_str.contains(secret_val));
        assert!(debug_str.contains("[REDACTED]"));

        // Ephemeral bridge store peeks, takes once, and clears from memory
        let bridge = BrowserBridge::default();
        let token = bridge
            .store_ephemeral_cookies(res.cookies.clone().unwrap())
            .expect("should store cookies");
        assert!(bridge.peek_cookies(&token).is_some());
        let taken = bridge.take_cookies(&token).expect("first take succeeds");
        assert_eq!(taken.len(), 1);
        assert_eq!(taken[0].name, "c_user");
        assert!(bridge.peek_cookies(&token).is_none());
        assert!(bridge.take_cookies(&token).is_none());
    }
}
