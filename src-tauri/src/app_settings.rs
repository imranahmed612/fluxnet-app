use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::Manager;

const SETTINGS_FILE: &str = "settings.json";

fn default_show_download_complete_dialog() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    pub launch_on_startup: bool,
    pub minimize_to_tray: bool,
    pub start_minimized: bool,
    pub theme: String,
    pub default_download_directory: Option<String>,
    pub network_interval_seconds: u64,
    pub ping_timeout_ms: u64,
    pub network_alerts_enabled: bool,
    pub network_alert_failure_threshold: u32,
    pub network_alert_cooldown_seconds: u64,
    pub auto_check_updates: bool,
    pub ytdlp_tool_path: Option<String>,
    pub ytdlp_tool_status: Option<String>,
    pub ffmpeg_tool_path: Option<String>,
    pub ffmpeg_tool_status: Option<String>,
    pub ffprobe_tool_path: Option<String>,
    pub ffprobe_tool_status: Option<String>,
    #[serde(default)]
    pub category_download_directories: std::collections::BTreeMap<String, String>,
    #[serde(default = "default_show_download_complete_dialog")]
    pub show_download_complete_dialog: bool,
    #[serde(default)]
    pub use_browser_login_for_downloads: bool,
    #[serde(default)]
    pub preferred_quality: Option<String>,
    #[serde(default)]
    pub sort_downloads_into_folders: bool,
    #[serde(default)]
    pub auto_sort_suggestion_shown: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            launch_on_startup: false,
            minimize_to_tray: true,
            start_minimized: false,
            theme: "dark".into(),
            default_download_directory: None,
            network_interval_seconds: 1,
            ping_timeout_ms: 5000,
            network_alerts_enabled: false,
            network_alert_failure_threshold: 3,
            network_alert_cooldown_seconds: 300,
            auto_check_updates: false,
            ytdlp_tool_path: None,
            ytdlp_tool_status: None,
            ffmpeg_tool_path: None,
            ffmpeg_tool_status: None,
            ffprobe_tool_path: None,
            ffprobe_tool_status: None,
            category_download_directories: std::collections::BTreeMap::new(),
            show_download_complete_dialog: true,
            use_browser_login_for_downloads: false,
            preferred_quality: None,
            sort_downloads_into_folders: false,
            auto_sort_suggestion_shown: false,
        }
    }
}

#[derive(Default)]
pub struct AppSettingsState {
    settings: Mutex<AppSettings>,
    path: Mutex<Option<std::path::PathBuf>>,
}

impl AppSettingsState {
    pub fn initialize(&self, app: &tauri::AppHandle) -> Result<(), String> {
        let directory = app
            .path()
            .app_config_dir()
            .map_err(|error| format!("Could not find FluxNet's settings directory: {error}"))?;
        self.initialize_from_path(directory.join(SETTINGS_FILE))
    }

    fn initialize_from_path(&self, path: std::path::PathBuf) -> Result<(), String> {
        let directory = path
            .parent()
            .ok_or_else(|| "FluxNet settings file path has no parent directory.".to_owned())?;
        std::fs::create_dir_all(directory)
            .map_err(|error| format!("Could not create FluxNet's settings directory: {error}"))?;
        let settings = match std::fs::read(&path) {
            Ok(contents) => serde_json::from_slice::<AppSettings>(&contents)
                .map_err(|error| format!("Could not parse saved FluxNet settings: {error}"))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => AppSettings::default(),
            Err(error) => return Err(format!("Could not read saved FluxNet settings: {error}")),
        };
        validate_settings(&settings)?;
        *self
            .settings
            .lock()
            .map_err(|_| "FluxNet settings lock was poisoned.".to_owned())? = settings;
        *self
            .path
            .lock()
            .map_err(|_| "FluxNet settings path lock was poisoned.".to_owned())? = Some(path);
        Ok(())
    }

    pub fn get(&self) -> Result<AppSettings, String> {
        self.settings
            .lock()
            .map(|settings| settings.clone())
            .map_err(|_| "FluxNet settings lock was poisoned.".to_owned())
    }

