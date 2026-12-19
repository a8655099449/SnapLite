use std::collections::HashMap;
use std::ffi::c_void;
use std::fs::{self, File};
use std::io::{BufWriter, Cursor};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc, Arc, Mutex, OnceLock,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use windows::core::PCWSTR;
use windows::Win32::Media::MediaFoundation::{
    IMFAttributes, IMFByteStream, IMFMediaBuffer, IMFMediaType, IMFSample, IMFSinkWriter,
    MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample, MFCreateSinkWriterFromURL,
    MFMediaType_Video, MFShutdown, MFStartup, MFVideoFormat_H264, MFVideoFormat_RGB32,
    MFVideoInterlace_Progressive, MFSTARTUP_NOSOCKET, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE,
    MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_PIXEL_ASPECT_RATIO,
    MF_MT_SUBTYPE, MF_VERSION,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use super::win32_ffi::*;
use super::{
    CaptureFrame, CaptureRect, PermissionState, PermissionStatusValue, PinCreated,
    PinImagePayload, PinPatch, PlatformCaptureBackend, PlatformError, PlatformResult,
    RecordingMode, RecordingStarted, RecordingSummary, StartRecordingOptions, WindowRectInfo,
};

// ============================================================================
// 1. 轻量纯 Rust PNG 编解码与像素转换工具
// ============================================================================

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn bgra_to_rgba_in_place(buf: &mut [u8]) {
    for px in buf.chunks_exact_mut(4) {
        px.swap(0, 2);
        px[3] = 255;
    }
}

fn rgba_to_premultiplied_bgra(rgba: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; rgba.len()];
    for (src, dst) in rgba.chunks_exact(4).zip(out.chunks_exact_mut(4)) {
        let a = src[3] as u32;
        dst[0] = ((src[2] as u32 * a + 127) / 255) as u8; // B
        dst[1] = ((src[1] as u32 * a + 127) / 255) as u8; // G
        dst[2] = ((src[0] as u32 * a + 127) / 255) as u8; // R
        dst[3] = src[3]; // A
    }
    out
}

fn resize_bgra_bilinear(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
) -> Vec<u8> {
    if src_w == dst_w && src_h == dst_h {
        return src.to_vec();
    }
    let mut dst = vec![0u8; (dst_w * dst_h * 4) as usize];
    let x_ratio = src_w as f32 / dst_w as f32;
    let y_ratio = src_h as f32 / dst_h as f32;

    for dy in 0..dst_h {
        let sy = ((dy as f32 + 0.5) * y_ratio - 0.5).clamp(0.0, (src_h - 1) as f32);
        let y0 = sy.floor() as u32;
        let y1 = (y0 + 1).min(src_h - 1);
        let fy = sy - y0 as f32;

        for dx in 0..dst_w {
            let sx = ((dx as f32 + 0.5) * x_ratio - 0.5).clamp(0.0, (src_w - 1) as f32);
            let x0 = sx.floor() as u32;
            let x1 = (x0 + 1).min(src_w - 1);
            let fx = sx - x0 as f32;

            let i00 = ((y0 * src_w + x0) * 4) as usize;
            let i10 = ((y0 * src_w + x1) * 4) as usize;
            let i01 = ((y1 * src_w + x0) * 4) as usize;
            let i11 = ((y1 * src_w + x1) * 4) as usize;
            let out_idx = ((dy * dst_w + dx) * 4) as usize;

            for c in 0..4 {
                let top = src[i00 + c] as f32 * (1.0 - fx) + src[i10 + c] as f32 * fx;
                let bot = src[i01 + c] as f32 * (1.0 - fx) + src[i11 + c] as f32 * fx;
                let val = top * (1.0 - fy) + bot * fy;
                dst[out_idx + c] = val.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    dst
}

fn encode_rgba_to_png_bytes(width: u32, height: u32, rgba: &[u8]) -> PlatformResult<Vec<u8>> {
    let mut png_bytes = Vec::with_capacity((width * height) as usize);
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|e| PlatformError::InternalError(format!("PNG header error: {e}")))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| PlatformError::InternalError(format!("PNG encode error: {e}")))?;
    }
    Ok(png_bytes)
}

fn decode_png_to_rgba(png_bytes: &[u8]) -> PlatformResult<(u32, u32, Vec<u8>)> {
    let decoder = png::Decoder::new(Cursor::new(png_bytes));
    let mut reader = decoder
        .read_info()
        .map_err(|e| PlatformError::InvalidArgument(format!("Invalid PNG stream: {e}")))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| PlatformError::InvalidArgument(format!("PNG frame decode failed: {e}")))?;
    let raw = &buf[..info.buffer_size()];

    let rgba = match info.color_type {
        png::ColorType::Rgba => raw.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for chunk in raw.chunks_exact(3) {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for chunk in raw.chunks_exact(2) {
                out.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
            out
        }
        png::ColorType::Grayscale | png::ColorType::Indexed => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for &v in raw {
                out.extend_from_slice(&[v, v, v, 255]);
            }
            out
        }
    };

    Ok((info.width, info.height, rgba))
}

