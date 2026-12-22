pub mod offline_models;
pub mod platform;
pub mod updater;

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::str::FromStr;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc, Arc, Mutex,
};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use platform::{
    create_platform_backend, CaptureFrame, CaptureRect, LocalOcrResult, NativeShortcutAction,
    NativeShortcutBindings, PermissionState, PinCreated, PinImagePayload, PinPatch,
    PlatformCaptureBackend, RecordingStarted, RecordingSummary, StartRecordingOptions,
    WindowRectInfo,
};
use serde::{Deserialize, Serialize};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, State,
    WindowEvent, Wry,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{
    Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayRecordingState {
    Idle,
    Recording,
    Paused,
}

#[derive(Debug, Clone, Default)]
pub struct RegisteredShortcuts {
    pub start_capture: Option<Shortcut>,
    pub pause_recording: Option<Shortcut>,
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

/// 轻量全屏覆盖层元数据（不含像素 dataUrl，仅数 KB JSON，经 IPC 瞬时下发）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedOverlayMeta {
    pub seq: u64,
    pub intent: String,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    #[serde(default)]
    pub origin_x: i32,
    #[serde(default)]
    pub origin_y: i32,
    pub captured_at: u64,
    pub windows: Vec<WindowRectInfo>,
    #[serde(default)]
    pub perf_f1_pressed_ms: u64,
    #[serde(default)]
    pub perf_capture_done_ms: u64,
}

/// 原始 32-bit RGBA 全屏像素帧（通过 `tauri::ipc::Response` 原生二进制直传前端，零 PNG/Base64 开销）
pub struct PreparedRawFrame {
    pub seq: u64,
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

pub struct AppNativeState {
    pub backend: Box<dyn PlatformCaptureBackend>,
    pub close_to_tray: AtomicBool,
    pub pins_visible: AtomicBool,
    pub shortcut_recording_paused: AtomicBool,
    pub recording_active: AtomicBool,
    pub recording_paused: AtomicBool,
    pub overlay_capturing: AtomicBool,
    pub overlay_session_active: AtomicBool,
    pub ignore_shortcuts_until_ms: AtomicU64,
    pub overlay_present_seq: AtomicU64,
    pub perf_f1_pressed_ms: AtomicU64,
    pub last_shortcut_dispatch: Mutex<(Option<NativeShortcutAction>, u64)>,
    pub active_shortcuts: Mutex<RegisteredShortcuts>,
    pub applied_shortcut_cfg: Mutex<Option<ShortcutConfig>>,
    pub shortcut_status: Mutex<ShortcutRegistrationStatus>,
    pub prepared_overlay_meta: Mutex<Option<PreparedOverlayMeta>>,
    pub prepared_frame_rgba: Mutex<Option<PreparedRawFrame>>,
    pub last_overlay_full_bounds: Mutex<Option<CaptureRect>>,
    pub active_recording_border_rect: Mutex<Option<CaptureRect>>,
    pub autostart_menu_item: Mutex<Option<CheckMenuItem<Wry>>>,
    pub tray_capture_item: Mutex<Option<MenuItem<Wry>>>,
    pub tray_record_item: Mutex<Option<MenuItem<Wry>>>,
    pub tray_pause_item: Mutex<Option<MenuItem<Wry>>>,
    pub tray_stop_item: Mutex<Option<MenuItem<Wry>>>,
    pub pending_update_restart: Mutex<Option<updater::PendingUpdateRestart>>,
    pub model_manager: Arc<offline_models::OfflineModelManagerState>,
}

fn default_start_capture_shortcut() -> String {
    "F1".into()
}

fn default_pause_recording_shortcut() -> String {
    "F8".into()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutConfig {
    #[serde(default = "default_start_capture_shortcut")]
    pub start_capture: String,
    #[serde(default = "default_pause_recording_shortcut")]
    pub pause_recording: String,
    #[serde(default)]
    pub quick_pin_clipboard: String,
    #[serde(default)]
    pub start_region_record: String,
    #[serde(default)]
    pub toggle_pins_visibility: String,
}

impl Default for ShortcutConfig {
    fn default() -> Self {
        Self {
            start_capture: "F1".into(),
            pause_recording: "F8".into(),
            start_region_record: String::new(),
            quick_pin_clipboard: String::new(),
            toggle_pins_visibility: String::new(),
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

struct OverlayCaptureGuard<'a>(&'a AtomicBool);

impl Drop for OverlayCaptureGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn decode_base_tray_icon_rgba() -> Option<(Vec<u8>, u32, u32)> {
    let bytes = include_bytes!("../icons/32x32.png");
    let decoder = png::Decoder::new(std::io::Cursor::new(&bytes[..]));
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).ok()?;
    let data = &buf[..info.buffer_size()];
    let rgba = match info.color_type {
        png::ColorType::Rgba => data.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for px in data.chunks_exact(3) {
                out.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
            out
        }
        _ => return None,
    };
    Some((rgba, info.width, info.height))
}

fn build_tray_icon_for_state(mode: TrayRecordingState) -> Option<Image<'static>> {
    let (mut rgba, w, h) = decode_base_tray_icon_rgba()?;
    if mode == TrayRecordingState::Idle {
        return Some(Image::new_owned(rgba, w, h));
    }

    // 在右下角绘制高对比状态徽章（录制中：鲜红圆点+白环；已暂停：琥珀圆点+双竖杠）
    let cx = (w as f32) * 0.72;
    let cy = (h as f32) * 0.72;
    let outer_r = (w as f32) * 0.27;
    let inner_r = (w as f32) * 0.21;

    let badge_rgb = match mode {
        TrayRecordingState::Recording => [244u8, 63, 94], // #F43F5E
        TrayRecordingState::Paused => [245u8, 158, 11],   // #F59E0B
        TrayRecordingState::Idle => [0u8, 0, 0],
    };

    for y in 0..h {
        for x in 0..w {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            let idx = ((y * w + x) * 4) as usize;
            if dist <= inner_r {
                let mut color = badge_rgb;
                if mode == TrayRecordingState::Paused {
                    let in_bar_y = dy.abs() <= inner_r * 0.48;
                    let in_left_bar = dx >= -inner_r * 0.46 && dx <= -inner_r * 0.14;
                    let in_right_bar = dx >= inner_r * 0.14 && dx <= inner_r * 0.46;
                    if in_bar_y && (in_left_bar || in_right_bar) {
                        color = [255, 255, 255];
                    }
                }
                rgba[idx] = color[0];
                rgba[idx + 1] = color[1];
                rgba[idx + 2] = color[2];
                rgba[idx + 3] = 255;
            } else if dist <= outer_r {
                rgba[idx] = 255;
                rgba[idx + 1] = 255;
                rgba[idx + 2] = 255;
                rgba[idx + 3] = 255;
            }
        }
    }

    Some(Image::new_owned(rgba, w, h))
}

fn update_tray_recording_state(app: &AppHandle, mode: TrayRecordingState) {
    let state = app.state::<AppNativeState>();
    let pause_key = state
        .applied_shortcut_cfg
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|c| c.pause_recording.clone()))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "F8".into());

    let is_active = mode != TrayRecordingState::Idle;
    let is_paused = mode == TrayRecordingState::Paused;

    state.recording_active.store(is_active, Ordering::Release);
    state.recording_paused.store(is_paused, Ordering::Release);
    state.backend.set_recording_hook_active(is_active);

    if let Ok(g) = state.tray_capture_item.lock() {
        if let Some(ref item) = *g {
            let _ = item.set_enabled(!is_active);
        }
    }
    if let Ok(g) = state.tray_record_item.lock() {
        if let Some(ref item) = *g {
            let _ = item.set_enabled(!is_active);
        }
    }
    if let Ok(g) = state.tray_pause_item.lock() {
        if let Some(ref item) = *g {
            let label = if is_paused {
                format!("继续录制 ({pause_key})")
            } else {
                format!("暂停录制 ({pause_key})")
            };
            let _ = item.set_text(&label);
            let _ = item.set_enabled(is_active);
        }
    }
    if let Ok(g) = state.tray_stop_item.lock() {
        if let Some(ref item) = *g {
            let _ = item.set_enabled(is_active);
        }
    }

    let app_ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray) = app_ui.tray_by_id("main-tray") {
            if let Some(icon) = build_tray_icon_for_state(mode) {
                let _ = tray.set_icon(Some(icon));
            }
            let tip = match mode {
                TrayRecordingState::Idle => "SnapLite — 按 F1 截图 · 右键打开菜单".to_string(),
                TrayRecordingState::Recording => {
                    format!("SnapLite — 正在录制中 · {pause_key} 暂停/继续 · 右键停止")
                }
                TrayRecordingState::Paused => {
                    format!("SnapLite — 录制已暂停 · {pause_key} 继续 · 右键停止")
                }
            };
            let _ = tray.set_tooltip(Some(&tip));
        }
    });
}

