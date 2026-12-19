pub mod platform;

use std::fs;
use std::process::Command;
use std::str::FromStr;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};

use platform::{
    create_platform_backend, CaptureFrame, CaptureRect, PermissionState, PinCreated,
    PinImagePayload, PinPatch, PlatformCaptureBackend, RecordingStarted, RecordingSummary,
    StartRecordingOptions, WindowRectInfo,
};
use serde::{Deserialize, Serialize};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

#[derive(Debug, Clone, Default)]
pub struct RegisteredShortcuts {
    pub start_capture: Option<Shortcut>,
    pub start_region_record: Option<Shortcut>,
    pub quick_pin_clipboard: Option<Shortcut>,
    pub toggle_pins_visibility: Option<Shortcut>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedOverlayPayload {
    pub frame: CaptureFrame,
    pub windows: Vec<WindowRectInfo>,
    pub intent: String,
}

pub struct AppNativeState {
    pub backend: Box<dyn PlatformCaptureBackend>,
    pub close_to_tray: AtomicBool,
    pub pins_visible: AtomicBool,
    pub active_shortcuts: Mutex<RegisteredShortcuts>,
    pub prepared_overlay: Mutex<Option<PreparedOverlayPayload>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutConfig {
    pub start_capture: String,
    pub quick_pin_clipboard: String,
    pub start_region_record: String,
    pub toggle_pins_visibility: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveMediaResult {
    pub saved: bool,
    pub path: Option<String>,
}

fn parse_tauri_shortcut(raw: &str) -> Option<Shortcut> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed
        .split('+')
        .map(|part| match part.trim() {
            "Esc" => "Escape",
            "Meta" => "Super",
            other => other,
        })
        .collect::<Vec<_>>()
        .join("+");
    Shortcut::from_str(&normalized).ok()
}

/// 预抓取干净桌面快照与可视窗口列表，随后瞬时 (< 50ms) 唤醒预热的 `capture-overlay` 全屏覆盖层窗口
pub fn trigger_warm_capture_overlay(app: &AppHandle, intent: &str) {
    if let Some(overlay) = app.get_webview_window("capture-overlay") {
        let _ = overlay.hide();
    }

    let state = app.state::<AppNativeState>();
    let frame_res = state.backend.capture_screen(None);
    let windows = state.backend.list_capturable_windows().unwrap_or_default();

    if let Ok(frame) = frame_res {
        if let Ok(mut guard) = state.prepared_overlay.lock() {
            *guard = Some(PreparedOverlayPayload {
                frame,
                windows,
                intent: intent.to_string(),
            });
        };
    }

    if let Some(overlay) = app.get_webview_window("capture-overlay") {
        let _ = overlay.set_ignore_cursor_events(false);
        let _ = overlay.show();
        let _ = overlay.set_focus();
    }

    let _ = app.emit("snaplite://overlay-activate", intent.to_string());
}

#[tauri::command]
fn check_permissions(state: State<'_, AppNativeState>) -> Result<PermissionState, String> {
    state.backend.check_permissions().map_err(|e| e.to_string())
}

#[tauri::command]
fn request_permission(kind: String, state: State<'_, AppNativeState>) -> Result<bool, String> {
    state
        .backend
        .request_permission(&kind)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn capture_screen(
    rect: Option<CaptureRect>,
    state: State<'_, AppNativeState>,
) -> Result<CaptureFrame, String> {
    state.backend.capture_screen(rect).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_capturable_windows(
    state: State<'_, AppNativeState>,
) -> Result<Vec<WindowRectInfo>, String> {
    state
        .backend
        .list_capturable_windows()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn pin_image(
    payload: PinImagePayload,
    state: State<'_, AppNativeState>,
) -> Result<PinCreated, String> {
    state.backend.pin_image(payload).map_err(|e| e.to_string())
}

#[tauri::command]
fn update_pin(
    pin_id: String,
    patch: PinPatch,
    state: State<'_, AppNativeState>,
) -> Result<(), String> {
    state
        .backend
        .update_pin(&pin_id, patch)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn close_pin(pin_id: String, state: State<'_, AppNativeState>) -> Result<(), String> {
    state.backend.close_pin(&pin_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn start_recording(
    options: StartRecordingOptions,
    state: State<'_, AppNativeState>,
) -> Result<RecordingStarted, String> {
    state
        .backend
        .start_recording(options)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn pause_recording(session_id: String, state: State<'_, AppNativeState>) -> Result<(), String> {
    state
        .backend
        .pause_recording(&session_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn resume_recording(session_id: String, state: State<'_, AppNativeState>) -> Result<(), String> {
    state
        .backend
        .resume_recording(&session_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn stop_recording(
    session_id: String,
    state: State<'_, AppNativeState>,
) -> Result<RecordingSummary, String> {
    state
        .backend
        .stop_recording(&session_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn copy_image_to_clipboard(
    png_bytes: Vec<u8>,
    state: State<'_, AppNativeState>,
) -> Result<bool, String> {
    state
        .backend
        .copy_image_to_clipboard(&png_bytes)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_media_file(
    app: AppHandle,
    bytes: Vec<u8>,
    default_name: String,
    ext: String,
) -> Result<SaveMediaResult, String> {
    let safe_ext = ext.trim_start_matches('.').to_lowercase();
    let clean_base = default_name
        .trim_end_matches(&format!(".{safe_ext}"))
        .to_string();
    let suggested_name = format!("{clean_base}.{safe_ext}");
    let filter_label = format!("{} File", safe_ext.to_uppercase());

    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name(&suggested_name)
            .add_filter(&filter_label, &[safe_ext.as_str()])
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(file_path) = picked else {
        // 用户主动点击取消，严格返回 saved: false 不触发意外写盘
        return Ok(SaveMediaResult {
            saved: false,
            path: None,
        });
    };

    let target_path = file_path.into_path().map_err(|e| e.to_string())?;
    if let Some(parent) = target_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::write(&target_path, bytes).map_err(|e| e.to_string())?;

    Ok(SaveMediaResult {
        saved: true,
        path: Some(target_path.to_string_lossy().to_string()),
    })
}

fn apply_global_shortcuts(
    app: &AppHandle,
    map: &ShortcutConfig,
    state: &AppNativeState,
) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let next = RegisteredShortcuts {
        start_capture: parse_tauri_shortcut(&map.start_capture),
        start_region_record: parse_tauri_shortcut(&map.start_region_record),
        quick_pin_clipboard: parse_tauri_shortcut(&map.quick_pin_clipboard),
        toggle_pins_visibility: parse_tauri_shortcut(&map.toggle_pins_visibility),
    };

    for sc in [
        next.start_capture,
        next.start_region_record,
        next.quick_pin_clipboard,
        next.toggle_pins_visibility,
    ]
    .into_iter()
    .flatten()
    {
        let _ = gs.register(sc);
    }

    if let Ok(mut guard) = state.active_shortcuts.lock() {
        *guard = next;
    };
    Ok(())
}

#[tauri::command]
fn register_global_shortcuts(
    app: AppHandle,
    map: ShortcutConfig,
    state: State<'_, AppNativeState>,
) -> Result<(), String> {
    apply_global_shortcuts(&app, &map, &state)
}

#[tauri::command]
fn set_close_to_tray(enabled: bool, state: State<'_, AppNativeState>) -> Result<(), String> {
    state.close_to_tray.store(enabled, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
fn trigger_capture_overlay(app: AppHandle, intent: Option<String>) -> Result<(), String> {
    let mode = intent.unwrap_or_else(|| "capture".to_string());
    trigger_warm_capture_overlay(&app, &mode);
    Ok(())
}

#[tauri::command]
fn consume_prepared_overlay(
    state: State<'_, AppNativeState>,
) -> Result<Option<PreparedOverlayPayload>, String> {
    let mut guard = state
        .prepared_overlay
        .lock()
        .map_err(|e| e.to_string())?;
    Ok(guard.take())
}

#[tauri::command]
fn hide_capture_overlay(app: AppHandle) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("capture-overlay") {
        let _ = overlay.set_ignore_cursor_events(false);
        let _ = overlay.hide();
    }
    Ok(())
}

#[tauri::command]
fn set_overlay_click_through(app: AppHandle, ignore: bool) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("capture-overlay") {
        let _ = overlay.set_ignore_cursor_events(ignore);
    }
    Ok(())
}

#[tauri::command]
fn open_in_folder(file_path: String) -> Result<(), String> {
    if file_path.trim().is_empty() {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(format!("/select,{file_path}"))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", &file_path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Some(parent) = std::path::Path::new(&file_path).parent() {
            let _ = Command::new("xdg-open").arg(parent).spawn();
        }
    }
    Ok(())
}

fn setup_system_tray(app: &AppHandle) -> tauri::Result<()> {
    let capture_now = MenuItem::with_id(app, "capture_now", "立即截图 (F1)", true, None::<&str>)?;
    let record_now =
        MenuItem::with_id(app, "record_now", "选框录制 MP4/GIF (F2)", true, None::<&str>)?;
    let show_main = MenuItem::with_id(app, "show_main", "显示主设置窗口", true, None::<&str>)?;
    let quit_app = MenuItem::with_id(app, "quit_app", "退出 SnapLite", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&capture_now, &record_now, &show_main, &quit_app])?;

    let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

    TrayIconBuilder::new()
        .icon(tray_icon)
        .tooltip("SnapLite — F1 截图 · F2 录制 · F3 贴图")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app_handle = tray.app_handle();
                if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
        })
        .on_menu_event(|app_handle, event| match event.id.as_ref() {
            "capture_now" => trigger_warm_capture_overlay(app_handle, "capture"),
            "record_now" => trigger_warm_capture_overlay(app_handle, "record"),
            "show_main" => {
                if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            "quit_app" => {
                app_handle.exit(0);
            }
            _ => {}
        })
        .build(app)?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let native_state = AppNativeState {
        backend: create_platform_backend(),
        close_to_tray: AtomicBool::new(true),
        pins_visible: AtomicBool::new(true),
        active_shortcuts: Mutex::new(RegisteredShortcuts::default()),
        prepared_overlay: Mutex::new(None),
    };

    let shortcut_plugin = tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            if event.state != ShortcutState::Pressed {
                return;
            }
            let state = app.state::<AppNativeState>();
            let matched = state.active_shortcuts.lock().ok().map(|s| s.clone());
            let Some(reg) = matched else {
                return;
            };

            if reg.start_capture.as_ref() == Some(shortcut) {
                trigger_warm_capture_overlay(app, "capture");
            } else if reg.start_region_record.as_ref() == Some(shortcut) {
                trigger_warm_capture_overlay(app, "record");
            } else if reg.quick_pin_clipboard.as_ref() == Some(shortcut) {
                let _ = app.emit("snaplite://shortcut-action", "quick-pin");
            } else if reg.toggle_pins_visibility.as_ref() == Some(shortcut) {
                let next = !state.pins_visible.load(Ordering::Relaxed);
                state.pins_visible.store(next, Ordering::Relaxed);
                let _ = state.backend.set_all_pins_visible(next);
                let _ = app.emit("snaplite://shortcut-action", "toggle-pins");
            }
        })
        .build();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(shortcut_plugin)
        .manage(native_state)
        .setup(|app| {
            setup_system_tray(app.handle())?;

            // 注册默认全局快捷键 (F1 / F2 / F3 / Shift+F3)
            let default_cfg = ShortcutConfig {
                start_capture: "F1".into(),
                start_region_record: "F2".into(),
                quick_pin_clipboard: "F3".into(),
                toggle_pins_visibility: "Shift+F3".into(),
            };
            let state = app.state::<AppNativeState>();
            let _ = apply_global_shortcuts(app.handle(), &default_cfg, &state);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.state::<AppNativeState>();
                    if state.close_to_tray.load(Ordering::Relaxed) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            } else if window.label() == "capture-overlay" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // 暖覆盖层永远只隐藏不销毁，确保下次 F1 < 50ms 瞬时唤醒
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            check_permissions,
            request_permission,
            capture_screen,
            list_capturable_windows,
            pin_image,
            update_pin,
            close_pin,
            start_recording,
            pause_recording,
            resume_recording,
            stop_recording,
            copy_image_to_clipboard,
            save_media_file,
            register_global_shortcuts,
            set_close_to_tray,
            trigger_capture_overlay,
            consume_prepared_overlay,
            hide_capture_overlay,
            set_overlay_click_through,
            open_in_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running SnapLite desktop application");
}