    fn save(&self, settings: AppSettings) -> Result<(), String> {
        validate_app_settings_value(&settings)?;
        let path = self
            .path
            .lock()
            .map_err(|_| "FluxNet settings path lock was poisoned.".to_owned())?
            .clone()
            .ok_or_else(|| "FluxNet settings storage has not been initialized.".to_owned())?;
        let mut current = self
            .settings
            .lock()
            .map_err(|_| "FluxNet settings lock was poisoned.".to_owned())?;

        #[cfg(windows)]
        let startup_changed = current.launch_on_startup != settings.launch_on_startup;
        #[cfg(windows)]
        if startup_changed {
            set_windows_startup(settings.launch_on_startup)?;
        }

        let contents = serde_json::to_vec_pretty(&settings)
            .map_err(|error| format!("Could not encode FluxNet settings: {error}"))?;
        let temporary = path.with_extension("json.tmp");
        if let Err(error) = std::fs::write(&temporary, contents) {
            let message = format!("Could not write FluxNet settings: {error}");
            #[cfg(windows)]
            if startup_changed {
                return Err(rollback_startup(current.launch_on_startup, message));
            }
            return Err(message);
        }
        if let Err(error) = std::fs::rename(&temporary, &path) {
            let _ = std::fs::remove_file(&temporary);
            let message = format!("Could not commit FluxNet settings: {error}");
            #[cfg(windows)]
            if startup_changed {
                return Err(rollback_startup(current.launch_on_startup, message));
            }
            return Err(message);
        }
        *current = settings;
        Ok(())
    }
}

fn validate_app_settings_value(settings: &AppSettings) -> Result<(), String> {
    validate_settings(settings)?;
    if let Some(directory) = &settings.default_download_directory {
        let path = std::path::Path::new(directory);
        if !path.is_absolute() || !path.is_dir() {
            return Err("Choose an existing folder for the default download directory.".into());
        }
    }
    #[cfg(not(windows))]
    if settings.launch_on_startup {
        return Err("Launching FluxNet on startup is only supported on Windows.".into());
    }
    Ok(())
}

#[cfg(windows)]
fn rollback_startup(previous_value: bool, error: String) -> String {
    match set_windows_startup(previous_value) {
        Ok(()) => error,
        Err(rollback_error) => {
            format!("{error} Startup setting rollback also failed: {rollback_error}")
        }
    }
}

fn is_valid_preferred_quality(value: &str) -> bool {
    let trimmed = value.trim().to_ascii_lowercase();
    if matches!(
        trimmed.as_str(),
        "always-ask"
            | "1080"
            | "720"
            | "480"
            | "360"
            | "240"
            | "144"
            | "mp3"
            | "mp3-320"
            | "audio-original"
            | "flac"
            | "wav"
    ) {
        return true;
    }
    if let Ok(height) = trimmed.parse::<u32>() {
        return (144..=1080).contains(&height);
    }
    false
}

