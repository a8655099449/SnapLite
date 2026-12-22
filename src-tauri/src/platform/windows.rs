use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::fs::{self, File};
use std::io::{BufWriter, Cursor, Read};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    mpsc, Arc, Mutex, OnceLock,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use windows::core::PCWSTR;
use windows::Win32::Media::Audio::{
    eCapture, eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDevice,
    IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT,
    AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX,
};
use windows::Win32::Media::MediaFoundation::{
    IMFAttributes, IMFByteStream, IMFMediaBuffer, IMFMediaType, IMFSample, IMFSinkWriter,
    MFAudioFormat_AAC, MFAudioFormat_PCM, MFCreateAttributes, MFCreateMediaType,
    MFCreateMemoryBuffer, MFCreateSample, MFCreateSinkWriterFromURL, MFMediaType_Audio,
    MFMediaType_Video, MFShutdown, MFStartup, MFVideoFormat_H264, MFVideoFormat_RGB32,
    MFVideoInterlace_Progressive, MFSTARTUP_NOSOCKET, MF_MT_ALL_SAMPLES_INDEPENDENT,
    MF_MT_AUDIO_AVG_BYTES_PER_SECOND, MF_MT_AUDIO_BITS_PER_SAMPLE, MF_MT_AUDIO_BLOCK_ALIGNMENT,
    MF_MT_AUDIO_NUM_CHANNELS, MF_MT_AUDIO_SAMPLES_PER_SECOND, MF_MT_AVG_BITRATE,
    MF_MT_DEFAULT_STRIDE, MF_MT_FIXED_SIZE_SAMPLES, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE,
    MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_MPEG2_PROFILE, MF_MT_PIXEL_ASPECT_RATIO,
    MF_MT_SAMPLE_SIZE, MF_MT_SUBTYPE, MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS,
    MF_SINK_WRITER_DISABLE_THROTTLING, MF_VERSION,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};

use super::win32_ffi::*;
use super::{
    CaptureFrame, CaptureRect, LocalOcrResult, NativeShortcutAction, NativeShortcutBindings,
    PermissionState, PermissionStatusValue, PinCreated, PinImagePayload, PinPatch,
    PlatformCaptureBackend, PlatformError, PlatformResult, RawCaptureFrame, RecordingMode,
    RecordingStarted, RecordingSummary, StartRecordingOptions, WindowRectInfo,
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

/// 单遍扫描将 GDI Top-Down 32-bit BGRA 转为连续 RGBA（省去先 memcpy 再二次原地遍历的整屏带宽开销）
fn copy_bgra_to_rgba(bgra: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; bgra.len()];
    for (src, dst) in bgra.chunks_exact(4).zip(out.chunks_exact_mut(4)) {
        dst[0] = src[2]; // R
        dst[1] = src[1]; // G
        dst[2] = src[0]; // B
        dst[3] = 255; // A
    }
    out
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

fn resize_bgra_bilinear_into(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst: &mut [u8],
    dst_w: u32,
    dst_h: u32,
) {
    if src_w == dst_w && src_h == dst_h {
        let len = dst.len().min(src.len());
        dst[..len].copy_from_slice(&src[..len]);
        return;
    }

    // 8-bit 定点数双线性插值（无逐像素浮点运算，性能提升约 3~4x）
    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let x_step = (((sw as u64) << 16) / (dw.max(1) as u64)) as u32;
    let y_step = (((sh as u64) << 16) / (dh.max(1) as u64)) as u32;
    let max_x = sw.saturating_sub(1);
    let max_y = sh.saturating_sub(1);

    let mut x_coords = Vec::with_capacity(dw);
    for dx in 0..dw {
        let sx_fp = (dx as u32).saturating_mul(x_step);
        let x0 = ((sx_fp >> 16) as usize).min(max_x);
        let x1 = (x0 + 1).min(max_x);
        let fx = (sx_fp >> 8) & 0xFF;
        x_coords.push((x0 * 4, x1 * 4, fx, 256 - fx));
    }

    for dy in 0..dh {
        let sy_fp = (dy as u32).saturating_mul(y_step);
        let y0 = ((sy_fp >> 16) as usize).min(max_y);
        let y1 = (y0 + 1).min(max_y);
        let fy = (sy_fp >> 8) & 0xFF;
        let inv_fy = 256 - fy;

        let row0 = &src[y0 * sw * 4..(y0 + 1) * sw * 4];
        let row1 = &src[y1 * sw * 4..(y1 + 1) * sw * 4];
        let out_row = &mut dst[dy * dw * 4..(dy + 1) * dw * 4];

        for (dx, &(x0o, x1o, fx, inv_fx)) in x_coords.iter().enumerate() {
            let oo = dx * 4;
            let w00 = inv_fx * inv_fy;
            let w10 = fx * inv_fy;
            let w01 = inv_fx * fy;
            let w11 = fx * fy;

            out_row[oo] = ((row0[x0o] as u32 * w00
                + row0[x1o] as u32 * w10
                + row1[x0o] as u32 * w01
                + row1[x1o] as u32 * w11
                + 32768)
                >> 16) as u8;
            out_row[oo + 1] = ((row0[x0o + 1] as u32 * w00
                + row0[x1o + 1] as u32 * w10
                + row1[x0o + 1] as u32 * w01
                + row1[x1o + 1] as u32 * w11
                + 32768)
                >> 16) as u8;
            out_row[oo + 2] = ((row0[x0o + 2] as u32 * w00
                + row0[x1o + 2] as u32 * w10
                + row1[x0o + 2] as u32 * w01
                + row1[x1o + 2] as u32 * w11
                + 32768)
                >> 16) as u8;
            out_row[oo + 3] = ((row0[x0o + 3] as u32 * w00
                + row0[x1o + 3] as u32 * w10
                + row1[x0o + 3] as u32 * w01
                + row1[x1o + 3] as u32 * w11
                + 32768)
                >> 16) as u8;
        }
    }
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
    resize_bgra_bilinear_into(src, src_w, src_h, &mut dst, dst_w, dst_h);
    dst
}

fn encode_rgba_to_png_bytes(width: u32, height: u32, rgba: &[u8]) -> PlatformResult<Vec<u8>> {
    let mut png_bytes = Vec::with_capacity(((width * height) as usize) / 2 + 1024);
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        // 关闭逐行 PNG 预滤波，大幅缩短 2K/4K 截图唤醒 F1 覆盖层的编码耗时
        encoder.set_filter(png::FilterType::NoFilter);
        let mut writer = encoder
            .write_header()
            .map_err(|e| PlatformError::InternalError(format!("PNG header error: {e}")))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| PlatformError::InternalError(format!("PNG encode error: {e}")))?;
    }
    Ok(png_bytes)
}

fn build_thumbnail_data_url(bgra: &[u8], src_w: u32, src_h: u32) -> Option<String> {
    if src_w == 0 || src_h == 0 || bgra.len() < (src_w as usize * src_h as usize * 4) {
        return None;
    }
    let max_dim = 280u32;
    let (tw, th) = if src_w > max_dim || src_h > max_dim {
        let ratio = (max_dim as f32 / src_w.max(src_h) as f32).min(1.0);
        (
            ((src_w as f32 * ratio).round() as u32).max(16),
            ((src_h as f32 * ratio).round() as u32).max(16),
        )
    } else {
        (src_w, src_h)
    };
    let mut thumb = resize_bgra_bilinear(bgra, src_w, src_h, tw, th);
    bgra_to_rgba_in_place(&mut thumb);
    let png = encode_rgba_to_png_bytes(tw, th, &thumb).ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        BASE64_STANDARD.encode(&png)
    ))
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

#[allow(dead_code)]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PinResizeEdge {
    Nw,
    N,
    Ne,
    E,
    Se,
    S,
    Sw,
    W,
}

#[derive(Debug, Clone, Copy)]
struct PinActiveResize {
    edge: PinResizeEdge,
    start_cursor: POINT,
    start_pos_x: i32,
    start_pos_y: i32,
    start_scale: f32,
}

