use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};

use super::{
    CaptureFrame, CaptureRect, PermissionState, PermissionStatusValue, PinCreated,
    PinImagePayload, PinPatch, PlatformCaptureBackend, PlatformError, PlatformResult,
    RecordingMode, RecordingStarted, RecordingSummary, StartRecordingOptions, WindowRectInfo,
};

#[derive(Debug, Clone)]
struct NativeLayeredPinHandle {
    rect: CaptureRect,
    opacity: f32,
    scale: f32,
    click_through: bool,
}

#[derive(Debug, Clone)]
struct ActiveRecordingHandle {
    options: StartRecordingOptions,
    paused: bool,
    output_path: String,
}

/// Windows 首发平台后端骨架：
/// 1. 屏幕捕获：DXGI Desktop Duplication / Windows.Graphics.Capture 零拷贝纹理抓取
/// 2. 窗口探测：EnumWindows + DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS) 过滤阴影精确吸附
/// 3. 原生贴图：Win32 `WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW` 轻量位图窗口（UpdateLayeredWindow），
///    点击穿透通过动态切换 `WS_EX_TRANSPARENT` 样式实现，绝不启动额外 WebView2 进程。
/// 4. 选框录制：
///    - MP4：Windows.Graphics.Capture + MediaFoundation `IMFSinkWriter` H.264 硬件编码
///    - GIF：`gif::Encoder` 绑定 `BufWriter<File>` 流式量化边录边写盘
pub struct WindowsCaptureBackend {
    id_seq: AtomicU64,
    pins: Mutex<HashMap<String, NativeLayeredPinHandle>>,
    recordings: Mutex<HashMap<String, ActiveRecordingHandle>>,
}

impl WindowsCaptureBackend {
    pub fn new() -> Self {
        Self {
            id_seq: AtomicU64::new(1),
            pins: Mutex::new(HashMap::new()),
            recordings: Mutex::new(HashMap::new()),
        }
    }

    fn next_id(&self, prefix: &str) -> String {
        let seq = self.id_seq.fetch_add(1, Ordering::Relaxed);
        format!("{prefix}_{seq}")
    }
}

impl Default for WindowsCaptureBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl PlatformCaptureBackend for WindowsCaptureBackend {
    fn check_permissions(&self) -> PlatformResult<PermissionState> {
        // Windows Win32 桌面捕获与全局钩子默认具备常规进程权限
        Ok(PermissionState {
            screen_recording: PermissionStatusValue::Granted,
            accessibility: PermissionStatusValue::Granted,
        })
    }

    fn request_permission(&self, _kind: &str) -> PlatformResult<bool> {
        Ok(true)
    }

    fn capture_screen(&self, rect: Option<CaptureRect>) -> PlatformResult<CaptureFrame> {
        let target = rect.unwrap_or(CaptureRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        });
        if target.width == 0 || target.height == 0 {
            return Err(PlatformError::InvalidArgument(
                "Capture rectangle width and height must be > 0".into(),
            ));
        }