fn validate_settings(settings: &AppSettings) -> Result<(), String> {
    if !["dark", "light", "system"].contains(&settings.theme.as_str()) {
        return Err("Choose Dark, Light, or System for the theme.".into());
    }
    if let Some(ref quality) = settings.preferred_quality {
        if !is_valid_preferred_quality(quality) {
            return Err("Choose a valid preferred quality or Always ask.".into());
        }
    }
    if ![1, 2, 5].contains(&settings.network_interval_seconds) {
        return Err("Choose a network monitoring interval of 1, 2, or 5 seconds.".into());
    }
    if !(500..=5000).contains(&settings.ping_timeout_ms) {
        return Err("Choose a ping timeout from 500 to 5000 milliseconds.".into());
    }
    if !(2..=10).contains(&settings.network_alert_failure_threshold) {
        return Err("Choose a network alert threshold between 2 and 10 failed probes.".into());
    }
    if ![60, 300, 900].contains(&settings.network_alert_cooldown_seconds) {
        return Err("Choose a network alert cooldown of 1, 5, or 15 minutes.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_app_settings_ranges_and_theme_values() {
        assert!(validate_settings(&AppSettings::default()).is_ok());

        let mut settings = AppSettings::default();
        settings.theme = "system".into();
        settings.network_interval_seconds = 5;
        settings.ping_timeout_ms = 500;
        settings.network_alert_failure_threshold = 10;
        settings.network_alert_cooldown_seconds = 900;
        assert!(validate_settings(&settings).is_ok());

        settings.theme = "auto".into();
        assert!(validate_settings(&settings).is_err());
        settings.theme = "dark".into();
        settings.network_interval_seconds = 3;
        assert!(validate_settings(&settings).is_err());
        settings.network_interval_seconds = 1;
        settings.ping_timeout_ms = 499;
        assert!(validate_settings(&settings).is_err());
    }

    #[test]
    fn older_settings_default_automatic_update_checks_to_off() {
        let settings: AppSettings =
            serde_json::from_str(r#"{"theme":"light"}"#).expect("legacy settings should load");
        assert!(!settings.auto_check_updates);
    }

    #[test]
    fn validates_default_download_directory_before_applying_settings() {
        let mut settings = AppSettings::default();
        settings.default_download_directory = Some(
            std::env::temp_dir()
                .join(format!(
                    "fluxnet-missing-settings-directory-{}-{}",
                    std::process::id(),
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .expect("system clock should be available")
                        .as_nanos()
                ))
                .join("downloads")
                .display()
                .to_string(),
        );
        assert!(validate_app_settings_value(&settings).is_err());
        settings.default_download_directory = Some(std::env::temp_dir().display().to_string());
        assert!(validate_app_settings_value(&settings).is_ok());
    }

    #[test]
    fn app_settings_serialize_using_stable_frontend_field_names() {
        let value =
            serde_json::to_value(AppSettings::default()).expect("app settings should serialize");
        assert_eq!(value["launchOnStartup"], false);
        assert_eq!(value["defaultDownloadDirectory"], serde_json::Value::Null);
        assert_eq!(value["pingTimeoutMs"], 5000);
    }

    #[test]
    fn app_settings_survive_reinitializing_from_persistent_storage() {
        let directory = std::env::temp_dir().join(format!(
            "fluxnet-settings-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system clock should be available")
                .as_nanos()
        ));
        let path = directory.join(SETTINGS_FILE);
        let first = AppSettingsState::default();
        first
            .initialize_from_path(path.clone())
            .expect("settings storage should initialize");

        let expected = AppSettings {
            minimize_to_tray: false,
            start_minimized: true,
            theme: "light".into(),
            default_download_directory: Some(std::env::temp_dir().display().to_string()),
            network_interval_seconds: 5,
            ping_timeout_ms: 1_500,
            network_alerts_enabled: true,
            network_alert_failure_threshold: 5,
            network_alert_cooldown_seconds: 900,
            ..AppSettings::default()
        };
        first
            .save(expected.clone())
            .expect("settings should save to persistent storage");

        let restarted = AppSettingsState::default();
        restarted
            .initialize_from_path(path)
            .expect("settings should load after reinitialization");
        assert_eq!(
            restarted.get().expect("settings should be readable"),
            expected
        );

        std::fs::remove_dir_all(directory).expect("temporary settings directory should be removed");
    }

    #[cfg(windows)]
    fn windows_startup_value() -> Result<Option<String>, String> {
        use std::{ffi::OsStr, os::windows::ffi::OsStrExt};
        use windows_sys::Win32::{
            Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS},
            System::Registry::{
                HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, REG_SZ, RegCloseKey, RegOpenKeyExW,
                RegQueryValueExW,
            },
        };

        let key_path = OsStr::new("Software\\Microsoft\\Windows\\CurrentVersion\\Run")
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let value_name = OsStr::new("FluxNet")
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let mut key: HKEY = std::ptr::null_mut();
        let open_result = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                key_path.as_ptr(),
                0,
                KEY_QUERY_VALUE,
                &mut key,
            )
        };
        if open_result == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if open_result != ERROR_SUCCESS {
            return Err(format!(
                "Could not inspect FluxNet startup registry value ({open_result})."
            ));
        }

        let mut value_type = 0u32;
        let mut byte_count = 0u32;
        let result = unsafe {
            RegQueryValueExW(
                key,
                value_name.as_ptr(),
                std::ptr::null(),
                &mut value_type,
                std::ptr::null_mut(),
                &mut byte_count,
            )
        };
        if result == ERROR_FILE_NOT_FOUND {
            unsafe { RegCloseKey(key) };
            return Ok(None);
        }
        if result != ERROR_SUCCESS {
            unsafe { RegCloseKey(key) };
            return Err(format!(
                "Could not query FluxNet startup registry value ({result})."
            ));
        }
        if value_type != REG_SZ || byte_count < 2 {
            unsafe { RegCloseKey(key) };
            return Err("FluxNet startup registry value has an unsupported type.".into());
        }
        let mut buffer = vec![0u16; byte_count as usize / 2];
        let result = unsafe {
            RegQueryValueExW(
                key,
                value_name.as_ptr(),
                std::ptr::null(),
                &mut value_type,
                buffer.as_mut_ptr().cast(),
                &mut byte_count,
            )
        };
        unsafe { RegCloseKey(key) };
        if result != ERROR_SUCCESS {
            return Err(format!(
                "Could not read FluxNet startup registry value ({result})."
            ));
        }
        let length = buffer
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(buffer.len());
        String::from_utf16(&buffer[..length])
            .map(Some)
            .map_err(|error| format!("FluxNet startup registry value is not valid UTF-16: {error}"))
    }

    #[cfg(windows)]
    #[test]
    fn windows_startup_registration_can_be_added_and_removed() {
        let initial = match windows_startup_value() {
            Ok(value) => value,
            Err(error) if error.contains("(5)") => {
                panic!(
                    "Environment/permission limitation: Windows HKCU startup registry access was denied by the execution sandbox ({error}). Run this test with unsandboxed host permissions."
                );
            }
            Err(error) => panic!("startup registry state should be readable: {error}"),
        };
        if initial.is_some() {
            eprintln!("Skipping startup registry test to preserve the existing FluxNet Run value.");
            return;
        }

        struct RemoveTemporaryStartupRegistration(String);
        impl Drop for RemoveTemporaryStartupRegistration {
            fn drop(&mut self) {
                if windows_startup_value().ok().flatten().as_deref() == Some(&self.0) {
                    let _ = set_windows_startup(false);
                }
            }
        }
        let expected = format!(
            "\"{}\"",
            std::env::current_exe()
                .expect("test executable path should be available")
                .display()
        );
        let cleanup = RemoveTemporaryStartupRegistration(expected.clone());

        set_windows_startup(true).expect("startup registration should be added");
        assert!(
            windows_startup_value()
                .expect("startup registry should be readable")
                .as_deref()
                == Some(expected.as_str()),
            "FluxNet Run value should point to the current executable after registration"
        );
        if windows_startup_value()
            .expect("startup registry should be readable")
            .as_deref()
            == Some(expected.as_str())
        {
            set_windows_startup(false).expect("startup registration should be removed");
        }
        assert!(
            windows_startup_value()
                .expect("startup registry should be readable")
                .is_none(),
            "FluxNet Run value should be absent after removal"
        );
        drop(cleanup);
    }
}

