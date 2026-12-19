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

/// 跨平台屏幕捕获、原生轻量位图贴图与无 FFmpeg 选框录制契约：
/// - Windows 首发：GDI/DWM 捕获 + Win32 Layered 位图贴图窗 + MediaFoundation H.264 硬编 + `gif` 流式写盘
/// - macOS 预留：ScreenCaptureKit + NSWindow/NSImageView + AVAssetWriter (VideoToolbox)
pub trait PlatformCaptureBackend: Send + Sync {
    fn check_permissions(&self) -> PlatformResult<PermissionState>;

    fn request_permission(&self, kind: &str) -> PlatformResult<bool>;

    fn capture_screen(&self, rect: Option<CaptureRect>) -> PlatformResult<CaptureFrame>;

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