        // TODO(win32-capture): 实机编译阶段接入 DXGI OutputDuplication / BitBlt 填充 BGRA -> PNG 缓冲
        Ok(CaptureFrame {
            data_url: String::new(),
            width: target.width,
            height: target.height,
            scale_factor: 1.0,
            captured_at: 0,
        })
    }

    fn list_capturable_windows(&self) -> PlatformResult<Vec<WindowRectInfo>> {
        // TODO(win32-enum-windows): 实机接入 EnumWindows + IsWindowVisible + DWMWA_EXTENDED_FRAME_BOUNDS
        Ok(Vec::new())
    }

    fn pin_image(&self, payload: PinImagePayload) -> PlatformResult<PinCreated> {
        let pin_id = self.next_id("win_pin");
        let handle = NativeLayeredPinHandle {
            rect: payload.rect,
            opacity: payload.opacity.unwrap_or(1.0).clamp(0.1, 1.0),
            scale: payload.scale.unwrap_or(1.0).clamp(0.25, 4.0),
            click_through: false,
        };

        // TODO(win32-layered-pin): CreateWindowExW(WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW)
        // 并通过 UpdateLayeredWindow 绘制 DIBSection 位图（单贴图仅占 2~5 MB 内存）
        if let Ok(mut map) = self.pins.lock() {
            map.insert(pin_id.clone(), handle);
        }
        Ok(PinCreated { pin_id })
    }

    fn update_pin(&self, pin_id: &str, patch: PinPatch) -> PlatformResult<()> {
        let mut map = self
            .pins
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        let entry = map
            .get_mut(pin_id)
            .ok_or_else(|| PlatformError::SessionNotFound(pin_id.to_string()))?;

        if let Some(op) = patch.opacity {
            entry.opacity = op.clamp(0.1, 1.0);
        }
        if let Some(sc) = patch.scale {
            entry.scale = sc.clamp(0.25, 4.0);
        }
        if let Some(ct) = patch.click_through {
            entry.click_through = ct;
            // TODO(win32-click-through): SetWindowLongPtrW 切换 WS_EX_TRANSPARENT 位
        }
        let _ = entry.rect;
        Ok(())
    }

    fn close_pin(&self, pin_id: &str) -> PlatformResult<()> {
        let mut map = self
            .pins
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        // TODO(win32-layered-pin): PostMessageW(hwnd, WM_CLOSE, 0, 0) 并释放 HBITMAP
        map.remove(pin_id);
        Ok(())
    }

    fn start_recording(&self, options: StartRecordingOptions) -> PlatformResult<RecordingStarted> {
        let session_id = self.next_id("win_rec");
        let ext = match options.mode {
            RecordingMode::Mp4 => "mp4",
            RecordingMode::Gif => "gif",
        };
        let dir = options
            .output_dir
            .clone()
            .unwrap_or_else(|| "C:\\Users\\Public\\Pictures\\SnapLite".to_string());
        let output_path = format!("{dir}\\SnapLite_{session_id}.{ext}");

        // TODO(win32-recorder):
        // - RecordingMode::Mp4 -> 启动 Windows.Graphics.Capture FramePool + MediaFoundation IMFSinkWriter (H.264)
        // - RecordingMode::Gif -> 创建 File + gif::Encoder::new(...) 工作线程流式编码写盘
        let handle = ActiveRecordingHandle {
            options,
            paused: false,
            output_path,
        };
        let mut recs = self
            .recordings
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        recs.insert(session_id.clone(), handle);

        Ok(RecordingStarted { session_id })
    }

    fn pause_recording(&self, session_id: &str) -> PlatformResult<()> {
        let mut recs = self
            .recordings
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        let item = recs
            .get_mut(session_id)
            .ok_or_else(|| PlatformError::SessionNotFound(session_id.to_string()))?;
        item.paused = true;
        Ok(())
    }

    fn resume_recording(&self, session_id: &str) -> PlatformResult<()> {
        let mut recs = self
            .recordings
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        let item = recs
            .get_mut(session_id)
            .ok_or_else(|| PlatformError::SessionNotFound(session_id.to_string()))?;
        item.paused = false;
        Ok(())
    }

    fn stop_recording(&self, session_id: &str) -> PlatformResult<RecordingSummary> {
        let mut recs = self
            .recordings
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        let item = recs
            .remove(session_id)
            .ok_or_else(|| PlatformError::SessionNotFound(session_id.to_string()))?;

        // TODO(win32-recorder): Finalize IMFSinkWriter / Flush gif::Encoder 并读取实际文件字节数
        Ok(RecordingSummary {
            file_path: item.output_path,
            duration_ms: 0,
            size_bytes: 0,
            format: item.options.mode,
        })
    }

    fn copy_image_to_clipboard(&self, png_bytes: &[u8]) -> PlatformResult<bool> {
        if png_bytes.is_empty() {
            return Ok(false);
        }
        // TODO(win32-clipboard): OpenClipboard + SetClipboardData(CF_DIBV5 / Registered "PNG")
        Ok(true)
    }
}
