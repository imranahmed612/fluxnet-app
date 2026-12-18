mod app_settings;
mod browser_bridge;
mod download_manager;
mod live_connections;
#[allow(dead_code)]
mod media;
mod network;
#[cfg(windows)]
pub(crate) mod process;
mod speed_test;
mod tray_status;
mod updater;

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tauri::{
    Emitter, LogicalSize, Manager, RunEvent, Size, WebviewUrl, WebviewWindowBuilder,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

pub(crate) const DOWNLOAD_DIALOG_WINDOW_LABEL: &str = "download-dialog";

#[derive(Default)]
pub(crate) struct PendingDialogHandoff(Mutex<Option<browser_bridge::BrowserMediaResource>>);

pub(crate) fn bring_window_to_foreground(window: &tauri::WebviewWindow) -> Result<(), String> {
    window.unminimize().map_err(|error| {
        format!("Could not restore FluxNet for the browser download dialog: {error}")
    })?;
    window.show().map_err(|error| {
        format!("Could not show FluxNet for the browser download dialog: {error}")
    })?;
    #[cfg(windows)]
    {
        // Briefly toggle always-on-top so Windows brings the restored tray/minimized window
        // reliably in front of the browser on the first click rather than flashing the taskbar.
        let _ = window.set_always_on_top(true);
        let focus_result = window.set_focus();
        let _ = window.set_always_on_top(false);
        focus_result.map_err(|error| {
            format!("Could not focus FluxNet for the browser download dialog: {error}")
        })?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        window.set_focus().map_err(|error| {
            format!("Could not focus FluxNet for the browser download dialog: {error}")
        })
    }
}

pub(crate) fn bring_main_window_to_foreground(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("Could not restore FluxNet: the main window was not found.");
        return;
    };
    if let Err(error) = bring_window_to_foreground(&window) {
        eprintln!("{error}");
    }
}

#[cfg(windows)]
fn show_main_window(app: &tauri::AppHandle) {
    bring_main_window_to_foreground(app);
}

pub(crate) fn open_download_dialog_window(
    app: &tauri::AppHandle,
    resource: browser_bridge::BrowserMediaResource,
) -> Result<(), String> {
    if let Ok(mut pending) = app.state::<PendingDialogHandoff>().0.lock() {
        *pending = Some(resource.clone());
    }
    if let Some(existing) = app.get_webview_window(DOWNLOAD_DIALOG_WINDOW_LABEL) {
        let _ = existing.set_title("FluxNet — Download File Info");
        let _ = existing.set_size(Size::Logical(LogicalSize::new(560.0, 390.0)));
        bring_window_to_foreground(&existing)?;
        existing
            .emit("standalone-dialog-handoff", &resource)
            .map_err(|error| format!("Could not deliver handoff to download dialog: {error}"))?;
        return Ok(());
    }

    let dialog_window = WebviewWindowBuilder::new(
        app,
        DOWNLOAD_DIALOG_WINDOW_LABEL,
        WebviewUrl::App("index.html?view=download-dialog".into()),
    )
    .title("FluxNet — Download File Info")
    .inner_size(560.0, 390.0)
    .resizable(false)
    .maximizable(false)
    .minimizable(true)
    .center()
    .visible(true)
    .focused(true)
    .build()
    .map_err(|error| format!("Could not open the FluxNet download dialog window: {error}"))?;

    let win_for_close = dialog_window.clone();
    dialog_window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = win_for_close.emit("standalone-dialog-reset", ());
            let _ = win_for_close.hide();
        }
    });

    let _ = bring_window_to_foreground(&dialog_window);
    Ok(())
}

#[tauri::command]
fn take_pending_dialog_handoff(
    state: tauri::State<'_, PendingDialogHandoff>,
) -> Option<browser_bridge::BrowserMediaResource> {
    // Clone rather than take so React StrictMode double-mount never loses the initial handoff;
    // frontend deduplicates by handoffId and close_download_dialog_window clears the pending slot.
    state.0.lock().ok().and_then(|guard| guard.clone())
}