struct PinSharedState {
    orig_width: u32,
    orig_height: u32,
    orig_pbgra: Vec<u8>,
    png_bytes: Vec<u8>,
    pos_x: i32,
    pos_y: i32,
    scale: f32,
    opacity: f32,
    click_through: bool,
    active_resize: Option<PinActiveResize>,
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

const PIN_CMD_COPY: i32 = 1001;
const PIN_CMD_RESET_SCALE: i32 = 1002;
const PIN_CMD_ZOOM_IN: i32 = 1003;
const PIN_CMD_ZOOM_OUT: i32 = 1004;
const PIN_CMD_OPACITY_100: i32 = 1010;
const PIN_CMD_OPACITY_70: i32 = 1011;
const PIN_CMD_OPACITY_40: i32 = 1012;
const PIN_CMD_CLICK_THROUGH: i32 = 1020;
const PIN_CMD_CLOSE_THIS: i32 = 1030;
const PIN_CMD_CLOSE_ALL: i32 = 1031;

unsafe fn append_menu_text(hmenu: HMENU, flags: UINT, id: usize, label: &str) {
    let wide = to_wide_null(label);
    let _ = AppendMenuW(hmenu, flags, id, wide.as_ptr());
}

fn copy_png_bytes_to_win32_clipboard(png_bytes: &[u8]) -> PlatformResult<bool> {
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
                std::ptr::copy_nonoverlapping(dib_buf.as_ptr(), ptr as *mut u8, dib_buf.len());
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

fn read_png_bytes_from_win32_clipboard() -> Option<(u32, u32, Vec<u8>)> {
    unsafe {
        if OpenClipboard(0) == 0 {
            return None;
        }

        let mut result: Option<(u32, u32, Vec<u8>)> = None;

        // 1. 优先读取原生 "PNG" 剪贴板格式
        let png_fmt_name = to_wide_null("PNG");
        let cf_png = RegisterClipboardFormatW(png_fmt_name.as_ptr());
        if cf_png != 0 && IsClipboardFormatAvailable(cf_png) != 0 {
            let h_mem = GetClipboardData(cf_png);
            if h_mem != 0 {
                let size = GlobalSize(h_mem);
                let ptr = GlobalLock(h_mem);
                if !ptr.is_null() && size > 8 {
                    let slice = std::slice::from_raw_parts(ptr as *const u8, size);
                    if let Ok((w, h, _)) = decode_png_to_rgba(slice) {
                        result = Some((w, h, slice.to_vec()));
                    }
                    GlobalUnlock(h_mem);
                }
            }
        }

        // 2. 回退读取标准 CF_DIB 位图（支持外部截图工具或浏览器复制图片）
        if result.is_none() && IsClipboardFormatAvailable(CF_DIB) != 0 {
            let h_dib = GetClipboardData(CF_DIB);
            if h_dib != 0 {
                let size = GlobalSize(h_dib);
                let ptr = GlobalLock(h_dib);
                let hdr_size = std::mem::size_of::<BITMAPINFOHEADER>();
                if !ptr.is_null() && size > hdr_size {
                    let slice = std::slice::from_raw_parts(ptr as *const u8, size);
                    let mut bih = BITMAPINFOHEADER::default();
                    std::ptr::copy_nonoverlapping(
                        slice.as_ptr(),
                        (&mut bih as *mut BITMAPINFOHEADER) as *mut u8,
                        hdr_size,
                    );
                    let w = bih.biWidth;
                    let top_down = bih.biHeight < 0;
                    let h = bih.biHeight.unsigned_abs();
                    let bpp = bih.biBitCount;
                    let offset = (bih.biSize as usize).max(hdr_size);

                    if w > 0
                        && h > 0
                        && w <= 8192
                        && h <= 8192
                        && (bpp == 32 || bpp == 24)
                        && (bih.biCompression == BI_RGB || bih.biCompression == 3)
                    {
                        let extra_masks = if bih.biCompression == 3 && bih.biSize == 40 {
                            12usize
                        } else {
                            0usize
                        };
                        let pixel_start = offset + extra_masks;
                        let row_stride = (((w as usize * bpp as usize) + 31) / 32) * 4;
                        let needed = pixel_start + row_stride * (h as usize);
                        if size >= needed {
                            let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
                            for y in 0..(h as usize) {
                                let src_y = if top_down { y } else { (h as usize) - 1 - y };
                                let src_row = &slice[pixel_start + src_y * row_stride..];
                                let dst_row =
                                    &mut rgba[y * (w as usize) * 4..(y + 1) * (w as usize) * 4];
                                if bpp == 32 {
                                    // 判断 Alpha 通道是否全为 0（部分 Win32 GDI 剪贴板 32位 DIB Alpha 置 0）
                                    for x in 0..(w as usize) {
                                        dst_row[x * 4] = src_row[x * 4 + 2];
                                        dst_row[x * 4 + 1] = src_row[x * 4 + 1];
                                        dst_row[x * 4 + 2] = src_row[x * 4];
                                        dst_row[x * 4 + 3] = src_row[x * 4 + 3];
                                    }
                                } else {
                                    for x in 0..(w as usize) {
                                        dst_row[x * 4] = src_row[x * 3 + 2];
                                        dst_row[x * 4 + 1] = src_row[x * 3 + 1];
                                        dst_row[x * 4 + 2] = src_row[x * 3];
                                        dst_row[x * 4 + 3] = 255;
                                    }
                                }
                            }
                            if bpp == 32 && rgba.chunks_exact(4).all(|px| px[3] == 0) {
                                for px in rgba.chunks_exact_mut(4) {
                                    px[3] = 255;
                                }
                            }
                            if let Ok(png_bytes) = encode_rgba_to_png_bytes(w as u32, h, &rgba) {
                                result = Some((w as u32, h, png_bytes));
                            }
                        }
                    }
                }
                if !ptr.is_null() {
                    GlobalUnlock(h_dib);
                }
            }
        }

        CloseClipboard();
        result
    }
}

unsafe fn show_pin_context_menu(hwnd: HWND) {
    let state_arc = match pin_registry().lock().ok().and_then(|m| m.get(&hwnd).cloned()) {
        Some(arc) => arc,
        None => return,
    };

    let (cur_opacity, cur_click_through) = match state_arc.lock() {
        Ok(st) => (st.opacity, st.click_through),
        Err(_) => return,
    };

    let hmenu = CreatePopupMenu();
    if hmenu == 0 {
        return;
    }

    append_menu_text(hmenu, MF_STRING, PIN_CMD_COPY as usize, "复制图片到剪贴板");
    append_menu_text(hmenu, MF_STRING, PIN_CMD_RESET_SCALE as usize, "重置缩放 (100%)");
    append_menu_text(hmenu, MF_STRING, PIN_CMD_ZOOM_IN as usize, "放大 (+25%)");
    append_menu_text(hmenu, MF_STRING, PIN_CMD_ZOOM_OUT as usize, "缩小 (-25%)");
    let _ = AppendMenuW(hmenu, MF_SEPARATOR, 0, std::ptr::null());

    let flag_100 = if (cur_opacity - 1.0).abs() < 0.08 {
        MF_STRING | MF_CHECKED
    } else {
        MF_STRING
    };
    let flag_70 = if (cur_opacity - 0.7).abs() < 0.08 {
        MF_STRING | MF_CHECKED
    } else {
        MF_STRING
    };
    let flag_40 = if (cur_opacity - 0.4).abs() < 0.08 {
        MF_STRING | MF_CHECKED
    } else {
        MF_STRING
    };
    append_menu_text(hmenu, flag_100, PIN_CMD_OPACITY_100 as usize, "透明度 100%");
    append_menu_text(hmenu, flag_70, PIN_CMD_OPACITY_70 as usize, "透明度 70%");
    append_menu_text(hmenu, flag_40, PIN_CMD_OPACITY_40 as usize, "透明度 40%");
    let _ = AppendMenuW(hmenu, MF_SEPARATOR, 0, std::ptr::null());

    let flag_ct = if cur_click_through {
        MF_STRING | MF_CHECKED
    } else {
        MF_STRING
    };
    append_menu_text(hmenu, flag_ct, PIN_CMD_CLICK_THROUGH as usize, "鼠标穿透");
    let _ = AppendMenuW(hmenu, MF_SEPARATOR, 0, std::ptr::null());

    append_menu_text(hmenu, MF_STRING, PIN_CMD_CLOSE_THIS as usize, "关闭此贴图");
    append_menu_text(hmenu, MF_STRING, PIN_CMD_CLOSE_ALL as usize, "关闭全部贴图");

    let mut pt = POINT::default();
    let _ = GetCursorPos(&mut pt);
    let _ = SetForegroundWindow(hwnd);
    let cmd = TrackPopupMenu(
        hmenu,
        TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
        pt.x,
        pt.y,
        0,
        hwnd,
        std::ptr::null(),
    );
    let _ = DestroyMenu(hmenu);

    match cmd {
        PIN_CMD_COPY => {
            let png_opt = state_arc.lock().ok().map(|st| st.png_bytes.clone());
            if let Some(png_bytes) = png_opt {
                let _ = copy_png_bytes_to_win32_clipboard(&png_bytes);
            }
        }
        PIN_CMD_RESET_SCALE => {
            if let Ok(mut st) = state_arc.lock() {
                st.scale = 1.0;
                repaint_layered_pin(hwnd, &st);
            };
        }
        PIN_CMD_ZOOM_IN => {
            if let Ok(mut st) = state_arc.lock() {
                st.scale = (st.scale + 0.25).clamp(0.25, 3.5);
                repaint_layered_pin(hwnd, &st);
            };
        }
        PIN_CMD_ZOOM_OUT => {
            if let Ok(mut st) = state_arc.lock() {
                st.scale = (st.scale - 0.25).clamp(0.25, 3.5);
                repaint_layered_pin(hwnd, &st);
            };
        }
        PIN_CMD_OPACITY_100 | PIN_CMD_OPACITY_70 | PIN_CMD_OPACITY_40 => {
            let target_op = match cmd {
                PIN_CMD_OPACITY_70 => 0.7,
                PIN_CMD_OPACITY_40 => 0.4,
                _ => 1.0,
            };
            if let Ok(mut st) = state_arc.lock() {
                st.opacity = target_op;
                repaint_layered_pin(hwnd, &st);
            };
        }
        PIN_CMD_CLICK_THROUGH => {
            if let Ok(mut st) = state_arc.lock() {
                st.click_through = !st.click_through;
                sync_pin_click_through_style(hwnd, st.click_through);
                repaint_layered_pin(hwnd, &st);
            };
        }
        PIN_CMD_CLOSE_THIS => {
            DestroyWindow(hwnd);
        }
        PIN_CMD_CLOSE_ALL => {
            let all_hwnds: Vec<HWND> = pin_registry()
                .lock()
                .ok()
                .map(|m| m.keys().copied().collect())
                .unwrap_or_default();
            for h in all_hwnds {
                let _ = PostMessageW(h, WM_CLOSE, 0, 0);
            }
        }
        _ => {}
    }
}

fn hit_test_pin_resize_edge(rect: &RECT, pt: POINT) -> Option<PinResizeEdge> {
    let w = (rect.right - rect.left).max(1);
    let h = (rect.bottom - rect.top).max(1);
    let border = 8.min(w / 4).min(h / 4).max(4);
    let lx = pt.x - rect.left;
    let ly = pt.y - rect.top;
    if lx < 0 || ly < 0 || lx >= w || ly >= h {
        return None;
    }

    let on_left = lx < border;
    let on_right = lx >= w - border;
    let on_top = ly < border;
    let on_bottom = ly >= h - border;

    match (on_left, on_right, on_top, on_bottom) {
        (true, _, true, _) => Some(PinResizeEdge::Nw),
        (_, true, true, _) => Some(PinResizeEdge::Ne),
        (true, _, _, true) => Some(PinResizeEdge::Sw),
        (_, true, _, true) => Some(PinResizeEdge::Se),
        (_, _, true, _) => Some(PinResizeEdge::N),
        (_, _, _, true) => Some(PinResizeEdge::S),
        (true, _, _, _) => Some(PinResizeEdge::W),
        (_, true, _, _) => Some(PinResizeEdge::E),
        _ => None,
    }
}

fn cursor_id_for_pin_edge(edge: Option<PinResizeEdge>) -> usize {
    match edge {
        Some(PinResizeEdge::Nw | PinResizeEdge::Se) => IDC_SIZENWSE_ID,
        Some(PinResizeEdge::Ne | PinResizeEdge::Sw) => IDC_SIZENESW_ID,
        Some(PinResizeEdge::W | PinResizeEdge::E) => IDC_SIZEWE_ID,
        Some(PinResizeEdge::N | PinResizeEdge::S) => IDC_SIZENS_ID,
        None => IDC_SIZEALL_ID,
    }
}

fn compute_pin_drag_resize(
    orig_width: u32,
    orig_height: u32,
    drag: &PinActiveResize,
    cur_pt: POINT,
) -> (f32, i32, i32) {
    let orig_wf = (orig_width as f32).max(1.0);
    let orig_hf = (orig_height as f32).max(1.0);
    let start_w = (orig_wf * drag.start_scale).round().max(24.0);
    let start_h = (orig_hf * drag.start_scale).round().max(24.0);
    let dx = (cur_pt.x - drag.start_cursor.x) as f32;
    let dy = (cur_pt.y - drag.start_cursor.y) as f32;

    let raw_scale = match drag.edge {
        PinResizeEdge::E => (start_w + dx) / orig_wf,
        PinResizeEdge::W => (start_w - dx) / orig_wf,
        PinResizeEdge::S => (start_h + dy) / orig_hf,
        PinResizeEdge::N => (start_h - dy) / orig_hf,
        PinResizeEdge::Se => (((start_w + dx) / orig_wf) + ((start_h + dy) / orig_hf)) * 0.5,
        PinResizeEdge::Nw => (((start_w - dx) / orig_wf) + ((start_h - dy) / orig_hf)) * 0.5,
        PinResizeEdge::Ne => (((start_w + dx) / orig_wf) + ((start_h - dy) / orig_hf)) * 0.5,
        PinResizeEdge::Sw => (((start_w - dx) / orig_wf) + ((start_h + dy) / orig_hf)) * 0.5,
    };

    let new_scale = raw_scale.clamp(0.2, 4.0);
    let new_w = ((orig_wf * new_scale).round() as i32).max(24);
    let new_h = ((orig_hf * new_scale).round() as i32).max(24);
    let sw_i = start_w as i32;
    let sh_i = start_h as i32;

    let new_x = match drag.edge {
        PinResizeEdge::W | PinResizeEdge::Nw | PinResizeEdge::Sw => {
            drag.start_pos_x + (sw_i - new_w)
        }
        PinResizeEdge::E | PinResizeEdge::Ne | PinResizeEdge::Se => drag.start_pos_x,
        PinResizeEdge::N | PinResizeEdge::S => drag.start_pos_x - (new_w - sw_i) / 2,
    };

    let new_y = match drag.edge {
        PinResizeEdge::N | PinResizeEdge::Nw | PinResizeEdge::Ne => {
            drag.start_pos_y + (sh_i - new_h)
        }
        PinResizeEdge::S | PinResizeEdge::Sw | PinResizeEdge::Se => drag.start_pos_y,
        PinResizeEdge::W | PinResizeEdge::E => drag.start_pos_y - (new_h - sh_i) / 2,
    };

    (new_scale, new_x, new_y)
}

unsafe extern "system" fn pin_window_proc(
    hwnd: HWND,
    msg: UINT,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_SETCURSOR => {
            if (lparam & 0xFFFF) == HTCLIENT {
                let mut active_edge = None;
                let state_arc = pin_registry().lock().ok().and_then(|m| m.get(&hwnd).cloned());
                if let Some(ref arc) = state_arc {
                    if let Ok(st) = arc.lock() {
                        active_edge = st.active_resize.map(|r| r.edge);
                    };
                }
                let edge = active_edge.or_else(|| {
                    let mut rect = RECT::default();
                    let mut pt = POINT::default();
                    if GetWindowRect(hwnd, &mut rect) != 0 && GetCursorPos(&mut pt) != 0 {
                        hit_test_pin_resize_edge(&rect, pt)
                    } else {
                        None
                    }
                });
                let cid = cursor_id_for_pin_edge(edge);
                let _ = SetCursor(LoadCursorW(0, cid as *const u16));
                return 1;
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        WM_LBUTTONDOWN => {
            let mut rect = RECT::default();
            let mut pt = POINT::default();
            let hit_edge = if GetWindowRect(hwnd, &mut rect) != 0 && GetCursorPos(&mut pt) != 0 {
                hit_test_pin_resize_edge(&rect, pt)
            } else {
                None
            };

            if let Some(edge) = hit_edge {
                let state_arc = pin_registry().lock().ok().and_then(|m| m.get(&hwnd).cloned());
                if let Some(arc) = state_arc {
                    if let Ok(mut st) = arc.lock() {
                        st.active_resize = Some(PinActiveResize {
                            edge,
                            start_cursor: pt,
                            start_pos_x: st.pos_x,
                            start_pos_y: st.pos_y,
                            start_scale: st.scale,
                        });
                    };
                    let _ = SetCapture(hwnd);
                    let _ = SetCursor(LoadCursorW(0, cursor_id_for_pin_edge(Some(edge)) as *const u16));
                    return 0;
                }
            }

            // 中部点击：原生无延迟窗口拖拽移动
            ReleaseCapture();
            SendMessageW(hwnd, WM_NCLBUTTONDOWN, HTCAPTION, 0);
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
        WM_MOUSEMOVE => {
            let state_arc = pin_registry().lock().ok().and_then(|m| m.get(&hwnd).cloned());
            if let Some(arc) = state_arc {
                if let Ok(mut st) = arc.lock() {
                    if let Some(drag) = st.active_resize {
                        let mut pt = POINT::default();
                        if GetCursorPos(&mut pt) != 0 {
                            let (new_scale, new_x, new_y) =
                                compute_pin_drag_resize(st.orig_width, st.orig_height, &drag, pt);
                            if (st.scale - new_scale).abs() > 0.002
                                || st.pos_x != new_x
                                || st.pos_y != new_y
                            {
                                st.scale = new_scale;
                                st.pos_x = new_x;
                                st.pos_y = new_y;
                                repaint_layered_pin(hwnd, &st);
                            }
                        }
                        return 0;
                    }
                };
            }
            0
        }
        WM_LBUTTONUP | WM_CAPTURECHANGED => {
            let state_arc = pin_registry().lock().ok().and_then(|m| m.get(&hwnd).cloned());
            if let Some(arc) = state_arc {
                if let Ok(mut st) = arc.lock() {
                    st.active_resize = None;
                };
            }
            if msg == WM_LBUTTONUP {
                let _ = ReleaseCapture();
            }
            0
        }
        WM_LBUTTONDBLCLK => {
            // 双击中心区域关闭贴图（在边缘快速点击微调尺寸时不误关）
            let mut rect = RECT::default();
            let mut pt = POINT::default();
            if GetWindowRect(hwnd, &mut rect) != 0
                && GetCursorPos(&mut pt) != 0
                && hit_test_pin_resize_edge(&rect, pt).is_some()
            {
                return 0;
            }
            DestroyWindow(hwnd);
            0
        }
        WM_RBUTTONUP => {
            // 弹出原生 Win32 贴图右键菜单（绝不直接销毁贴图）
            show_pin_context_menu(hwnd);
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
                        st.scale = (st.scale + step * 0.1).clamp(0.2, 4.0);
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
            };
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
                hCursor: 0,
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
// 5. 选框录制引擎：复用 DIB 高速抓屏 + 真实时间戳 + WASAPI 混音 AAC + H.264 硬编 / 流式 GIF
// ============================================================================

const AUDIO_TARGET_RATE: u32 = 48_000;
const AUDIO_TARGET_CHANNELS: u32 = 2;
const MAX_AUDIO_QUEUE_FLOATS: usize = (AUDIO_TARGET_RATE as usize) * 2 * 3 / 2;

struct GdiCaptureBuffer {
    screen_dc: HDC,
    mem_dc: HDC,
    hbmp: HBITMAP,
    old_obj: HGDIOBJ,
    bits_ptr: *mut c_void,
    width: u32,
    height: u32,
}

// GdiCaptureBuffer 仅在 Mutex 互斥保护下跨线程复用 HBITMAP/HDC，绝不并发共享原始指针
unsafe impl Send for GdiCaptureBuffer {}

impl GdiCaptureBuffer {
    fn new(width: u32, height: u32) -> PlatformResult<Self> {
        if width == 0 || height == 0 {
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
                    biWidth: width as LONG,
                    biHeight: -(height as LONG), // Top-Down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    biSizeImage: width * height * 4,
                    ..Default::default()
                },
                bmiColors: [RGBQUAD::default()],
            };
            let mut bits_ptr: *mut c_void = std::ptr::null_mut();
            let hbmp = CreateDIBSection(screen_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, 0, 0);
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
            Ok(Self {
                screen_dc,
                mem_dc,
                hbmp,
                old_obj,
                bits_ptr,
                width,
                height,
            })
        }
    }

    fn capture(&mut self, rect: CaptureRect, include_cursor: bool) -> Option<&[u8]> {
        if rect.width != self.width || rect.height != self.height {
            return None;
        }
        unsafe {
            // 连续录屏使用 SRCCOPY（避免 CAPTUREBLT 触发 DWM 强制同步导致掉帧卡顿）
            let blt_ok = BitBlt(
                self.mem_dc,
                0,
                0,
                rect.width as i32,
                rect.height as i32,
                self.screen_dc,
                rect.x,
                rect.y,
                SRCCOPY,
            );
            if blt_ok == 0 {
                return None;
            }
            if include_cursor {
                let mut ci = CURSORINFO {
                    cbSize: std::mem::size_of::<CURSORINFO>() as DWORD,
                    flags: 0,
                    hCursor: 0,
                    ptScreenPos: POINT::default(),
                };
                if GetCursorInfo(&mut ci) != 0 && (ci.flags & CURSOR_SHOWING) != 0 && ci.hCursor != 0
                {
                    let cx = ci.ptScreenPos.x - rect.x;
                    let cy = ci.ptScreenPos.y - rect.y;
                    let _ = DrawIconEx(self.mem_dc, cx, cy, ci.hCursor, 0, 0, 0, 0, DI_NORMAL);
                }
            }
            let byte_len = (self.width as usize) * (self.height as usize) * 4;
            Some(std::slice::from_raw_parts(
                self.bits_ptr as *const u8,
                byte_len,
            ))
        }
    }

    /// 供 F1 截图复用 HBITMAP/HDC 的单帧抓取：每次现取并立即释放 GetDC(0)（兼容休眠唤醒/显示器热插拔），
    /// 同时附带 CAPTUREBLT 捕获分层窗口内容，避免每次 F1 重新向 GDI 申请几十 MB DIB 内存
    fn capture_layered(&mut self, rect: CaptureRect, include_cursor: bool) -> Option<&[u8]> {
        if rect.width != self.width || rect.height != self.height {
            return None;
        }
        unsafe {
            let fresh_dc = GetDC(0);
            if fresh_dc == 0 {
                return None;
            }
            let blt_ok = BitBlt(
                self.mem_dc,
                0,
                0,
                rect.width as i32,
                rect.height as i32,
                fresh_dc,
                rect.x,
                rect.y,
                SRCCOPY | CAPTUREBLT,
            );
            ReleaseDC(0, fresh_dc);
            if blt_ok == 0 {
                return None;
            }
            if include_cursor {
                let mut ci = CURSORINFO {
                    cbSize: std::mem::size_of::<CURSORINFO>() as DWORD,
                    flags: 0,
                    hCursor: 0,
                    ptScreenPos: POINT::default(),
                };
                if GetCursorInfo(&mut ci) != 0 && (ci.flags & CURSOR_SHOWING) != 0 && ci.hCursor != 0
                {
                    let cx = ci.ptScreenPos.x - rect.x;
                    let cy = ci.ptScreenPos.y - rect.y;
                    let _ = DrawIconEx(self.mem_dc, cx, cy, ci.hCursor, 0, 0, 0, 0, DI_NORMAL);
                }
            }
            let byte_len = (self.width as usize) * (self.height as usize) * 4;
            Some(std::slice::from_raw_parts(
                self.bits_ptr as *const u8,
                byte_len,
            ))
        }
    }
}

impl Drop for GdiCaptureBuffer {
    fn drop(&mut self) {
        unsafe {
            if self.mem_dc != 0 {
                if self.old_obj != 0 {
                    SelectObject(self.mem_dc, self.old_obj);
                }
                if self.hbmp != 0 {
                    DeleteObject(self.hbmp);
                }
                DeleteDC(self.mem_dc);
            }
            if self.screen_dc != 0 {
                ReleaseDC(0, self.screen_dc);
            }
        }
    }
}

struct RecordingClock {
    started_at: Instant,
    paused_since: Option<Instant>,
    total_paused: Duration,
}

impl RecordingClock {
    fn new() -> Self {
        Self {
            started_at: Instant::now(),
            paused_since: None,
            total_paused: Duration::ZERO,
        }
    }

    fn sync_pause(&mut self, paused: bool) -> bool {
        if paused {
            if self.paused_since.is_none() {
                self.paused_since = Some(Instant::now());
            }
            true
        } else {
            if let Some(p_start) = self.paused_since.take() {
                self.total_paused += p_start.elapsed();
            }
            false
        }
    }

    fn active_elapsed(&self) -> Duration {
        let paused_extra = self
            .paused_since
            .map(|p| p.elapsed())
            .unwrap_or(Duration::ZERO);
        self.started_at
            .elapsed()
            .saturating_sub(self.total_paused + paused_extra)
    }

    fn active_elapsed_hns(&self) -> i64 {
        (self.active_elapsed().as_nanos() / 100) as i64
    }
}

struct CoTaskMemGuard(*mut c_void);

impl Drop for CoTaskMemGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CoTaskMemFree(Some(self.0 as *const c_void));
            }
        }
    }
}