fn load_image_bytes_from_payload(payload: &PinImagePayload) -> PlatformResult<Vec<u8>> {
    if let Some(ref data_url) = payload.data_url {
        let b64 = match data_url.find(',') {
            Some(idx) => &data_url[idx + 1..],
            None => data_url.as_str(),
        };
        return BASE64_STANDARD
            .decode(b64.trim())
            .map_err(|e| PlatformError::InvalidArgument(format!("Base64 decode error: {e}")));
    }
    if let Some(ref file_path) = payload.file_path {
        return fs::read(file_path)
            .map_err(|e| PlatformError::InvalidArgument(format!("Read file failed: {e}")));
    }
    Err(PlatformError::InvalidArgument(
        "Either dataUrl or filePath must be provided for pinImage".into(),
    ))
}

// ============================================================================
// 2. Win32 屏幕区域像素捕获（支持多显示器虚拟桌面与可选光标合成）
// ============================================================================

fn capture_region_bgra(rect: CaptureRect, include_cursor: bool) -> PlatformResult<Vec<u8>> {
    if rect.width == 0 || rect.height == 0 {
        return Err(PlatformError::InvalidArgument(
            "Capture width and height must be > 0".into(),
        ));
    }

    unsafe {
        let screen_dc = GetDC(0);
        if screen_dc == 0 {
            return Err(PlatformError::InternalError(
                "GetDC(NULL) returned null".into(),
            ));
        }

        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc == 0 {
            ReleaseDC(0, screen_dc);
            return Err(PlatformError::InternalError(
                "CreateCompatibleDC failed".into(),
            ));
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as DWORD,
                biWidth: rect.width as LONG,
                // 负值代表 Top-Down DIB，首行即为屏幕顶部第 0 行
                biHeight: -(rect.height as LONG),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: rect.width * rect.height * 4,
                ..Default::default()
            },
            bmiColors: [RGBQUAD::default()],
        };

        let mut bits_ptr: *mut c_void = std::ptr::null_mut();
        let hbmp = CreateDIBSection(
            screen_dc,
            &bmi,
            DIB_RGB_COLORS,
            &mut bits_ptr,
            0,
            0,
        );
        if hbmp == 0 || bits_ptr.is_null() {
            if hbmp != 0 {
                DeleteObject(hbmp);
            }
            DeleteDC(mem_dc);
            ReleaseDC(0, screen_dc);
            return Err(PlatformError::InternalError(
                "CreateDIBSection failed".into(),
            ));
        }

        let old_obj = SelectObject(mem_dc, hbmp);
        let blt_ok = BitBlt(
            mem_dc,
            0,
            0,
            rect.width as i32,
            rect.height as i32,
            screen_dc,
            rect.x,
            rect.y,
            SRCCOPY | CAPTUREBLT,
        );

        if blt_ok != 0 && include_cursor {
            let mut ci = CURSORINFO {
                cbSize: std::mem::size_of::<CURSORINFO>() as DWORD,
                flags: 0,
                hCursor: 0,
                ptScreenPos: POINT::default(),
            };
            if GetCursorInfo(&mut ci) != 0 && (ci.flags & CURSOR_SHOWING) != 0 && ci.hCursor != 0 {
                let cx = ci.ptScreenPos.x - rect.x;
                let cy = ci.ptScreenPos.y - rect.y;
                let _ = DrawIconEx(mem_dc, cx, cy, ci.hCursor, 0, 0, 0, 0, DI_NORMAL);
            }
        }

        let byte_len = (rect.width * rect.height * 4) as usize;
        let result = if blt_ok != 0 {
            let slice = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len);
            Ok(slice.to_vec())
        } else {
            Err(PlatformError::InternalError("BitBlt failed".into()))
        };

        SelectObject(mem_dc, old_obj);
        DeleteObject(hbmp);
        DeleteDC(mem_dc);
        ReleaseDC(0, screen_dc);
        result
    }
}

// ============================================================================
// 3. Win32 + DWM 顶层可视窗口精确枚举（用于自动吸附高亮）
// ============================================================================

struct EnumWindowsContext {
    current_pid: DWORD,
    items: Vec<WindowRectInfo>,
    z_counter: u32,
}

unsafe extern "system" fn enum_windows_callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam as *mut EnumWindowsContext);

    if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
        return 1;
    }

    // 排除本进程自身的覆盖层/贴图窗
    let mut pid: DWORD = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    if pid == ctx.current_pid {
        return 1;
    }

    // 排除 Windows 10/11 后台隐藏的 UWP / 虚拟桌面 Cloaked 窗口
    let mut cloaked: DWORD = 0;
    let hr_cloak = DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        (&mut cloaked as *mut DWORD) as *mut c_void,
        std::mem::size_of::<DWORD>() as DWORD,
    );
    if hr_cloak == 0 && cloaked != 0 {
        return 1;
    }

    // 排除桌面壁纸与任务栏外壳窗口类
    let mut class_buf = [0u16; 128];
    let class_len = GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32);
    let class_name = if class_len > 0 {
        String::from_utf16_lossy(&class_buf[..class_len as usize])
    } else {
        String::new()
    };
    if matches!(
        class_name.as_str(),
        "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
    ) {
        return 1;
    }

    let title_len = GetWindowTextLengthW(hwnd);
    if title_len <= 0 {
        return 1;
    }
    let mut title_buf = vec![0u16; (title_len + 1) as usize];
    let read_len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_len + 1);
    if read_len <= 0 {
        return 1;
    }
    let title = String::from_utf16_lossy(&title_buf[..read_len as usize]);

    // 优先使用 DWMWA_EXTENDED_FRAME_BOUNDS 获取不含透明阴影的真实视觉矩形
    let mut rect = RECT::default();
    let hr_bounds = DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS,
        (&mut rect as *mut RECT) as *mut c_void,
        std::mem::size_of::<RECT>() as DWORD,
    );
    if hr_bounds != 0 && GetWindowRect(hwnd, &mut rect) == 0 {
        return 1;
    }

    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    if width < 32 || height < 24 {
        return 1;
    }

    ctx.z_counter += 1;
    ctx.items.push(WindowRectInfo {
        id: format!("hwnd_{hwnd}"),
        title,
        app_name: class_name,
        rect: CaptureRect {
            x: rect.left,
            y: rect.top,
            width: width as u32,
            height: height as u32,
        },
        z_order: ctx.z_counter,
    });

    1
}