fn emit_stop_active_recording(app: &AppHandle) {
    let _ = app.emit("snaplite://stop-recording", ());
    let app_ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(overlay) = app_ui.get_webview_window("capture-overlay") {
            let _ = overlay.emit("snaplite://stop-recording", ());
            let _ = overlay.eval(
                "window.dispatchEvent(new CustomEvent('snaplite:stop-recording'));",
            );
        }
    });
}

fn emit_toggle_pause_recording(app: &AppHandle) {
    let _ = app.emit("snaplite://toggle-pause-recording", ());
    let app_ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(overlay) = app_ui.get_webview_window("capture-overlay") {
            let _ = overlay.emit("snaplite://toggle-pause-recording", ());
            let _ = overlay.eval(
                "window.dispatchEvent(new CustomEvent('snaplite:toggle-pause-recording'));",
            );
        }
    });
}

fn invalidate_overlay_session(state: &AppNativeState) -> u64 {
    state
        .overlay_session_active
        .store(false, Ordering::Release);
    let seq = state.overlay_present_seq.fetch_add(1, Ordering::AcqRel) + 1;
    if let Ok(mut guard) = state.prepared_overlay_meta.lock() {
        *guard = None;
    }
    if let Ok(mut frame_guard) = state.prepared_frame_rgba.lock() {
        *frame_guard = None;
    }
    seq
}

fn force_hide_overlay_window(app: &AppHandle) {
    let ui_state = app.state::<AppNativeState>();
    if !ui_state.recording_active.load(Ordering::Acquire) {
        if let Ok(mut guard) = ui_state.active_recording_border_rect.lock() {
            *guard = None;
        }
        ui_state.backend.update_recording_border(None, false);
    }
    if let Some(overlay) = app.get_webview_window("capture-overlay") {
        // 先设鼠标穿透再取消置顶并隐藏，确保即便系统短时保留 HWND 也绝不吞噬桌面点击
        let _ = overlay.set_ignore_cursor_events(true);
        let _ = overlay.set_always_on_top(false);
        #[cfg(target_os = "windows")]
        if let Ok(raw) = overlay.hwnd() {
            ui_state.backend.prepare_overlay_window(raw.0 as isize);
            ui_state.backend.hide_overlay_window(raw.0 as isize);
        }
        let _ = overlay.hide();
    }
}

fn present_overlay_on_main_thread(app: &AppHandle, expected_seq: Option<u64>) {
    let ui_state = app.state::<AppNativeState>();
    // 严格校验当前会话是否仍活跃且代际号一致，防止关闭后迟到的 rAF/兜底定时器把透明全屏置顶层重新拉起锁死桌面
    if !ui_state.overlay_session_active.load(Ordering::Acquire) {
        return;
    }
    if let Some(seq) = expected_seq {
        if ui_state.overlay_present_seq.load(Ordering::Acquire) != seq {
            return;
        }
    }
    if ui_state.recording_active.load(Ordering::Acquire) {
        return;
    }

    let bounds = ui_state
        .last_overlay_full_bounds
        .lock()
        .ok()
        .and_then(|g| *g)
        .unwrap_or(CaptureRect {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        });

    if let Some(overlay) = app.get_webview_window("capture-overlay") {
        let _ = overlay.set_ignore_cursor_events(false);

        #[cfg(target_os = "windows")]
        if let Ok(raw) = overlay.hwnd() {
            // Windows 端由单次原子 SetWindowPos(HWND_TOPMOST, SWP_SHOWWINDOW | SWP_NOACTIVATE) + 温和聚焦完成，
            // 不再额外调用 set_always_on_top/set_focus，避免多步 z-order 切换导致当前窗口闪烁
            ui_state
                .backend
                .activate_overlay_window(raw.0 as isize, bounds);
        }

        #[cfg(not(target_os = "windows"))]
        {
            let _ = overlay.set_always_on_top(true);
            if bounds.width > 0 && bounds.height > 0 {
                let _ = overlay.set_position(Position::Physical(PhysicalPosition::new(
                    bounds.x, bounds.y,
                )));
                let _ = overlay.set_size(Size::Physical(PhysicalSize::new(
                    bounds.width,
                    bounds.height,
                )));
            }
            let _ = overlay.show();
            let _ = overlay.set_focus();
        }

        #[cfg(debug_assertions)]
        {
            let f1_ms = ui_state.perf_f1_pressed_ms.load(Ordering::Acquire);
            if f1_ms > 0 {
                let shown_ms = now_epoch_ms();
                eprintln!(
                    "[SnapLite Perf][seq={:?}] F1_PRESSED -> WINDOW_SHOWN: {}ms",
                    expected_seq,
                    shown_ms.saturating_sub(f1_ms)
                );
            }
        }
    }
}

/// 统一分发全局快捷键动作（由主线程 `RegisterHotKey` 与 Win32 `WH_KEYBOARD_LL` 双引擎共享，带 250ms 同动作原子去重与录入冷却锁）
pub fn dispatch_global_shortcut_action(app: &AppHandle, action: NativeShortcutAction) {
    let state = app.state::<AppNativeState>();
    if state.shortcut_recording_paused.load(Ordering::SeqCst) {
        return;
    }

    let now = now_epoch_ms();
    if now < state.ignore_shortcuts_until_ms.load(Ordering::SeqCst) {
        return;
    }

    let mut should_fire = true;
    if let Ok(mut guard) = state.last_shortcut_dispatch.lock() {
        if guard.0 == Some(action) && now.saturating_sub(guard.1) < 250 {
            should_fire = false;
        } else {
            *guard = (Some(action), now);
        }
    };
    if !should_fire {
        return;
    }

    // 录制进行中：暂停键（默认 F8）切换暂停/继续；若额外配置了录制键也可一键停止
    if state.recording_active.load(Ordering::Acquire) {
        match action {
            NativeShortcutAction::PauseRecording => {
                emit_toggle_pause_recording(app);
                return;
            }
            NativeShortcutAction::StartRegionRecord => {
                emit_stop_active_recording(app);
                return;
            }
            NativeShortcutAction::StartCapture => {
                return;
            }
            NativeShortcutAction::QuickPinClipboard => {
                trigger_quick_pin_action(app);
                return;
            }
            NativeShortcutAction::TogglePinsVisibility => {
                trigger_toggle_pins_action(app);
                return;
            }
        }
    }

    match action {
        NativeShortcutAction::StartCapture => trigger_warm_capture_overlay(app, "capture"),
        NativeShortcutAction::PauseRecording => {}
        NativeShortcutAction::StartRegionRecord => trigger_warm_capture_overlay(app, "record"),
        NativeShortcutAction::QuickPinClipboard => trigger_quick_pin_action(app),
        NativeShortcutAction::TogglePinsVisibility => trigger_toggle_pins_action(app),
    }
}