fn parse_wave_format(fmt_ptr: *const WAVEFORMATEX) -> (u32, u16, u16, u16, bool) {
    unsafe {
        let wf = &*fmt_ptr;
        let sample_rate = wf.nSamplesPerSec.max(8_000);
        let channels = wf.nChannels.max(1);
        let bits = wf.wBitsPerSample.max(8);
        let block_align = wf.nBlockAlign.max(channels * (bits / 8));
        let tag = wf.wFormatTag;

        let is_float = if tag == 3 {
            true
        } else if tag == 0xFFFE && wf.cbSize >= 22 {
            // 读取 WAVEFORMATEXTENSIBLE 偏移 24..28 处的 SubFormat GUID Data1（3 = IEEE Float, 1 = PCM）
            let raw = std::slice::from_raw_parts(fmt_ptr as *const u8, 40);
            let data1 = u32::from_le_bytes([raw[24], raw[25], raw[26], raw[27]]);
            data1 == 3
        } else {
            false
        };

        (sample_rate, channels, bits, block_align, is_float)
    }
}

fn convert_audio_packet_to_stereo_48k_f32(
    data: &[u8],
    num_frames: usize,
    src_rate: u32,
    channels: usize,
    bits: u16,
    block_align: usize,
    is_float: bool,
) -> Vec<f32> {
    if num_frames == 0 || channels == 0 || block_align == 0 {
        return Vec::new();
    }

    let bytes_per_sample = (bits as usize / 8).max(1);
    let mut stereo_src = Vec::with_capacity(num_frames * 2);

    for frame_idx in 0..num_frames {
        let frame_base = frame_idx * block_align;
        if frame_base + block_align > data.len() {
            break;
        }
        let read_sample = |ch: usize| -> f32 {
            let offset = frame_base + ch * bytes_per_sample;
            if offset + bytes_per_sample > data.len() {
                return 0.0;
            }
            if is_float && bits == 32 {
                let s = f32::from_le_bytes([
                    data[offset],
                    data[offset + 1],
                    data[offset + 2],
                    data[offset + 3],
                ]);
                if s.is_finite() {
                    s.clamp(-1.0, 1.0)
                } else {
                    0.0
                }
            } else if bits == 16 {
                let s = i16::from_le_bytes([data[offset], data[offset + 1]]);
                (s as f32) / 32768.0
            } else if bits == 24 {
                let raw = ((data[offset] as i32) << 8)
                    | ((data[offset + 1] as i32) << 16)
                    | ((data[offset + 2] as i32) << 24);
                (raw as f32) / 2_147_483_648.0
            } else if bits == 32 {
                let s = i32::from_le_bytes([
                    data[offset],
                    data[offset + 1],
                    data[offset + 2],
                    data[offset + 3],
                ]);
                (s as f32) / 2_147_483_648.0
            } else if bits == 8 {
                ((data[offset] as f32) - 128.0) / 128.0
            } else {
                0.0
            }
        };

        let left = read_sample(0);
        let right = if channels >= 2 {
            read_sample(1)
        } else {
            left
        };
        stereo_src.push(left);
        stereo_src.push(right);
    }

    let in_frames = stereo_src.len() / 2;
    if in_frames == 0 {
        return Vec::new();
    }
    if src_rate == AUDIO_TARGET_RATE {
        return stereo_src;
    }

    let out_frames = (((in_frames as u64) * (AUDIO_TARGET_RATE as u64)) / (src_rate as u64))
        .max(1) as usize;
    let mut out = Vec::with_capacity(out_frames * 2);
    let ratio = (in_frames as f64) / (out_frames as f64);

    for i in 0..out_frames {
        let pos = (i as f64) * ratio;
        let idx0 = (pos.floor() as usize).min(in_frames - 1);
        let idx1 = (idx0 + 1).min(in_frames - 1);
        let frac = (pos - idx0 as f64) as f32;

        let l = stereo_src[idx0 * 2] * (1.0 - frac) + stereo_src[idx1 * 2] * frac;
        let r = stereo_src[idx0 * 2 + 1] * (1.0 - frac) + stereo_src[idx1 * 2 + 1] * frac;
        out.push(l);
        out.push(r);
    }
    out
}

fn spawn_wasapi_capture_thread(
    is_loopback: bool,
    stop_flag: Arc<AtomicBool>,
    tx: mpsc::Sender<Vec<f32>>,
) -> JoinHandle<()> {
    let name = if is_loopback {
        "snaplite-wasapi-loopback"
    } else {
        "snaplite-wasapi-mic"
    };
    thread::Builder::new()
        .name(name.into())
        .spawn(move || unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let _ = (|| -> windows::core::Result<()> {
                let enumerator: IMMDeviceEnumerator =
                    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
                let data_flow = if is_loopback { eRender } else { eCapture };
                let device: IMMDevice = enumerator.GetDefaultAudioEndpoint(data_flow, eConsole)?;
                let audio_client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
                let fmt_ptr: *mut WAVEFORMATEX = audio_client.GetMixFormat()?;
                let _fmt_guard = CoTaskMemGuard(fmt_ptr as *mut c_void);

                let (src_rate, channels, bits, block_align, is_float) = parse_wave_format(fmt_ptr);
                let stream_flags = if is_loopback {
                    AUDCLNT_STREAMFLAGS_LOOPBACK
                } else {
                    0u32
                };

                audio_client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    stream_flags,
                    2_000_000, // 200ms 缓冲
                    0,
                    fmt_ptr,
                    None,
                )?;
                let capture_client: IAudioCaptureClient = audio_client.GetService()?;
                audio_client.Start()?;

                while !stop_flag.load(Ordering::Relaxed) {
                    let mut packet_len = capture_client.GetNextPacketSize().unwrap_or(0);
                    let mut drained_any = false;

                    while packet_len > 0 && !stop_flag.load(Ordering::Relaxed) {
                        drained_any = true;
                        let mut data_ptr: *mut u8 = std::ptr::null_mut();
                        let mut num_frames: u32 = 0;
                        let mut flags: u32 = 0;
                        if capture_client
                            .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
                            .is_err()
                        {
                            break;
                        }

                        if num_frames > 0 {
                            let stereo = if (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0
                                || data_ptr.is_null()
                            {
                                let out_frames = (((num_frames as u64)
                                    * (AUDIO_TARGET_RATE as u64))
                                    / (src_rate as u64))
                                    .max(1) as usize;
                                vec![0.0f32; out_frames * 2]
                            } else {
                                let byte_len = (num_frames as usize) * (block_align as usize);
                                let slice = std::slice::from_raw_parts(data_ptr, byte_len);
                                convert_audio_packet_to_stereo_48k_f32(
                                    slice,
                                    num_frames as usize,
                                    src_rate,
                                    channels as usize,
                                    bits,
                                    block_align as usize,
                                    is_float,
                                )
                            };
                            if !stereo.is_empty() && tx.send(stereo).is_err() {
                                let _ = capture_client.ReleaseBuffer(num_frames);
                                let _ = audio_client.Stop();
                                return Ok(());
                            }
                        }

                        let _ = capture_client.ReleaseBuffer(num_frames);
                        packet_len = capture_client.GetNextPacketSize().unwrap_or(0);
                    }

                    if !drained_any {
                        thread::sleep(Duration::from_millis(10));
                    }
                }

                let _ = audio_client.Stop();
                Ok(())
            })();
            CoUninitialize();
        })
        .expect("Failed to spawn WASAPI capture thread")
}

fn drain_audio_channel(rx: &mpsc::Receiver<Vec<f32>>, buf: &mut VecDeque<f32>, drop_data: bool) {
    while let Ok(chunk) = rx.try_recv() {
        if !drop_data {
            buf.extend(chunk);
        }
    }
    if !drop_data && buf.len() > MAX_AUDIO_QUEUE_FLOATS {
        let excess = buf.len() - MAX_AUDIO_QUEUE_FLOATS;
        buf.drain(0..excess);
    }
}

unsafe fn write_audio_pcm_sample(
    writer: &IMFSinkWriter,
    audio_stream_index: u32,
    audio_frames_written: &mut u64,
    needed_frames: usize,
    loopback_buf: &mut VecDeque<f32>,
    mic_buf: &mut VecDeque<f32>,
) {
    if needed_frames == 0 {
        return;
    }
    let sample_count = needed_frames * (AUDIO_TARGET_CHANNELS as usize);
    let cb_buffer = (sample_count * 2) as u32;

    let Ok(media_buf): Result<IMFMediaBuffer, _> = MFCreateMemoryBuffer(cb_buffer) else {
        return;
    };
    let mut dst_ptr: *mut u8 = std::ptr::null_mut();
    if media_buf.Lock(&mut dst_ptr, None, None).is_err() {
        return;
    }

    let out_i16 = std::slice::from_raw_parts_mut(dst_ptr as *mut i16, sample_count);
    for out in out_i16.iter_mut() {
        let l_val = loopback_buf.pop_front().unwrap_or(0.0);
        let m_val = mic_buf.pop_front().unwrap_or(0.0);
        let mixed = (l_val + m_val).clamp(-1.0, 1.0);
        *out = (mixed * 32767.0) as i16;
    }

    let _ = media_buf.Unlock();
    let _ = media_buf.SetCurrentLength(cb_buffer);

    let Ok(sample): Result<IMFSample, _> = MFCreateSample() else {
        return;
    };
    let pts_hns = ((*audio_frames_written as i128) * 10_000_000 / (AUDIO_TARGET_RATE as i128)) as i64;
    let dur_hns = ((needed_frames as i128) * 10_000_000 / (AUDIO_TARGET_RATE as i128)).max(1) as i64;

    if sample.AddBuffer(&media_buf).is_ok()
        && sample.SetSampleTime(pts_hns).is_ok()
        && sample.SetSampleDuration(dur_hns).is_ok()
        && writer.WriteSample(audio_stream_index, &sample).is_ok()
    {
        *audio_frames_written += needed_frames as u64;
    }
}

fn resolve_mp4_bitrate(out_w: u32, out_h: u32, fps: u32, preset: Option<&str>) -> u32 {
    let pixels_per_sec = out_w as u64 * out_h as u64 * fps as u64;
    match preset.unwrap_or("high") {
        "standard" => (pixels_per_sec / 10).clamp(1_500_000, 4_000_000) as u32,
        "lossless-like" => (pixels_per_sec / 3).clamp(6_000_000, 18_000_000) as u32,
        _ => (pixels_per_sec / 5).clamp(2_500_000, 10_000_000) as u32,
    }
}

unsafe fn create_mp4_sink_writer(output_path: &PathBuf) -> Result<IMFSinkWriter, String> {
    let wide_url = to_wide_null(&output_path.to_string_lossy());

    // 1. 首选启用硬件编码加速 + 禁用节流
    let mut hw_attrs: Option<IMFAttributes> = None;
    if MFCreateAttributes(&mut hw_attrs, 2).is_ok() {
        if let Some(ref attrs) = hw_attrs {
            let _ = attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);
            let _ = attrs.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1);
            if let Ok(writer) = MFCreateSinkWriterFromURL(
                PCWSTR(wide_url.as_ptr()),
                None::<&IMFByteStream>,
                Some(attrs),
            ) {
                return Ok(writer);
            }
        }
    }

    // 2. 回退：仅禁用节流（使用微软纯软 H.264 MFT，兼容老显卡/虚拟机）
    let mut sw_attrs: Option<IMFAttributes> = None;
    if MFCreateAttributes(&mut sw_attrs, 1).is_ok() {
        if let Some(ref attrs) = sw_attrs {
            let _ = attrs.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1);
            if let Ok(writer) = MFCreateSinkWriterFromURL(
                PCWSTR(wide_url.as_ptr()),
                None::<&IMFByteStream>,
                Some(attrs),
            ) {
                return Ok(writer);
            }
        }
    }

    // 3. 兜底无属性创建
    MFCreateSinkWriterFromURL(
        PCWSTR(wide_url.as_ptr()),
        None::<&IMFByteStream>,
        None::<&IMFAttributes>,
    )
    .map_err(|e| format!("MFCreateSinkWriterFromURL failed: {e}"))
}