// ============================================================================
// 4. 原生轻量置顶无边框位图贴图窗口（Win32 Layered Window，零 WebView2 开销）
// ============================================================================

struct PinSharedState {
    orig_width: u32,
    orig_height: u32,
    orig_pbgra: Vec<u8>,
    pos_x: i32,
    pos_y: i32,
    scale: f32,
    opacity: f32,
    click_through: bool,
}

static PIN_STATES_BY_HWND: OnceLock<Mutex<HashMap<HWND, Arc<Mutex<PinSharedState>>>>> =
    OnceLock::new();
static PIN_CLASS_REGISTERED: OnceLock<()> = OnceLock::new();

fn pin_registry() -> &'static Mutex<HashMap<HWND, Arc<Mutex<PinSharedState>>>> {
    PIN_STATES_BY_HWND.get_or_init(|| Mutex::new(HashMap::new()))
}

unsafe fn repaint_layered_pin(hwnd: HWND, state: &PinSharedState) {
    let dst_w = ((state.orig_width as f32 * state.scale).round() as u32).max(24);
    let dst_h = ((state.orig_height as f32 * state.scale).round() as u32).max(24);
    let scaled_pbgra = resize_bgra_bilinear(
        &state.orig_pbgra,
        state.orig_width,
        state.orig_height,
        dst_w,
        dst_h,
    );

    let screen_dc = GetDC(0);
    if screen_dc == 0 {
        return;
    }
    let mem_dc = CreateCompatibleDC(screen_dc);
    if mem_dc == 0 {
        ReleaseDC(0, screen_dc);
        return;
    }

    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as DWORD,
            biWidth: dst_w as LONG,
            biHeight: -(dst_h as LONG),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: dst_w * dst_h * 4,
            ..Default::default()
        },
        bmiColors: [RGBQUAD::default()],
    };

    let mut bits_ptr: *mut c_void = std::ptr::null_mut();
    let hbmp = CreateDIBSection(screen_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, 0, 0);
    if hbmp != 0 && !bits_ptr.is_null() {
        std::ptr::copy_nonoverlapping(
            scaled_pbgra.as_ptr(),
            bits_ptr as *mut u8,
            scaled_pbgra.len(),
        );
        let old = SelectObject(mem_dc, hbmp);

        let pt_dst = POINT {
            x: state.pos_x,
            y: state.pos_y,
        };
        let size = SIZE {
            cx: dst_w as LONG,
            cy: dst_h as LONG,
        };
        let pt_src = POINT { x: 0, y: 0 };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER,
            BlendFlags: 0,
            SourceConstantAlpha: (state.opacity.clamp(0.15, 1.0) * 255.0).round() as BYTE,
            AlphaFormat: AC_SRC_ALPHA,
        };

        let _ = UpdateLayeredWindow(
            hwnd,
            screen_dc,
            &pt_dst,
            &size,
            mem_dc,
            &pt_src,
            0,
            &blend,
            ULW_ALPHA,
        );

        SelectObject(mem_dc, old);
    }

    if hbmp != 0 {
        DeleteObject(hbmp);
    }
    DeleteDC(mem_dc);
    ReleaseDC(0, screen_dc);
}

unsafe fn sync_pin_click_through_style(hwnd: HWND, click_through: bool) {
    let cur = get_window_ex_style(hwnd);
    let next = if click_through {
        cur | (WS_EX_TRANSPARENT as isize)
    } else {
        cur & !(WS_EX_TRANSPARENT as isize)
    };
    if next != cur {
        set_window_ex_style(hwnd, next);
    }
}