#[tauri::command]
pub fn get_app_settings(
    settings: tauri::State<'_, AppSettingsState>,
) -> Result<AppSettings, String> {
    settings.get()
}

/// Returns the user's existing OS Downloads directory (absolute path) so the
/// File Info dialog always opens with a valid absolute save path even before
/// the user configures a custom default directory or clicks Browse.
#[tauri::command]
pub fn get_system_download_directory(app: tauri::AppHandle) -> Option<String> {
    if let Ok(dir) = app.path().download_dir() {
        if dir.is_dir() {
            return Some(dir.to_string_lossy().into_owned());
        }
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let home = std::path::PathBuf::from(profile);
        let candidate = home.join("Downloads");
        if candidate.is_dir() {
            return Some(candidate.to_string_lossy().into_owned());
        }
        if home.is_dir() {
            return Some(home.to_string_lossy().into_owned());
        }
    }
    None
}

#[tauri::command]
pub fn validate_app_settings(value: AppSettings) -> Result<(), String> {
    validate_app_settings_value(&value)
}

#[tauri::command]
pub fn save_app_settings(
    settings: tauri::State<'_, AppSettingsState>,
    value: AppSettings,
) -> Result<(), String> {
    settings.save(value)
}

#[tauri::command]
pub fn remember_preferred_quality(
    settings: tauri::State<'_, AppSettingsState>,
    quality: String,
) -> Result<Option<String>, String> {
    let normalized = quality.trim().to_ascii_lowercase();
    if !is_valid_preferred_quality(&normalized) || normalized == "always-ask" {
        return Err("Invalid quality choice.".into());
    }
    let mut current = settings.get()?;
    if current.preferred_quality.as_deref() == Some("always-ask") {
        return Ok(current.preferred_quality);
    }
    if current.preferred_quality.as_deref() == Some(normalized.as_str()) {
        return Ok(current.preferred_quality);
    }
    current.preferred_quality = Some(normalized.clone());
    settings.save(current)?;
    Ok(Some(normalized))
}