/// 预抓取干净桌面快照与可视窗口列表，通知隐藏的 `capture-overlay` 先完成 Canvas 新帧绘制再无动画置顶呈现（零闪烁、零抖动）
pub fn trigger_warm_capture_overlay(app: &AppHandle, intent: &str) {
    let state = app.state::<AppNativeState>();
    if state.recording_active.load(Ordering::Acquire) {
        if intent == "record" {
            emit_stop_active_recording(app);
        }
        return;
    }

    if state
        .overlay_capturing
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    let f1_pressed_ms = now_epoch_ms();
    let seq = state.overlay_present_seq.fetch_add(1, Ordering::AcqRel) + 1;
    state
        .perf_f1_pressed_ms
        .store(f1_pressed_ms, Ordering::Release);
    state.overlay_session_active.store(true, Ordering::Release);
    if let Ok(mut guard) = state.prepared_overlay_meta.lock() {
        *guard = None;
    }
    if let Ok(mut frame_guard) = state.prepared_frame_rgba.lock() {
        *frame_guard = None;
    }

    let was_visible = app
        .get_webview_window("capture-overlay")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);

    if was_visible {
        let app_hide = app.clone();
        let _ = app.run_on_main_thread(move || {
            force_hide_overlay_window(&app_hide);
        });
    }

    let app_worker = app.clone();
    let intent_owned = intent.to_string();

    let spawn_res = thread::Builder::new()
        .name("snaplite-overlay-wakeup".into())
        .spawn(move || {
            let worker_state = app_worker.state::<AppNativeState>();
            let _guard = OverlayCaptureGuard(&worker_state.overlay_capturing);

            // 仅当覆盖层原本已处于显示状态时等待 25ms 让 DWM 合成干净桌面；后台按 F1 时 0ms 零延迟抓取
            if was_visible {
                thread::sleep(Duration::from_millis(25));
            }

            // 并行执行零编码 GDI 抓屏与 DWM 可视窗口枚举，跳过整屏 PNG 编码与 Base64，将准备阶段压缩至 < 15ms
            let backend = worker_state.backend.as_ref();
            let (raw_res, windows) = thread::scope(|scope| {
                let win_handle =
                    scope.spawn(|| backend.list_capturable_windows().unwrap_or_default());
                let raw_res = backend.capture_screen_raw(None);
                let windows = win_handle.join().unwrap_or_default();
                (raw_res, windows)
            });

            if !worker_state.overlay_session_active.load(Ordering::Acquire)
                || worker_state.overlay_present_seq.load(Ordering::Acquire) != seq
                || worker_state.recording_active.load(Ordering::Acquire)
            {
                return;
            }

            let target_bounds = match raw_res {
                Ok(raw) => {
                    let capture_done_ms = now_epoch_ms();
                    #[cfg(debug_assertions)]
                    eprintln!(
                        "[SnapLite Perf][seq={seq}] F1_PRESSED -> CAPTURE_DONE: {}ms ({}x{}, {} windows)",
                        capture_done_ms.saturating_sub(f1_pressed_ms),
                        raw.width,
                        raw.height,
                        windows.len()
                    );
                    let rect = CaptureRect {
                        x: raw.origin_x,
                        y: raw.origin_y,
                        width: raw.width,
                        height: raw.height,
                    };
                    if let Ok(mut bounds_guard) = worker_state.last_overlay_full_bounds.lock() {
                        *bounds_guard = Some(rect);
                    };
                    if let Ok(mut frame_guard) = worker_state.prepared_frame_rgba.lock() {
                        *frame_guard = Some(PreparedRawFrame {
                            seq,
                            width: raw.width,
                            height: raw.height,
                            rgba: raw.rgba,
                        });
                    };
                    if let Ok(mut meta_guard) = worker_state.prepared_overlay_meta.lock() {
                        *meta_guard = Some(PreparedOverlayMeta {
                            seq,
                            intent: intent_owned.clone(),
                            width: raw.width,
                            height: raw.height,
                            scale_factor: raw.scale_factor,
                            origin_x: raw.origin_x,
                            origin_y: raw.origin_y,
                            captured_at: raw.captured_at,
                            windows,
                            perf_f1_pressed_ms: f1_pressed_ms,
                            perf_capture_done_ms: capture_done_ms,
                        });
                    };
                    Some(rect)
                }
                Err(_) => {
                    invalidate_overlay_session(&worker_state);
                    return;
                }
            };

            // 第一阶段：保持隐藏且鼠标穿透，仅对齐物理尺寸并通知前端绘制新截图（避免提前置顶挡住桌面或闪上一帧残影）
            let app_ui = app_worker.clone();
            let intent_for_js = intent_owned.clone();
            let _ = app_worker.run_on_main_thread(move || {
                let ui_state = app_ui.state::<AppNativeState>();
                if !ui_state.overlay_session_active.load(Ordering::Acquire)
                    || ui_state.overlay_present_seq.load(Ordering::Acquire) != seq
                    || ui_state.recording_active.load(Ordering::Acquire)
                {
                    return;
                }
                if let Some(overlay) = app_ui.get_webview_window("capture-overlay") {
                    #[cfg(target_os = "windows")]
                    if let Ok(raw) = overlay.hwnd() {
                        ui_state.backend.prepare_overlay_window(raw.0 as isize);
                    }

                    if let Some(b) = target_bounds {
                        let _ = overlay
                            .set_position(Position::Physical(PhysicalPosition::new(b.x, b.y)));
                        let _ = overlay
                            .set_size(Size::Physical(PhysicalSize::new(b.width, b.height)));
                    }
                    let _ = overlay.emit("snaplite://overlay-activate", intent_for_js.clone());
                    let js_intent = if intent_for_js == "record" {
                        "record"
                    } else {
                        "capture"
                    };
                    let _ = overlay.eval(&format!(
                        "window.dispatchEvent(new CustomEvent('snaplite:overlay-activate', {{ detail: '{js_intent}' }}));"
                    ));
                }
                let _ = app_ui.emit("snaplite://overlay-activate", intent_for_js);
            });

            // 220ms 兜底保护：正常由前端画布完成首帧后携带 seq 主动显形；若会话已关闭或代际已变更则立即退出
            let app_fallback = app_worker.clone();
            let _ = thread::Builder::new()
                .name("snaplite-overlay-present-fallback".into())
                .spawn(move || {
                    thread::sleep(Duration::from_millis(220));
                    let st = app_fallback.state::<AppNativeState>();
                    if !st.overlay_session_active.load(Ordering::Acquire)
                        || st.overlay_present_seq.load(Ordering::Acquire) != seq
                        || st.recording_active.load(Ordering::Acquire)
                    {
                        return;
                    }
                    let already_visible = app_fallback
                        .get_webview_window("capture-overlay")
                        .and_then(|w| w.is_visible().ok())
                        .unwrap_or(false);
                    if !already_visible {
                        let app_show = app_fallback.clone();
                        let _ = app_fallback.run_on_main_thread(move || {
                            present_overlay_on_main_thread(&app_show, Some(seq));
                        });
                    }
                });
        });

    if spawn_res.is_err() {
        invalidate_overlay_session(&state);
        state.overlay_capturing.store(false, Ordering::Release);
    }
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
    app: AppHandle,
    options: StartRecordingOptions,
    state: State<'_, AppNativeState>,
) -> Result<RecordingStarted, String> {
    let started = state
        .backend
        .start_recording(options)
        .map_err(|e| e.to_string())?;
    update_tray_recording_state(&app, TrayRecordingState::Recording);
    Ok(started)
}

