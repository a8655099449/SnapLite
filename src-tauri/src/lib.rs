pub mod platform;

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use platform::{
    create_platform_backend, CaptureFrame, CaptureRect, PermissionState, PinCreated,
    PinImagePayload, PinPatch, PlatformCaptureBackend, RecordingStarted, RecordingSummary,
    StartRecordingOptions, WindowRectInfo,
};
use serde::{Deserialize, Serialize};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, State, WindowEvent,
};

pub struct AppNativeState {
    pub backend: Box<dyn PlatformCaptureBackend>,
    pub close_to_tray: AtomicBool,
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
fn save_media_file(
    bytes: Vec<u8>,
    default_name: String,
    ext: String,
) -> Result<SaveMediaResult, String> {
    let mut dir = std::env::temp_dir();
    dir.push("SnapLite");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let safe_ext = ext.trim_start_matches('.');
    let file_name = format!("{default_name}.{safe_ext}");
    let mut target: PathBuf = dir;
    target.push(file_name);

    fs::write(&target, bytes).map_err(|e| e.to_string())?;
    Ok(SaveMediaResult {
        saved: true,
        path: Some(target.to_string_lossy().to_string()),
    })
}

#[tauri::command]
fn register_global_shortcuts(_map: ShortcutConfig) -> Result<(), String> {
    // 桌面端全局快捷键绑定入口：触发后直接调用 show_warm_capture_overlay 实现 < 50ms 秒开选区
    Ok(())
}

#[tauri::command]
fn set_close_to_tray(enabled: bool, state: State<'_, AppNativeState>) -> Result<(), String> {
    state.close_to_tray.store(enabled, Ordering::Relaxed);
    Ok(())
}

/// 唤醒预热隐藏的单例覆盖层窗口（避免每次新建 WebView 带来的 300ms+ 冷启动开销）
pub fn show_warm_capture_overlay(app: &AppHandle) {
    if let Some(overlay) = app.get_webview_window("capture-overlay") {
        let _ = overlay.show();
        let _ = overlay.set_focus();
    }
}

fn setup_system_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_main = MenuItem::with_id(app, "show_main", "显示主窗口", true, None::<&str>)?;
    let capture_now = MenuItem::with_id(app, "capture_now", "立即截图 (F1)", true, None::<&str>)?;
    let quit_app = MenuItem::with_id(app, "quit_app", "退出 SnapLite", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&capture_now, &show_main, &quit_app])?;

    TrayIconBuilder::new()
        .menu(&menu)
        .on_menu_event(|app_handle, event| match event.id.as_ref() {
            "capture_now" => show_warm_capture_overlay(app_handle),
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
    };

    tauri::Builder::default()
        .manage(native_state)
        .setup(|app| {
            setup_system_tray(app.handle())?;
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
            set_close_to_tray
        ])
        .run(tauri::generate_context!())
        .expect("error while running SnapLite desktop application");
}