unsafe extern "system" fn pin_window_proc(
    hwnd: HWND,
    msg: UINT,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_LBUTTONDOWN => {
            // 原生无延迟窗口拖拽
            ReleaseCapture();
            SendMessageW(hwnd, WM_NCLBUTTONDOWN, HTCAPTION, 0);
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect) != 0 {
                let state_arc = pin_registry().lock().ok().and_then(|m| m.get(&hwnd).cloned());
                if let Some(arc) = state_arc {
                    if let Ok(mut st) = arc.lock() {
                        st.pos_x = rect.left;
                        st.pos_y = rect.top;
                    };
                }
            }
            0
        }
        WM_LBUTTONDBLCLK => {
            // 双击关闭贴图
            DestroyWindow(hwnd);
            0
        }
        WM_RBUTTONUP => {
            // 右键单击重置 100% 缩放，若已为 100% 则直接关闭（极简快捷操作）
            let state_arc = pin_registry().lock().ok().and_then(|m| m.get(&hwnd).cloned());
            if let Some(arc) = state_arc {
                if let Ok(mut st) = arc.lock() {
                    if (st.scale - 1.0).abs() > 0.04 {
                        st.scale = 1.0;
                        repaint_layered_pin(hwnd, &st);
                    } else {
                        drop(st);
                        DestroyWindow(hwnd);
                    }
                };
            }
            0
        }
        WM_KEYDOWN => {
            if wparam == VK_ESCAPE {
                DestroyWindow(hwnd);
                return 0;
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        WM_MOUSEWHEEL => {
            let delta = ((wparam >> 16) & 0xffff) as i16;
            let step: f32 = if delta > 0 { 1.0 } else { -1.0 };
            let ctrl_down = (GetKeyState(VK_CONTROL) as u16 & 0x8000) != 0;

            let state_arc = pin_registry().lock().ok().and_then(|m| m.get(&hwnd).cloned());
            if let Some(arc) = state_arc {
                if let Ok(mut st) = arc.lock() {
                    if ctrl_down {
                        st.opacity = (st.opacity + step * 0.08).clamp(0.15, 1.0);
                    } else {
                        st.scale = (st.scale + step * 0.1).clamp(0.25, 3.5);
                    }
                    repaint_layered_pin(hwnd, &st);
                };
            }
            0
        }
        WM_PIN_SYNC => {
            let state_arc = pin_registry().lock().ok().and_then(|m| m.get(&hwnd).cloned());
            if let Some(arc) = state_arc {
                if let Ok(st) = arc.lock() {
                    sync_pin_click_through_style(hwnd, st.click_through);
                    repaint_layered_pin(hwnd, &st);
                };
            }
            0
        }
        WM_PIN_VISIBILITY => {
            let show = wparam != 0;
            ShowWindow(hwnd, if show { SW_SHOWNOACTIVATE } else { SW_HIDE });
            0
        }
        WM_CLOSE => {
            DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            if let Ok(mut reg) = pin_registry().lock() {
                reg.remove(&hwnd);
            }
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn spawn_native_layered_pin_window(
    shared: Arc<Mutex<PinSharedState>>,
) -> PlatformResult<HWND> {
    let (tx, rx) = mpsc::channel::<Result<HWND, String>>();

    thread::spawn(move || unsafe {
        let hinstance = GetModuleHandleW(std::ptr::null());
        let class_name = to_wide_null("SnapLiteNativeLayeredPinClass");

        PIN_CLASS_REGISTERED.get_or_init(|| {
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as UINT,
                style: CS_DBLCLKS,
                lpfnWndProc: Some(pin_window_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinstance,
                hIcon: 0,
                hCursor: LoadCursorW(0, IDC_SIZEALL_ID as *const u16),
                hbrBackground: 0,
                lpszMenuName: std::ptr::null(),
                lpszClassName: class_name.as_ptr(),
                hIconSm: 0,
            };
            let _ = RegisterClassExW(&wc);
        });

        let (x, y, w, h) = match shared.lock() {
            Ok(st) => (
                st.pos_x,
                st.pos_y,
                ((st.orig_width as f32 * st.scale).round() as i32).max(24),
                ((st.orig_height as f32 * st.scale).round() as i32).max(24),
            ),
            Err(e) => {
                let _ = tx.send(Err(e.to_string()));
                return;
            }
        };

        let win_title = to_wide_null("SnapLite Pin");
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            class_name.as_ptr(),
            win_title.as_ptr(),
            WS_POPUP | WS_VISIBLE,
            x,
            y,
            w,
            h,
            0,
            0,
            hinstance,
            std::ptr::null(),
        );

        if hwnd == 0 {
            let _ = tx.send(Err("CreateWindowExW for Layered Pin failed".into()));
            return;
        }

        if let Ok(mut reg) = pin_registry().lock() {
            reg.insert(hwnd, Arc::clone(&shared));
        }

        if let Ok(st) = shared.lock() {
            repaint_layered_pin(hwnd, &st);
        }
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = tx.send(Ok(hwnd));

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, 0, 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });

    rx.recv()
        .map_err(|e| PlatformError::InternalError(e.to_string()))?
        .map_err(PlatformError::InternalError)
}

// ============================================================================
// 5. 选框录制引擎：Rust `gif` 流式写盘 + MediaFoundation H.264 硬件编码（零 FFmpeg）
// ============================================================================

struct ActiveRecordingSession {
    mode: RecordingMode,
    output_path: PathBuf,
    width: u32,
    height: u32,
    started_at: Instant,
    paused_flag: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
    paused_started: Option<Instant>,
    total_paused_ms: u64,
    first_frame_data_url: Option<String>,
    worker: Option<JoinHandle<Result<(), String>>>,
}

fn run_streaming_gif_recorder(
    options: StartRecordingOptions,
    out_w: u32,
    out_h: u32,
    output_path: PathBuf,
    paused_flag: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
) -> Result<(), String> {
    let file = File::create(&output_path).map_err(|e| format!("Create GIF file failed: {e}"))?;
    let writer = BufWriter::new(file);
    let mut encoder = gif::Encoder::new(writer, out_w as u16, out_h as u16, &[])
        .map_err(|e| format!("Init GIF encoder failed: {e}"))?;
    encoder
        .set_repeat(gif::Repeat::Infinite)
        .map_err(|e| format!("Set GIF repeat failed: {e}"))?;

    let fps = options.fps.clamp(5, 30);
    let frame_interval = Duration::from_millis((1000 / fps) as u64);
    let delay_cs = ((100 / fps).max(2)) as u16;

    while !stop_flag.load(Ordering::Relaxed) {
        let tick_start = Instant::now();
        if !paused_flag.load(Ordering::Relaxed) {
            if let Ok(bgra) = capture_region_bgra(options.rect, options.show_cursor) {
                let mut scaled = resize_bgra_bilinear(
                    &bgra,
                    options.rect.width,
                    options.rect.height,
                    out_w,
                    out_h,
                );
                bgra_to_rgba_in_place(&mut scaled);
                let mut frame =
                    gif::Frame::from_rgba_speed(out_w as u16, out_h as u16, &mut scaled, 10);
                frame.delay = delay_cs;
                encoder
                    .write_frame(&frame)
                    .map_err(|e| format!("Write GIF frame failed: {e}"))?;
            }
        }
        let elapsed = tick_start.elapsed();
        if elapsed < frame_interval {
            thread::sleep(frame_interval - elapsed);
        }
    }

    Ok(())
}

fn run_media_foundation_mp4_recorder(
    options: StartRecordingOptions,
    out_w: u32,
    out_h: u32,
    output_path: PathBuf,
    paused_flag: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
) -> Result<(), String> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)
            .map_err(|e| format!("MFStartup failed: {e}"))?;

        let record_res = (|| -> Result<(), String> {
            let wide_url = to_wide_null(&output_path.to_string_lossy());
            let writer: IMFSinkWriter = MFCreateSinkWriterFromURL(
                PCWSTR(wide_url.as_ptr()),
                None::<&IMFByteStream>,
                None::<&IMFAttributes>,
            )
            .map_err(|e| format!("MFCreateSinkWriterFromURL failed: {e}"))?;

            let fps = options.fps.clamp(15, 60);
            let bitrate = ((out_w as u64 * out_h as u64 * fps as u64) / 5)
                .clamp(1_800_000, 12_000_000) as u32;
            let packed_size = ((out_w as u64) << 32) | (out_h as u64);
            let packed_fps = ((fps as u64) << 32) | 1u64;
            let packed_par = (1u64 << 32) | 1u64;

            // 输出 H.264 硬件编码流
            let out_type: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType out: {e}"))?;
            out_type
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| e.to_string())?;
            out_type
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
                .map_err(|e| e.to_string())?;
            out_type
                .SetUINT32(&MF_MT_AVG_BITRATE, bitrate)
                .map_err(|e| e.to_string())?;
            out_type
                .SetUINT32(
                    &MF_MT_INTERLACE_MODE,
                    MFVideoInterlace_Progressive.0 as u32,
                )
                .map_err(|e| e.to_string())?;
            out_type
                .SetUINT64(&MF_MT_FRAME_SIZE, packed_size)
                .map_err(|e| e.to_string())?;
            out_type
                .SetUINT64(&MF_MT_FRAME_RATE, packed_fps)
                .map_err(|e| e.to_string())?;
            out_type
                .SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, packed_par)
                .map_err(|e| e.to_string())?;

            let stream_index = writer
                .AddStream(&out_type)
                .map_err(|e| format!("AddStream H.264 failed: {e}"))?;

            // 输入 RGB32 (BGRA) 像素流
            let in_type: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType in: {e}"))?;
            in_type
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| e.to_string())?;
            in_type
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32)
                .map_err(|e| e.to_string())?;
            in_type
                .SetUINT32(
                    &MF_MT_INTERLACE_MODE,
                    MFVideoInterlace_Progressive.0 as u32,
                )
                .map_err(|e| e.to_string())?;
            in_type
                .SetUINT64(&MF_MT_FRAME_SIZE, packed_size)
                .map_err(|e| e.to_string())?;
            in_type
                .SetUINT64(&MF_MT_FRAME_RATE, packed_fps)
                .map_err(|e| e.to_string())?;
            in_type
                .SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, packed_par)
                .map_err(|e| e.to_string())?;

            writer
                .SetInputMediaType(stream_index, &in_type, None::<&IMFAttributes>)
                .map_err(|e| format!("SetInputMediaType failed: {e}"))?;
            writer
                .BeginWriting()
                .map_err(|e| format!("BeginWriting failed: {e}"))?;

            let frame_duration_hns: i64 = (10_000_000 / fps) as i64;
            let frame_interval = Duration::from_millis((1000 / fps) as u64);
            let stride = (out_w * 4) as usize;
            let cb_buffer = out_w * out_h * 4;
            let mut rt_start: i64 = 0;

            while !stop_flag.load(Ordering::Relaxed) {
                let tick_start = Instant::now();
                if !paused_flag.load(Ordering::Relaxed) {
                    if let Ok(bgra) = capture_region_bgra(options.rect, options.show_cursor) {
                        let scaled = resize_bgra_bilinear(
                            &bgra,
                            options.rect.width,
                            options.rect.height,
                            out_w,
                            out_h,
                        );

                        let media_buf: IMFMediaBuffer = MFCreateMemoryBuffer(cb_buffer)
                            .map_err(|e| format!("MFCreateMemoryBuffer failed: {e}"))?;
                        let mut dst_ptr: *mut u8 = std::ptr::null_mut();
                        media_buf
                            .Lock(&mut dst_ptr, None, None)
                            .map_err(|e| format!("Buffer Lock failed: {e}"))?;

                        // MediaFoundation RGB32 H.264 MFT 默认按 Bottom-Up 行序读取，逐行翻转确保画面正向
                        let dst_slice =
                            std::slice::from_raw_parts_mut(dst_ptr, cb_buffer as usize);
                        for row in 0..(out_h as usize) {
                            let src_row_start = row * stride;
                            let dst_row_start = (out_h as usize - 1 - row) * stride;
                            dst_slice[dst_row_start..dst_row_start + stride]
                                .copy_from_slice(&scaled[src_row_start..src_row_start + stride]);
                        }

                        media_buf.Unlock().map_err(|e| e.to_string())?;
                        media_buf
                            .SetCurrentLength(cb_buffer)
                            .map_err(|e| e.to_string())?;

                        let sample: IMFSample =
                            MFCreateSample().map_err(|e| format!("MFCreateSample: {e}"))?;
                        sample.AddBuffer(&media_buf).map_err(|e| e.to_string())?;
                        sample.SetSampleTime(rt_start).map_err(|e| e.to_string())?;
                        sample
                            .SetSampleDuration(frame_duration_hns)
                            .map_err(|e| e.to_string())?;

                        writer
                            .WriteSample(stream_index, &sample)
                            .map_err(|e| format!("WriteSample failed: {e}"))?;
                        rt_start += frame_duration_hns;
                    }
                }

                let elapsed = tick_start.elapsed();
                if elapsed < frame_interval {
                    thread::sleep(frame_interval - elapsed);
                }
            }

            writer
                .Finalize()
                .map_err(|e| format!("Finalize MP4 SinkWriter failed: {e}"))?;
            Ok(())
        })();

        let _ = MFShutdown();
        CoUninitialize();
        record_res
    }
}