unsafe fn write_video_frame_sample(
    writer: &IMFSinkWriter,
    stream_index: u32,
    bottom_up_bgra: &[u8],
    cb_buffer: u32,
    pts_hns: i64,
    dur_hns: i64,
) -> Result<(), String> {
    let media_buf: IMFMediaBuffer =
        MFCreateMemoryBuffer(cb_buffer).map_err(|e| format!("MFCreateMemoryBuffer failed: {e}"))?;
    let mut dst_ptr: *mut u8 = std::ptr::null_mut();
    media_buf
        .Lock(&mut dst_ptr, None, None)
        .map_err(|e| format!("Buffer Lock failed: {e}"))?;
    std::ptr::copy_nonoverlapping(bottom_up_bgra.as_ptr(), dst_ptr, cb_buffer as usize);
    media_buf.Unlock().map_err(|e| e.to_string())?;
    media_buf
        .SetCurrentLength(cb_buffer)
        .map_err(|e| e.to_string())?;

    let sample: IMFSample = MFCreateSample().map_err(|e| format!("MFCreateSample: {e}"))?;
    sample.AddBuffer(&media_buf).map_err(|e| e.to_string())?;
    sample.SetSampleTime(pts_hns).map_err(|e| e.to_string())?;
    sample
        .SetSampleDuration(dur_hns.max(1))
        .map_err(|e| e.to_string())?;

    writer
        .WriteSample(stream_index, &sample)
        .map_err(|e| format!("WriteSample failed: {e}"))?;
    Ok(())
}

fn flip_bgra_top_down_to_bottom_up(src: &[u8], dst: &mut [u8], w: u32, h: u32) {
    let stride = (w as usize) * 4;
    let rows = h as usize;
    for row in 0..rows {
        let src_start = row * stride;
        let dst_start = (rows - 1 - row) * stride;
        dst[dst_start..dst_start + stride].copy_from_slice(&src[src_start..src_start + stride]);
    }
}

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
    first_frame_thumb: Arc<Mutex<Option<String>>>,
    worker: Option<JoinHandle<Result<(), String>>>,
}

fn run_streaming_gif_recorder(
    options: StartRecordingOptions,
    out_w: u32,
    out_h: u32,
    output_path: PathBuf,
    paused_flag: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
    first_frame_thumb: Arc<Mutex<Option<String>>>,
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
    let default_delay_cs = ((100 / fps).max(2)) as u16;
    let mut capturer =
        GdiCaptureBuffer::new(options.rect.width, options.rect.height).map_err(|e| e.to_string())?;
    let mut scaled_buf = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
    let mut clock = RecordingClock::new();
    let mut pending_frame: Option<(i64, Vec<u8>)> = None;
    let mut thumb_saved = false;
    let mut frames_written: u64 = 0;

    while !stop_flag.load(Ordering::Relaxed) {
        let tick_start = Instant::now();
        let is_paused = clock.sync_pause(paused_flag.load(Ordering::Relaxed));

        if !is_paused {
            if let Some(bgra) = capturer.capture(options.rect, options.show_cursor) {
                let now_hns = clock.active_elapsed_hns();
                if !thumb_saved {
                    if let Some(url) = build_thumbnail_data_url(bgra, options.rect.width, options.rect.height) {
                        if let Ok(mut g) = first_frame_thumb.lock() {
                            *g = Some(url);
                        }
                    }
                    thumb_saved = true;
                }

                resize_bgra_bilinear_into(
                    bgra,
                    options.rect.width,
                    options.rect.height,
                    &mut scaled_buf,
                    out_w,
                    out_h,
                );
                let mut rgba = scaled_buf.clone();
                bgra_to_rgba_in_place(&mut rgba);

                // 1 帧前瞻缓冲：按真实时间差计算 GIF frame.delay，彻底杜绝播放加速
                if let Some((prev_hns, mut prev_rgba)) = pending_frame.replace((now_hns, rgba)) {
                    let delta_ms = ((now_hns - prev_hns).max(0) / 10_000) as u64;
                    let delay_cs = ((delta_ms + 5) / 10).clamp(2, 6000) as u16;
                    let mut frame =
                        gif::Frame::from_rgba_speed(out_w as u16, out_h as u16, &mut prev_rgba, 12);
                    frame.delay = delay_cs;
                    encoder
                        .write_frame(&frame)
                        .map_err(|e| format!("Write GIF frame failed: {e}"))?;
                    frames_written += 1;
                }
            }
        }

        let elapsed = tick_start.elapsed();
        if elapsed < frame_interval {
            thread::sleep(frame_interval - elapsed);
        }
    }

    // 刷入最后一帧
    if let Some((prev_hns, mut last_rgba)) = pending_frame.take() {
        let end_hns = clock.active_elapsed_hns();
        let delta_ms = ((end_hns - prev_hns).max(0) / 10_000) as u64;
        let delay_cs = if delta_ms > 0 {
            ((delta_ms + 5) / 10).clamp(2, 6000) as u16
        } else {
            default_delay_cs
        };
        let mut frame =
            gif::Frame::from_rgba_speed(out_w as u16, out_h as u16, &mut last_rgba, 12);
        frame.delay = delay_cs;
        let _ = encoder.write_frame(&frame);
        frames_written += 1;
    }

    drop(encoder);
    if frames_written == 0 {
        let _ = fs::remove_file(&output_path);
        return Err("未能捕获到有效 GIF 画面帧，请重试".into());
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
    first_frame_thumb: Arc<Mutex<Option<String>>>,
) -> Result<(), String> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)
            .map_err(|e| format!("MFStartup failed: {e}"))?;

        let record_res = (|| -> Result<(), String> {
            let writer = create_mp4_sink_writer(&output_path)?;

            let fps = options.fps.clamp(15, 60);
            let bitrate =
                resolve_mp4_bitrate(out_w, out_h, fps, options.mp4_bitrate_preset.as_deref());
            let packed_size = ((out_w as u64) << 32) | (out_h as u64);
            let packed_fps = ((fps as u64) << 32) | 1u64;
            let packed_par = (1u64 << 32) | 1u64;
            let stride = out_w * 4;
            let cb_buffer = out_w * out_h * 4;

            // 输出 H.264 视频流（Main Profile 77，兼容 Windows 播放器、微信、浏览器、VLC、QuickTime）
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
            let _ = out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, 77);

            let video_stream_index = writer
                .AddStream(&out_type)
                .map_err(|e| format!("AddStream H.264 failed: {e}"))?;

            // 输入 RGB32 (Bottom-Up BGRA) 像素流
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
            // 输入缓冲已通过 flip_bgra_top_down_to_bottom_up 转为 Bottom-Up，MF_MT_DEFAULT_STRIDE 须为负值与标准 RGB32 约定一致
            let neg_stride = (-(stride as i32)) as u32;
            let _ = in_type.SetUINT32(&MF_MT_DEFAULT_STRIDE, neg_stride);
            let _ = in_type.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1);
            let _ = in_type.SetUINT32(&MF_MT_FIXED_SIZE_SAMPLES, 1);
            let _ = in_type.SetUINT32(&MF_MT_SAMPLE_SIZE, cb_buffer);

            writer
                .SetInputMediaType(video_stream_index, &in_type, None::<&IMFAttributes>)
                .map_err(|e| format!("SetInputMediaType video failed: {e}"))?;

            // 可选 AAC 音频流（WASAPI 系统声音环回 + 麦克风实时混音，192kbps 48kHz 立体声）
            let audio_stream_index: Option<u32> = if options.record_audio {
                let try_add_audio = || -> windows::core::Result<u32> {
                    let a_out: IMFMediaType = MFCreateMediaType()?;
                    a_out.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
                    a_out.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC)?;
                    a_out.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
                    a_out.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, AUDIO_TARGET_RATE)?;
                    a_out.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, AUDIO_TARGET_CHANNELS)?;
                    a_out.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 24_000)?; // 192 kbps
                    let a_idx = writer.AddStream(&a_out)?;

                    let a_in: IMFMediaType = MFCreateMediaType()?;
                    a_in.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
                    a_in.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
                    a_in.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
                    a_in.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, AUDIO_TARGET_RATE)?;
                    a_in.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, AUDIO_TARGET_CHANNELS)?;
                    a_in.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, AUDIO_TARGET_CHANNELS * 2)?;
                    a_in.SetUINT32(
                        &MF_MT_AUDIO_AVG_BYTES_PER_SECOND,
                        AUDIO_TARGET_RATE * AUDIO_TARGET_CHANNELS * 2,
                    )?;
                    writer.SetInputMediaType(a_idx, &a_in, None::<&IMFAttributes>)?;
                    Ok(a_idx)
                };
                try_add_audio().ok()
            } else {
                None
            };

            writer
                .BeginWriting()
                .map_err(|e| format!("BeginWriting failed: {e}"))?;

            // 启动 WASAPI 环回与麦克风采集线程（若无对应设备将自动静默降级，绝不中断录制）
            let (audio_stop_flag, loopback_rx, mic_rx, audio_threads) =
                if audio_stream_index.is_some() {
                    let a_stop = Arc::new(AtomicBool::new(false));
                    let (lb_tx, lb_rx) = mpsc::channel::<Vec<f32>>();
                    let (mc_tx, mc_rx) = mpsc::channel::<Vec<f32>>();
                    let t_lb = spawn_wasapi_capture_thread(true, Arc::clone(&a_stop), lb_tx);
                    let t_mc = spawn_wasapi_capture_thread(false, Arc::clone(&a_stop), mc_tx);
                    (Some(a_stop), Some(lb_rx), Some(mc_rx), vec![t_lb, t_mc])
                } else {
                    (None, None, None, Vec::new())
                };

            let mut capturer = GdiCaptureBuffer::new(options.rect.width, options.rect.height)
                .map_err(|e| e.to_string())?;
            let exact_size = options.rect.width == out_w && options.rect.height == out_h;
            let mut scaled_buf = if exact_size {
                Vec::new()
            } else {
                vec![0u8; cb_buffer as usize]
            };

            let nominal_frame_hns: i64 = (10_000_000 / fps) as i64;
            let min_step_hns: i64 = 10_000; // 1ms 严格单调递增保护
            let frame_interval = Duration::from_nanos(1_000_000_000u64 / fps as u64);

            let mut clock = RecordingClock::new();
            let mut last_pts_hns: i64 = -1;
            let mut pending_frame: Option<(i64, Vec<u8>)> = None;
            let mut recycle_buf: Option<Vec<u8>> = None;
            let mut thumb_saved = false;
            let mut frames_written: u64 = 0;
            let mut write_err: Option<String> = None;

            let mut loopback_buf: VecDeque<f32> = VecDeque::new();
            let mut mic_buf: VecDeque<f32> = VecDeque::new();
            let mut audio_frames_written: u64 = 0;

            while !stop_flag.load(Ordering::Relaxed) {
                let tick_start = Instant::now();
                let is_paused = clock.sync_pause(paused_flag.load(Ordering::Relaxed));

                // 排空音频队列；暂停期间丢弃数据避免恢复后音画错位
                if let Some(ref rx) = loopback_rx {
                    drain_audio_channel(rx, &mut loopback_buf, is_paused);
                }
                if let Some(ref rx) = mic_rx {
                    drain_audio_channel(rx, &mut mic_buf, is_paused);
                }

                if !is_paused {
                    if let Some(bgra) = capturer.capture(options.rect, options.show_cursor) {
                        if !thumb_saved {
                            if let Some(url) = build_thumbnail_data_url(
                                bgra,
                                options.rect.width,
                                options.rect.height,
                            ) {
                                if let Ok(mut g) = first_frame_thumb.lock() {
                                    *g = Some(url);
                                }
                            }
                            thumb_saved = true;
                        }

                        let mut pts_hns = clock.active_elapsed_hns();
                        if last_pts_hns < 0 {
                            pts_hns = 0;
                        } else if pts_hns <= last_pts_hns {
                            pts_hns = last_pts_hns + min_step_hns;
                        }
                        last_pts_hns = pts_hns;

                        // 双缓冲复用，录屏全程 0 次大块堆内存反复分配
                        let mut bottom_up = recycle_buf
                            .take()
                            .unwrap_or_else(|| vec![0u8; cb_buffer as usize]);
                        if exact_size {
                            flip_bgra_top_down_to_bottom_up(bgra, &mut bottom_up, out_w, out_h);
                        } else {
                            resize_bgra_bilinear_into(
                                bgra,
                                options.rect.width,
                                options.rect.height,
                                &mut scaled_buf,
                                out_w,
                                out_h,
                            );
                            flip_bgra_top_down_to_bottom_up(
                                &scaled_buf,
                                &mut bottom_up,
                                out_w,
                                out_h,
                            );
                        }

                        // 1 帧前瞻缓冲：用前后帧真实时间差作为 duration，彻底根治播放过快问题
                        if let Some((prev_pts, prev_buf)) =
                            pending_frame.replace((pts_hns, bottom_up))
                        {
                            let dur_hns = (pts_hns - prev_pts).max(min_step_hns);
                            let res = write_video_frame_sample(
                                &writer,
                                video_stream_index,
                                &prev_buf,
                                cb_buffer,
                                prev_pts,
                                dur_hns,
                            );
                            recycle_buf = Some(prev_buf);
                            if let Err(e) = res {
                                write_err = Some(e);
                                break;
                            }
                            frames_written += 1;
                        }
                    }

                    // 将音频采样严格对齐同一单调时钟写入（无声音期间自动补静音，避免 AAC 流断层）
                    if let Some(a_idx) = audio_stream_index {
                        let target_frames = ((clock.active_elapsed().as_nanos()
                            * (AUDIO_TARGET_RATE as u128))
                            / 1_000_000_000) as u64;
                        let needed = target_frames.saturating_sub(audio_frames_written) as usize;
                        if needed >= 480 {
                            write_audio_pcm_sample(
                                &writer,
                                a_idx,
                                &mut audio_frames_written,
                                needed,
                                &mut loopback_buf,
                                &mut mic_buf,
                            );
                        }
                    }
                }

                let elapsed = tick_start.elapsed();
                if elapsed < frame_interval {
                    thread::sleep(frame_interval - elapsed);
                }
            }

            // 停止音频线程
            if let Some(a_stop) = audio_stop_flag {
                a_stop.store(true, Ordering::Relaxed);
            }
            for t in audio_threads {
                let _ = t.join();
            }

            // 刷入最后 1 帧视频
            if write_err.is_none() {
                if let Some((prev_pts, last_buf)) = pending_frame.take() {
                    let end_hns = clock.active_elapsed_hns();
                    let dur_hns = (end_hns - prev_pts).clamp(nominal_frame_hns, 2_000_000);
                    if let Err(e) = write_video_frame_sample(
                        &writer,
                        video_stream_index,
                        &last_buf,
                        cb_buffer,
                        prev_pts,
                        dur_hns,
                    ) {
                        write_err = Some(e);
                    } else {
                        frames_written += 1;
                    }
                }
            }

            // 刷入尾段音频对齐总时长
            if write_err.is_none() {
                if let (Some(a_idx), Some(ref lb_rx), Some(ref mc_rx)) =
                    (audio_stream_index, &loopback_rx, &mic_rx)
                {
                    drain_audio_channel(lb_rx, &mut loopback_buf, false);
                    drain_audio_channel(mc_rx, &mut mic_buf, false);
                    let target_frames = ((clock.active_elapsed().as_nanos()
                        * (AUDIO_TARGET_RATE as u128))
                        / 1_000_000_000) as u64;
                    let needed = target_frames.saturating_sub(audio_frames_written) as usize;
                    if needed > 0 {
                        write_audio_pcm_sample(
                            &writer,
                            a_idx,
                            &mut audio_frames_written,
                            needed,
                            &mut loopback_buf,
                            &mut mic_buf,
                        );
                    }
                }
            }

            // 无论中途是否发生写入异常，只要已写入帧就强制调用 Finalize 保证 MP4 索引头合法
            if frames_written > 0 {
                writer
                    .Finalize()
                    .map_err(|e| format!("Finalize MP4 SinkWriter failed: {e}"))?;
            } else {
                drop(writer);
                let _ = fs::remove_file(&output_path);
                if let Some(err) = write_err {
                    return Err(err);
                }
                return Err("未能捕获到有效视频画面帧，已清理空文件".into());
            }

            if let Some(err) = write_err {
                return Err(err);
            }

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
    /// 可复用的全屏/区域 GDI DIB 抓取缓冲：尺寸匹配时零分配直接 BitBlt，省去每次 F1 申请几十 MB DIB
    screen_capture_buf: Mutex<Option<GdiCaptureBuffer>>,
}