#[tauri::command]
fn pause_recording(
    app: AppHandle,
    session_id: String,
    state: State<'_, AppNativeState>,
) -> Result<(), String> {
    state
        .backend
        .pause_recording(&session_id)
        .map_err(|e| e.to_string())?;
    if let Ok(guard) = state.active_recording_border_rect.lock() {
        if let Some(rect) = *guard {
            state.backend.update_recording_border(Some(rect), true);
        }
    }
    update_tray_recording_state(&app, TrayRecordingState::Paused);
    Ok(())
}

#[tauri::command]
fn resume_recording(
    app: AppHandle,
    session_id: String,
    state: State<'_, AppNativeState>,
) -> Result<(), String> {
    state
        .backend
        .resume_recording(&session_id)
        .map_err(|e| e.to_string())?;
    if let Ok(guard) = state.active_recording_border_rect.lock() {
        if let Some(rect) = *guard {
            state.backend.update_recording_border(Some(rect), false);
        }
    }
    update_tray_recording_state(&app, TrayRecordingState::Recording);
    Ok(())
}

#[tauri::command]
fn stop_recording(
    app: AppHandle,
    session_id: String,
    state: State<'_, AppNativeState>,
) -> Result<RecordingSummary, String> {
    let result = state
        .backend
        .stop_recording(&session_id)
        .map_err(|e| e.to_string());
    if let Ok(mut guard) = state.active_recording_border_rect.lock() {
        *guard = None;
    }
    state.backend.update_recording_border(None, false);
    update_tray_recording_state(&app, TrayRecordingState::Idle);
    result
}

#[tauri::command]
fn notify_recording_status(
    title: String,
    subtitle: String,
    duration_ms: Option<u32>,
    open_path: Option<String>,
    accent_kind: Option<String>,
    state: State<'_, AppNativeState>,
) -> Result<(), String> {
    state.backend.show_native_notice(
        &title,
        &subtitle,
        duration_ms.unwrap_or(4500),
        open_path,
        accent_kind.as_deref().unwrap_or("info"),
    );
    Ok(())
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

/// 必须在主 Win32 UI 线程执行：Win32 `RegisterHotKey` / `UnregisterHotKey` 具有严格创建线程亲和性（跨线程调用会报 Error 1408 导致后台热键静默失效）
fn apply_global_shortcuts_on_main_thread(
    app: &AppHandle,
    map: &ShortcutConfig,
) -> ShortcutRegistrationStatus {
    let state = app.state::<AppNativeState>();

    // 同步更新无锁 Win32 WH_KEYBOARD_LL 低级键盘钩子绑定表（暂停键仅在录制进行中才拦截）
    let hook_status = state
        .backend
        .update_global_shortcut_hook(&NativeShortcutBindings {
            start_capture: map.start_capture.clone(),
            pause_recording: map.pause_recording.clone(),
            start_region_record: map.start_region_record.clone(),
            quick_pin_clipboard: map.quick_pin_clipboard.clone(),
            toggle_pins_visibility: map.toggle_pins_visibility.clone(),
        })
        .unwrap_or([false, false, false, false, false]);

    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut next = RegisteredShortcuts::default();
    let mut errors: HashMap<String, String> = HashMap::new();

    let mut try_bind = |field: &str, raw: &str, hook_covered: bool| -> Option<Shortcut> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let Some(sc) = parse_tauri_shortcut(trimmed) else {
            if !hook_covered {
                errors.insert(
                    field.to_string(),
                    format!("快捷键「{trimmed}」格式无法被系统识别"),
                );
            }
            return None;
        };
        match gs.register(sc) {
            Ok(()) => Some(sc),
            Err(err) => {
                // 若原生低级键盘钩子已成功接管该按键（如后台 F1），则不阻断用户使用；仅当双引擎均无法绑定时提示占用
                if !hook_covered {
                    errors.insert(
                        field.to_string(),
                        format!("热键「{trimmed}」已被系统或其他软件占用 ({err})"),
                    );
                }
                None
            }
        }
    };

    next.start_capture = try_bind("startCapture", &map.start_capture, hook_status[0]);
    next.start_region_record =
        try_bind("startRegionRecord", &map.start_region_record, hook_status[1]);
    next.quick_pin_clipboard =
        try_bind("quickPinClipboard", &map.quick_pin_clipboard, hook_status[2]);
    next.toggle_pins_visibility = try_bind(
        "togglePinsVisibility",
        &map.toggle_pins_visibility,
        hook_status[3],
    );

    let status = ShortcutRegistrationStatus {
        ok: errors.is_empty(),
        errors,
    };

    if let Ok(mut guard) = state.active_shortcuts.lock() {
        *guard = next;
    };
    if let Ok(mut cfg_guard) = state.applied_shortcut_cfg.lock() {
        *cfg_guard = Some(map.clone());
    };
    if let Ok(mut status_guard) = state.shortcut_status.lock() {
        *status_guard = status.clone();
    };

    status
}

