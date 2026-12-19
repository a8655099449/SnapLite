use std::collections::HashMap;
use std::ffi::c_void;
use std::fs::{self, File};
use std::io::{BufWriter, Cursor};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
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
    CaptureFrame, CaptureRect, NativeShortcutAction, NativeShortcutBindings, PermissionState,
    PermissionStatusValue, PinCreated, PinImagePayload, PinPatch, PlatformCaptureBackend,
    PlatformError, PlatformResult, RecordingMode, RecordingStarted, RecordingSummary,
    StartRecordingOptions, WindowRectInfo,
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

        let scale_factor = query_system_scale_factor();

        Ok(CaptureFrame {
            data_url,
            width: target.width,
            height: target.height,
            scale_factor,
            origin_x: target.x,
            origin_y: target.y,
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
    ) -> PlatformResult<[bool; 4]> {
        Ok(update_win32_ll_keyboard_bindings(bindings))
    }

    fn set_shortcut_recording_paused(&self, paused: bool) {
        HOOK_RECORDING_PAUSED.store(paused, Ordering::Relaxed);
        if paused {
            HOOK_HELD_VK.store(0, Ordering::Relaxed);
        }
    }

    fn prepare_overlay_window(&self, raw_hwnd: isize) {
        disable_win32_dwm_transitions(raw_hwnd);
    }

    fn activate_overlay_window(&self, raw_hwnd: isize, rect: CaptureRect) {
        force_activate_win32_overlay(raw_hwnd, rect);
    }

    fn show_tray_startup_notice(&self, title: &str, subtitle: &str) {
        spawn_win32_tray_startup_toast(title, subtitle);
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
static HOOK_BINDING_RECORD: AtomicU32 = AtomicU32::new(0);
static HOOK_BINDING_QUICK_PIN: AtomicU32 = AtomicU32::new(0);
static HOOK_BINDING_TOGGLE_PINS: AtomicU32 = AtomicU32::new(0);
static HOOK_RECORDING_PAUSED: AtomicBool = AtomicBool::new(false);
static HOOK_INSTALLED_OK: AtomicBool = AtomicBool::new(false);
static HOOK_THREAD_STARTED: AtomicBool = AtomicBool::new(false);
static HOOK_HELD_VK: AtomicU32 = AtomicU32::new(0);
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
                let matched = if packed == HOOK_BINDING_CAPTURE.load(Ordering::Relaxed) {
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
                    if HOOK_HELD_VK.swap(kb.vkCode, Ordering::Relaxed) != kb.vkCode {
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

fn update_win32_ll_keyboard_bindings(bindings: &NativeShortcutBindings) -> [bool; 4] {
    let b0 = encode_win32_hook_shortcut(&bindings.start_capture);
    let b1 = encode_win32_hook_shortcut(&bindings.start_region_record);
    let b2 = encode_win32_hook_shortcut(&bindings.quick_pin_clipboard);
    let b3 = encode_win32_hook_shortcut(&bindings.toggle_pins_visibility);

    HOOK_BINDING_CAPTURE.store(b0, Ordering::Relaxed);
    HOOK_BINDING_RECORD.store(b1, Ordering::Relaxed);
    HOOK_BINDING_QUICK_PIN.store(b2, Ordering::Relaxed);
    HOOK_BINDING_TOGGLE_PINS.store(b3, Ordering::Relaxed);
    HOOK_HELD_VK.store(0, Ordering::Relaxed);

    let hook_live = HOOK_INSTALLED_OK.load(Ordering::Acquire);
    [
        hook_live && b0 != 0,
        hook_live && b1 != 0,
        hook_live && b2 != 0,
        hook_live && b3 != 0,
    ]
}

fn disable_win32_dwm_transitions(raw_hwnd: isize) {
    if raw_hwnd == 0 {
        return;
    }
    unsafe {
        let disable: BOOL = 1;
        let _ = DwmSetWindowAttribute(
            raw_hwnd as HWND,
            DWMWA_TRANSITIONS_FORCEDISABLED,
            (&disable as *const BOOL) as *const c_void,
            std::mem::size_of::<BOOL>() as DWORD,
        );
    }
}

fn force_activate_win32_overlay(raw_hwnd: isize, rect: CaptureRect) {
    if raw_hwnd == 0 {
        return;
    }
    disable_win32_dwm_transitions(raw_hwnd);
    unsafe {
        let hwnd = raw_hwnd as HWND;
        if IsIconic(hwnd) != 0 {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        if rect.width > 0 && rect.height > 0 {
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                rect.x,
                rect.y,
                rect.width as i32,
                rect.height as i32,
                SWP_SHOWWINDOW,
            );
        } else {
            let _ = ShowWindow(hwnd, SW_SHOW);
        }

        let fg_hwnd = GetForegroundWindow();
        if fg_hwnd == hwnd {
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

        // 若仍受 Windows 前台锁限制，合成未分配虚拟键 0xE8 解锁后台进程置顶聚焦（不触发 Alt 菜单栏闪烁）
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

struct TrayStartupToastText {
    title: Vec<u16>,
    subtitle: Vec<u16>,
    scale: f64,
}

static TRAY_TOAST_TEXT: OnceLock<Mutex<TrayStartupToastText>> = OnceLock::new();
static TRAY_TOAST_CLASS_REGISTERED: OnceLock<()> = OnceLock::new();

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

                // COLORREF 为 0x00BBGGRR
                let border_brush = CreateSolidBrush(0x0047_3528); // #283547 深石板边框
                let bg_brush = CreateSolidBrush(0x0026_170F); // #0F1726 深邃底色
                let accent_brush = CreateSolidBrush(0x00E9_A50E); // #0EA5E9 天青强调色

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

                if let Some(lock) = TRAY_TOAST_TEXT.get() {
                    if let Ok(data) = lock.lock() {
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
                            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX | DT_END_ELLIPSIS,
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
                            DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX | DT_END_ELLIPSIS,
                        );

                        let _ = SelectObject(hdc, old_font);
                        if font_title != 0 {
                            DeleteObject(font_title);
                        }
                        if font_sub != 0 {
                            DeleteObject(font_sub);
                        }
                    };
                }
                let _ = EndPaint(hwnd, &ps);
            }
            0
        }
        WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_TIMER => {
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
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn spawn_win32_tray_startup_toast(title: &str, subtitle: &str) {
    let title_w = to_wide_null(title);
    let subtitle_w = to_wide_null(subtitle);
    let scale = query_system_scale_factor().clamp(1.0, 3.0);

    let store = TRAY_TOAST_TEXT.get_or_init(|| {
        Mutex::new(TrayStartupToastText {
            title: Vec::new(),
            subtitle: Vec::new(),
            scale: 1.0,
        })
    });
    if let Ok(mut guard) = store.lock() {
        guard.title = title_w;
        guard.subtitle = subtitle_w;
        guard.scale = scale;
    };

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

            let card_w = (324.0 * scale).round() as i32;
            let card_h = (70.0 * scale).round() as i32;
            let margin = (14.0 * scale).round() as i32;
            let pos_x = (work.right - card_w - margin).max(work.left + 8);
            let pos_y = (work.bottom - card_h - margin).max(work.top + 8);

            let win_name = to_wide_null("SnapLite Ready");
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

            disable_win32_dwm_transitions(hwnd as isize);
            let corner_pref: DWORD = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&corner_pref as *const DWORD) as *const c_void,
                std::mem::size_of::<DWORD>() as DWORD,
            );

            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = SetTimer(hwnd, 1, 3400, std::ptr::null());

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
