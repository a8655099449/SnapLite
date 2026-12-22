use super::{
    CaptureFrame, CaptureRect, PermissionState, PermissionStatusValue, PinCreated,
    PinImagePayload, PinPatch, PlatformCaptureBackend, PlatformError, PlatformResult,
    RawCaptureFrame, RecordingStarted, RecordingSummary, StartRecordingOptions, WindowRectInfo,
};

/// macOS 预留平台后端桩：
/// 接口契约与 Windows 完全对齐，后续无需重构前端或 Tauri Command 即可直接接入：
/// - 权限探测与引导：`CGPreflightScreenCaptureAccess` / `CGRequestScreenCaptureAccess` / `AXIsProcessTrusted`
/// - 屏幕捕获与窗口列表：`ScreenCaptureKit` (`SCShareableContent` + `SCScreenshotManager`)
/// - 原生轻量贴图：无边框置顶 `NSWindow` (`NSWindowStyleMaskBorderless`, `NSFloatingWindowLevel`) + `NSImageView`
/// - 选框录制：`SCStream` + `AVAssetWriter` (VideoToolbox H.264 硬件加速) 与 `gif` crate 流式编码
pub struct MacOsCaptureBackend;

impl MacOsCaptureBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for MacOsCaptureBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl PlatformCaptureBackend for MacOsCaptureBackend {
    fn check_permissions(&self) -> PlatformResult<PermissionState> {
        Ok(PermissionState {
            screen_recording: PermissionStatusValue::Unknown,
            accessibility: PermissionStatusValue::Unknown,
        })
    }

    fn request_permission(&self, _kind: &str) -> PlatformResult<bool> {
        Err(PlatformError::PlatformNotSupported(
            "macOS permission request stub: wire CGRequestScreenCaptureAccess / AXIsProcessTrustedWithOptions",
        ))
    }

    fn capture_screen(&self, _rect: Option<CaptureRect>) -> PlatformResult<CaptureFrame> {
        Err(PlatformError::PlatformNotSupported(
            "macOS capture stub: wire ScreenCaptureKit SCScreenshotManager",
        ))
    }

    fn capture_screen_raw(&self, _rect: Option<CaptureRect>) -> PlatformResult<RawCaptureFrame> {
        Err(PlatformError::PlatformNotSupported(
            "macOS raw capture stub: wire ScreenCaptureKit SCScreenshotManager",
        ))
    }

    fn list_capturable_windows(&self) -> PlatformResult<Vec<WindowRectInfo>> {
        Err(PlatformError::PlatformNotSupported(
            "macOS window list stub: wire CGWindowListCopyWindowInfo / SCShareableContent",
        ))
    }

    fn pin_image(&self, _payload: PinImagePayload) -> PlatformResult<PinCreated> {
        Err(PlatformError::PlatformNotSupported(
            "macOS native pin stub: wire borderless floating NSWindow + NSImageView",
        ))
    }

    fn update_pin(&self, _pin_id: &str, _patch: PinPatch) -> PlatformResult<()> {
        Err(PlatformError::PlatformNotSupported(
            "macOS native pin update stub: wire NSWindow alphaValue / ignoresMouseEvents",
        ))
    }

    fn close_pin(&self, _pin_id: &str) -> PlatformResult<()> {
        Err(PlatformError::PlatformNotSupported(
            "macOS native pin close stub",
        ))
    }

    fn set_all_pins_visible(&self, _visible: bool) -> PlatformResult<()> {
        Ok(())
    }

    fn start_recording(&self, _options: StartRecordingOptions) -> PlatformResult<RecordingStarted> {
        Err(PlatformError::PlatformNotSupported(
            "macOS recording stub: wire ScreenCaptureKit SCStream + AVAssetWriter / gif crate",
        ))
    }

    fn pause_recording(&self, _session_id: &str) -> PlatformResult<()> {
        Err(PlatformError::PlatformNotSupported(
            "macOS pause recording stub",
        ))
    }

    fn resume_recording(&self, _session_id: &str) -> PlatformResult<()> {
        Err(PlatformError::PlatformNotSupported(
            "macOS resume recording stub",
        ))
    }

    fn stop_recording(&self, _session_id: &str) -> PlatformResult<RecordingSummary> {
        Err(PlatformError::PlatformNotSupported(
            "macOS stop recording stub",
        ))
    }

    fn copy_image_to_clipboard(&self, _png_bytes: &[u8]) -> PlatformResult<bool> {
        Err(PlatformError::PlatformNotSupported(
            "macOS clipboard stub: wire NSPasteboard writeObjects",
        ))
    }

    fn pin_clipboard_image(&self) -> PlatformResult<Option<PinCreated>> {
        Ok(None)
    }

    fn get_launch_at_login(&self) -> PlatformResult<bool> {
        Ok(false)
    }

    fn set_launch_at_login(&self, _enabled: bool) -> PlatformResult<bool> {
        Err(PlatformError::PlatformNotSupported(
            "macOS launch at login stub: wire SMAppService mainApp",
        ))
    }
}