#[tauri::command]
async fn register_global_shortcuts(
    app: AppHandle,
    map: ShortcutConfig,
) -> Result<ShortcutRegistrationStatus, String> {
    save_persisted_native_shortcuts(&app, &map);

    {
        let state = app.state::<AppNativeState>();
        // 录入并应用新快捷键后的 700ms 冷却期内忽略由于按键抬起/连发产生的残余热键事件，彻底杜绝设置快捷键时误触发截图
        state
            .ignore_shortcuts_until_ms
            .store(now_epoch_ms() + 700, Ordering::SeqCst);
    }

    let (tx, rx) = mpsc::sync_channel::<ShortcutRegistrationStatus>(1);
    let app_main = app.clone();
    let map_main = map.clone();

    app.run_on_main_thread(move || {
        let status = apply_global_shortcuts_on_main_thread(&app_main, &map_main);
        let _ = tx.send(status);
    })
    .map_err(|e| e.to_string())?;

    tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(Duration::from_secs(2))
            .map_err(|e| format!("Main-thread shortcut registration timed out: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn set_shortcut_recording(app: AppHandle, paused: bool) -> Result<(), String> {
    {
        let state = app.state::<AppNativeState>();
        state
            .shortcut_recording_paused
            .store(paused, Ordering::SeqCst);
        state
            .ignore_shortcuts_until_ms
            .store(now_epoch_ms() + 700, Ordering::SeqCst);
        state.backend.set_shortcut_recording_paused(paused);
    }

    // 在主 UI 线程同步解绑/恢复内核级 RegisterHotKey，确保设置页按下 F1/F2/F3 时按键直接送达前端输入框而绝不触发全局截图
    let (tx, rx) = mpsc::sync_channel::<()>(1);
    let app_main = app.clone();
    app.run_on_main_thread(move || {
        if paused {
            let _ = app_main.global_shortcut().unregister_all();
        } else {
            let st = app_main.state::<AppNativeState>();
            st.ignore_shortcuts_until_ms
                .store(now_epoch_ms() + 650, Ordering::SeqCst);
            let cfg_opt = st
                .applied_shortcut_cfg
                .lock()
                .ok()
                .and_then(|g| g.clone());
            if let Some(cfg) = cfg_opt {
                let _ = apply_global_shortcuts_on_main_thread(&app_main, &cfg);
            }
        }
        let _ = tx.send(());
    })
    .map_err(|e| e.to_string())?;

    let _ = tauri::async_runtime::spawn_blocking(move || {
        let _ = rx.recv_timeout(Duration::from_millis(800));
    })
    .await;

    Ok(())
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
) -> Result<Option<PreparedOverlayMeta>, String> {
    let mut guard = state
        .prepared_overlay_meta
        .lock()
        .map_err(|e| e.to_string())?;
    Ok(guard.take())
}

/// Tauri v2 原生二进制 IPC 直传原始 32-bit RGBA 像素缓冲（前端直接收到零解码 ArrayBuffer）
#[tauri::command]
fn consume_prepared_frame_bytes(
    seq: u64,
    state: State<'_, AppNativeState>,
) -> Result<tauri::ipc::Response, String> {
    let mut guard = state
        .prepared_frame_rgba
        .lock()
        .map_err(|e| e.to_string())?;
    if guard.as_ref().map(|f| f.seq) != Some(seq) {
        return Err(format!("Prepared raw frame for seq={seq} not available"));
    }
    let frame = guard
        .take()
        .ok_or_else(|| format!("Prepared raw frame for seq={seq} already consumed"))?;
    let expected_len = (frame.width as usize)
        .saturating_mul(frame.height as usize)
        .saturating_mul(4);
    if frame.rgba.len() != expected_len {
        return Err(format!(
            "Prepared raw frame byte length mismatch: got {}, expected {}",
            frame.rgba.len(),
            expected_len
        ));
    }
    Ok(tauri::ipc::Response::new(frame.rgba))
}

#[tauri::command]
fn present_prepared_overlay(app: AppHandle, seq: Option<u64>) -> Result<(), String> {
    let app_ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        present_overlay_on_main_thread(&app_ui, seq);
    });
    Ok(())
}

#[tauri::command]
async fn hide_capture_overlay(app: AppHandle) -> Result<(), String> {
    let hide_seq = {
        let state = app.state::<AppNativeState>();
        invalidate_overlay_session(&state)
    };
    let (tx, rx) = mpsc::sync_channel::<()>(1);
    let app_ui = app.clone();
    app.run_on_main_thread(move || {
        let ui_state = app_ui.state::<AppNativeState>();
        if ui_state.overlay_present_seq.load(Ordering::Acquire) == hide_seq
            && !ui_state.overlay_session_active.load(Ordering::Acquire)
        {
            force_hide_overlay_window(&app_ui);
        }
        let _ = tx.send(());
    })
    .map_err(|e| e.to_string())?;

    let _ = tauri::async_runtime::spawn_blocking(move || {
        let _ = rx.recv_timeout(Duration::from_millis(300));
    })
    .await;

    Ok(())
}

#[tauri::command]
fn hide_main_window(app: AppHandle) -> Result<(), String> {
    let app_ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(main_win) = app_ui.get_webview_window("main") {
            let _ = main_win.hide();
        }
    });
    Ok(())
}

#[tauri::command]
fn set_overlay_click_through(app: AppHandle, ignore: bool) -> Result<(), String> {
    let app_ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(overlay) = app_ui.get_webview_window("capture-overlay") {
            let _ = overlay.set_ignore_cursor_events(ignore);
        }
    });
    Ok(())
}

/// 切换桌面端录制态迷你悬浮条 / 纯静默隐藏模式：
/// - `active = true, silent_hidden = true`：完全隐藏覆盖层（0 UI 干扰，纯静默后台录制，按 F2 结束）
/// - `active = true, silent_hidden = false`：将 `capture-overlay` 收缩至仅包裹选区外侧的迷你停止胶囊且保持可点击（选区与桌面其余区域 100% 无遮挡可正常操作，同时「停止」按钮 100% 可点击）
/// - `active = false`：恢复全屏覆盖层尺寸以展示录制结果小窗
#[tauri::command]
fn set_overlay_recording_pill_mode(
    app: AppHandle,
    active: bool,
    pill_rect: Option<CaptureRect>,
    silent_hidden: bool,
    record_rect: Option<CaptureRect>,
    paused: Option<bool>,
) -> Result<(), String> {
    let app_ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        let ui_state = app_ui.state::<AppNativeState>();
        let Some(overlay) = app_ui.get_webview_window("capture-overlay") else {
            return;
        };
        #[cfg(target_os = "windows")]
        if let Ok(raw) = overlay.hwnd() {
            ui_state.backend.prepare_overlay_window(raw.0 as isize);
        }
        if active {
            let _ = invalidate_overlay_session(&ui_state);
            if silent_hidden {
                if let Ok(mut guard) = ui_state.active_recording_border_rect.lock() {
                    *guard = None;
                }
                ui_state.backend.update_recording_border(None, false);
                force_hide_overlay_window(&app_ui);
            } else if let Some(r) = pill_rect {
                if let Some(rr) = record_rect {
                    if let Ok(mut guard) = ui_state.active_recording_border_rect.lock() {
                        *guard = Some(rr);
                    }
                    ui_state
                        .backend
                        .update_recording_border(Some(rr), paused.unwrap_or(false));
                }
                let _ = overlay.set_ignore_cursor_events(false);
                let target_w = r.width.max(120);
                let target_h = r.height.max(32);
                #[cfg(target_os = "windows")]
                if let Ok(raw) = overlay.hwnd() {
                    ui_state.backend.position_overlay_no_activate(
                        raw.0 as isize,
                        CaptureRect {
                            x: r.x,
                            y: r.y,
                            width: target_w,
                            height: target_h,
                        },
                    );
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = overlay.set_always_on_top(true);
                    let _ = overlay.set_position(Position::Physical(PhysicalPosition::new(r.x, r.y)));
                    let _ = overlay.set_size(Size::Physical(PhysicalSize::new(target_w, target_h)));
                    let _ = overlay.show();
                }
            }
        } else {
            let full = ui_state
                .last_overlay_full_bounds
                .lock()
                .ok()
                .and_then(|g| *g);
            if let Some(b) = full {
                if b.width > 0 && b.height > 0 {
                    let _ =
                        overlay.set_position(Position::Physical(PhysicalPosition::new(b.x, b.y)));
                    let _ =
                        overlay.set_size(Size::Physical(PhysicalSize::new(b.width, b.height)));
                }
            } else if let Ok(Some(monitor)) = overlay.primary_monitor() {
                let _ = overlay.set_position(Position::Physical(*monitor.position()));
                let _ = overlay.set_size(Size::Physical(*monitor.size()));
            }
            let _ = overlay.set_always_on_top(true);
            let _ = overlay.show();
            let _ = overlay.set_focus();
        }
    });
    Ok(())
}