#[tauri::command]
fn resize_download_dialog_window(
    window: tauri::WebviewWindow,
    width: f64,
    height: f64,
    title: String,
) -> Result<(), String> {
    if window.label() != DOWNLOAD_DIALOG_WINDOW_LABEL {
        return Ok(());
    }
    let clamped_w = width.clamp(420.0, 640.0);
    let clamped_h = height.clamp(180.0, 520.0);
    let _ = window.set_title(&title);
    window
        .set_size(Size::Logical(LogicalSize::new(clamped_w, clamped_h)))
        .map_err(|error| format!("Could not resize download dialog window: {error}"))?;
    Ok(())
}

#[tauri::command]
fn close_download_dialog_window(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PendingDialogHandoff>,
) -> Result<(), String> {
    if window.label() != DOWNLOAD_DIALOG_WINDOW_LABEL {
        return Ok(());
    }
    if let Ok(mut pending) = state.0.lock() {
        *pending = None;
    }
    window
        .hide()
        .map_err(|error| format!("Could not hide download dialog window: {error}"))
}

#[tauri::command]
fn show_download_dialog_window(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != DOWNLOAD_DIALOG_WINDOW_LABEL {
        return Ok(());
    }
    bring_window_to_foreground(&window)
}

#[tauri::command]
fn prepare_browser_download_dialog(window: tauri::WebviewWindow) -> Result<(), String> {
    bring_window_to_foreground(&window)
}

