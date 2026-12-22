use serde::{Deserialize, Serialize};

pub mod macos;
#[cfg(target_os = "windows")]
pub mod win32_ffi;
#[cfg(target_os = "windows")]
pub mod windows;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureFrame {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    #[serde(default)]
    pub origin_x: i32,
    #[serde(default)]
    pub origin_y: i32,
    pub captured_at: u64,
}

/// 零编码原始 32-bit RGBA 屏幕像素帧（专供 F1 暖覆盖层通过 Tauri 原生二进制 IPC 直传前端，彻底消除整屏 PNG 编码与 Base64）
#[derive(Debug, Clone)]
pub struct RawCaptureFrame {
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub origin_x: i32,
    pub origin_y: i32,
    pub captured_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRectInfo {
    pub id: String,
    pub title: String,
    pub app_name: String,
    pub rect: CaptureRect,
    pub z_order: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PermissionStatusValue {
    Granted,
    Denied,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionState {
    pub screen_recording: PermissionStatusValue,
    pub accessibility: PermissionStatusValue,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinImagePayload {
    pub data_url: Option<String>,
    pub file_path: Option<String>,
    pub rect: CaptureRect,
    pub opacity: Option<f32>,
    pub scale: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinPatch {
    pub opacity: Option<f32>,
    pub scale: Option<f32>,
    pub click_through: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinCreated {
    pub pin_id: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RecordingMode {
    Mp4,
    Gif,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRecordingOptions {
    pub mode: RecordingMode,
    pub rect: CaptureRect,
    pub fps: u32,
    pub show_cursor: bool,
    pub record_audio: bool,
    pub output_dir: Option<String>,
    pub gif_scale: Option<f32>,
    #[serde(default)]
    pub mp4_bitrate_preset: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingStarted {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingSummary {
    pub file_path: String,
    pub duration_ms: u64,
    pub size_bytes: u64,
    pub format: RecordingMode,
    pub preview_url: Option<String>,
    pub thumbnail_url: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrWordBox {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLineBox {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    #[serde(default)]
    pub words: Vec<OcrWordBox>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOcrResult {
    pub language: String,
    pub image_width: u32,
    pub image_height: u32,
    #[serde(default)]
    pub lines: Vec<OcrLineBox>,
    #[serde(default)]
    pub latin_language: Option<String>,
    #[serde(default)]
    pub latin_lines: Vec<OcrLineBox>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum PlatformError {
    PlatformNotSupported(&'static str),
    PermissionDenied(&'static str),
    InvalidArgument(String),
    SessionNotFound(String),
    InternalError(String),
}

impl std::fmt::Display for PlatformError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::PlatformNotSupported(msg) => write!(f, "PlatformNotSupported: {msg}"),
            Self::PermissionDenied(msg) => write!(f, "PermissionDenied: {msg}"),
            Self::InvalidArgument(msg) => write!(f, "InvalidArgument: {msg}"),
            Self::SessionNotFound(id) => write!(f, "SessionNotFound: {id}"),
            Self::InternalError(msg) => write!(f, "InternalError: {msg}"),
        }
    }
}

pub type PlatformResult<T> = Result<T, PlatformError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeShortcutAction {
    StartCapture,
    PauseRecording,
    StartRegionRecord,
    QuickPinClipboard,
    TogglePinsVisibility,
}

#[derive(Debug, Clone, Default)]
pub struct NativeShortcutBindings {
    pub start_capture: String,
    pub pause_recording: String,
    pub start_region_record: String,
    pub quick_pin_clipboard: String,
    pub toggle_pins_visibility: String,
}

/// 跨平台屏幕捕获、原生轻量位图贴图与无 FFmpeg 选框录制契约：
/// - Windows 首发：GDI/DWM 捕获 + Win32 Layered 位图贴图窗 + MediaFoundation H.264 硬编 + `gif` 流式写盘
/// - macOS 预留：ScreenCaptureKit + NSWindow/NSImageView + AVAssetWriter (VideoToolbox)
pub trait PlatformCaptureBackend: Send + Sync {
    fn check_permissions(&self) -> PlatformResult<PermissionState>;

    fn request_permission(&self, kind: &str) -> PlatformResult<bool>;

    fn capture_screen(&self, rect: Option<CaptureRect>) -> PlatformResult<CaptureFrame>;

    /// 零编码抓取原始 RGBA 像素帧（复用 GDI DIB 缓冲，跳过 PNG/Base64 编码）
    fn capture_screen_raw(&self, _rect: Option<CaptureRect>) -> PlatformResult<RawCaptureFrame> {
        Err(PlatformError::PlatformNotSupported("capture_screen_raw"))
    }

    fn list_capturable_windows(&self) -> PlatformResult<Vec<WindowRectInfo>>;

    /// 创建原生无边框置顶位图贴图窗（严禁多 WebView2 实例，每张贴图内存仅 2~5 MB）
    fn pin_image(&self, payload: PinImagePayload) -> PlatformResult<PinCreated>;

    fn update_pin(&self, pin_id: &str, patch: PinPatch) -> PlatformResult<()>;

    fn close_pin(&self, pin_id: &str) -> PlatformResult<()>;

    fn set_all_pins_visible(&self, visible: bool) -> PlatformResult<()>;

    fn start_recording(&self, options: StartRecordingOptions) -> PlatformResult<RecordingStarted>;

    fn pause_recording(&self, session_id: &str) -> PlatformResult<()>;

    fn resume_recording(&self, session_id: &str) -> PlatformResult<()>;

    fn stop_recording(&self, session_id: &str) -> PlatformResult<RecordingSummary>;

    fn copy_image_to_clipboard(&self, png_bytes: &[u8]) -> PlatformResult<bool>;

    fn pin_clipboard_image(&self) -> PlatformResult<Option<PinCreated>>;

    fn get_launch_at_login(&self) -> PlatformResult<bool>;

    fn set_launch_at_login(&self, enabled: bool) -> PlatformResult<bool>;

    /// 安装系统级低级键盘钩子兜底（Windows `WH_KEYBOARD_LL`），解决应用在后台时 `F1` 等无修饰键热键冲突或失效
    fn install_global_shortcut_hook(
        &self,
        _callback: Box<dyn Fn(NativeShortcutAction) + Send + Sync + 'static>,
    ) -> PlatformResult<bool> {
        Ok(false)
    }

    /// 无锁同步更新低级键盘钩子的快捷键绑定表；返回每个字段是否已由原生钩子接管
    fn update_global_shortcut_hook(
        &self,
        _bindings: &NativeShortcutBindings,
    ) -> PlatformResult<[bool; 5]> {
        Ok([false, false, false, false, false])
    }

    /// 在用户在偏好设置中录入新快捷键期间临时挂起低级键盘钩子拦截
    fn set_shortcut_recording_paused(&self, _paused: bool) {}

    /// 标记当前是否正在录制中（仅在录制中时才由底层钩子拦截 F8 等暂停键，避免平时影响其他软件）
    fn set_recording_hook_active(&self, _active: bool) {}

    /// 预配置覆盖层窗口属性（如禁用 Windows DWM 缩放/弹出过渡动画），消除打开或退出选区时的画面抖动
    fn prepare_overlay_window(&self, _raw_hwnd: isize) {}

    /// 突破后台进程的窗口前台锁（Windows Foreground Lock），确保后台按 F1 时选区覆盖层立即置顶并获取键盘焦点
    fn activate_overlay_window(&self, _raw_hwnd: isize, _rect: CaptureRect) {}

    /// 以置顶且不抢占焦点的模式定位并显示覆盖层/迷你胶囊/结果通知小窗
    fn position_overlay_no_activate(&self, _raw_hwnd: isize, _rect: CaptureRect) {}

    /// 立即取消置顶并隐藏覆盖层窗口（防止关闭后残留透明置顶层锁死桌面点击）
    fn hide_overlay_window(&self, _raw_hwnd: isize) {}

    /// 更新或隐藏非静默录制时的选区外侧淡淡穿透边框（边框严格位于录制区域之外，绝不被录进视频）
    fn update_recording_border(&self, _rect: Option<CaptureRect>, _paused: bool) {}

    /// 静默启动驻留系统托盘后弹出轻量无焦点抢占的就绪提示卡片（不受系统勿扰模式吞通知影响）
    fn show_tray_startup_notice(&self, _title: &str, _subtitle: &str) {}

    /// 弹出轻量原生录制状态通知卡片（如静默开录提醒、录制完成点击打开所在目录）
    fn show_native_notice(
        &self,
        _title: &str,
        _subtitle: &str,
        _duration_ms: u32,
        _open_path: Option<String>,
        _accent_kind: &str,
    ) {
    }

    /// 当前进程是否已具备管理员权限（Windows 高完整性级别，可穿透管理员权限游戏的热键与置顶拦截）
    fn is_elevated(&self) -> bool {
        false
    }

    /// 请求以管理员权限重新启动当前应用（Windows UAC runas）；若用户取消授权则返回错误且保留当前进程
    fn relaunch_as_admin(&self) -> PlatformResult<()> {
        Err(PlatformError::PlatformNotSupported("elevation"))
    }

    /// 在指定屏幕物理像素坐标派发滚轮事件（用于滚动长截图自动翻页）
    fn send_scroll_wheel_at(&self, _x: i32, _y: i32, _delta: i32) -> PlatformResult<()> {
        Err(PlatformError::PlatformNotSupported("scroll_wheel"))
    }

    /// 调用系统内置离线 OCR 引擎（Windows.Media.Ocr，零联网、免密钥、0 额外安装包体积）
    fn recognize_local_ocr(
        &self,
        _png_bytes: &[u8],
        _preferred_lang: Option<&str>,
    ) -> PlatformResult<LocalOcrResult> {
        Err(PlatformError::PlatformNotSupported("local_ocr"))
    }
}

pub fn create_platform_backend() -> Box<dyn PlatformCaptureBackend> {
    #[cfg(target_os = "windows")]
    {
        Box::new(windows::WindowsCaptureBackend::new())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Box::new(macos::MacOsCaptureBackend::new())
    }
}