impl WindowsCaptureBackend {
    pub fn new() -> Self {
        Self {
            id_seq: AtomicU64::new(1),
            pins: Mutex::new(HashMap::new()),
            recordings: Mutex::new(HashMap::new()),
            screen_capture_buf: Mutex::new(None),
        }
    }

    fn next_id(&self, prefix: &str) -> String {
        let seq = self.id_seq.fetch_add(1, Ordering::Relaxed);
        format!("{prefix}_{seq}")
    }

    fn resolve_target_rect(rect: Option<CaptureRect>) -> CaptureRect {
        unsafe {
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
        }
    }

    fn capture_rect_rgba_reusing_buffer(&self, target: CaptureRect) -> PlatformResult<Vec<u8>> {
        if target.width == 0 || target.height == 0 {
            return Err(PlatformError::InvalidArgument(
                "Capture width and height must be > 0".into(),
            ));
        }

        let mut guard = self
            .screen_capture_buf
            .lock()
            .map_err(|e| PlatformError::InternalError(e.to_string()))?;

        let needs_alloc = match guard.as_ref() {
            Some(buf) => buf.width != target.width || buf.height != target.height,
            None => true,
        };
        if needs_alloc {
            *guard = Some(GdiCaptureBuffer::new(target.width, target.height)?);
        }

        if let Some(buf) = guard.as_mut() {
            if let Some(bgra) = buf.capture_layered(target, false) {
                return Ok(copy_bgra_to_rgba(bgra));
            }
        }

        // 若因桌面切换/DPI 变更导致旧 DIB 失效，重建缓冲重试一次
        let mut fresh = GdiCaptureBuffer::new(target.width, target.height)?;
        let rgba = fresh
            .capture_layered(target, false)
            .map(copy_bgra_to_rgba)
            .ok_or_else(|| PlatformError::InternalError("BitBlt failed".into()))?;
        *guard = Some(fresh);
        Ok(rgba)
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

    fn capture_screen_raw(&self, rect: Option<CaptureRect>) -> PlatformResult<RawCaptureFrame> {
        let target = Self::resolve_target_rect(rect);
        let rgba = self.capture_rect_rgba_reusing_buffer(target)?;
        let scale_factor = query_system_scale_factor();

        Ok(RawCaptureFrame {
            rgba,
            width: target.width,
            height: target.height,
            scale_factor,
            origin_x: target.x,
            origin_y: target.y,
            captured_at: now_epoch_ms(),
        })
    }

    fn capture_screen(&self, rect: Option<CaptureRect>) -> PlatformResult<CaptureFrame> {
        let raw = self.capture_screen_raw(rect)?;
        let png_bytes = encode_rgba_to_png_bytes(raw.width, raw.height, &raw.rgba)?;
        let data_url = format!(
            "data:image/png;base64,{}",
            BASE64_STANDARD.encode(&png_bytes)
        );

        Ok(CaptureFrame {
            data_url,
            width: raw.width,
            height: raw.height,
            scale_factor: raw.scale_factor,
            origin_x: raw.origin_x,
            origin_y: raw.origin_y,
            captured_at: raw.captured_at,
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
            png_bytes: raw_bytes,
            pos_x: payload.rect.x,
            pos_y: payload.rect.y,
            scale: payload.scale.unwrap_or(1.0).clamp(0.2, 4.0),
            opacity: payload.opacity.unwrap_or(1.0).clamp(0.15, 1.0),
            click_through: false,
            active_resize: None,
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
                if let Ok(profile) = std::env::var("USERPROFILE") {
                    let sub = match options.mode {
                        RecordingMode::Mp4 => "Videos",
                        RecordingMode::Gif => "Pictures",
                    };
                    return PathBuf::from(profile).join(sub).join("SnapLite");
                }
                let mut d = std::env::temp_dir();
                d.push("SnapLite");
                d
            });
        let _ = fs::create_dir_all(&base_dir);
        let output_path = base_dir.join(format!("SnapLite_{}_{}.{}", now_epoch_ms(), session_id, ext));

        let first_frame_thumb = Arc::new(Mutex::new(None));
        let paused_flag = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::new(AtomicBool::new(false));

        let worker_paused = Arc::clone(&paused_flag);
        let worker_stop = Arc::clone(&stop_flag);
        let worker_thumb = Arc::clone(&first_frame_thumb);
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
                worker_thumb,
            ),
            RecordingMode::Mp4 => run_media_foundation_mp4_recorder(
                options,
                out_w,
                out_h,
                worker_path,
                worker_paused,
                worker_stop,
                worker_thumb,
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
            first_frame_thumb,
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

        // 性能优化：MP4 绝不通过 Base64 IPC 回传整个视频文件（避免停止录制时卡顿数秒）；
        // 仅在 GIF 体积 <= 4 MB 时生成内联预览 Data URL，缩略图统一使用工作线程生成的轻量 PNG 缩略图。
        let preview_url = if item.mode == RecordingMode::Gif
            && size_bytes > 0
            && size_bytes <= 4 * 1024 * 1024
        {
            fs::read(&item.output_path)
                .ok()
                .map(|bytes| format!("data:image/gif;base64,{}", BASE64_STANDARD.encode(&bytes)))
        } else {
            None
        };

        let first_thumb = item
            .first_frame_thumb
            .lock()
            .ok()
            .and_then(|mut g| g.take());
        let thumbnail_url = if item.mode == RecordingMode::Gif && preview_url.is_some() {
            preview_url.clone()
        } else {
            first_thumb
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
        copy_png_bytes_to_win32_clipboard(png_bytes)
    }

    fn pin_clipboard_image(&self) -> PlatformResult<Option<PinCreated>> {
        let Some((orig_w, orig_h, png_bytes)) = read_png_bytes_from_win32_clipboard() else {
            return Ok(None);
        };
        let (_, _, rgba) = decode_png_to_rgba(&png_bytes)?;
        let orig_pbgra = rgba_to_premultiplied_bgra(&rgba);

        let (pos_x, pos_y) = unsafe {
            let mut pt = POINT::default();
            if GetCursorPos(&mut pt) != 0 {
                (
                    (pt.x - (orig_w as i32 / 2)).max(24),
                    (pt.y - (orig_h as i32 / 2)).max(24),
                )
            } else {
                (160, 120)
            }
        };

        let shared = Arc::new(Mutex::new(PinSharedState {
            orig_width: orig_w,
            orig_height: orig_h,
            orig_pbgra,
            png_bytes,
            pos_x,
            pos_y,
            scale: 1.0,
            opacity: 1.0,
            click_through: false,
            active_resize: None,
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
        Ok(Some(PinCreated { pin_id }))
    }

    fn get_launch_at_login(&self) -> PlatformResult<bool> {
        read_win32_launch_at_login()
    }

    fn set_launch_at_login(&self, enabled: bool) -> PlatformResult<bool> {
        write_win32_launch_at_login(enabled)
    }

    fn install_global_shortcut_hook(
        &self,
        callback: Box<dyn Fn(NativeShortcutAction) + Send + Sync + 'static>,
    ) -> PlatformResult<bool> {
        install_win32_ll_keyboard_hook(callback)
    }

    fn update_global_shortcut_hook(
        &self,
        bindings: &NativeShortcutBindings,
    ) -> PlatformResult<[bool; 5]> {
        Ok(update_win32_ll_keyboard_bindings(bindings))
    }

    fn set_shortcut_recording_paused(&self, paused: bool) {
        HOOK_RECORDING_PAUSED.store(paused, Ordering::Relaxed);
        if paused {
            HOOK_HELD_VK.store(0, Ordering::Relaxed);
            HOOK_HELD_AT_MS.store(0, Ordering::Relaxed);
        }
    }

    fn set_recording_hook_active(&self, active: bool) {
        HOOK_RECORDING_ACTIVE.store(active, Ordering::Release);
        if !active {
            HOOK_HELD_VK.store(0, Ordering::Relaxed);
            HOOK_HELD_AT_MS.store(0, Ordering::Relaxed);
        }
    }

    fn prepare_overlay_window(&self, raw_hwnd: isize) {
        disable_win32_dwm_transitions(raw_hwnd);
    }

    fn activate_overlay_window(&self, raw_hwnd: isize, rect: CaptureRect) {
        force_activate_win32_overlay(raw_hwnd, rect);
    }

    fn position_overlay_no_activate(&self, raw_hwnd: isize, rect: CaptureRect) {
        position_win32_overlay_no_activate(raw_hwnd, rect);
    }

    fn hide_overlay_window(&self, raw_hwnd: isize) {
        hide_win32_overlay(raw_hwnd);
    }

    fn update_recording_border(&self, rect: Option<CaptureRect>, paused: bool) {
        update_win32_recording_border(rect, paused);
    }

    fn show_tray_startup_notice(&self, title: &str, subtitle: &str) {
        spawn_win32_tray_startup_toast(title, subtitle);
    }

    fn show_native_notice(
        &self,
        title: &str,
        subtitle: &str,
        duration_ms: u32,
        open_path: Option<String>,
        accent_kind: &str,
    ) {
        let accent_color = match accent_kind {
            "recording" => 0x005E_3FF4, // #F43F5E rose-500 (BGR)
            "success" => 0x0081_B910,   // #10B981 emerald-500 (BGR)
            _ => 0x00E9_A50E,           // #0EA5E9 sky-500 (BGR)
        };
        spawn_win32_native_notice_toast(
            title,
            subtitle,
            duration_ms.clamp(1200, 15000),
            open_path,
            accent_color,
        );
    }

    fn is_elevated(&self) -> bool {
        is_win32_process_elevated()
    }

    fn relaunch_as_admin(&self) -> PlatformResult<()> {
        relaunch_win32_as_admin()
    }

    fn send_scroll_wheel_at(&self, x: i32, y: i32, delta: i32) -> PlatformResult<()> {
        deliver_win32_scroll_wheel_at(x, y, delta);
        Ok(())
    }

    fn recognize_local_ocr(
        &self,
        png_bytes: &[u8],
        preferred_lang: Option<&str>,
    ) -> PlatformResult<LocalOcrResult> {
        run_windows_local_ocr(png_bytes, preferred_lang)
    }
}

// ============================================================================
// 8. 无锁 Win32 WH_KEYBOARD_LL 全局低级键盘钩子（后台 F1 秒开兜底）与前台窗口激活
// ============================================================================

const HOOK_MOD_CTRL: u32 = 1 << 8;
const HOOK_MOD_ALT: u32 = 1 << 9;
const HOOK_MOD_SHIFT: u32 = 1 << 10;
const HOOK_MOD_WIN: u32 = 1 << 11;
const HOOK_BINDING_VALID: u32 = 1 << 16;

static HOOK_BINDING_CAPTURE: AtomicU32 = AtomicU32::new(0);
static HOOK_BINDING_PAUSE_RECORD: AtomicU32 = AtomicU32::new(0);
static HOOK_BINDING_RECORD: AtomicU32 = AtomicU32::new(0);
static HOOK_BINDING_QUICK_PIN: AtomicU32 = AtomicU32::new(0);
static HOOK_BINDING_TOGGLE_PINS: AtomicU32 = AtomicU32::new(0);
static HOOK_RECORDING_PAUSED: AtomicBool = AtomicBool::new(false);
static HOOK_RECORDING_ACTIVE: AtomicBool = AtomicBool::new(false);
static HOOK_INSTALLED_OK: AtomicBool = AtomicBool::new(false);
static HOOK_THREAD_STARTED: AtomicBool = AtomicBool::new(false);
static HOOK_HELD_VK: AtomicU32 = AtomicU32::new(0);
static HOOK_HELD_AT_MS: AtomicU64 = AtomicU64::new(0);
const HOOK_HELD_STALE_MS: u64 = 1200;
static HOOK_ACTION_TX: OnceLock<mpsc::Sender<NativeShortcutAction>> = OnceLock::new();

fn map_token_to_win32_vk(token: &str) -> Option<u8> {
    let upper = token.trim().to_ascii_uppercase();
    match upper.as_str() {
        "F1" => Some(0x70),
        "F2" => Some(0x71),
        "F3" => Some(0x72),
        "F4" => Some(0x73),
        "F5" => Some(0x74),
        "F6" => Some(0x75),
        "F7" => Some(0x76),
        "F8" => Some(0x77),
        "F9" => Some(0x78),
        "F10" => Some(0x79),
        "F11" => Some(0x7A),
        "F12" => Some(0x7B),
        "SPACE" => Some(0x20),
        "ESC" | "ESCAPE" => Some(0x1B),
        "ENTER" | "RETURN" => Some(0x0D),
        "TAB" => Some(0x09),
        "BACKSPACE" => Some(0x08),
        "DELETE" | "DEL" => Some(0x2E),
        "INSERT" | "INS" => Some(0x2D),
        "HOME" => Some(0x24),
        "END" => Some(0x23),
        "PAGEUP" | "PGUP" => Some(0x21),
        "PAGEDOWN" | "PGDN" => Some(0x22),
        "LEFT" | "ARROWLEFT" => Some(0x25),
        "UP" | "ARROWUP" => Some(0x26),
        "RIGHT" | "ARROWRIGHT" => Some(0x27),
        "DOWN" | "ARROWDOWN" => Some(0x28),
        "PRINTSCREEN" | "PRTSC" | "SNAPSHOT" => Some(0x2C),
        "`" | "~" | "BACKQUOTE" => Some(0xC0),
        "-" | "_" | "MINUS" => Some(0xBD),
        "=" | "+" | "EQUAL" => Some(0xBB),
        "[" => Some(0xDB),
        "]" => Some(0xDD),
        "\\" => Some(0xDC),
        ";" => Some(0xBA),
        "'" => Some(0xDE),
        "," => Some(0xBC),
        "." => Some(0xBE),
        "/" => Some(0xBF),
        _ => {
            let bytes = upper.as_bytes();
            if bytes.len() == 1 {
                let b = bytes[0];
                if b.is_ascii_uppercase() || b.is_ascii_digit() {
                    return Some(b);
                }
            }
            None
        }
    }
}

fn encode_win32_hook_shortcut(raw: &str) -> u32 {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return 0;
    }
    let mut mods: u32 = 0;
    let mut vk: Option<u8> = None;

    for part in trimmed.split('+').map(|p| p.trim()).filter(|p| !p.is_empty()) {
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "ctrl" | "control" => mods |= HOOK_MOD_CTRL,
            "alt" | "option" => mods |= HOOK_MOD_ALT,
            "shift" => mods |= HOOK_MOD_SHIFT,
            "meta" | "super" | "cmd" | "command" | "win" => mods |= HOOK_MOD_WIN,
            _ => {
                if let Some(code) = map_token_to_win32_vk(part) {
                    vk = Some(code);
                } else {
                    return 0;
                }
            }
        }
    }

    match vk {
        Some(v) => HOOK_BINDING_VALID | mods | (v as u32),
        None => 0,
    }
}

unsafe extern "system" fn low_level_keyboard_proc(
    n_code: i32,
    w_param: WPARAM,
    l_param: LPARAM,
) -> LRESULT {
    if n_code >= 0 && l_param != 0 && !HOOK_RECORDING_PAUSED.load(Ordering::Relaxed) {
        let kb = &*(l_param as *const KBDLLHOOKSTRUCT);
        if (kb.flags & LLKHF_INJECTED) == 0 && kb.vkCode > 0 && kb.vkCode <= 0xFF {
            let msg = w_param as UINT;
            if msg == WM_KEYUP || msg == WM_SYSKEYUP {
                if HOOK_HELD_VK.load(Ordering::Relaxed) == kb.vkCode {
                    HOOK_HELD_VK.store(0, Ordering::Relaxed);
                    HOOK_HELD_AT_MS.store(0, Ordering::Relaxed);
                }
            } else if msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN {
                let mut mods: u32 = 0;
                if (GetAsyncKeyState(VK_CONTROL) as u16 & 0x8000) != 0 {
                    mods |= HOOK_MOD_CTRL;
                }
                if (GetAsyncKeyState(VK_MENU) as u16 & 0x8000) != 0
                    || (kb.flags & LLKHF_ALTDOWN) != 0
                {
                    mods |= HOOK_MOD_ALT;
                }
                if (GetAsyncKeyState(VK_SHIFT) as u16 & 0x8000) != 0 {
                    mods |= HOOK_MOD_SHIFT;
                }
                if (GetAsyncKeyState(VK_LWIN) as u16 & 0x8000) != 0
                    || (GetAsyncKeyState(VK_RWIN) as u16 & 0x8000) != 0
                {
                    mods |= HOOK_MOD_WIN;
                }

                let packed = HOOK_BINDING_VALID | mods | (kb.vkCode & 0xFF);
                let recording_live = HOOK_RECORDING_ACTIVE.load(Ordering::Acquire);
                let matched = if recording_live
                    && packed == HOOK_BINDING_PAUSE_RECORD.load(Ordering::Relaxed)
                {
                    Some(NativeShortcutAction::PauseRecording)
                } else if packed == HOOK_BINDING_CAPTURE.load(Ordering::Relaxed) {
                    Some(NativeShortcutAction::StartCapture)
                } else if packed == HOOK_BINDING_RECORD.load(Ordering::Relaxed) {
                    Some(NativeShortcutAction::StartRegionRecord)
                } else if packed == HOOK_BINDING_QUICK_PIN.load(Ordering::Relaxed) {
                    Some(NativeShortcutAction::QuickPinClipboard)
                } else if packed == HOOK_BINDING_TOGGLE_PINS.load(Ordering::Relaxed) {
                    Some(NativeShortcutAction::TogglePinsVisibility)
                } else {
                    None
                };

                if let Some(action) = matched {
                    let now = now_epoch_ms();
                    let prev_vk = HOOK_HELD_VK.load(Ordering::Relaxed);
                    let prev_at = HOOK_HELD_AT_MS.load(Ordering::Relaxed);
                    // 全屏游戏或 Alt-Tab 吞噬抬起事件超过 1.2s 时自动解锁，避免 F1 永久失灵
                    if prev_vk != kb.vkCode || now.saturating_sub(prev_at) > HOOK_HELD_STALE_MS {
                        HOOK_HELD_VK.store(kb.vkCode, Ordering::Relaxed);
                        HOOK_HELD_AT_MS.store(now, Ordering::Relaxed);
                        if let Some(tx) = HOOK_ACTION_TX.get() {
                            let _ = tx.send(action);
                        }
                    }
                    return 1;
                }
            }
        }
    }
    CallNextHookEx(0, n_code, w_param, l_param)
}

fn install_win32_ll_keyboard_hook(
    callback: Box<dyn Fn(NativeShortcutAction) + Send + Sync + 'static>,
) -> PlatformResult<bool> {
    if HOOK_THREAD_STARTED.swap(true, Ordering::AcqRel) {
        return Ok(HOOK_INSTALLED_OK.load(Ordering::Acquire));
    }

    let (action_tx, action_rx) = mpsc::channel::<NativeShortcutAction>();
    let _ = HOOK_ACTION_TX.set(action_tx);

    // 独立异步派发线程：确保低级键盘钩子回调绝不因屏幕捕获或窗口操作而耗时超时
    let _ = thread::Builder::new()
        .name("snaplite-hotkey-dispatch".into())
        .spawn(move || {
            while let Ok(action) = action_rx.recv() {
                callback(action);
            }
        });

    let (ready_tx, ready_rx) = mpsc::sync_channel::<bool>(1);
    let _ = thread::Builder::new()
        .name("snaplite-kbd-ll-hook".into())
        .spawn(move || unsafe {
            // 提升底层键盘钩子线程优先级，防止全屏游戏高负载导致回调超时被系统跳过
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
            let hmod = GetModuleHandleW(std::ptr::null());
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(low_level_keyboard_proc), hmod, 0);
            if hook == 0 {
                let _ = ready_tx.send(false);
                return;
            }
            HOOK_INSTALLED_OK.store(true, Ordering::Release);
            let _ = ready_tx.send(true);

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, 0, 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = UnhookWindowsHookEx(hook);
            HOOK_INSTALLED_OK.store(false, Ordering::Release);
        });

    Ok(ready_rx
        .recv_timeout(Duration::from_millis(800))
        .unwrap_or(false))
}

fn update_win32_ll_keyboard_bindings(bindings: &NativeShortcutBindings) -> [bool; 5] {
    let b0 = encode_win32_hook_shortcut(&bindings.start_capture);
    let b1 = encode_win32_hook_shortcut(&bindings.start_region_record);
    let b2 = encode_win32_hook_shortcut(&bindings.quick_pin_clipboard);
    let b3 = encode_win32_hook_shortcut(&bindings.toggle_pins_visibility);
    let b4 = encode_win32_hook_shortcut(&bindings.pause_recording);

    HOOK_BINDING_CAPTURE.store(b0, Ordering::Relaxed);
    HOOK_BINDING_RECORD.store(b1, Ordering::Relaxed);
    HOOK_BINDING_QUICK_PIN.store(b2, Ordering::Relaxed);
    HOOK_BINDING_TOGGLE_PINS.store(b3, Ordering::Relaxed);
    HOOK_BINDING_PAUSE_RECORD.store(b4, Ordering::Relaxed);
    HOOK_HELD_VK.store(0, Ordering::Relaxed);
    HOOK_HELD_AT_MS.store(0, Ordering::Relaxed);

    let hook_live = HOOK_INSTALLED_OK.load(Ordering::Acquire);
    [
        hook_live && b0 != 0,
        hook_live && b1 != 0,
        hook_live && b2 != 0,
        hook_live && b3 != 0,
        hook_live && b4 != 0,
    ]
}

pub fn is_win32_process_elevated() -> bool {
    unsafe {
        let mut token: HANDLE = 0;
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 || token == 0 {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret_len: DWORD = 0;
        let ok = GetTokenInformation(
            token,
            TOKEN_INFORMATION_CLASS_ELEVATION,
            (&mut elevation as *mut TOKEN_ELEVATION) as *mut c_void,
            std::mem::size_of::<TOKEN_ELEVATION>() as DWORD,
            &mut ret_len,
        );
        let _ = CloseHandle(token);
        ok != 0 && elevation.TokenIsElevated != 0
    }
}

pub fn wait_for_parent_pid_exit(pid: u32, timeout_ms: u32) {
    if pid == 0 {
        return;
    }
    unsafe {
        let handle = OpenProcess(SYNCHRONIZE, 0, pid);
        if handle != 0 {
            let _ = WaitForSingleObject(handle, timeout_ms);
            let _ = CloseHandle(handle);
        } else {
            thread::sleep(Duration::from_millis(120));
        }
    }
}

fn relaunch_win32_as_admin() -> PlatformResult<()> {
    let exe = std::env::current_exe()
        .map_err(|e| PlatformError::InternalError(format!("无法获取当前程序路径：{e}")))?;
    let exe_w = to_wide_null(&exe.to_string_lossy());
    let dir_w = exe.parent().map(|p| to_wide_null(&p.to_string_lossy()));
    let op_w = to_wide_null("runas");
    let args_w = to_wide_null(&format!("--wait-pid={}", std::process::id()));

    let res = unsafe {
        ShellExecuteW(
            0,
            op_w.as_ptr(),
            exe_w.as_ptr(),
            args_w.as_ptr(),
            dir_w.as_ref().map(|v| v.as_ptr()).unwrap_or(std::ptr::null()),
            SW_SHOWNORMAL,
        )
    };
    if res <= 32 {
        return Err(PlatformError::InternalError(format!(
            "未能以管理员权限启动（用户取消或被系统拒绝，代码 {res}）"
        )));
    }
    Ok(())
}

fn disable_win32_dwm_transitions(raw_hwnd: isize) {
    if raw_hwnd == 0 {
        return;
    }
    unsafe {
        let hwnd = raw_hwnd as HWND;
        let disable: BOOL = 1;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_TRANSITIONS_FORCEDISABLED,
            (&disable as *const BOOL) as *const c_void,
            std::mem::size_of::<BOOL>() as DWORD,
        );
        // 强制设为 WS_EX_TOOLWINDOW 并移除 WS_EX_APPWINDOW，避免无边框全屏尺寸覆盖层触发 Windows Shell 独占全屏切换闪烁
        let ex_style = get_window_ex_style(hwnd);
        let desired = (ex_style | (WS_EX_TOOLWINDOW as isize)) & !(WS_EX_APPWINDOW as isize);
        if desired != ex_style {
            set_window_ex_style(hwnd, desired);
        }
    }
}

fn force_activate_win32_overlay(raw_hwnd: isize, rect: CaptureRect) {
    if raw_hwnd == 0 {
        return;
    }
    disable_win32_dwm_transitions(raw_hwnd);
    unsafe {
        let hwnd = raw_hwnd as HWND;
        let _ = SetWindowDisplayAffinity(hwnd, WDA_NONE);
        if IsIconic(hwnd) != 0 {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        // 单次原子 SetWindowPos 置顶显示（先不抢占焦点），避免多步 z-order 切换导致当前窗口像最小化一样闪动
        if rect.width > 0 && rect.height > 0 {
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                rect.x,
                rect.y,
                rect.width as i32,
                rect.height as i32,
                SWP_SHOWWINDOW | SWP_NOACTIVATE,
            );
        } else {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }

        let fg_hwnd = GetForegroundWindow();
        if fg_hwnd == hwnd {
            let _ = SetFocus(hwnd);
            return;
        }

        // 优先温和获取前台焦点；仅在确实被前台锁拦截时才退回 AttachThreadInput + 0xE8 解锁
        let _ = SetForegroundWindow(hwnd);
        if GetForegroundWindow() == hwnd {
            let _ = SetFocus(hwnd);
            return;
        }

        let cur_tid = GetCurrentThreadId();
        let fg_tid = if fg_hwnd != 0 {
            GetWindowThreadProcessId(fg_hwnd, std::ptr::null_mut())
        } else {
            0
        };

        let attached = if fg_tid != 0 && fg_tid != cur_tid {
            AttachThreadInput(fg_tid, cur_tid, 1) != 0
        } else {
            false
        };

        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        let _ = SetActiveWindow(hwnd);
        let _ = SetFocus(hwnd);

        if attached {
            let _ = AttachThreadInput(fg_tid, cur_tid, 0);
        }

        if GetForegroundWindow() != hwnd {
            keybd_event(0xE8, 0, 0, 0);
            keybd_event(0xE8, 0, KEYEVENTF_KEYUP, 0);
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
            let _ = SetActiveWindow(hwnd);
            let _ = SetFocus(hwnd);
        }
    }
}

fn position_win32_overlay_no_activate(raw_hwnd: isize, rect: CaptureRect) {
    if raw_hwnd == 0 {
        return;
    }
    disable_win32_dwm_transitions(raw_hwnd);
    unsafe {
        let hwnd = raw_hwnd as HWND;
        // 长截图预览小窗开启 WDA_EXCLUDEFROMCAPTURE，即使全屏选区与预览面板重叠也绝不污染 BitBlt 抓帧
        let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
        if IsIconic(hwnd) != 0 {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        let _ = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            rect.x,
            rect.y,
            rect.width.max(1) as i32,
            rect.height.max(1) as i32,
            SWP_SHOWWINDOW | SWP_NOACTIVATE,
        );
    }
}

fn hide_win32_overlay(raw_hwnd: isize) {
    if raw_hwnd == 0 {
        return;
    }
    disable_win32_dwm_transitions(raw_hwnd);
    unsafe {
        let hwnd = raw_hwnd as HWND;
        let _ = SetWindowDisplayAffinity(hwnd, WDA_NONE);
        let _ = SetWindowPos(
            hwnd,
            HWND_NOTOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_HIDEWINDOW,
        );
        let _ = ShowWindow(hwnd, SW_HIDE);
    }
}

/// 参考 Snow Shot `scrollinput.cpp`：沿 Z 序向下枚举选区坐标下方的真实目标窗口（自动跳过自身覆盖层/穿透窗/DWM 隐藏窗）并钻取最深子控件
fn find_scrollable_target_window_at(x: i32, y: i32) -> (HWND, bool) {
    unsafe {
        let cur_pid = GetCurrentProcessId();
        let mut cur = GetTopWindow(0);
        let mut steps = 0usize;

        while cur != 0 && steps < 512 {
            steps += 1;
            let next = GetWindow(cur, GW_HWNDNEXT);

            if IsWindowVisible(cur) == 0 || IsIconic(cur) != 0 || IsWindowEnabled(cur) == 0 {
                cur = next;
                continue;
            }

            let mut pid: DWORD = 0;
            GetWindowThreadProcessId(cur, &mut pid);
            if pid == cur_pid {
                cur = next;
                continue;
            }

            let ex = get_window_ex_style(cur) as DWORD;
            if (ex & (WS_EX_LAYERED | WS_EX_TRANSPARENT)) == (WS_EX_LAYERED | WS_EX_TRANSPARENT) {
                cur = next;
                continue;
            }

            let mut cloaked: DWORD = 0;
            let hr = DwmGetWindowAttribute(
                cur,
                DWMWA_CLOAKED,
                (&mut cloaked as *mut DWORD) as *mut c_void,
                std::mem::size_of::<DWORD>() as DWORD,
            );
            if hr == 0 && cloaked != 0 {
                cur = next;
                continue;
            }

            let mut rc = RECT::default();
            if GetWindowRect(cur, &mut rc) == 0
                || x < rc.left
                || x >= rc.right
                || y < rc.top
                || y >= rc.bottom
            {
                cur = next;
                continue;
            }

            let mut cls_buf = [0u16; 96];
            let cls_len = GetClassNameW(cur, cls_buf.as_mut_ptr(), cls_buf.len() as i32);
            let cls_name = if cls_len > 0 {
                String::from_utf16_lossy(&cls_buf[..cls_len as usize])
            } else {
                String::new()
            };

            if cls_name == "Progman" || cls_name == "WorkerW" || cls_name == "Shell_TrayWnd" {
                cur = next;
                continue;
            }

            // Chromium / Firefox / WinUI / UWP 容器依赖指针线程物理滚轮路由，经典 Win32/Qt/WPF 子控件可直接后台接收 WM_MOUSEWHEEL
            let prefers_physical_wheel = cls_name.starts_with("Chrome_WidgetWin_")
                || cls_name == "MozillaWindowClass"
                || cls_name == "ApplicationFrameWindow"
                || cls_name == "WinUIDesktopWin32WindowClass"
                || cls_name == "Windows.UI.Core.CoreWindow";

            let mut deep = cur;
            for _ in 0..16 {
                let mut client_pt = POINT { x, y };
                if ScreenToClient(deep, &mut client_pt) == 0 {
                    break;
                }
                let child = ChildWindowFromPointEx(
                    deep,
                    client_pt,
                    CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT,
                );
                if child == 0 || child == deep {
                    break;
                }
                deep = child;
            }

            return (deep, prefers_physical_wheel);
        }

        (0, true)
    }
}

fn deliver_win32_scroll_wheel_at(x: i32, y: i32, delta: i32) {
    unsafe {
        let mut prev_pt = POINT::default();
        let had_prev = GetCursorPos(&mut prev_pt) != 0;
        let cursor_far = had_prev && ((prev_pt.x - x).abs() > 24 || (prev_pt.y - y).abs() > 24);
        let (target_hwnd, prefers_physical_wheel) = find_scrollable_target_window_at(x, y);

        // 当用户鼠标停留在右侧控制面板上且底层为标准 Win32 / WPF / Qt 窗口时，直接向最深子控件后台投递 WM_MOUSEWHEEL，零光标抖动
        if target_hwnd != 0 && !prefers_physical_wheel && cursor_far {
            let wparam = ((delta as i16 as u16 as u32) << 16) as WPARAM;
            let packed_xy = (((y as i16 as u16 as u32) << 16) | (x as i16 as u16 as u32)) as i32;
            let lparam = packed_xy as isize as LPARAM;
            if PostMessageW(target_hwnd, WM_MOUSEWHEEL, wparam, lparam) != 0 {
                return;
            }
        }

        // Chromium / Electron / 浏览器 / WinUI 窗口或鼠标已在选区内：使用高速光标定位 + 硬件级滚轮事件并在 8ms 内无感归位
        if cursor_far || !had_prev {
            let _ = SetCursorPos(x, y);
        }
        mouse_event(MOUSEEVENTF_WHEEL, 0, 0, delta as DWORD, 0);
        if cursor_far {
            thread::sleep(Duration::from_millis(8));
            let _ = SetCursorPos(prev_pt.x, prev_pt.y);
        }
    }
}

// ============================================================================
// 9. 非静默录制专用：4 条 2px 鼠标穿透置顶外边框（严格位于录屏区域外侧）
// ============================================================================

const RECORDING_BORDER_COLOR_ACTIVE: DWORD = 0x005E_3FF4; // #F43F5E (BGR)
const RECORDING_BORDER_COLOR_PAUSED: DWORD = 0x000B_9EF5; // #F59E0B (BGR)
const RECORDING_BORDER_ALPHA: BYTE = 168; // 淡淡的半透明提示框 (~66%)
const RECORDING_BORDER_THICKNESS: i32 = 2;

enum RecordingBorderCmd {
    Show { rect: CaptureRect, paused: bool },
    Hide,
}

static RECORDING_BORDER_TX: OnceLock<mpsc::Sender<RecordingBorderCmd>> = OnceLock::new();
static RECORDING_BORDER_PAUSED: AtomicBool = AtomicBool::new(false);

unsafe extern "system" fn recording_border_wnd_proc(
    hwnd: HWND,
    msg: UINT,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_PAINT => {
            let mut ps: PAINTSTRUCT = std::mem::zeroed();
            let hdc = BeginPaint(hwnd, &mut ps);
            if hdc != 0 {
                let mut rc = RECT::default();
                let _ = GetClientRect(hwnd, &mut rc);
                let color = if RECORDING_BORDER_PAUSED.load(Ordering::Relaxed) {
                    RECORDING_BORDER_COLOR_PAUSED
                } else {
                    RECORDING_BORDER_COLOR_ACTIVE
                };
                let brush = CreateSolidBrush(color);
                if brush != 0 {
                    let _ = FillRect(hdc, &rc, brush);
                    let _ = DeleteObject(brush);
                }
                let _ = EndPaint(hwnd, &ps);
            }
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn ensure_recording_border_sender() -> &'static mpsc::Sender<RecordingBorderCmd> {
    RECORDING_BORDER_TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<RecordingBorderCmd>();
        let _ = thread::Builder::new()
            .name("snaplite-recording-border".into())
            .spawn(move || unsafe {
                let hinstance = GetModuleHandleW(std::ptr::null());
                let class_name = to_wide_null("SnapLiteRecordingBorderClass");
                let wc = WNDCLASSEXW {
                    cbSize: std::mem::size_of::<WNDCLASSEXW>() as UINT,
                    style: 0,
                    lpfnWndProc: Some(recording_border_wnd_proc),
                    cbClsExtra: 0,
                    cbWndExtra: 0,
                    hInstance: hinstance,
                    hIcon: 0,
                    hCursor: 0,
                    hbrBackground: 0,
                    lpszMenuName: std::ptr::null(),
                    lpszClassName: class_name.as_ptr(),
                    hIconSm: 0,
                };
                let _ = RegisterClassExW(&wc);

                let empty_title = to_wide_null("SnapLite Recording Border");
                let mut edges: [HWND; 4] = [0; 4];
                for slot in edges.iter_mut() {
                    let hwnd = CreateWindowExW(
                        WS_EX_LAYERED
                            | WS_EX_TRANSPARENT
                            | WS_EX_TOOLWINDOW
                            | WS_EX_NOACTIVATE
                            | WS_EX_TOPMOST,
                        class_name.as_ptr(),
                        empty_title.as_ptr(),
                        WS_POPUP,
                        0,
                        0,
                        1,
                        1,
                        0,
                        0,
                        hinstance,
                        std::ptr::null(),
                    );
                    if hwnd != 0 {
                        let _ = SetLayeredWindowAttributes(
                            hwnd,
                            0,
                            RECORDING_BORDER_ALPHA,
                            LWA_ALPHA,
                        );
                        let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
                    }
                    *slot = hwnd;
                }

                loop {
                    // 非阻塞泵出窗口消息，同时响应边框位置/显隐命令
                    let mut msg = MSG::default();
                    while PeekMessageW(&mut msg, 0, 0, 0, 1) != 0 {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }

                    match rx.recv_timeout(Duration::from_millis(50)) {
                        Ok(RecordingBorderCmd::Show { rect, paused }) => {
                            RECORDING_BORDER_PAUSED.store(paused, Ordering::Relaxed);
                            let t = RECORDING_BORDER_THICKNESS;
                            let w = rect.width.max(1) as i32;
                            let h = rect.height.max(1) as i32;
                            let x = rect.x;
                            let y = rect.y;
                            // 4 条边框严格贴合在录制矩形外侧 [x-t, y-t, x+w+t, y+h+t]，绝不进入录屏画面
                            let geom: [(i32, i32, i32, i32); 4] = [
                                (x - t, y - t, w + t * 2, t), // Top
                                (x - t, y + h, w + t * 2, t), // Bottom
                                (x - t, y, t, h),             // Left
                                (x + w, y, t, h),             // Right
                            ];
                            for (hwnd, (bx, by, bw, bh)) in edges.iter().zip(geom.iter()) {
                                if *hwnd != 0 {
                                    let _ = SetWindowPos(
                                        *hwnd,
                                        HWND_TOPMOST,
                                        *bx,
                                        *by,
                                        *bw,
                                        *bh,
                                        SWP_SHOWWINDOW | SWP_NOACTIVATE,
                                    );
                                    let _ = InvalidateRect(*hwnd, std::ptr::null(), 1);
                                }
                            }
                        }
                        Ok(RecordingBorderCmd::Hide) => {
                            for hwnd in edges.iter() {
                                if *hwnd != 0 {
                                    let _ = ShowWindow(*hwnd, SW_HIDE);
                                }
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            });
        tx
    })
}

fn update_win32_recording_border(rect: Option<CaptureRect>, paused: bool) {
    let tx = ensure_recording_border_sender();
    let _ = match rect {
        Some(r) => tx.send(RecordingBorderCmd::Show { rect: r, paused }),
        None => tx.send(RecordingBorderCmd::Hide),
    };
}

struct TrayToastWindowMeta {
    title: Vec<u16>,
    subtitle: Vec<u16>,
    scale: f64,
    accent_color: DWORD,
    open_path: Option<String>,
}

static TRAY_TOAST_WINDOWS: OnceLock<Mutex<std::collections::HashMap<isize, TrayToastWindowMeta>>> =
    OnceLock::new();
static TRAY_TOAST_CLASS_REGISTERED: OnceLock<()> = OnceLock::new();

fn open_path_in_explorer(trimmed: &str) {
    use std::os::windows::process::CommandExt;
    let norm = trimmed.replace('/', "\\");
    let p = std::path::Path::new(&norm);
    if p.is_dir() {
        let _ = std::process::Command::new("explorer")
            .raw_arg(format!("\"{norm}\""))
            .spawn();
    } else if p.exists() {
        let _ = std::process::Command::new("explorer")
            .raw_arg(format!("/select,\"{norm}\""))
            .spawn();
    } else if let Some(parent) = p.parent() {
        let parent_str = parent.to_string_lossy().replace('/', "\\");
        let _ = std::fs::create_dir_all(parent);
        let _ = std::process::Command::new("explorer")
            .raw_arg(format!("\"{parent_str}\""))
            .spawn();
    }
}

unsafe extern "system" fn tray_startup_toast_proc(
    hwnd: HWND,
    msg: UINT,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_PAINT => {
            let mut ps = std::mem::zeroed::<PAINTSTRUCT>();
            let hdc = BeginPaint(hwnd, &mut ps);
            if hdc != 0 {
                let mut rc = RECT::default();
                let _ = GetWindowRect(hwnd, &mut rc);
                let w = (rc.right - rc.left).max(1);
                let h = (rc.bottom - rc.top).max(1);

                let accent_color = TRAY_TOAST_WINDOWS
                    .get()
                    .and_then(|m| m.lock().ok())
                    .and_then(|map| map.get(&(hwnd as isize)).map(|d| d.accent_color))
                    .unwrap_or(0x00E9_A50E);

                // COLORREF 为 0x00BBGGRR
                let border_brush = CreateSolidBrush(0x0047_3528); // #283547 深石板边框
                let bg_brush = CreateSolidBrush(0x0026_170F); // #0F1726 深邃底色
                let accent_brush = CreateSolidBrush(accent_color);

                let outer_rc = RECT {
                    left: 0,
                    top: 0,
                    right: w,
                    bottom: h,
                };
                let inner_rc = RECT {
                    left: 1,
                    top: 1,
                    right: (w - 1).max(1),
                    bottom: (h - 1).max(1),
                };
                let accent_w = 4.max((w as f32 * 0.014).round() as i32);
                let accent_rc = RECT {
                    left: 1,
                    top: 1,
                    right: (1 + accent_w).min(w),
                    bottom: (h - 1).max(1),
                };

                let _ = FillRect(hdc, &outer_rc, border_brush);
                let _ = FillRect(hdc, &inner_rc, bg_brush);
                let _ = FillRect(hdc, &accent_rc, accent_brush);

                DeleteObject(border_brush);
                DeleteObject(bg_brush);
                DeleteObject(accent_brush);

                if let Some(lock) = TRAY_TOAST_WINDOWS.get() {
                    if let Ok(map) = lock.lock() {
                        if let Some(data) = map.get(&(hwnd as isize)) {
                            let sc = data.scale.clamp(1.0, 3.0);
                            let title_h = -((14.0 * sc).round() as i32);
                            let sub_h = -((12.0 * sc).round() as i32);
                            let face = to_wide_null("Microsoft YaHei UI");

                            let font_title = CreateFontW(
                                title_h,
                                0,
                                0,
                                0,
                                600,
                                0,
                                0,
                                0,
                                DEFAULT_CHARSET,
                                0,
                                0,
                                CLEARTYPE_QUALITY,
                                0,
                                face.as_ptr(),
                            );
                            let font_sub = CreateFontW(
                                sub_h,
                                0,
                                0,
                                0,
                                400,
                                0,
                                0,
                                0,
                                DEFAULT_CHARSET,
                                0,
                                0,
                                CLEARTYPE_QUALITY,
                                0,
                                face.as_ptr(),
                            );

                            let _ = SetBkMode(hdc, TRANSPARENT_BK);
                            let pad_left = (16.0 * sc).round() as i32;
                            let pad_right = (12.0 * sc).round() as i32;
                            let top_split = (h as f32 * 0.52).round() as i32;

                            let mut title_rc = RECT {
                                left: pad_left,
                                top: (8.0 * sc).round() as i32,
                                right: (w - pad_right).max(pad_left + 10),
                                bottom: top_split,
                            };
                            let old_font = SelectObject(hdc, font_title);
                            let _ = SetTextColor(hdc, 0x00FA_F8F5);
                            let _ = DrawTextW(
                                hdc,
                                data.title.as_ptr(),
                                -1,
                                &mut title_rc,
                                DT_LEFT
                                    | DT_VCENTER
                                    | DT_SINGLELINE
                                    | DT_NOPREFIX
                                    | DT_END_ELLIPSIS,
                            );

                            let mut sub_rc = RECT {
                                left: pad_left,
                                top: top_split - (2.0 * sc).round() as i32,
                                right: (w - pad_right).max(pad_left + 10),
                                bottom: h - (8.0 * sc).round() as i32,
                            };
                            let _ = SelectObject(hdc, font_sub);
                            let _ = SetTextColor(hdc, 0x00D8_B494);
                            let _ = DrawTextW(
                                hdc,
                                data.subtitle.as_ptr(),
                                -1,
                                &mut sub_rc,
                                DT_LEFT
                                    | DT_VCENTER
                                    | DT_SINGLELINE
                                    | DT_NOPREFIX
                                    | DT_END_ELLIPSIS,
                            );

                            let _ = SelectObject(hdc, old_font);
                            if font_title != 0 {
                                DeleteObject(font_title);
                            }
                            if font_sub != 0 {
                                DeleteObject(font_sub);
                            }
                        }
                    };
                }
                let _ = EndPaint(hwnd, &ps);
            }
            0
        }
        WM_LBUTTONDOWN => {
            let open_path = TRAY_TOAST_WINDOWS
                .get()
                .and_then(|m| m.lock().ok())
                .and_then(|map| map.get(&(hwnd as isize)).and_then(|d| d.open_path.clone()));
            if let Some(p) = open_path.filter(|s| !s.trim().is_empty()) {
                open_path_in_explorer(&p);
            }
            let _ = KillTimer(hwnd, 1);
            let _ = DestroyWindow(hwnd);
            0
        }
        WM_RBUTTONDOWN | WM_TIMER => {
            let _ = KillTimer(hwnd, 1);
            let _ = DestroyWindow(hwnd);
            0
        }
        WM_CLOSE => {
            let _ = KillTimer(hwnd, 1);
            let _ = DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            if let Some(lock) = TRAY_TOAST_WINDOWS.get() {
                if let Ok(mut map) = lock.lock() {
                    map.remove(&(hwnd as isize));
                }
            }
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn spawn_win32_tray_startup_toast(title: &str, subtitle: &str) {
    spawn_win32_native_notice_toast(title, subtitle, 3400, None, 0x00E9_A50E);
}

fn spawn_win32_native_notice_toast(
    title: &str,
    subtitle: &str,
    duration_ms: u32,
    open_path: Option<String>,
    accent_color: DWORD,
) {
    let title_w = to_wide_null(title);
    let subtitle_w = to_wide_null(subtitle);
    let scale = query_system_scale_factor().clamp(1.0, 3.0);

    let _ = thread::Builder::new()
        .name("snaplite-tray-toast".into())
        .spawn(move || unsafe {
            let hinstance = GetModuleHandleW(std::ptr::null());
            let class_name = to_wide_null("SnapLiteTrayStartupToastClass");

            TRAY_TOAST_CLASS_REGISTERED.get_or_init(|| {
                let wc = WNDCLASSEXW {
                    cbSize: std::mem::size_of::<WNDCLASSEXW>() as UINT,
                    style: 0,
                    lpfnWndProc: Some(tray_startup_toast_proc),
                    cbClsExtra: 0,
                    cbWndExtra: 0,
                    hInstance: hinstance,
                    hIcon: 0,
                    hCursor: LoadCursorW(0, IDC_ARROW_ID as *const u16),
                    hbrBackground: 0,
                    lpszMenuName: std::ptr::null(),
                    lpszClassName: class_name.as_ptr(),
                    hIconSm: 0,
                };
                let _ = RegisterClassExW(&wc);
            });

            let mut work = RECT {
                left: 0,
                top: 0,
                right: 1920,
                bottom: 1040,
            };
            let _ = SystemParametersInfoW(
                SPI_GETWORKAREA,
                0,
                (&mut work as *mut RECT) as *mut c_void,
                0,
            );

            let card_w = (336.0 * scale).round() as i32;
            let card_h = (72.0 * scale).round() as i32;
            let margin = (14.0 * scale).round() as i32;
            let pos_x = (work.right - card_w - margin).max(work.left + 8);
            let pos_y = (work.bottom - card_h - margin).max(work.top + 8);

            let win_name = to_wide_null("SnapLite Notice");
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                class_name.as_ptr(),
                win_name.as_ptr(),
                WS_POPUP,
                pos_x,
                pos_y,
                card_w,
                card_h,
                0,
                0,
                hinstance,
                std::ptr::null(),
            );
            if hwnd == 0 {
                return;
            }

            let store = TRAY_TOAST_WINDOWS.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
            if let Ok(mut map) = store.lock() {
                map.insert(
                    hwnd as isize,
                    TrayToastWindowMeta {
                        title: title_w,
                        subtitle: subtitle_w,
                        scale,
                        accent_color,
                        open_path,
                    },
                );
            }

            disable_win32_dwm_transitions(hwnd as isize);
            let corner_pref: DWORD = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&corner_pref as *const DWORD) as *const c_void,
                std::mem::size_of::<DWORD>() as DWORD,
            );

            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = SetTimer(hwnd, 1, duration_ms, std::ptr::null());

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, 0, 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });
}

fn query_system_scale_factor() -> f64 {
    unsafe {
        let dpi = GetDpiForSystem();
        if dpi > 0 {
            return dpi as f64 / 96.0;
        }
        let screen_dc = GetDC(0);
        if screen_dc != 0 {
            let log_px = GetDeviceCaps(screen_dc, LOGPIXELSX);
            ReleaseDC(0, screen_dc);
            if log_px > 0 {
                return log_px as f64 / 96.0;
            }
        }
        1.0
    }
}

fn read_win32_launch_at_login() -> PlatformResult<bool> {
    unsafe {
        let subkey = to_wide_null("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
        let val_name = to_wide_null("SnapLite");
        let mut hkey: HKEY = 0;
        let open_status = RegOpenKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            KEY_QUERY_VALUE,
            &mut hkey,
        );
        if open_status != ERROR_SUCCESS {
            return Ok(false);
        }
        let mut val_type: DWORD = 0;
        let mut cb_data: DWORD = 0;
        let query_status = RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null(),
            &mut val_type,
            std::ptr::null_mut(),
            &mut cb_data,
        );
        let _ = RegCloseKey(hkey);
        Ok(query_status == ERROR_SUCCESS && val_type == REG_SZ && cb_data > 2)
    }
}

fn write_win32_launch_at_login(enabled: bool) -> PlatformResult<bool> {
    unsafe {
        let subkey = to_wide_null("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
        let val_name = to_wide_null("SnapLite");
        let mut hkey: HKEY = 0;
        let open_status = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            std::ptr::null(),
            0,
            KEY_SET_VALUE | KEY_QUERY_VALUE,
            std::ptr::null(),
            &mut hkey,
            std::ptr::null_mut(),
        );
        if open_status != ERROR_SUCCESS {
            return Err(PlatformError::InternalError(format!(
                "RegCreateKeyExW failed with code {open_status}"
            )));
        }

        if enabled {
            let exe_path = std::env::current_exe().map_err(|e| {
                let _ = RegCloseKey(hkey);
                PlatformError::InternalError(format!("current_exe failed: {e}"))
            })?;
            let quoted_cmd = format!("\"{}\"", exe_path.to_string_lossy());
            let wide_cmd = to_wide_null(&quoted_cmd);
            let byte_len = (wide_cmd.len() * std::mem::size_of::<u16>()) as DWORD;
            let set_status = RegSetValueExW(
                hkey,
                val_name.as_ptr(),
                0,
                REG_SZ,
                wide_cmd.as_ptr() as *const BYTE,
                byte_len,
            );
            let _ = RegCloseKey(hkey);
            if set_status != ERROR_SUCCESS {
                return Err(PlatformError::InternalError(format!(
                    "RegSetValueExW failed with code {set_status}"
                )));
            }
            Ok(true)
        } else {
            let del_status = RegDeleteValueW(hkey, val_name.as_ptr());
            let _ = RegCloseKey(hkey);
            if del_status != ERROR_SUCCESS && del_status != ERROR_FILE_NOT_FOUND {
                return Err(PlatformError::InternalError(format!(
                    "RegDeleteValueW failed with code {del_status}"
                )));
            }
            Ok(false)
        }
    }
}

/// 调用 Windows 10/11 内置离线 WinRT OCR 引擎（Windows.Media.Ocr）
/// - 零联网、免 API Key、不增加安装包体积
/// - 自动返回行与词级精确坐标，供前端还原 Markdown 排版与原位译文覆盖
fn run_windows_local_ocr(
    png_bytes: &[u8],
    preferred_lang: Option<&str>,
) -> PlatformResult<LocalOcrResult> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    if png_bytes.is_empty() {
        return Err(PlatformError::InvalidArgument("empty image bytes".into()));
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp_path = std::env::temp_dir().join(format!(
        "snaplite-ocr-{}-{stamp}.png",
        std::process::id()
    ));

    fs::write(&temp_path, png_bytes)
        .map_err(|e| PlatformError::InternalError(format!("write temp ocr png failed: {e}")))?;

    let ps_script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  if (-not $netTask.Wait(11000)) {
    throw 'WINDOWS_OCR_TIMEOUT'
  }
  return $netTask.Result
}
[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapPixelFormat,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime] | Out-Null

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:SNAPLITE_OCR_PATH)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
if ($bitmap.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8) {
  $bitmap = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert($bitmap, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8)
}

function Convert-OcrLines($res) {
  $list = New-Object System.Collections.Generic.List[object]
  if (-not $res) { return $list }
  foreach ($line in $res.Lines) {
    $minX = [double]::PositiveInfinity
    $minY = [double]::PositiveInfinity
    $maxX = 0.0
    $maxY = 0.0
    $words = New-Object System.Collections.Generic.List[object]
    foreach ($word in $line.Words) {
      $r = $word.BoundingRect
      if ($r.X -lt $minX) { $minX = $r.X }
      if ($r.Y -lt $minY) { $minY = $r.Y }
      if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
      if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
      $words.Add([ordered]@{
        text = $word.Text
        x = [math]::Round($r.X, 1)
        y = [math]::Round($r.Y, 1)
        width = [math]::Round($r.Width, 1)
        height = [math]::Round($r.Height, 1)
      })
    }
    if ($words.Count -eq 0) { continue }
    $list.Add([ordered]@{
      text = $line.Text
      x = [math]::Round($minX, 1)
      y = [math]::Round($minY, 1)
      width = [math]::Round([math]::Max(1.0, $maxX - $minX), 1)
      height = [math]::Round([math]::Max(1.0, $maxY - $minY), 1)
      words = $words
    })
  }
  return $list
}

$avail = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
$cjkEngine = $null
$cjkPrefixes = @('zh-hans', 'zh-cn', 'zh-sg', 'zh-hant', 'zh-tw', 'zh-hk', 'zh', 'ja', 'ko')
foreach ($pref in $cjkPrefixes) {
  foreach ($langItem in $avail) {
    if ($langItem.LanguageTag.ToLowerInvariant().StartsWith($pref)) {
      $cjkEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langItem)
      if ($cjkEngine) { break }
    }
  }
  if ($cjkEngine) { break }
}

$latinEngine = $null
$latinPrefixes = @('en-us', 'en-gb', 'en-au', 'en-ca', 'en')
foreach ($pref in $latinPrefixes) {
  foreach ($langItem in $avail) {
    if ($langItem.LanguageTag.ToLowerInvariant().StartsWith($pref)) {
      $latinEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langItem)
      if ($latinEngine) { break }
    }
  }
  if ($latinEngine) { break }
}
if (-not $latinEngine) {
  foreach ($langItem in $avail) {
    $tag = $langItem.LanguageTag.ToLowerInvariant()
    if (-not ($tag.StartsWith('zh') -or $tag.StartsWith('ja') -or $tag.StartsWith('ko') -or $tag.StartsWith('ar') -or $tag.StartsWith('he') -or $tag.StartsWith('th') -or $tag.StartsWith('hi') -or $tag.StartsWith('ru'))) {
      $latinEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langItem)
      if ($latinEngine) { break }
    }
  }
}