fn request_exit(app: &tauri::AppHandle, exit_started: &AtomicBool) {
    if exit_started.swap(true, Ordering::AcqRel) {
        return;
    }
    app.state::<media::tool_setup::ToolSetupControl>().cancel();
    let monitor_running =
        network::request_quality_monitor_stop(&app.state::<network::QualityMonitorControl>());
    let (download_workers, _) = match download_manager::cancel_all_downloads(
        &app.state::<download_manager::DownloadManager>(),
    ) {
        Ok(result) => result,
        Err(error) => {
            eprintln!("Could not checkpoint downloads during exit: {error}");
            app.exit(1);
            return;
        }
    };
    if !monitor_running.load(Ordering::Acquire) && download_workers.load(Ordering::Acquire) == 0 {
        app.exit(0);
        return;
    }

    let app = app.clone();
    std::thread::spawn(move || {
        while monitor_running.load(Ordering::Acquire)
            || download_workers.load(Ordering::Acquire) > 0
        {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        app.exit(0);
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let exit_started = Arc::new(AtomicBool::new(false));
    let exit_started_for_setup = Arc::clone(&exit_started);
    let exit_started_for_run = Arc::clone(&exit_started);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(speed_test::SpeedTestControl::default())
        .manage(network::BdixAnalysisControl::default())
        .manage(network::QualityMonitorControl::default())
        .manage(download_manager::DownloadManager::default())
        .manage(browser_bridge::BrowserBridge::default())
        .manage(PendingDialogHandoff::default())
        .manage(app_settings::AppSettingsState::default())
        .manage(media::tool_setup::ToolSetupControl::default())
        .setup(move |app| {
            app.state::<app_settings::AppSettingsState>()
                .initialize(app.handle())
                .map_err(std::io::Error::other)?;
            let saved_settings = app
                .state::<app_settings::AppSettingsState>()
                .get()
                .map_err(std::io::Error::other)?;
            network::apply_saved_quality_preferences(
                &app.state::<network::QualityMonitorControl>(),
                saved_settings.network_interval_seconds,
                saved_settings.ping_timeout_ms,
                network::QualityAlertSettings {
                    enabled: saved_settings.network_alerts_enabled,
                    failure_threshold: saved_settings.network_alert_failure_threshold,
                    cooldown_seconds: saved_settings.network_alert_cooldown_seconds,
                },
            )
            .map_err(std::io::Error::other)?;
            #[cfg(windows)]
            network::start_network_monitor_service(app.handle().clone())
                .map_err(std::io::Error::other)?;
            app.state::<download_manager::DownloadManager>()
                .initialize(app.handle())
                .map_err(std::io::Error::other)?;
            app.state::<browser_bridge::BrowserBridge>()
                .initialize(app.handle().clone())
                .map_err(std::io::Error::other)?;
            #[cfg(windows)]
            {
                let status_item = MenuItem::with_id(
                    app,
                    "tray_status",
                    tray_status::TRAY_IDLE_MENU_TEXT,
                    false,
                    None::<&str>,
                )?;
                let status_separator = PredefinedMenuItem::separator(app)?;
                let open = MenuItem::with_id(app, "tray_open", "Open FluxNet", true, None::<&str>)?;
                let start = MenuItem::with_id(
                    app,
                    "tray_start_monitoring",
                    "Start Monitoring",
                    true,
                    None::<&str>,
                )?;
                let stop = MenuItem::with_id(
                    app,
                    "tray_stop_monitoring",
                    "Stop Monitoring",
                    true,
                    None::<&str>,
                )?;
                let downloads = MenuItem::with_id(
                    app,
                    "tray_downloads",
                    "Open Download Manager",
                    true,
                    None::<&str>,
                )?;
                let separator = PredefinedMenuItem::separator(app)?;
                let exit = MenuItem::with_id(app, "tray_exit", "Exit FluxNet", true, None::<&str>)?;
                let menu = Menu::with_items(
                    app,
                    &[
                        &status_item,
                        &status_separator,
                        &open,
                        &downloads,
                        &start,
                        &stop,
                        &separator,
                        &exit,
                    ],
                )?;

                let base_icon = app
                    .default_window_icon()
                    .cloned()
                    .ok_or("FluxNet has no default window icon for its system tray.")?;
                let app_for_click = app.handle().clone();
                let exit_for_menu = Arc::clone(&exit_started_for_setup);
                let tray = TrayIconBuilder::new()
                    .icon(base_icon.clone())
                    .tooltip(tray_status::TRAY_IDLE_TOOLTIP)
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(move |app, event| match event.id().as_ref() {
                        "tray_open" => show_main_window(app),
                        "tray_downloads" => {
                            show_main_window(app);
                            if let Err(error) = app.emit("navigate-to-download-manager", ()) {
                                eprintln!("Could not open the Download Manager page: {error}");
                            }
                        }
                        "tray_start_monitoring" => {
                            if let Err(error) = network::start_saved_quality_monitor(app.clone()) {
                                eprintln!("Could not start monitoring from the tray: {error}");
                            }
                        }
                        "tray_stop_monitoring" => {
                            if let Err(error) = network::stop_saved_quality_monitor(app) {
                                eprintln!("Could not stop monitoring from the tray: {error}");
                            }
                        }
                        "tray_exit" => request_exit(app, &exit_for_menu),
                        _ => {}
                    })
                    .on_tray_icon_event(move |_tray, event| {
                        if matches!(
                            event,
                            TrayIconEvent::Click {
                                button: MouseButton::Left,
                                button_state: MouseButtonState::Up,
                                ..
                            }
                        ) {
                            show_main_window(&app_for_click);
                        }
                    })
                    .build(app)?;
                let controller = tray_status::TrayStatusController::new(tray, status_item, &base_icon);
                if !app.manage(controller) {
                    return Err("Could not retain the FluxNet system tray icon.".into());
                }

                let window = app
                    .get_webview_window("main")
                    .ok_or("FluxNet's main window was not found during startup.")?;
                let window_to_hide = window.clone();
                let app_handle = app.handle().clone();
                let exit_for_close = Arc::clone(&exit_started_for_setup);
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        match app_handle.state::<app_settings::AppSettingsState>().get() {
                            Ok(settings) if settings.minimize_to_tray => {
                                api.prevent_close();
                                if let Err(error) = window_to_hide.hide() {
                                    eprintln!("Could not hide FluxNet to the system tray: {error}");
                                }
                            }
                            Ok(_) => {
                                api.prevent_close();
                                if let Err(error) = window_to_hide.hide() {
                                    eprintln!("Could not hide FluxNet before exiting: {error}");
                                }
                                request_exit(&app_handle, &exit_for_close);
                            }
                            Err(error) => {
                                api.prevent_close();
                                eprintln!("Could not read the close behavior setting: {error}");
                            }
                        }
                    }
                });
                let settings = app
                    .state::<app_settings::AppSettingsState>()
                    .get()
                    .map_err(std::io::Error::other)?;
                if settings.start_minimized {
                    window.hide().map_err(std::io::Error::other)?;
                }
            }
            // Parts 41 & 47: Pre-warm verified tool SHA-256 stamps and silently bootstrap any
            // missing pinned tools in the background (single-flight, zero UI interruption).
            #[cfg(windows)]
            {
                let warm_handle = app.handle().clone();
                let setup_ctrl = app
                    .state::<media::tool_setup::ToolSetupControl>()
                    .inner()
                    .clone();
                if let Err(error) = std::thread::Builder::new()
                    .name("fluxnet-tool-prewarm".into())
                    .spawn(move || {
                        let _ = setup_ctrl.trigger_background_setup(
                            Some(warm_handle),
                            media::tool_setup::SetupTrigger::Startup,
                            false,
                        );
                    })
                {
                    eprintln!("Could not start background media tool setup: {error}");
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_settings::get_app_settings,
            app_settings::get_system_download_directory,
            app_settings::validate_app_settings,
            app_settings::save_app_settings,
            app_settings::remember_preferred_quality,
            app_settings::record_auto_sort_suggestion,
            app_settings::get_media_tools_status,
            app_settings::verify_media_tool,
            media::tool_setup::trigger_media_tools_setup,
            media::tool_setup::cancel_media_tools_setup,
            app_settings::open_downloaded_file,
            app_settings::open_downloaded_file_with,
            app_settings::probe_download_head_size,
            updater::is_updater_configured,
            network::get_network_interfaces,
            network::test_connectivity,
            network::analyze_bdix_target,
            network::cancel_bdix_analysis,
            network::start_quality_monitor,
            network::stop_quality_monitor,
            network::clear_quality_monitor_history,
            network::export_quality_monitor_history,
            network::configure_quality_alerts,
            network::configure_quality_monitor_options,
            network::configure_quality_monitor_preferences,
            network::get_quality_monitor_snapshot,
            live_connections::get_live_connections,
            speed_test::run_speed_test,
            speed_test::cancel_speed_test,
            download_manager::get_downloads,
            download_manager::get_download_settings,
            download_manager::get_download_filename,
            download_manager::check_duplicate_download,
            prepare_browser_download_dialog,
            take_pending_dialog_handoff,
            resize_download_dialog_window,
            close_download_dialog_window,
            show_download_dialog_window,
            download_manager::configure_download_limits,
            download_manager::configure_download_notifications,
            download_manager::configure_download_notification_preferences,
            download_manager::discover_website_media,
            download_manager::cancel_website_discovery,
            download_manager::start_website_download,
            download_manager::start_download,
            download_manager::pause_download,
            download_manager::resume_download,
            download_manager::cancel_download,
            download_manager::retry_download,
            download_manager::open_download_containing_folder,
            download_manager::clear_completed_downloads,
            browser_bridge::get_browser_bridge_status,
            browser_bridge::copy_browser_pairing_code,
            browser_bridge::get_browser_media_resources,
            browser_bridge::clear_browser_media_resources
        ]);
    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(error) => {
            eprintln!("Could not start FluxNet: {error}");
            return;
        }
    };
    app.run(move |app_handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if !exit_started_for_run.load(Ordering::Acquire) {
                api.prevent_exit();
                request_exit(app_handle, &exit_started_for_run);
            }
        }
    });
}