#[tauri::command]
pub fn record_auto_sort_suggestion(
    settings: tauri::State<'_, AppSettingsState>,
    enable_auto_sort: bool,
) -> Result<(), String> {
    let mut current = settings.get()?;
    current.auto_sort_suggestion_shown = true;
    if enable_auto_sort {
        current.sort_downloads_into_folders = true;
    }
    settings.save(current)
}

#[cfg(windows)]
fn set_windows_startup(enabled: bool) -> Result<(), String> {
    use std::{ffi::OsStr, mem::size_of, os::windows::ffi::OsStrExt};
    use windows_sys::Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS},
        System::Registry::{
            HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ, RegCloseKey,
            RegCreateKeyExW, RegDeleteValueW, RegSetValueExW,
        },
    };

    const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    const VALUE_NAME: &str = "FluxNet";
    let startup_command = if enabled {
        let executable = std::env::current_exe()
            .map_err(|error| format!("Could not locate FluxNet's executable: {error}"))?;
        Some(format!("\"{}\"", executable.display()))
    } else {
        None
    };
    let key_path = OsStr::new(RUN_KEY)
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let value_name = OsStr::new(VALUE_NAME)
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut key: HKEY = std::ptr::null_mut();
    let result = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            key_path.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            std::ptr::null(),
            &mut key,
            std::ptr::null_mut(),
        )
    };
    if result != ERROR_SUCCESS {
        return Err(format!(
            "Could not open the Windows startup registry key (error {result})."
        ));
    }
    let operation = if enabled {
        let data = OsStr::new(startup_command.as_deref().unwrap_or_default())
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        unsafe {
            RegSetValueExW(
                key,
                value_name.as_ptr(),
                0,
                REG_SZ,
                data.as_ptr().cast(),
                (data.len() * size_of::<u16>()) as u32,
            )
        }
    } else {
        unsafe { RegDeleteValueW(key, value_name.as_ptr()) }
    };
    unsafe { RegCloseKey(key) };
    if operation != ERROR_SUCCESS && !(operation == ERROR_FILE_NOT_FOUND && !enabled) {
        return Err(format!(
            "Could not update FluxNet's Windows startup setting (error {operation})."
        ));
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MediaToolInfo {
    pub tool: String,
    pub path: Option<String>,
    pub status: String,
    pub download_url: String,
    pub expected_sha256: String,
    pub message: Option<String>,
}

#[cfg(windows)]
fn tool_metadata(tool: &str) -> Result<(&'static str, &'static str, &'static str), String> {
    match tool {
        "yt-dlp" => Ok((
            "yt-dlp.exe",
            crate::media::yt_dlp::YTDLP_DOWNLOAD_URL,
            crate::media::yt_dlp::VERIFIED_YTDLP_SHA256_HEX,
        )),
        "ffmpeg" => Ok((
            "ffmpeg.exe",
            crate::media::ffmpeg::FFMPEG_DOWNLOAD_URL,
            crate::media::ffmpeg::VERIFIED_FFMPEG_SHA256_HEX,
        )),
        "ffprobe" => Ok((
            "ffprobe.exe",
            crate::media::ffmpeg::FFMPEG_DOWNLOAD_URL,
            crate::media::ffmpeg::VERIFIED_FFPROBE_SHA256_HEX,
        )),
        _ => Err(format!("Unsupported media tool '{tool}'.")),
    }
}

#[cfg(windows)]
fn verify_tool_binary(tool: &str, path: &std::path::Path) -> Result<std::path::PathBuf, String> {
    match tool {
        "yt-dlp" => crate::media::yt_dlp::verify_ytdlp_executable(path),
        "ffmpeg" => crate::media::ffmpeg::verify_ffmpeg_executable(path),
        "ffprobe" => crate::media::ffmpeg::verify_ffprobe_executable(path),
        _ => Err(format!("Unsupported media tool '{tool}'.")),
    }
}

#[cfg(windows)]
pub(crate) fn install_verified_tool_into_dir(
    tool: &str,
    source_path: &std::path::Path,
    tools_dir: &std::path::Path,
) -> Result<std::path::PathBuf, (&'static str, String)> {
    let (binary_name, _, _) =
        tool_metadata(tool).map_err(|err| ("invalid", err))?;
    if !source_path.exists() {
        let err = verify_tool_binary(tool, source_path).unwrap_err();
        return Err(("missing", err));
    }
    let verified_source =
        verify_tool_binary(tool, source_path).map_err(|err| ("invalid", err))?;

    std::fs::create_dir_all(tools_dir).map_err(|err| {
        (
            "invalid",
            format!("Could not create FluxNet's trusted tools directory: {err}"),
        )
    })?;
    let dest = tools_dir.join(binary_name);
    let already_in_place = std::fs::canonicalize(&dest)
        .ok()
        .map(|canon| {
            let s = canon.to_string_lossy();
            std::path::PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s))
        })
        .is_some_and(|canon| canon == verified_source);

    if !already_in_place {
        let tmp = tools_dir.join(format!(
            "{binary_name}.tmp-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::copy(&verified_source, &tmp).map_err(|err| {
            let _ = std::fs::remove_file(&tmp);
            (
                "invalid",
                format!("Could not copy verified {tool} into the trusted tools directory: {err}"),
            )
        })?;
        if dest.exists() {
            let _ = std::fs::remove_file(&dest);
        }
        std::fs::rename(&tmp, &dest).map_err(|err| {
            let _ = std::fs::remove_file(&tmp);
            (
                "invalid",
                format!("Could not commit verified {tool} into the trusted tools directory: {err}"),
            )
        })?;
    }
    verify_tool_binary(tool, &dest).map_err(|err| ("invalid", err))
}