$engine = $null
if ($env:SNAPLITE_OCR_LANG) {
  try {
    $langObj = [Windows.Globalization.Language]::new($env:SNAPLITE_OCR_LANG)
    if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($langObj)) {
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj)
    }
  } catch {}
}
if (-not $engine) { $engine = $cjkEngine }
if (-not $engine) { $engine = $latinEngine }
if (-not $engine) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if (-not $engine -and $avail.Count -gt 0) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($avail[0])
}
if (-not $engine) {
  throw 'NO_WINDOWS_OCR_LANGUAGE_PACK'
}

$ocrResult = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$lines = Convert-OcrLines $ocrResult

$latinLang = $null
$latinLines = New-Object System.Collections.Generic.List[object]
if ($latinEngine -and ($engine.RecognizerLanguage.LanguageTag.ToLowerInvariant() -ne $latinEngine.RecognizerLanguage.LanguageTag.ToLowerInvariant())) {
  try {
    $latinOcrResult = Await ($latinEngine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $latinLines = Convert-OcrLines $latinOcrResult
    $latinLang = $latinEngine.RecognizerLanguage.LanguageTag
  } catch {}
}

$payload = [ordered]@{
  language = $engine.RecognizerLanguage.LanguageTag
  imageWidth = [int]$decoder.PixelWidth
  imageHeight = [int]$decoder.PixelHeight
  lines = $lines
  latinLanguage = $latinLang
  latinLines = $latinLines
}
$payload | ConvertTo-Json -Depth 6 -Compress
"#;

    let mut cmd = std::process::Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-Command",
        ps_script,
    ])
    .env("SNAPLITE_OCR_PATH", &temp_path)
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped())
    .creation_flags(CREATE_NO_WINDOW);

    if let Some(lang) = preferred_lang {
        let trimmed = lang.trim();
        if !trimmed.is_empty() && trimmed != "auto" {
            cmd.env("SNAPLITE_OCR_LANG", trimmed);
        }
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = fs::remove_file(&temp_path);
            return Err(PlatformError::InternalError(format!(
                "spawn powershell ocr failed: {e}"
            )));
        }
    };

    let stdout_handle = child.stdout.take().map(|mut out| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = out.read_to_end(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut err| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = err.read_to_end(&mut buf);
            buf
        })
    });

    let deadline = Instant::now() + Duration::from_secs(14);
    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(PlatformError::InternalError(
                        "Windows 本地离线 OCR 响应超时，请缩小选区后重试。".into(),
                    ));
                }
                thread::sleep(Duration::from_millis(30));
            }
            Err(e) => {
                let _ = child.kill();
                break Err(PlatformError::InternalError(format!(
                    "wait powershell ocr failed: {e}"
                )));
            }
        }
    };

    let _ = fs::remove_file(&temp_path);
    let stdout_bytes = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr_bytes = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let status = exit_status?;

    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        if stderr.contains("NO_WINDOWS_OCR_LANGUAGE_PACK") {
            return Err(PlatformError::InternalError(
                "未检测到 Windows 系统离线 OCR 语言包，请在系统设置「时间和语言 -> 语言」中安装中文或英文语言包后重试。".into(),
            ));
        }
        if stderr.contains("WINDOWS_OCR_TIMEOUT") {
            return Err(PlatformError::InternalError(
                "Windows 本地离线 OCR 引擎处理超时，请缩小选区后重试。".into(),
            ));
        }
        return Err(PlatformError::InternalError(format!(
            "Windows 本地 OCR 调用失败: {}",
            stderr.trim().chars().take(240).collect::<String>()
        )));
    }

    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let json_text = stdout.trim();
    if json_text.is_empty() {
        return Ok(LocalOcrResult {
            language: "auto".into(),
            image_width: 0,
            image_height: 0,
            lines: Vec::new(),
            latin_language: None,
            latin_lines: Vec::new(),
        });
    }

    serde_json::from_str::<LocalOcrResult>(json_text)
        .map_err(|e| PlatformError::InternalError(format!("parse local ocr json failed: {e}")))
}