/// 切换桌面端滚动长截图悬浮预览面板模式：
/// - `active = true`：将 `capture-overlay` 收缩至右侧/左侧 280px 预览面板物理矩形，同时用原生穿透外框标出 `capture_rect`；
///   这样被截图的目标应用窗口 100% 裸露在屏幕表面，既能直接接收用户物理滚轮与 `send_scroll_wheel_at`，又避免 `BitBlt` 抓到覆盖层自身静态画布！
/// - `active = false`：清除穿透外框
#[tauri::command]
fn set_overlay_scroll_capture_mode(
    app: AppHandle,
    active: bool,
    panel_rect: Option<CaptureRect>,
    capture_rect: Option<CaptureRect>,
) -> Result<(), String> {
    let app_ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        let ui_state = app_ui.state::<AppNativeState>();
        let Some(overlay) = app_ui.get_webview_window("capture-overlay") else {
            return;
        };
        #[cfg(target_os = "windows")]
        if let Ok(raw) = overlay.hwnd() {
            ui_state.backend.prepare_overlay_window(raw.0 as isize);
        }

        if active {
            let _ = invalidate_overlay_session(&ui_state);
            if let Some(cr) = capture_rect {
                if let Ok(mut guard) = ui_state.active_recording_border_rect.lock() {
                    *guard = Some(cr);
                }
                ui_state.backend.update_recording_border(Some(cr), false);
            }
            if let Some(pr) = panel_rect {
                let _ = overlay.set_ignore_cursor_events(false);
                let target_w = pr.width.max(180);
                let target_h = pr.height.max(180);
                #[cfg(target_os = "windows")]
                if let Ok(raw) = overlay.hwnd() {
                    ui_state.backend.position_overlay_no_activate(
                        raw.0 as isize,
                        CaptureRect {
                            x: pr.x,
                            y: pr.y,
                            width: target_w,
                            height: target_h,
                        },
                    );
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = overlay.set_always_on_top(true);
                    let _ = overlay.set_position(Position::Physical(PhysicalPosition::new(pr.x, pr.y)));
                    let _ = overlay.set_size(Size::Physical(PhysicalSize::new(target_w, target_h)));
                    let _ = overlay.show();
                }
            }
        } else {
            if let Ok(mut guard) = ui_state.active_recording_border_rect.lock() {
                *guard = None;
            }
            ui_state.backend.update_recording_border(None, false);
        }
    });
    Ok(())
}

#[tauri::command]
async fn pick_folder(
    app: AppHandle,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file();
        if let Some(dir) = default_path.filter(|s| !s.trim().is_empty()) {
            let path = PathBuf::from(&dir);
            if path.exists() {
                builder = builder.set_directory(path);
            }
        }
        builder.blocking_pick_folder()
    })
    .await
    .map_err(|e| e.to_string())?;

    Ok(picked.and_then(|fp| fp.into_path().ok()).map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
fn set_overlay_result_toast_mode(
    app: AppHandle,
    active: bool,
    width: Option<u32>,
    height: Option<u32>,
) -> Result<(), String> {
    let app_ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        let ui_state = app_ui.state::<AppNativeState>();
        let Some(overlay) = app_ui.get_webview_window("capture-overlay") else {
            return;
        };
        #[cfg(target_os = "windows")]
        if let Ok(raw) = overlay.hwnd() {
            ui_state.backend.prepare_overlay_window(raw.0 as isize);
        }
        if active {
            let _ = invalidate_overlay_session(&ui_state);
            if let Ok(mut guard) = ui_state.active_recording_border_rect.lock() {
                *guard = None;
            }
            ui_state.backend.update_recording_border(None, false);
            let _ = overlay.set_ignore_cursor_events(false);
            let logical_w = width.unwrap_or(324).max(240);
            let logical_h = height.unwrap_or(104).max(80);
            if let Ok(Some(monitor)) = overlay.primary_monitor() {
                let scale = monitor.scale_factor().max(1.0);
                let phys_w = (logical_w as f64 * scale).round() as u32;
                let phys_h = (logical_h as f64 * scale).round() as u32;
                let margin = (16.0 * scale).round() as i32;
                let mon_pos = monitor.position();
                let mon_size = monitor.size();
                let x = mon_pos.x + (mon_size.width as i32) - (phys_w as i32) - margin;
                let y = mon_pos.y + margin;

                #[cfg(target_os = "windows")]
                if let Ok(raw) = overlay.hwnd() {
                    ui_state.backend.position_overlay_no_activate(
                        raw.0 as isize,
                        CaptureRect {
                            x,
                            y,
                            width: phys_w,
                            height: phys_h,
                        },
                    );
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = overlay.set_always_on_top(true);
                    let _ = overlay.set_position(Position::Physical(PhysicalPosition::new(x, y)));
                    let _ = overlay.set_size(Size::Physical(PhysicalSize::new(phys_w, phys_h)));
                    let _ = overlay.show();
                }
            } else {
                let _ = overlay.set_always_on_top(true);
                let _ = overlay.show();
            }
        } else {
            let _ = invalidate_overlay_session(&ui_state);
            force_hide_overlay_window(&app_ui);
        }
    });
    Ok(())
}

#[tauri::command]
fn open_in_folder(file_path: String) -> Result<(), String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let norm = trimmed.replace('/', "\\");
        let p = std::path::Path::new(&norm);
        if p.is_dir() {
            Command::new("explorer")
                .raw_arg(format!("\"{norm}\""))
                .spawn()
                .map_err(|e| e.to_string())?;
        } else if p.exists() {
            Command::new("explorer")
                .raw_arg(format!("/select,\"{norm}\""))
                .spawn()
                .map_err(|e| e.to_string())?;
        } else if let Some(parent) = p.parent() {
            let parent_str = parent.to_string_lossy().replace('/', "\\");
            let _ = fs::create_dir_all(parent);
            Command::new("explorer")
                .raw_arg(format!("\"{parent_str}\""))
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", trimmed])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let p = std::path::Path::new(trimmed);
        let target = if p.is_dir() {
            p
        } else {
            p.parent().unwrap_or(p)
        };
        let _ = Command::new("xdg-open").arg(target).spawn();
    }
    Ok(())
}

#[tauri::command]
async fn download_and_install_update(
    app: AppHandle,
    url: String,
    asset_name: String,
    version: String,
    expected_sha256: Option<String>,
    total_bytes: u64,
) -> Result<updater::UpdateInstallResult, String> {
    let app_for_task = app.clone();
    let ver_fallback = version.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        updater::download_and_install_update_blocking(
            &app_for_task,
            &url,
            &asset_name,
            &version,
            expected_sha256.as_deref(),
            total_bytes,
        )
    })
    .await
    .map_err(|e| format!("更新任务异常中止：{e}"))?;

    match res {
        Ok(pending) => {
            let target_version = pending.target_version.clone();
            if let Ok(mut guard) = app.state::<AppNativeState>().pending_update_restart.lock() {
                *guard = Some(pending);
            }
            Ok(updater::UpdateInstallResult {
                ok: true,
                version: target_version,
                error: None,
            })
        }
        Err(err) => Ok(updater::UpdateInstallResult {
            ok: false,
            version: ver_fallback.trim().trim_start_matches(['v', 'V']).to_string(),
            error: Some(err),
        }),
    }
}