#[cfg(windows)]
pub(crate) fn update_saved_tool_status(
    state: &AppSettingsState,
    tool: &str,
    path: Option<String>,
    status: String,
) {
    if let Ok(mut settings) = state.get() {
        match tool {
            "yt-dlp" => {
                settings.ytdlp_tool_path = path;
                settings.ytdlp_tool_status = Some(status);
            }
            "ffmpeg" => {
                settings.ffmpeg_tool_path = path;
                settings.ffmpeg_tool_status = Some(status);
            }
            "ffprobe" => {
                settings.ffprobe_tool_path = path;
                settings.ffprobe_tool_status = Some(status);
            }
            _ => return,
        }
        let _ = state.save(settings);
    }
}

#[cfg(windows)]
#[tauri::command]
pub async fn get_media_tools_status(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppSettingsState>,
) -> Result<Vec<MediaToolInfo>, String> {
    let saved = state.get()?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let tools_dir = app_handle
            .path()
            .app_data_dir()
            .ok()
            .map(|dir| crate::media::yt_dlp::trusted_tools_dir(&dir));
        let mut out = Vec::with_capacity(3);
        for (tool, saved_path) in [
            ("yt-dlp", saved.ytdlp_tool_path),
            ("ffmpeg", saved.ffmpeg_tool_path),
            ("ffprobe", saved.ffprobe_tool_path),
        ] {
            let (binary_name, download_url, expected_sha256) = tool_metadata(tool)?;
            let resolved = match tool {
                "yt-dlp" => crate::media::yt_dlp::resolve_verified_executable(Some(&app_handle)),
                "ffmpeg" => crate::media::ffmpeg::resolve_verified_ffmpeg_executable(Some(&app_handle)),
                "ffprobe" => {
                    crate::media::ffmpeg::resolve_verified_ffprobe_executable(Some(&app_handle))
                }
                _ => unreachable!(),
            };
            match resolved {
                Ok(verified_path) => out.push(MediaToolInfo {
                    tool: tool.into(),
                    path: Some(verified_path.to_string_lossy().into_owned()),
                    status: "verified".into(),
                    download_url: download_url.into(),
                    expected_sha256: expected_sha256.into(),
                    message: None,
                }),
                Err(err) => {
                    let is_downloading = app_handle
                        .try_state::<crate::media::tool_setup::ToolSetupControl>()
                        .is_some_and(|ctrl| ctrl.is_tool_downloading(tool));
                    if is_downloading {
                        out.push(MediaToolInfo {
                            tool: tool.into(),
                            path: saved_path,
                            status: "downloading".into(),
                            download_url: download_url.into(),
                            expected_sha256: expected_sha256.into(),
                            message: None,
                        });
                    } else {
                        let trusted_candidate = tools_dir.as_ref().map(|d| d.join(binary_name));
                        let has_unverified_file = trusted_candidate
                            .as_ref()
                            .is_some_and(|p| p.exists())
                            || saved_path
                                .as_ref()
                                .is_some_and(|p| std::path::Path::new(p).exists());
                        out.push(MediaToolInfo {
                            tool: tool.into(),
                            path: saved_path,
                            status: if has_unverified_file {
                                "invalid".into()
                            } else {
                                "missing".into()
                            },
                            download_url: download_url.into(),
                            expected_sha256: expected_sha256.into(),
                            message: Some(err),
                        });
                    }
                }
            }
        }
        Ok(out)
    })
    .await
    .map_err(|_| "Could not inspect media tools status.".to_owned())?
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn get_media_tools_status(
    _app: tauri::AppHandle,
    _state: tauri::State<'_, AppSettingsState>,
) -> Result<Vec<MediaToolInfo>, String> {
    Ok(Vec::new())
}