// ============================================================================
// 6. WindowsCaptureBackend 主结构体与 PlatformCaptureBackend 实现
// ============================================================================

struct ManagedPinEntry {
    hwnd: HWND,
    state: Arc<Mutex<PinSharedState>>,
}

pub struct WindowsCaptureBackend {
    id_seq: AtomicU64,
    pins: Mutex<HashMap<String, ManagedPinEntry>>,
    recordings: Mutex<HashMap<String, ActiveRecordingSession>>,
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
        Ok(PermissionState {
            screen_recording: PermissionStatusValue::Granted,
            accessibility: PermissionStatusValue::Granted,
        })
    }

    fn request_permission(&self, _kind: &str) -> PlatformResult<bool> {
        Ok(true)
    }

    fn capture_screen(&self, rect: Option<CaptureRect>) -> PlatformResult<CaptureFrame> {
        let target = unsafe {
            rect.unwrap_or_else(|| {
                let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
                let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
                let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1) as u32;
                let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1) as u32;
                CaptureRect {
                    x: vx,
                    y: vy,
                    width: vw,
                    height: vh,
                }
            })
        };

        let mut buf = capture_region_bgra(target, false)?;
        bgra_to_rgba_in_place(&mut buf);
        let png_bytes = encode_rgba_to_png_bytes(target.width, target.height, &buf)?;
        let data_url = format!(
            "data:image/png;base64,{}",
            BASE64_STANDARD.encode(&png_bytes)
        );

        let scale_factor = unsafe {
            let dpi = GetDpiForSystem();
            if dpi > 0 {
                dpi as f64 / 96.0
            } else {
                1.0
            }
        };

        Ok(CaptureFrame {
            data_url,
            width: target.width,
            height: target.height,
            scale_factor,
            captured_at: now_epoch_ms(),
        })
    }

    fn list_capturable_windows(&self) -> PlatformResult<Vec<WindowRectInfo>> {
        unsafe {
            let mut ctx = EnumWindowsContext {
                current_pid: GetCurrentProcessId(),
                items: Vec::with_capacity(32),
                z_counter: 0,
            };
            let _ = EnumWindows(
                Some(enum_windows_callback),
                (&mut ctx as *mut EnumWindowsContext) as LPARAM,
            );
            Ok(ctx.items)
        }
    }

    fn pin_image(&self, payload: PinImagePayload) -> PlatformResult<PinCreated> {
        let raw_bytes = load_image_bytes_from_payload(&payload)?;
        let (orig_w, orig_h, rgba) = decode_png_to_rgba(&raw_bytes)?;
        let orig_pbgra = rgba_to_premultiplied_bgra(&rgba);

        let shared = Arc::new(Mutex::new(PinSharedState {
            orig_width: orig_w,
            orig_height: orig_h,
            orig_pbgra,
            pos_x: payload.rect.x,
            pos_y: payload.rect.y,
            scale: payload.scale.unwrap_or(1.0).clamp(0.25, 3.5),
            opacity: payload.opacity.unwrap_or(1.0).clamp(0.15, 1.0),
            click_through: false,
        }));

        let hwnd = spawn_native_layered_pin_window(Arc::clone(&shared))?;
        let pin_id = self.next_id("win_pin");

        let mut map = self
            .pins
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        map.insert(
            pin_id.clone(),
            ManagedPinEntry {
                hwnd,
                state: shared,
            },
        );

        Ok(PinCreated { pin_id })
    }

    fn update_pin(&self, pin_id: &str, patch: PinPatch) -> PlatformResult<()> {
        let map = self
            .pins
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        let entry = map
            .get(pin_id)
            .ok_or_else(|| PlatformError::SessionNotFound(pin_id.to_string()))?;

        {
            let mut st = entry
                .state
                .lock()
                .map_err(|e| PlatformError::InternalError(e.to_string()))?;
            if let Some(op) = patch.opacity {
                st.opacity = op.clamp(0.15, 1.0);
            }
            if let Some(sc) = patch.scale {
                st.scale = sc.clamp(0.25, 3.5);
            }
            if let Some(ct) = patch.click_through {
                st.click_through = ct;
            }
        }

        unsafe {
            let _ = PostMessageW(entry.hwnd, WM_PIN_SYNC, 0, 0);
        }
        Ok(())
    }

    fn close_pin(&self, pin_id: &str) -> PlatformResult<()> {
        let mut map = self
            .pins
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        if let Some(entry) = map.remove(pin_id) {
            unsafe {
                let _ = PostMessageW(entry.hwnd, WM_CLOSE, 0, 0);
            }
        }
        Ok(())
    }

    fn set_all_pins_visible(&self, visible: bool) -> PlatformResult<()> {
        let map = self
            .pins
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        let flag: WPARAM = if visible { 1 } else { 0 };
        for entry in map.values() {
            unsafe {
                let _ = PostMessageW(entry.hwnd, WM_PIN_VISIBILITY, flag, 0);
            }
        }
        Ok(())
    }

    fn start_recording(&self, options: StartRecordingOptions) -> PlatformResult<RecordingStarted> {
        let session_id = self.next_id("win_rec");
        let scale = if options.mode == RecordingMode::Gif {
            options.gif_scale.unwrap_or(1.0).clamp(0.25, 1.0)
        } else {
            1.0
        };

        // 宽高强制对齐偶数像素（H.264 YUV420 硬件编码器硬性要求）
        let out_w = (((options.rect.width as f32 * scale).round() as u32) & !1).max(16);
        let out_h = (((options.rect.height as f32 * scale).round() as u32) & !1).max(16);

        let ext = match options.mode {
            RecordingMode::Mp4 => "mp4",
            RecordingMode::Gif => "gif",
        };

        let base_dir = options
            .output_dir
            .clone()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let mut d = std::env::temp_dir();
                d.push("SnapLite");
                d
            });
        let _ = fs::create_dir_all(&base_dir);
        let output_path = base_dir.join(format!("SnapLite_{}_{}.{}", now_epoch_ms(), session_id, ext));

        // 抓取首帧缩略图以便录制结束后即时预览
        let first_frame_data_url = self
            .capture_screen(Some(options.rect))
            .ok()
            .map(|f| f.data_url);

        let paused_flag = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::new(AtomicBool::new(false));

        let worker_paused = Arc::clone(&paused_flag);
        let worker_stop = Arc::clone(&stop_flag);
        let worker_path = output_path.clone();
        let mode = options.mode;

        let worker = thread::spawn(move || match mode {
            RecordingMode::Gif => run_streaming_gif_recorder(
                options,
                out_w,
                out_h,
                worker_path,
                worker_paused,
                worker_stop,
            ),
            RecordingMode::Mp4 => run_media_foundation_mp4_recorder(
                options,
                out_w,
                out_h,
                worker_path,
                worker_paused,
                worker_stop,
            ),
        });

        let session = ActiveRecordingSession {
            mode,
            output_path,
            width: out_w,
            height: out_h,
            started_at: Instant::now(),
            paused_flag,
            stop_flag,
            paused_started: None,
            total_paused_ms: 0,
            first_frame_data_url,
            worker: Some(worker),
        };

        let mut recs = self
            .recordings
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;
        recs.insert(session_id.clone(), session);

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
        if !item.paused_flag.swap(true, Ordering::Relaxed) {
            item.paused_started = Some(Instant::now());
        }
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
        if item.paused_flag.swap(false, Ordering::Relaxed) {
            if let Some(p_start) = item.paused_started.take() {
                item.total_paused_ms += p_start.elapsed().as_millis() as u64;
            }
        }
        Ok(())
    }

    fn stop_recording(&self, session_id: &str) -> PlatformResult<RecordingSummary> {
        let mut item = {
            let mut recs = self
                .recordings
                .lock()
                .map_err(|e| PlatformError::InternalError(e.to_string()))?;
            recs.remove(session_id)
                .ok_or_else(|| PlatformError::SessionNotFound(session_id.to_string()))?
        };

        item.stop_flag.store(true, Ordering::Relaxed);
        if let Some(p_start) = item.paused_started.take() {
            item.total_paused_ms += p_start.elapsed().as_millis() as u64;
        }

        if let Some(handle) = item.worker.take() {
            match handle.join() {
                Ok(Ok(())) => {}
                Ok(Err(err_msg)) => return Err(PlatformError::InternalError(err_msg)),
                Err(_) => {
                    return Err(PlatformError::InternalError(
                        "Recording worker thread panicked".into(),
                    ))
                }
            }
        }

        let elapsed_ms = (item.started_at.elapsed().as_millis() as u64)
            .saturating_sub(item.total_paused_ms)
            .max(100);
        let size_bytes = fs::metadata(&item.output_path)
            .map(|m| m.len())
            .unwrap_or(0);

        // 若输出文件体积适中（<= 15 MB），生成 Data URL 供结果小窗直接内联回放
        let preview_url = if size_bytes > 0 && size_bytes <= 15 * 1024 * 1024 {
            fs::read(&item.output_path).ok().map(|bytes| {
                let mime = match item.mode {
                    RecordingMode::Gif => "image/gif",
                    RecordingMode::Mp4 => "video/mp4",
                };
                format!("data:{mime};base64,{}", BASE64_STANDARD.encode(&bytes))
            })
        } else {
            None
        };

        let thumbnail_url = if item.mode == RecordingMode::Gif && preview_url.is_some() {
            preview_url.clone()
        } else {
            item.first_frame_data_url
        };

        Ok(RecordingSummary {
            file_path: item.output_path.to_string_lossy().to_string(),
            duration_ms: elapsed_ms,
            size_bytes,
            format: item.mode,
            preview_url,
            thumbnail_url,
            width: Some(item.width),
            height: Some(item.height),
        })
    }

    fn copy_image_to_clipboard(&self, png_bytes: &[u8]) -> PlatformResult<bool> {
        if png_bytes.is_empty() {
            return Ok(false);
        }
        let (width, height, rgba) = decode_png_to_rgba(png_bytes)?;

        // 构建标准 Bottom-Up 32-bit BGRA CF_DIB 数据块，兼容所有传统与现代 Windows 应用
        let header_size = std::mem::size_of::<BITMAPINFOHEADER>();
        let pixel_bytes = (width * height * 4) as usize;
        let mut dib_buf = vec![0u8; header_size + pixel_bytes];

        let bih = BITMAPINFOHEADER {
            biSize: header_size as DWORD,
            biWidth: width as LONG,
            biHeight: height as LONG, // 正数 = 标准 Bottom-Up DIB
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: pixel_bytes as DWORD,
            ..Default::default()
        };

        unsafe {
            std::ptr::copy_nonoverlapping(
                (&bih as *const BITMAPINFOHEADER) as *const u8,
                dib_buf.as_mut_ptr(),
                header_size,
            );

            let stride = (width * 4) as usize;
            for y in 0..(height as usize) {
                let src_row = &rgba[y * stride..(y + 1) * stride];
                let dst_offset = header_size + (height as usize - 1 - y) * stride;
                let dst_row = &mut dib_buf[dst_offset..dst_offset + stride];
                for (s, d) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    d[0] = s[2]; // B
                    d[1] = s[1]; // G
                    d[2] = s[0]; // R
                    d[3] = s[3]; // A
                }
            }

            if OpenClipboard(0) == 0 {
                return Err(PlatformError::InternalError(
                    "OpenClipboard failed".into(),
                ));
            }
            EmptyClipboard();

            // 1. 写入 CF_DIB
            let h_dib = GlobalAlloc(GMEM_MOVEABLE, dib_buf.len());
            if h_dib != 0 {
                let ptr = GlobalLock(h_dib);
                if !ptr.is_null() {
                    std::ptr::copy_nonoverlapping(
                        dib_buf.as_ptr(),
                        ptr as *mut u8,
                        dib_buf.len(),
                    );
                    GlobalUnlock(h_dib);
                    if SetClipboardData(CF_DIB, h_dib) == 0 {
                        GlobalFree(h_dib);
                    }
                } else {
                    GlobalFree(h_dib);
                }
            }

            // 2. 同时写入注册的 "PNG" 透明通道剪贴板格式
            let png_fmt_name = to_wide_null("PNG");
            let cf_png = RegisterClipboardFormatW(png_fmt_name.as_ptr());
            if cf_png != 0 {
                let h_png = GlobalAlloc(GMEM_MOVEABLE, png_bytes.len());
                if h_png != 0 {
                    let ptr = GlobalLock(h_png);
                    if !ptr.is_null() {
                        std::ptr::copy_nonoverlapping(
                            png_bytes.as_ptr(),
                            ptr as *mut u8,
                            png_bytes.len(),
                        );
                        GlobalUnlock(h_png);
                        if SetClipboardData(cf_png, h_png) == 0 {
                            GlobalFree(h_png);
                        }
                    } else {
                        GlobalFree(h_png);
                    }
                }
            }

            CloseClipboard();
        }
        Ok(true)
    }
}