#[tauri::command]
fn get_pending_update_restart(
    state: State<'_, AppNativeState>,
) -> Result<Option<updater::PendingUpdateRestart>, String> {
    let guard = state
        .pending_update_restart
        .lock()
        .map_err(|e| e.to_string())?;
    Ok(guard.clone())
}

#[tauri::command]
fn restart_to_apply_update(app: AppHandle) -> Result<(), String> {
    let pending = {
        let state = app.state::<AppNativeState>();
        let guard = state
            .pending_update_restart
            .lock()
            .map_err(|e| e.to_string())?;
        guard.clone()
    }
    .ok_or_else(|| "当前没有已安装完成待重启的新版本".to_string())?;

    updater::spawn_relaunch_after_exit(&pending)?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn is_running_as_admin(state: State<'_, AppNativeState>) -> bool {
    state.backend.is_elevated()
}

fn trigger_relaunch_as_admin(app: &AppHandle) -> Result<bool, String> {
    let state = app.state::<AppNativeState>();
    if state.backend.is_elevated() {
        return Ok(false);
    }
    state
        .backend
        .relaunch_as_admin()
        .map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(true)
}

#[tauri::command]
fn relaunch_as_admin(app: AppHandle) -> Result<bool, String> {
    trigger_relaunch_as_admin(&app)
}

#[tauri::command]
fn send_scroll_wheel_at(
    state: State<'_, AppNativeState>,
    x: i32,
    y: i32,
    delta: i32,
) -> Result<(), String> {
    state
        .backend
        .send_scroll_wheel_at(x, y, delta)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn run_local_ocr(
    app: AppHandle,
    png_bytes: Vec<u8>,
    preferred_lang: Option<String>,
) -> Result<LocalOcrResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppNativeState>();
        state
            .backend
            .recognize_local_ocr(&png_bytes, preferred_lang.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_offline_translation_pack_status(
    app: AppHandle,
    state: State<'_, AppNativeState>,
) -> Result<offline_models::OfflineModelPackStatus, String> {
    Ok(offline_models::get_status(&app, &state.model_manager))
}

#[tauri::command]
fn start_download_offline_translation_pack(
    app: AppHandle,
    custom_mirror_url: Option<String>,
    state: State<'_, AppNativeState>,
) -> Result<offline_models::OfflineModelPackStatus, String> {
    offline_models::start_download_in_background(
        app,
        Arc::clone(&state.model_manager),
        custom_mirror_url,
    )
}

#[tauri::command]
fn cancel_offline_translation_pack_download(
    state: State<'_, AppNativeState>,
) -> Result<(), String> {
    offline_models::cancel_download(&state.model_manager);
    Ok(())
}

#[tauri::command]
fn delete_offline_translation_pack(
    app: AppHandle,
    state: State<'_, AppNativeState>,
) -> Result<offline_models::OfflineModelPackStatus, String> {
    offline_models::delete_pack(&app, &state.model_manager)
}

#[tauri::command]
async fn translate_with_local_pack(
    app: AppHandle,
    source_lang: String,
    target_lang: String,
    texts: Vec<String>,
) -> Result<offline_models::LocalPackTranslateResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        offline_models::translate_with_installed_pack(&app, &source_lang, &target_lang, texts)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn translate_texts_free_online(
    source_lang: String,
    target_lang: String,
    texts: Vec<String>,
) -> Result<offline_models::FreeOnlineTranslateResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        offline_models::translate_texts_via_free_endpoints(&source_lang, &target_lang, texts)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn setup_system_tray(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<AppNativeState>();
    let initial_autostart = state.backend.get_launch_at_login().unwrap_or(false);
    let is_elevated = state.backend.is_elevated();

    let capture_now = MenuItem::with_id(app, "capture_now", "立即截图 (F1)", true, None::<&str>)?;
    let record_now =
        MenuItem::with_id(app, "record_now", "选框录制 MP4/GIF", true, None::<&str>)?;
    let pause_resume_record =
        MenuItem::with_id(app, "pause_resume_record", "暂停录制 (F8)", false, None::<&str>)?;
    let stop_record = MenuItem::with_id(app, "stop_record", "停止录制", false, None::<&str>)?;
    let quick_pin = MenuItem::with_id(app, "quick_pin", "贴图剪贴板", true, None::<&str>)?;
    let toggle_pins =
        MenuItem::with_id(app, "toggle_pins", "显示 / 隐藏所有贴图", true, None::<&str>)?;
    let separator_rec = PredefinedMenuItem::separator(app)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let launch_at_login = CheckMenuItem::with_id(
        app,
        "launch_at_login",
        "开机自启动",
        true,
        initial_autostart,
        None::<&str>,
    )?;
    let relaunch_admin = MenuItem::with_id(
        app,
        "relaunch_as_admin",
        if is_elevated {
            "已以管理员模式运行（穿透游戏热键）"
        } else {
            "以管理员身份重启（穿透游戏热键）"
        },
        !is_elevated,
        None::<&str>,
    )?;
    let show_main = MenuItem::with_id(app, "show_main", "偏好设置...", true, None::<&str>)?;
    let quit_app = MenuItem::with_id(app, "quit_app", "退出 SnapLite", true, None::<&str>)?;

    if let Ok(mut guard) = state.autostart_menu_item.lock() {
        *guard = Some(launch_at_login.clone());
    };
    if let Ok(mut guard) = state.tray_capture_item.lock() {
        *guard = Some(capture_now.clone());
    };
    if let Ok(mut guard) = state.tray_record_item.lock() {
        *guard = Some(record_now.clone());
    };
    if let Ok(mut guard) = state.tray_pause_item.lock() {
        *guard = Some(pause_resume_record.clone());
    };
    if let Ok(mut guard) = state.tray_stop_item.lock() {
        *guard = Some(stop_record.clone());
    };

    let menu = Menu::with_items(
        app,
        &[
            &capture_now,
            &record_now,
            &pause_resume_record,
            &stop_record,
            &separator_rec,
            &quick_pin,
            &toggle_pins,
            &separator,
            &launch_at_login,
            &relaunch_admin,
            &show_main,
            &quit_app,
        ],
    )?;

    let tray_icon = build_tray_icon_for_state(TrayRecordingState::Idle)
        .unwrap_or(Image::from_bytes(include_bytes!("../icons/32x32.png"))?);

    TrayIconBuilder::with_id("main-tray")
        .icon(tray_icon)
        .tooltip("SnapLite — 按 F1 截图 · 右键打开菜单")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id.as_ref() {
            "capture_now" => trigger_warm_capture_overlay(app_handle, "capture"),
            "record_now" => trigger_warm_capture_overlay(app_handle, "record"),
            "pause_resume_record" => {
                if app_handle
                    .state::<AppNativeState>()
                    .recording_active
                    .load(Ordering::Acquire)
                {
                    emit_toggle_pause_recording(app_handle);
                }
            }
            "stop_record" => {
                if app_handle
                    .state::<AppNativeState>()
                    .recording_active
                    .load(Ordering::Acquire)
                {
                    emit_stop_active_recording(app_handle);
                }
            }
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
            "relaunch_as_admin" => {
                let _ = trigger_relaunch_as_admin(app_handle);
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

fn initialize_default_autostart(app: &AppHandle, state: &AppNativeState) {
    let flag_path = app
        .path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("autostart_init.flag"));

    let mut actual_enabled = state.backend.get_launch_at_login().unwrap_or(false);
    if let Some(ref path) = flag_path {
        if !path.exists() {
            // 首次安装/运行：默认开启系统自启动并写入标记（后续尊重用户手动关闭）
            if let Ok(ok) = state.backend.set_launch_at_login(true) {
                actual_enabled = ok;
            }
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(path, "1");
        } else if actual_enabled {
            // 已开启自启动时刷新一次当前 exe 路径（防止覆盖安装或移动目录后路径失效）
            if let Ok(ok) = state.backend.set_launch_at_login(true) {
                actual_enabled = ok;
            }
        }
    }

    if let Ok(guard) = state.autostart_menu_item.lock() {
        if let Some(ref item) = *guard {
            let _ = item.set_checked(actual_enabled);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 提权重启交接：等待旧的普通权限实例先退出释放 single-instance 互斥锁，避免 UAC 提权启动冲突
    #[cfg(target_os = "windows")]
    for arg in std::env::args().skip(1) {
        if let Some(pid_str) = arg.strip_prefix("--wait-pid=") {
            if let Ok(pid) = pid_str.trim().parse::<u32>() {
                platform::windows::wait_for_parent_pid_exit(pid, 4000);
            }
            break;
        }
    }

    let native_state = AppNativeState {
        backend: create_platform_backend(),
        close_to_tray: AtomicBool::new(true),
        pins_visible: AtomicBool::new(true),
        shortcut_recording_paused: AtomicBool::new(false),
        recording_active: AtomicBool::new(false),
        recording_paused: AtomicBool::new(false),
        overlay_capturing: AtomicBool::new(false),
        overlay_session_active: AtomicBool::new(false),
        ignore_shortcuts_until_ms: AtomicU64::new(0),
        overlay_present_seq: AtomicU64::new(0),
        perf_f1_pressed_ms: AtomicU64::new(0),
        last_shortcut_dispatch: Mutex::new((None, 0)),
        active_shortcuts: Mutex::new(RegisteredShortcuts::default()),
        applied_shortcut_cfg: Mutex::new(None),
        shortcut_status: Mutex::new(ShortcutRegistrationStatus {
            ok: true,
            errors: HashMap::new(),
        }),
        prepared_overlay_meta: Mutex::new(None),
        prepared_frame_rgba: Mutex::new(None),
        last_overlay_full_bounds: Mutex::new(None),
        active_recording_border_rect: Mutex::new(None),
        autostart_menu_item: Mutex::new(None),
        tray_capture_item: Mutex::new(None),
        tray_record_item: Mutex::new(None),
        tray_pause_item: Mutex::new(None),
        tray_stop_item: Mutex::new(None),
        pending_update_restart: Mutex::new(None),
        model_manager: Arc::new(offline_models::OfflineModelManagerState::default()),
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
                dispatch_global_shortcut_action(app, NativeShortcutAction::StartCapture);
            } else if reg.start_region_record.as_ref().map(|s| s.id()) == Some(pressed_id) {
                dispatch_global_shortcut_action(app, NativeShortcutAction::StartRegionRecord);
            } else if reg.quick_pin_clipboard.as_ref().map(|s| s.id()) == Some(pressed_id) {
                dispatch_global_shortcut_action(app, NativeShortcutAction::QuickPinClipboard);
            } else if reg.toggle_pins_visibility.as_ref().map(|s| s.id()) == Some(pressed_id) {
                dispatch_global_shortcut_action(app, NativeShortcutAction::TogglePinsVisibility);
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
            updater::cleanup_old_binary_on_startup();
            setup_system_tray(app.handle())?;

            let state = app.state::<AppNativeState>();
            initialize_default_autostart(app.handle(), &state);

            // 预调整隐藏的 capture-overlay 为主显示器物理尺寸，并预先关闭 DWM 过渡动画以消除首次弹出抖动
            if let Some(overlay) = app.get_webview_window("capture-overlay") {
                let _ = overlay.set_ignore_cursor_events(true);
                let _ = overlay.set_always_on_top(false);
                #[cfg(target_os = "windows")]
                if let Ok(raw) = overlay.hwnd() {
                    state.backend.prepare_overlay_window(raw.0 as isize);
                    state.backend.hide_overlay_window(raw.0 as isize);
                }
                if let Ok(Some(monitor)) = overlay.primary_monitor() {
                    let pos = monitor.position();
                    let size = monitor.size();
                    let _ = overlay.set_position(Position::Physical(*pos));
                    let _ = overlay.set_size(Size::Physical(*size));
                    if let Ok(mut bounds_guard) = state.last_overlay_full_bounds.lock() {
                        *bounds_guard = Some(CaptureRect {
                            x: pos.x,
                            y: pos.y,
                            width: size.width,
                            height: size.height,
                        });
                    };
                }
            }

            // 安装原生系统级低级键盘钩子兜底（Windows WH_KEYBOARD_LL），并在主 UI 线程完成首次全局热键注册
            let hook_app = app.handle().clone();
            let _ = state
                .backend
                .install_global_shortcut_hook(Box::new(move |action| {
                    dispatch_global_shortcut_action(&hook_app, action);
                }));

            let startup_cfg = load_persisted_native_shortcuts(app.handle());
            let _ = apply_global_shortcuts_on_main_thread(app.handle(), &startup_cfg);

            // 启动静默进入系统托盘后弹出右下角无焦点抢占提示，让用户明确感知 SnapLite 已就绪
            let pause_hint = if startup_cfg.pause_recording.trim().is_empty() {
                "F8".to_string()
            } else {
                startup_cfg.pause_recording.clone()
            };
            let startup_subtitle = format!(
                "按 {} 截图 · 录制中 {} 暂停 · 右键托盘菜单",
                startup_cfg.start_capture, pause_hint
            );
            state
                .backend
                .show_tray_startup_notice("SnapLite 已在系统托盘就绪", &startup_subtitle);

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
                    // 暖覆盖层永远只隐藏不销毁，同时失效当前会话并开启鼠标穿透确保绝不遮挡桌面
                    api.prevent_close();
                    let state = window.state::<AppNativeState>();
                    let _ = invalidate_overlay_session(&state);
                    force_hide_overlay_window(window.app_handle());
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
            notify_recording_status,
            copy_image_to_clipboard,
            get_launch_at_login,
            set_launch_at_login,
            save_media_file,
            pick_folder,
            register_global_shortcuts,
            set_shortcut_recording,
            get_shortcut_registration_status,
            notify_history_updated,
            set_close_to_tray,
            trigger_capture_overlay,
            consume_prepared_overlay,
            consume_prepared_frame_bytes,
            present_prepared_overlay,
            hide_capture_overlay,
            hide_main_window,
            set_overlay_click_through,
            set_overlay_recording_pill_mode,
            set_overlay_scroll_capture_mode,
            set_overlay_result_toast_mode,
            open_in_folder,
            download_and_install_update,
            get_pending_update_restart,
            restart_to_apply_update,
            is_running_as_admin,
            relaunch_as_admin,
            send_scroll_wheel_at,
            run_local_ocr,
            get_offline_translation_pack_status,
            start_download_offline_translation_pack,
            cancel_offline_translation_pack_download,
            delete_offline_translation_pack,
            translate_with_local_pack,
            translate_texts_free_online
        ])
        .run(tauri::generate_context!())
        .expect("error while running SnapLite desktop application");
}