#[cfg(windows)]
#[tauri::command]
pub async fn verify_media_tool(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppSettingsState>,
    tool: String,
    path: String,
) -> Result<MediaToolInfo, String> {
    let trimmed = path.trim().to_owned();
    let (_, download_url, expected_sha256) = tool_metadata(&tool)?;
    let tools_dir = app
        .path()
        .app_data_dir()
        .map(|dir| crate::media::yt_dlp::trusted_tools_dir(&dir))
        .map_err(|err| format!("Could not resolve FluxNet app data directory: {err}"))?;

    let tool_clone = tool.clone();
    let trimmed_clone = trimmed.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        if trimmed_clone.is_empty() {
            return Err((
                "missing",
                verify_tool_binary(&tool_clone, std::path::Path::new("")).unwrap_err(),
            ));
        }
        install_verified_tool_into_dir(
            &tool_clone,
            std::path::Path::new(&trimmed_clone),
            &tools_dir,
        )
    })
    .await
    .map_err(|_| "Media tool verification worker failed.".to_owned())?;

    match outcome {
        Ok(verified_dest) => {
            let verified_str = verified_dest.to_string_lossy().into_owned();
            update_saved_tool_status(&state, &tool, Some(verified_str.clone()), "verified".into());
            Ok(MediaToolInfo {
                tool,
                path: Some(verified_str),
                status: "verified".into(),
                download_url: download_url.into(),
                expected_sha256: expected_sha256.into(),
                message: None,
            })
        }
        Err((status, err_msg)) => {
            let stored_path = (!trimmed.is_empty()).then_some(trimmed);
            update_saved_tool_status(&state, &tool, stored_path.clone(), status.into());
            Ok(MediaToolInfo {
                tool,
                path: stored_path,
                status: status.into(),
                download_url: download_url.into(),
                expected_sha256: expected_sha256.into(),
                message: Some(err_msg),
            })
        }
    }
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn verify_media_tool(
    _app: tauri::AppHandle,
    _state: tauri::State<'_, AppSettingsState>,
    tool: String,
    _path: String,
) -> Result<MediaToolInfo, String> {
    Err(format!("Media tool verification for {tool} is supported on Windows only."))
}

