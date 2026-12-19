pub mod platform;

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::str::FromStr;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Mutex,
};
use std::time::{SystemTime, UNIX_EPOCH};

use platform::{
    create_platform_backend, CaptureFrame, CaptureRect, PermissionState, PinCreated,
    PinImagePayload, PinPatch, PlatformCaptureBackend, RecordingStarted, RecordingSummary,
    StartRecordingOptions, WindowRectInfo,
};
use serde::{Deserialize, Serialize};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, State,
    WindowEvent, Wry,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{
    Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
};

#[derive(Debug, Clone, Default)]
pub struct RegisteredShortcuts {
    pub start_capture: Option<Shortcut>,
    pub start_region_record: Option<Shortcut>,
    pub quick_pin_clipboard: Option<Shortcut>,
    pub toggle_pins_visibility: Option<Shortcut>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutRegistrationStatus {
    pub ok: bool,
    pub errors: HashMap<String, String>,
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
    pub last_tray_capture_ms: AtomicU64,
    pub active_shortcuts: Mutex<RegisteredShortcuts>,
    pub shortcut_status: Mutex<ShortcutRegistrationStatus>,
    pub prepared_overlay: Mutex<Option<PreparedOverlayPayload>>,
    pub autostart_menu_item: Mutex<Option<CheckMenuItem<Wry>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutConfig {
    pub start_capture: String,
    pub quick_pin_clipboard: String,
    pub start_region_record: String,
    pub toggle_pins_visibility: String,
}

impl Default for ShortcutConfig {
    fn default() -> Self {
        Self {
            start_capture: "F1".into(),
            start_region_record: "F2".into(),
            quick_pin_clipboard: "F3".into(),
            toggle_pins_visibility: "Shift+F3".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveMediaResult {
    pub saved: bool,
    pub path: Option<String>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn map_token_to_code(token: &str) -> Option<Code> {
    let upper = token.trim().to_ascii_uppercase();
    match upper.as_str() {
        "F1" => Some(Code::F1),
        "F2" => Some(Code::F2),
        "F3" => Some(Code::F3),
        "F4" => Some(Code::F4),
        "F5" => Some(Code::F5),
        "F6" => Some(Code::F6),
        "F7" => Some(Code::F7),
        "F8" => Some(Code::F8),
        "F9" => Some(Code::F9),
        "F10" => Some(Code::F10),
        "F11" => Some(Code::F11),
        "F12" => Some(Code::F12),
        "A" => Some(Code::KeyA),
        "B" => Some(Code::KeyB),
        "C" => Some(Code::KeyC),
        "D" => Some(Code::KeyD),
        "E" => Some(Code::KeyE),
        "F" => Some(Code::KeyF),
        "G" => Some(Code::KeyG),
        "H" => Some(Code::KeyH),
        "I" => Some(Code::KeyI),
        "J" => Some(Code::KeyJ),
        "K" => Some(Code::KeyK),
        "L" => Some(Code::KeyL),
        "M" => Some(Code::KeyM),
        "N" => Some(Code::KeyN),
        "O" => Some(Code::KeyO),
        "P" => Some(Code::KeyP),
        "Q" => Some(Code::KeyQ),
        "R" => Some(Code::KeyR),
        "S" => Some(Code::KeyS),
        "T" => Some(Code::KeyT),
        "U" => Some(Code::KeyU),
        "V" => Some(Code::KeyV),
        "W" => Some(Code::KeyW),
        "X" => Some(Code::KeyX),
        "Y" => Some(Code::KeyY),
        "Z" => Some(Code::KeyZ),
        "0" => Some(Code::Digit0),
        "1" => Some(Code::Digit1),
        "2" => Some(Code::Digit2),
        "3" => Some(Code::Digit3),
        "4" => Some(Code::Digit4),
        "5" => Some(Code::Digit5),
        "6" => Some(Code::Digit6),
        "7" => Some(Code::Digit7),
        "8" => Some(Code::Digit8),
        "9" => Some(Code::Digit9),
        "SPACE" => Some(Code::Space),
        "ESC" | "ESCAPE" => Some(Code::Escape),
        "ENTER" | "RETURN" => Some(Code::Enter),
        "TAB" => Some(Code::Tab),
        "BACKSPACE" => Some(Code::Backspace),
        "DELETE" | "DEL" => Some(Code::Delete),
        "INSERT" | "INS" => Some(Code::Insert),
        "HOME" => Some(Code::Home),
        "END" => Some(Code::End),
        "PAGEUP" | "PGUP" => Some(Code::PageUp),
        "PAGEDOWN" | "PGDN" => Some(Code::PageDown),
        "UP" | "ARROWUP" => Some(Code::ArrowUp),
        "DOWN" | "ARROWDOWN" => Some(Code::ArrowDown),
        "LEFT" | "ARROWLEFT" => Some(Code::ArrowLeft),
        "RIGHT" | "ARROWRIGHT" => Some(Code::ArrowRight),
        "`" | "BACKQUOTE" => Some(Code::Backquote),
        "-" | "MINUS" => Some(Code::Minus),
        "=" | "EQUAL" => Some(Code::Equal),
        "PRINTSCREEN" | "PRTSC" => Some(Code::PrintScreen),
        _ => None,
    }
}

fn parse_tauri_shortcut(raw: &str) -> Option<Shortcut> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut mods = Modifiers::empty();
    let mut key_code: Option<Code> = None;
    let mut unknown_token = false;

    for part in trimmed.split('+').map(|p| p.trim()).filter(|p| !p.is_empty()) {
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "ctrl" | "control" => mods |= Modifiers::CONTROL,
            "alt" | "option" => mods |= Modifiers::ALT,
            "shift" => mods |= Modifiers::SHIFT,
            "meta" | "super" | "cmd" | "command" | "win" => mods |= Modifiers::SUPER,
            _ => {
                if let Some(c) = map_token_to_code(part) {
                    key_code = Some(c);
                } else {
                    unknown_token = true;
                }
            }
        }
    }

    if !unknown_token {
        if let Some(code) = key_code {
            let mods_opt = if mods.is_empty() { None } else { Some(mods) };
            return Some(Shortcut::new(mods_opt, code));
        }
    }

    let normalized = trimmed
        .split('+')
        .map(|part| match part.trim() {
            "Ctrl" | "ctrl" => "Control",
            "Esc" | "esc" => "Escape",
            "Meta" | "meta" | "Win" | "win" => "Super",
            other => other,
        })
        .collect::<Vec<_>>()
        .join("+");
    Shortcut::from_str(&normalized).ok()
}

fn persisted_shortcuts_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("shortcuts.json"))
}

fn load_persisted_native_shortcuts(app: &AppHandle) -> ShortcutConfig {
    if let Some(path) = persisted_shortcuts_file(app) {
        if let Ok(raw) = fs::read_to_string(path) {
            if let Ok(cfg) = serde_json::from_str::<ShortcutConfig>(&raw) {
                return cfg;
            }
        }
    }
    ShortcutConfig::default()
}

fn save_persisted_native_shortcuts(app: &AppHandle, cfg: &ShortcutConfig) {
    if let Some(path) = persisted_shortcuts_file(app) {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(cfg) {
            let _ = fs::write(path, json);
        }
    }
}

fn show_and_focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn trigger_quick_pin_action(app: &AppHandle) {
    let state = app.state::<AppNativeState>();
    // 优先直接读取系统剪贴板位图并创建原生 Layered 贴图窗（即使主窗从未打开也可零延迟贴图）
    if let Ok(Some(_created)) = state.backend.pin_clipboard_image() {
        state.pins_visible.store(true, Ordering::Relaxed);
        return;
    }
    // 剪贴板无图像时回退通知隐藏的 main WebView 从最近历史记录创建贴图
    let _ = app.emit("snaplite://shortcut-action", "quick-pin");
}

fn trigger_toggle_pins_action(app: &AppHandle) {
    let state = app.state::<AppNativeState>();
    let next = !state.pins_visible.load(Ordering::Relaxed);
    state.pins_visible.store(next, Ordering::Relaxed);
    let _ = state.backend.set_all_pins_visible(next);
    let _ = app.emit("snaplite://shortcut-action", "toggle-pins");
}

/// 预抓取干净桌面快照与可视窗口列表，随后瞬时 (< 50ms) 唤醒预热的 `capture-overlay` 全屏覆盖层窗口
pub fn trigger_warm_capture_overlay(app: &AppHandle, intent: &str) {
    if let Some(overlay) = app.get_webview_window("capture-overlay") {
        let _ = overlay.hide();
    }

    let state = app.state::<AppNativeState>();
    let frame_res = state.backend.capture_screen(None);
    let windows = state.backend.list_capturable_windows().unwrap_or_default();

    let mut target_bounds: Option<(i32, i32, u32, u32)> = None;

    if let Ok(frame) = frame_res {
        target_bounds = Some((frame.origin_x, frame.origin_y, frame.width, frame.height));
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
        let _ = overlay.set_always_on_top(true);
        if let Some((ox, oy, ow, oh)) = target_bounds {
            let _ = overlay.set_position(Position::Physical(PhysicalPosition::new(ox, oy)));
            let _ = overlay.set_size(Size::Physical(PhysicalSize::new(ow, oh)));
        }
        let _ = overlay.unminimize();
        let _ = overlay.show();
        let _ = overlay.set_focus();
        let _ = overlay.emit("snaplite://overlay-activate", intent.to_string());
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
fn get_launch_at_login(state: State<'_, AppNativeState>) -> Result<bool, String> {
    state
        .backend
        .get_launch_at_login()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn set_launch_at_login(
    enabled: bool,
    state: State<'_, AppNativeState>,
) -> Result<bool, String> {
    let actual = state
        .backend
        .set_launch_at_login(enabled)
        .map_err(|e| e.to_string())?;
    if let Ok(guard) = state.autostart_menu_item.lock() {
        if let Some(ref item) = *guard {
            let _ = item.set_checked(actual);
        }
    };
    Ok(actual)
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
) -> ShortcutRegistrationStatus {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut next = RegisteredShortcuts::default();
    let mut errors: HashMap<String, String> = HashMap::new();

    let mut try_bind = |field: &str, raw: &str| -> Option<Shortcut> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let Some(sc) = parse_tauri_shortcut(trimmed) else {
            errors.insert(
                field.to_string(),
                format!("快捷键「{trimmed}」格式无法被系统识别"),
            );
            return None;
        };
        match gs.register(sc) {
            Ok(()) => Some(sc),
            Err(err) => {
                errors.insert(
                    field.to_string(),
                    format!("热键「{trimmed}」已被系统或其他软件占用 ({err})"),
                );
                None
            }
        }
    };

    next.start_capture = try_bind("startCapture", &map.start_capture);
    next.start_region_record = try_bind("startRegionRecord", &map.start_region_record);
    next.quick_pin_clipboard = try_bind("quickPinClipboard", &map.quick_pin_clipboard);
    next.toggle_pins_visibility = try_bind("togglePinsVisibility", &map.toggle_pins_visibility);

    let status = ShortcutRegistrationStatus {
        ok: errors.is_empty(),
        errors,
    };

    if let Ok(mut guard) = state.active_shortcuts.lock() {
        *guard = next;
    };
    if let Ok(mut status_guard) = state.shortcut_status.lock() {
        *status_guard = status.clone();
    };

    status
}

#[tauri::command]
fn register_global_shortcuts(
    app: AppHandle,
    map: ShortcutConfig,
    state: State<'_, AppNativeState>,
) -> Result<ShortcutRegistrationStatus, String> {
    save_persisted_native_shortcuts(&app, &map);
    Ok(apply_global_shortcuts(&app, &map, &state))
}

#[tauri::command]
fn get_shortcut_registration_status(
    state: State<'_, AppNativeState>,
) -> Result<ShortcutRegistrationStatus, String> {
    let guard = state
        .shortcut_status
        .lock()
        .map_err(|e| e.to_string())?;
    Ok(guard.clone())
}

#[tauri::command]
fn notify_history_updated(app: AppHandle) -> Result<(), String> {
    let _ = app.emit("snaplite://history-updated", ());
    Ok(())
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
    let state = app.state::<AppNativeState>();
    let initial_autostart = state.backend.get_launch_at_login().unwrap_or(false);

    let capture_now = MenuItem::with_id(app, "capture_now", "立即截图 (F1)", true, None::<&str>)?;
    let record_now =
        MenuItem::with_id(app, "record_now", "选框录制 MP4/GIF (F2)", true, None::<&str>)?;
    let quick_pin = MenuItem::with_id(app, "quick_pin", "贴图剪贴板 (F3)", true, None::<&str>)?;
    let toggle_pins =
        MenuItem::with_id(app, "toggle_pins", "显示 / 隐藏所有贴图", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let launch_at_login = CheckMenuItem::with_id(
        app,
        "launch_at_login",
        "开机自启动",
        true,
        initial_autostart,
        None::<&str>,
    )?;
    let show_main = MenuItem::with_id(app, "show_main", "偏好设置...", true, None::<&str>)?;
    let quit_app = MenuItem::with_id(app, "quit_app", "退出 SnapLite", true, None::<&str>)?;

    if let Ok(mut guard) = state.autostart_menu_item.lock() {
        *guard = Some(launch_at_login.clone());
    };

    let menu = Menu::with_items(
        app,
        &[
            &capture_now,
            &record_now,
            &quick_pin,
            &toggle_pins,
            &separator,
            &launch_at_login,
            &show_main,
            &quit_app,
        ],
    )?;

    let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

    TrayIconBuilder::new()
        .icon(tray_icon)
        .tooltip("SnapLite — 单击托盘或按 F1 截图 · 右键打开菜单")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            let should_trigger = matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            );
            if should_trigger {
                let app_handle = tray.app_handle();
                let st = app_handle.state::<AppNativeState>();
                let now = now_epoch_ms();
                let prev = st.last_tray_capture_ms.load(Ordering::Relaxed);
                // 350ms 防抖保护：单击与双击左键均直接进入选区截图，且避免双击重复触发两次抓取
                if now.saturating_sub(prev) >= 350 {
                    st.last_tray_capture_ms.store(now, Ordering::Relaxed);
                    trigger_warm_capture_overlay(app_handle, "capture");
                }
            }
        })
        .on_menu_event(|app_handle, event| match event.id.as_ref() {
            "capture_now" => trigger_warm_capture_overlay(app_handle, "capture"),
            "record_now" => trigger_warm_capture_overlay(app_handle, "record"),
            "quick_pin" => trigger_quick_pin_action(app_handle),
            "toggle_pins" => trigger_toggle_pins_action(app_handle),
            "launch_at_login" => {
                let st = app_handle.state::<AppNativeState>();
                let desired = st
                    .autostart_menu_item
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().and_then(|item| item.is_checked().ok()))
                    .unwrap_or(false);
                match st.backend.set_launch_at_login(desired) {
                    Ok(actual) => {
                        if let Ok(guard) = st.autostart_menu_item.lock() {
                            if let Some(ref item) = *guard {
                                let _ = item.set_checked(actual);
                            }
                        };
                        let _ = app_handle.emit("snaplite://autostart-changed", actual);
                    }
                    Err(_) => {
                        let fallback = st.backend.get_launch_at_login().unwrap_or(false);
                        if let Ok(guard) = st.autostart_menu_item.lock() {
                            if let Some(ref item) = *guard {
                                let _ = item.set_checked(fallback);
                            }
                        };
                    }
                }
            }
            "show_main" => show_and_focus_main_window(app_handle),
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
        last_tray_capture_ms: AtomicU64::new(0),
        active_shortcuts: Mutex::new(RegisteredShortcuts::default()),
        shortcut_status: Mutex::new(ShortcutRegistrationStatus {
            ok: true,
            errors: HashMap::new(),
        }),
        prepared_overlay: Mutex::new(None),
        autostart_menu_item: Mutex::new(None),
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
            let pressed_id = shortcut.id();

            if reg.start_capture.as_ref().map(|s| s.id()) == Some(pressed_id) {
                trigger_warm_capture_overlay(app, "capture");
            } else if reg.start_region_record.as_ref().map(|s| s.id()) == Some(pressed_id) {
                trigger_warm_capture_overlay(app, "record");
            } else if reg.quick_pin_clipboard.as_ref().map(|s| s.id()) == Some(pressed_id) {
                trigger_quick_pin_action(app);
            } else if reg.toggle_pins_visibility.as_ref().map(|s| s.id()) == Some(pressed_id) {
                trigger_toggle_pins_action(app);
            }
        })
        .build();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_and_focus_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(shortcut_plugin)
        .manage(native_state)
        .setup(|app| {
            setup_system_tray(app.handle())?;

            // 启动时直接读取用户持久化的全局快捷键（若未自定义则使用默认 F1 / F2 / F3 / Shift+F3）
            let startup_cfg = load_persisted_native_shortcuts(app.handle());
            let state = app.state::<AppNativeState>();
            let _ = apply_global_shortcuts(app.handle(), &startup_cfg, &state);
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
                    // 暖覆盖层永远只隐藏不销毁，确保下次快捷键或单击托盘 < 50ms 瞬时唤醒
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
            get_launch_at_login,
            set_launch_at_login,
            save_media_file,
            register_global_shortcuts,
            get_shortcut_registration_status,
            notify_history_updated,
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