#[tauri::command]
pub fn open_downloaded_file(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let target = std::path::Path::new(&path);
    if !target.is_absolute() || !target.is_file() {
        return Err("The downloaded file could not be found on disk.".into());
    }
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|err| format!("Could not open the downloaded file: {err}"))
}

#[cfg(windows)]
#[tauri::command]
pub fn open_downloaded_file_with(path: String) -> Result<(), String> {
    let target = std::path::Path::new(&path);
    if !target.is_absolute() || !target.is_file() {
        return Err("The downloaded file could not be found on disk.".into());
    }
    let system_root = std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"));
    let rundll32 = system_root.join("System32").join("rundll32.exe");
    std::process::Command::new(rundll32)
        .args(["shell32.dll,OpenAs_RunDLL"])
        .arg(target)
        .spawn()
        .map_err(|err| format!("Could not open the Windows 'Open with' dialog: {err}"))?;
    Ok(())
}

#[cfg(not(windows))]
#[tauri::command]
pub fn open_downloaded_file_with(_path: String) -> Result<(), String> {
    Err("The 'Open with' chooser is supported on Windows only.".into())
}

#[tauri::command]
pub async fn probe_download_head_size(url: String) -> Option<u64> {
    let parsed = reqwest::Url::parse(url.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .ok()?;
    let resp = client.head(parsed).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.content_length().filter(|len| *len > 0)
}

#[cfg(test)]
mod browser_login_persistence_tests {
    use super::*;

    #[test]
    fn browser_login_toggle_defaults_off_and_persists_across_restarts() {
        let temp_dir = std::env::temp_dir().join(format!(
            "fluxnet-settings-p26-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let settings_path = temp_dir.join(SETTINGS_FILE);

        // 1. Fresh install: missing settings file defaults to OFF
        let state1 = AppSettingsState::default();
        state1.initialize_from_path(settings_path.clone()).unwrap();
        let initial = state1.get().unwrap();
        assert!(!initial.use_browser_login_for_downloads);

        // 2. User enables the toggle -> saved to disk immediately
        let mut updated = initial;
        updated.use_browser_login_for_downloads = true;
        state1.save(updated).unwrap();
        assert!(state1.get().unwrap().use_browser_login_for_downloads);

        // 3. Restart 1: brand-new AppSettingsState loads saved true
        let state2 = AppSettingsState::default();
        state2.initialize_from_path(settings_path.clone()).unwrap();
        assert!(state2.get().unwrap().use_browser_login_for_downloads);

        // 4. Restart 2: still true
        let state3 = AppSettingsState::default();
        state3.initialize_from_path(settings_path.clone()).unwrap();
        assert!(state3.get().unwrap().use_browser_login_for_downloads);

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
