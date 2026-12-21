use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub const PACK_ID: &str = "opus-mt-zh-en-int8-v1";
pub const PACK_ARCHIVE_NAME: &str = "snaplite-opus-mt-zh-en-int8-v1.zip";
pub const PACK_RUNNER_EXE_NAME: &str = "snaplite-nmt.exe";
pub const PACK_ESTIMATED_BYTES: u64 = 98 * 1024 * 1024; // ~98 MB（中英双向 INT8 量化模型 + 轻量推理器）

pub const DEFAULT_MIRROR_URLS: &[&str] = &[
    "https://releases.kkjss.top/models/snaplite-opus-mt-zh-en-int8-v1.zip",
    "https://github.com/a8655099449/SnapLite/releases/download/models-v1/snaplite-opus-mt-zh-en-int8-v1.zip",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineModelPackStatus {
    pub pack_id: String,
    /// not-installed | downloading | paused | extracting | ready | error
    pub phase: String,
    pub installed: bool,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub disk_bytes: u64,
    pub install_dir: Option<String>,
    pub runner_ready: bool,
    pub active_mirror: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledPackManifest {
    pub pack_id: String,
    pub version: String,
    pub archive_bytes: u64,
    pub sha256: Option<String>,
    pub installed_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NmtRunnerRequest {
    pub source_lang: String,
    pub target_lang: String,
    pub texts: Vec<String>,
    pub model_dir: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NmtRunnerResponse {
    pub source_lang: Option<String>,
    pub target_lang: Option<String>,
    pub translations: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPackTranslateResult {
    pub source_lang: String,
    pub target_lang: String,
    pub translations: Vec<String>,
}

pub struct OfflineModelManagerState {
    pub downloading: AtomicBool,
    pub cancel_requested: AtomicBool,
    pub active_pid: AtomicU64,
    pub last_status: Mutex<Option<OfflineModelPackStatus>>,
}

impl Default for OfflineModelManagerState {
    fn default() -> Self {
        Self {
            downloading: AtomicBool::new(false),
            cancel_requested: AtomicBool::new(false),
            active_pid: AtomicU64::new(0),
            last_status: Mutex::new(None),
        }
    }
}

pub fn is_safe_https_model_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if !trimmed.starts_with("https://") {
        return false;
    }
    if trimmed.contains('\n') || trimmed.contains('\r') || trimmed.contains('"') || trimmed.contains('\'') {
        return false;
    }
    let rest = &trimmed["https://".len()..];
    let host = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    !host.is_empty() && host.contains('.')
}

pub fn resolve_pack_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("无法获取本地数据目录：{e}"))?;
    Ok(base.join("models").join(PACK_ID))
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                total = total.saturating_add(dir_size_bytes(&p));
            }
        }
    }
    total
}

fn build_status_snapshot(app: &AppHandle, state: &OfflineModelManagerState) -> OfflineModelPackStatus {
    if state.downloading.load(Ordering::Acquire) {
        if let Ok(guard) = state.last_status.lock() {
            if let Some(ref s) = *guard {
                return s.clone();
            }
        }
    }

    let Ok(pack_dir) = resolve_pack_dir(app) else {
        return OfflineModelPackStatus {
            pack_id: PACK_ID.into(),
            phase: "not-installed".into(),
            installed: false,
            downloaded_bytes: 0,
            total_bytes: PACK_ESTIMATED_BYTES,
            percent: 0,
            disk_bytes: 0,
            install_dir: None,
            runner_ready: false,
            active_mirror: None,
            error: None,
        };
    };

    let manifest_path = pack_dir.join("ready.json");
    let runner_path = pack_dir.join(PACK_RUNNER_EXE_NAME);
    let part_path = pack_dir.join(format!("{PACK_ARCHIVE_NAME}.part"));

    if manifest_path.exists() {
        let disk = dir_size_bytes(&pack_dir);
        return OfflineModelPackStatus {
            pack_id: PACK_ID.into(),
            phase: "ready".into(),
            installed: true,
            downloaded_bytes: disk,
            total_bytes: disk.max(1),
            percent: 100,
            disk_bytes: disk,
            install_dir: Some(pack_dir.to_string_lossy().to_string()),
            runner_ready: runner_path.exists(),
            active_mirror: None,
            error: None,
        };
    }

    if let Ok(meta) = fs::metadata(&part_path) {
        let cur = meta.len();
        if cur > 0 {
            let pct = ((cur as f64 / PACK_ESTIMATED_BYTES as f64) * 100.0)
                .round()
                .clamp(1.0, 99.0) as u8;
            return OfflineModelPackStatus {
                pack_id: PACK_ID.into(),
                phase: "paused".into(),
                installed: false,
                downloaded_bytes: cur,
                total_bytes: PACK_ESTIMATED_BYTES,
                percent: pct,
                disk_bytes: cur,
                install_dir: Some(pack_dir.to_string_lossy().to_string()),
                runner_ready: false,
                active_mirror: None,
                error: None,
            };
        }
    }

    if let Ok(guard) = state.last_status.lock() {
        if let Some(ref s) = *guard {
            if s.phase == "error" || s.phase == "paused" {
                return s.clone();
            }
        }
    }

    OfflineModelPackStatus {
        pack_id: PACK_ID.into(),
        phase: "not-installed".into(),
        installed: false,
        downloaded_bytes: 0,
        total_bytes: PACK_ESTIMATED_BYTES,
        percent: 0,
        disk_bytes: 0,
        install_dir: Some(pack_dir.to_string_lossy().to_string()),
        runner_ready: false,
        active_mirror: None,
        error: None,
    }
}

fn emit_status(
    app: &AppHandle,
    state: &OfflineModelManagerState,
    status: OfflineModelPackStatus,
) {
    if let Ok(mut guard) = state.last_status.lock() {
        *guard = Some(status.clone());
    }
    let _ = app.emit("snaplite://model-pack-progress", status);
}

#[cfg(target_os = "windows")]
fn kill_pid_quietly(pid: u64) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    if pid == 0 {
        return;
    }
    let _ = Command::new("taskkill.exe")
        .args(["/F", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

#[cfg(not(target_os = "windows"))]
fn kill_pid_quietly(_pid: u64) {}

pub fn get_status(app: &AppHandle, state: &OfflineModelManagerState) -> OfflineModelPackStatus {
    build_status_snapshot(app, state)
}

pub fn cancel_download(state: &OfflineModelManagerState) {
    state.cancel_requested.store(true, Ordering::Release);
    let pid = state.active_pid.load(Ordering::Acquire);
    if pid > 0 {
        kill_pid_quietly(pid);
    }
}

pub fn delete_pack(
    app: &AppHandle,
    state: &OfflineModelManagerState,
) -> Result<OfflineModelPackStatus, String> {
    if state.downloading.load(Ordering::Acquire) {
        cancel_download(state);
        thread::sleep(Duration::from_millis(120));
    }
    let pack_dir = resolve_pack_dir(app)?;
    if pack_dir.exists() {
        fs::remove_dir_all(&pack_dir)
            .map_err(|e| format!("清理离线翻译模型目录失败：{e}"))?;
    }
    if let Ok(mut guard) = state.last_status.lock() {
        *guard = None;
    }
    let status = build_status_snapshot(app, state);
    emit_status(app, state, status.clone());
    Ok(status)
}

pub fn start_download_in_background(
    app: AppHandle,
    state: Arc<OfflineModelManagerState>,
    custom_mirror_url: Option<String>,
) -> Result<OfflineModelPackStatus, String> {
    let current = build_status_snapshot(&app, &state);
    if current.installed {
        return Ok(current);
    }
    if state
        .downloading
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Ok(current);
    }

    state.cancel_requested.store(false, Ordering::Release);
    state.active_pid.store(0, Ordering::Release);

    let mut mirrors: Vec<String> = Vec::new();
    if let Some(custom) = custom_mirror_url {
        let trimmed = custom.trim().to_string();
        if !trimmed.is_empty() && is_safe_https_model_url(&trimmed) {
            mirrors.push(trimmed);
        }
    }
    for url in DEFAULT_MIRROR_URLS {
        if !mirrors.iter().any(|u| u == url) {
            mirrors.push((*url).to_string());
        }
    }

    let initial_status = OfflineModelPackStatus {
        pack_id: PACK_ID.into(),
        phase: "downloading".into(),
        installed: false,
        downloaded_bytes: current.downloaded_bytes,
        total_bytes: PACK_ESTIMATED_BYTES,
        percent: current.percent,
        disk_bytes: current.downloaded_bytes,
        install_dir: current.install_dir.clone(),
        runner_ready: false,
        active_mirror: mirrors.first().cloned(),
        error: None,
    };
    emit_status(&app, &state, initial_status.clone());

    let app_worker = app.clone();
    let state_worker = Arc::clone(&state);

    let spawn_res = thread::Builder::new()
        .name("snaplite-model-downloader".into())
        .spawn(move || {
            let outcome = run_download_worker(&app_worker, &state_worker, &mirrors);
            state_worker.active_pid.store(0, Ordering::Release);
            state_worker.downloading.store(false, Ordering::Release);

            match outcome {
                Ok(final_status) => {
                    emit_status(&app_worker, &state_worker, final_status);
                }
                Err(err_msg) => {
                    let cancelled = state_worker.cancel_requested.load(Ordering::Acquire);
                    let mut snap = build_status_snapshot(&app_worker, &state_worker);
                    if cancelled {
                        snap.phase = "paused".into();
                        snap.error = None;
                    } else {
                        snap.phase = "error".into();
                        snap.error = Some(err_msg);
                    }
                    emit_status(&app_worker, &state_worker, snap);
                }
            }
        });

    if let Err(e) = spawn_res {
        state.downloading.store(false, Ordering::Release);
        return Err(format!("无法启动后台模型下载线程：{e}"));
    }

    Ok(initial_status)
}

#[cfg(target_os = "windows")]
fn run_download_worker(
    app: &AppHandle,
    state: &OfflineModelManagerState,
    mirrors: &[String],
) -> Result<OfflineModelPackStatus, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let pack_dir = resolve_pack_dir(app)?;
    fs::create_dir_all(&pack_dir).map_err(|e| format!("无法创建模型缓存目录：{e}"))?;

    let part_path = pack_dir.join(format!("{PACK_ARCHIVE_NAME}.part"));
    let zip_path = pack_dir.join(PACK_ARCHIVE_NAME);

    let mut last_err = String::from("所有下载镜像均不可用");
    let mut downloaded_ok = false;

    for mirror in mirrors {
        if state.cancel_requested.load(Ordering::Acquire) {
            return Err("paused".into());
        }

        let part_len = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
        emit_status(
            app,
            state,
            OfflineModelPackStatus {
                pack_id: PACK_ID.into(),
                phase: "downloading".into(),
                installed: false,
                downloaded_bytes: part_len,
                total_bytes: PACK_ESTIMATED_BYTES,
                percent: ((part_len as f64 / PACK_ESTIMATED_BYTES as f64) * 100.0)
                    .round()
                    .clamp(0.0, 99.0) as u8,
                disk_bytes: part_len,
                install_dir: Some(pack_dir.to_string_lossy().to_string()),
                runner_ready: false,
                active_mirror: Some(mirror.clone()),
                error: None,
            },
        );

        let mut child = match Command::new("curl.exe")
            .args([
                "-fSL",
                "-C",
                "-",
                "--retry",
                "2",
                "--connect-timeout",
                "15",
                "--max-time",
                "600",
                "-o",
            ])
            .arg(&part_path)
            .arg(mirror)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                last_err = format!("启动后台下载器失败：{e}");
                continue;
            }
        };

        state.active_pid.store(child.id() as u64, Ordering::Release);

        loop {
            if state.cancel_requested.load(Ordering::Acquire) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("paused".into());
            }

            if let Ok(meta) = fs::metadata(&part_path) {
                let cur = meta.len();
                let pct = ((cur as f64 / PACK_ESTIMATED_BYTES as f64) * 100.0)
                    .round()
                    .clamp(1.0, 99.0) as u8;
                emit_status(
                    app,
                    state,
                    OfflineModelPackStatus {
                        pack_id: PACK_ID.into(),
                        phase: "downloading".into(),
                        installed: false,
                        downloaded_bytes: cur,
                        total_bytes: PACK_ESTIMATED_BYTES,
                        percent: pct,
                        disk_bytes: cur,
                        install_dir: Some(pack_dir.to_string_lossy().to_string()),
                        runner_ready: false,
                        active_mirror: Some(mirror.clone()),
                        error: None,
                    },
                );
            }

            match child.try_wait() {
                Ok(Some(status)) => {
                    if status.success() {
                        downloaded_ok = true;
                    } else {
                        last_err = format!(
                            "离线翻译包暂未从镜像拉取成功（退出码 {:?}），请确认模型包已上传至镜像地址或稍后重试。",
                            status.code()
                        );
                    }
                    break;
                }
                Ok(None) => thread::sleep(Duration::from_millis(260)),
                Err(e) => {
                    last_err = format!("检查下载状态失败：{e}");
                    break;
                }
            }
        }

        state.active_pid.store(0, Ordering::Release);
        if downloaded_ok {
            break;
        }
    }

    if !downloaded_ok {
        return Err(last_err);
    }

    let archive_bytes = fs::metadata(&part_path)
        .map(|m| m.len())
        .map_err(|_| "下载完成后未找到离线模型临时文件".to_string())?;
    if archive_bytes < 1024 {
        let _ = fs::remove_file(&part_path);
        return Err("下载的模型文件过小或无效，请检查镜像源地址。".into());
    }

    if zip_path.exists() {
        let _ = fs::remove_file(&zip_path);
    }
    fs::rename(&part_path, &zip_path)
        .map_err(|e| format!("重命名模型压缩包失败：{e}"))?;

    emit_status(
        app,
        state,
        OfflineModelPackStatus {
            pack_id: PACK_ID.into(),
            phase: "extracting".into(),
            installed: false,
            downloaded_bytes: archive_bytes,
            total_bytes: archive_bytes,
            percent: 99,
            disk_bytes: archive_bytes,
            install_dir: Some(pack_dir.to_string_lossy().to_string()),
            runner_ready: false,
            active_mirror: None,
            error: None,
        },
    );

    let sha256_hex = crate::updater::sha256_file_hex(&zip_path).ok();

    let extract_status = Command::new("tar.exe")
        .args(["-xf"])
        .arg(&zip_path)
        .args(["-C"])
        .arg(&pack_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| format!("解压离线翻译包失败：{e}"))?;

    if !extract_status.success() {
        let _ = fs::remove_file(&zip_path);
        return Err(format!("解压离线翻译包失败（退出码 {:?}）", extract_status.code()));
    }

    let _ = fs::remove_file(&zip_path);

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let manifest = InstalledPackManifest {
        pack_id: PACK_ID.into(),
        version: "1".into(),
        archive_bytes,
        sha256: sha256_hex,
        installed_at_ms: now_ms,
    };
    let manifest_json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("写入模型清单失败：{e}"))?;
    fs::write(pack_dir.join("ready.json"), manifest_json)
        .map_err(|e| format!("写入模型完成标记失败：{e}"))?;

    let disk = dir_size_bytes(&pack_dir);
    let runner_ready = pack_dir.join(PACK_RUNNER_EXE_NAME).exists();
    Ok(OfflineModelPackStatus {
        pack_id: PACK_ID.into(),
        phase: "ready".into(),
        installed: true,
        downloaded_bytes: disk,
        total_bytes: disk.max(1),
        percent: 100,
        disk_bytes: disk,
        install_dir: Some(pack_dir.to_string_lossy().to_string()),
        runner_ready,
        active_mirror: None,
        error: None,
    })
}

#[cfg(not(target_os = "windows"))]
fn run_download_worker(
    _app: &AppHandle,
    _state: &OfflineModelManagerState,
    _mirrors: &[String],
) -> Result<OfflineModelPackStatus, String> {
    Err("当前平台暂未内置桌面端模型静默下载器，请在 Windows 桌面客户端运行。".into())
}

pub fn translate_with_installed_pack(
    app: &AppHandle,
    source_lang: &str,
    target_lang: &str,
    texts: Vec<String>,
) -> Result<LocalPackTranslateResult, String> {
    if texts.is_empty() {
        return Ok(LocalPackTranslateResult {
            source_lang: source_lang.to_string(),
            target_lang: target_lang.to_string(),
            translations: Vec::new(),
        });
    }

    let pack_dir = resolve_pack_dir(app)?;
    let manifest_path = pack_dir.join("ready.json");
    if !manifest_path.exists() {
        return Err("离线翻译模型包尚未下载完成，请在「设置 -> 截图与标注」中查看下载进度。".into());
    }

    let runner_path = pack_dir.join(PACK_RUNNER_EXE_NAME);
    if !runner_path.exists() {
        return Err(
            "离线模型已就绪，但缺少轻量推理组件 snaplite-nmt.exe；请确认模型包归档内包含该组件。"
                .into(),
        );
    }

    let req = NmtRunnerRequest {
        source_lang: source_lang.to_string(),
        target_lang: target_lang.to_string(),
        texts,
        model_dir: pack_dir.to_string_lossy().to_string(),
    };
    let req_bytes = serde_json::to_vec(&req)
        .map_err(|e| format!("序列化本地翻译请求失败：{e}"))?;

    let mut cmd = Command::new(&runner_path);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动本地离线翻译引擎失败：{e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(&req_bytes)
            .map_err(|e| format!("向本地翻译引擎写入文本失败：{e}"))?;
    }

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

    let deadline = Instant::now() + Duration::from_secs(12);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("本地离线翻译引擎响应超时（>12s），已自动中止。".into());
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                return Err(format!("等待本地翻译引擎结果失败：{e}"));
            }
        }
    };

    let stdout_bytes = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr_bytes = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        return Err(format!(
            "本地离线翻译执行失败：{}",
            stderr.trim().chars().take(200).collect::<String>()
        ));
    }

    let parsed: NmtRunnerResponse = serde_json::from_slice(&stdout_bytes)
        .map_err(|e| format!("解析本地翻译引擎输出失败：{e}"))?;

    Ok(LocalPackTranslateResult {
        source_lang: parsed.source_lang.unwrap_or_else(|| source_lang.to_string()),
        target_lang: parsed.target_lang.unwrap_or_else(|| target_lang.to_string()),
        translations: parsed.translations,
    })
}

// ============================================================================
// 免密钥多源神经机器翻译桥接（参考 Snow Shot FreeTranslation 架构，零 API Key、零 CORS 限制）
// 优先级：Microsoft Edge 神经翻译（国内直连） -> 腾讯交互翻译 TranSmart（国内直连）
//         -> Google GTX 神经翻译 -> 有道网页翻译 -> MyMemory（带配额告警过滤）
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeOnlineTranslateResult {
    pub source_lang: String,
    pub target_lang: String,
    pub translations: Vec<String>,
    pub provider: String,
}

static EDGE_AUTH_TOKEN_CACHE: Mutex<Option<(String, Instant)>> = Mutex::new(None);

fn url_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for b in input.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", b));
            }
        }
    }
    out
}

fn normalize_edge_target_lang(target: &str) -> &'static str {
    let low = target.trim().to_ascii_lowercase();
    if low.starts_with("zh-hant") || low.starts_with("zh-tw") || low.starts_with("zh-hk") {
        "zh-Hant"
    } else if low.starts_with("zh") {
        "zh-Hans"
    } else if low.starts_with("ja") {
        "ja"
    } else if low.starts_with("ko") {
        "ko"
    } else {
        "en"
    }
}

fn normalize_transmart_lang(lang: &str) -> &'static str {
    let low = lang.trim().to_ascii_lowercase();
    if low.starts_with("zh") {
        "zh"
    } else if low.starts_with("ja") {
        "ja"
    } else if low.starts_with("ko") {
        "ko"
    } else {
        "en"
    }
}

fn normalize_gtx_target_lang(target: &str) -> &'static str {
    let low = target.trim().to_ascii_lowercase();
    if low.starts_with("zh-hant") || low.starts_with("zh-tw") || low.starts_with("zh-hk") {
        "zh-TW"
    } else if low.starts_with("zh") {
        "zh-CN"
    } else if low.starts_with("ja") {
        "ja"
    } else if low.starts_with("ko") {
        "ko"
    } else {
        "en"
    }
}

fn run_curl_request(args: &[String], stdin_body: Option<&[u8]>) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "windows")]
    let curl_bin = "curl.exe";
    #[cfg(not(target_os = "windows"))]
    let curl_bin = "curl";

    let mut cmd = Command::new(curl_bin);
    cmd.args(args)
        .stdin(if stdin_body.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法调用系统网络组件 curl: {e}"))?;

    if let Some(body) = stdin_body {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(body);
        }
    }

    let out = child
        .wait_with_output()
        .map_err(|e| format!("等待翻译网络响应失败: {e}"))?;
    if !out.status.success() {
        return Err(format!("HTTP 请求失败 (code {:?})", out.status.code()));
    }
    Ok(out.stdout)
}

fn fetch_edge_auth_token() -> Result<String, String> {
    if let Ok(guard) = EDGE_AUTH_TOKEN_CACHE.lock() {
        if let Some((ref tok, fetched_at)) = *guard {
            if fetched_at.elapsed() < Duration::from_secs(420) {
                return Ok(tok.clone());
            }
        }
    }

    let args = vec![
        "-fsSL".into(),
        "--connect-timeout".into(),
        "3".into(),
        "--max-time".into(),
        "5".into(),
        "-A".into(),
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0".into(),
        "https://edge.microsoft.com/translate/auth".into(),
    ];
    let bytes = run_curl_request(&args, None)?;
    let token = String::from_utf8_lossy(&bytes).trim().to_string();
    if token.len() < 32 || token.starts_with('<') || token.matches('.').count() < 2 {
        return Err("Edge 翻译鉴权令牌无效".into());
    }

    if let Ok(mut guard) = EDGE_AUTH_TOKEN_CACHE.lock() {
        *guard = Some((token.clone(), Instant::now()));
    }
    Ok(token)
}

fn try_translate_via_edge(
    source_lang: &str,
    target_lang: &str,
    texts: &[String],
) -> Result<FreeOnlineTranslateResult, String> {
    let token = fetch_edge_auth_token()?;
    let to_code = normalize_edge_target_lang(target_lang);
    let url = format!(
        "https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to={to_code}"
    );
    let payload_items: Vec<serde_json::Value> = texts
        .iter()
        .map(|t| serde_json::json!({ "Text": t }))
        .collect();
    let body = serde_json::to_vec(&payload_items).map_err(|e| e.to_string())?;

    let args = vec![
        "-fsSL".into(),
        "--connect-timeout".into(),
        "3".into(),
        "--max-time".into(),
        "6".into(),
        "-X".into(),
        "POST".into(),
        "-H".into(),
        format!("Authorization: Bearer {token}"),
        "-H".into(),
        "Content-Type: application/json; charset=UTF-8".into(),
        "--data-binary".into(),
        "@-".into(),
        url,
    ];
    let resp_bytes = run_curl_request(&args, Some(&body))?;
    let parsed: serde_json::Value =
        serde_json::from_slice(&resp_bytes).map_err(|e| format!("Edge JSON 解析失败: {e}"))?;
    let arr = parsed
        .as_array()
        .ok_or_else(|| "Edge 返回结构非数组".to_string())?;
    if arr.len() != texts.len() {
        return Err("Edge 返回条目数不匹配".into());
    }

    let mut translations = Vec::with_capacity(texts.len());
    let mut detected_src = source_lang.to_string();
    for (idx, item) in arr.iter().enumerate() {
        if idx == 0 {
            if let Some(det) = item
                .get("detectedLanguage")
                .and_then(|d| d.get("language"))
                .and_then(|l| l.as_str())
            {
                detected_src = det.to_string();
            }
        }
        let tr = item
            .get("translations")
            .and_then(|t| t.as_array())
            .and_then(|a| a.first())
            .and_then(|first| first.get("text"))
            .and_then(|s| s.as_str())
            .ok_or_else(|| "Edge 缺少译文字段".to_string())?;
        translations.push(tr.trim().to_string());
    }

    Ok(FreeOnlineTranslateResult {
        source_lang: detected_src,
        target_lang: to_code.to_string(),
        translations,
        provider: "Microsoft Edge 神经翻译".into(),
    })
}

fn try_translate_via_transmart(
    source_lang: &str,
    target_lang: &str,
    texts: &[String],
) -> Result<FreeOnlineTranslateResult, String> {
    let src_code = normalize_transmart_lang(source_lang);
    let tgt_code = normalize_transmart_lang(target_lang);
    if src_code == tgt_code {
        return Err("TranSmart 同语种跳过".into());
    }

    let req_json = serde_json::json!({
        "header": {
            "fn": "auto_translation",
            "client_key": "browser-chrome-126.0.0-Windows_10-df4bd4c5-a65d-44b2-a40f-42f34f3535f2-1718000000000"
        },
        "type": "plain",
        "model_category": "normal",
        "source": {
            "lang": src_code,
            "text_list": texts
        },
        "target": {
            "lang": tgt_code
        }
    });
    let body = serde_json::to_vec(&req_json).map_err(|e| e.to_string())?;
    let args = vec![
        "-fsSL".into(),
        "--connect-timeout".into(),
        "3".into(),
        "--max-time".into(),
        "6".into(),
        "-X".into(),
        "POST".into(),
        "-H".into(),
        "Content-Type: application/json; charset=UTF-8".into(),
        "-A".into(),
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36".into(),
        "--data-binary".into(),
        "@-".into(),
        "https://transmart.qq.com/api/imt".into(),
    ];
    let resp_bytes = run_curl_request(&args, Some(&body))?;
    let parsed: serde_json::Value =
        serde_json::from_slice(&resp_bytes).map_err(|e| format!("TranSmart JSON 解析失败: {e}"))?;
    let list = parsed
        .get("auto_translation")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "TranSmart 未返回 auto_translation".to_string())?;
    if list.len() != texts.len() {
        return Err("TranSmart 返回行数不一致".into());
    }

    let mut translations = Vec::with_capacity(texts.len());
    for item in list {
        let s = item
            .as_str()
            .ok_or_else(|| "TranSmart 译文项非字符串".to_string())?;
        translations.push(s.trim().to_string());
    }

    Ok(FreeOnlineTranslateResult {
        source_lang: src_code.to_string(),
        target_lang: normalize_edge_target_lang(target_lang).to_string(),
        translations,
        provider: "腾讯 TranSmart 神经翻译".into(),
    })
}

fn try_translate_via_gtx(
    source_lang: &str,
    target_lang: &str,
    texts: &[String],
) -> Result<FreeOnlineTranslateResult, String> {
    let tl = normalize_gtx_target_lang(target_lang);
    // 使用不会与自然文本混淆的换行分隔标记者合并请求，一次往返完成多段翻译
    let sep = "\n[[[SNAPLITE_SEG]]]\n";
    let joined = texts.join(sep);
    let encoded = url_encode_component(&joined);
    let url = format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl={tl}&dt=t&q={encoded}"
    );
    let args = vec![
        "-fsSL".into(),
        "--connect-timeout".into(),
        "3".into(),
        "--max-time".into(),
        "6".into(),
        "-A".into(),
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36".into(),
        url,
    ];
    let resp_bytes = run_curl_request(&args, None)?;
    let trimmed = String::from_utf8_lossy(&resp_bytes);
    if trimmed.trim_start().starts_with('<') {
        return Err("GTX 返回 HTML 验证页".into());
    }
    let parsed: serde_json::Value =
        serde_json::from_slice(&resp_bytes).map_err(|e| format!("GTX JSON 解析失败: {e}"))?;
    let segs = parsed
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_array())
        .ok_or_else(|| "GTX 缺少翻译分段".to_string())?;

    let mut full_translated = String::new();
    for seg in segs {
        if let Some(piece) = seg.as_array().and_then(|a| a.first()).and_then(|s| s.as_str()) {
            full_translated.push_str(piece);
        }
    }

    let detected = parsed
        .as_array()
        .and_then(|a| a.get(2))
        .and_then(|s| s.as_str())
        .unwrap_or(source_lang)
        .to_string();

    let parts: Vec<String> = full_translated
        .split("[[[SNAPLITE_SEG]]]")
        .map(|s| s.trim().to_string())
        .collect();
    if parts.len() != texts.len() {
        return Err("GTX 分段还原数量不匹配".into());
    }

    Ok(FreeOnlineTranslateResult {
        source_lang: detected,
        target_lang: normalize_edge_target_lang(target_lang).to_string(),
        translations: parts,
        provider: "Google Neural MT".into(),
    })
}

fn try_translate_via_mymemory(
    source_lang: &str,
    target_lang: &str,
    texts: &[String],
) -> Result<FreeOnlineTranslateResult, String> {
    if texts.len() > 8 {
        return Err("MyMemory 仅用于少量短句兜底".into());
    }
    let sl = if source_lang.starts_with("zh") {
        "zh-CN"
    } else if source_lang.starts_with("ja") {
        "ja"
    } else if source_lang.starts_with("ko") {
        "ko"
    } else {
        "en"
    };
    let tl = normalize_gtx_target_lang(target_lang);
    if sl.eq_ignore_ascii_case(tl) {
        return Err("MyMemory 同语种跳过".into());
    }

    let mut translations = Vec::with_capacity(texts.len());
    for text in texts {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            translations.push(String::new());
            continue;
        }
        let url = format!(
            "https://api.mymemory.translated.net/get?q={}&langpair={}|{}",
            url_encode_component(trimmed),
            sl,
            tl
        );
        let args = vec![
            "-fsSL".into(),
            "--connect-timeout".into(),
            "3".into(),
            "--max-time".into(),
            "5".into(),
            url,
        ];
        let bytes = run_curl_request(&args, None)?;
        let parsed: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|e| format!("MyMemory JSON 失败: {e}"))?;
        let status = parsed
            .get("responseStatus")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let tr = parsed
            .get("responseData")
            .and_then(|d| d.get("translatedText"))
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let upper = tr.to_ascii_uppercase();
        if status != 200
            || tr.is_empty()
            || upper.contains("MYMEMORY WARNING")
            || upper.contains("QUERY LENGTH LIMIT")
            || upper.contains("INVALID LANGUAGE PAIR")
        {
            return Err("MyMemory 配额受限或响应无效".into());
        }
        translations.push(tr);
    }

    Ok(FreeOnlineTranslateResult {
        source_lang: sl.to_string(),
        target_lang: normalize_edge_target_lang(target_lang).to_string(),
        translations,
        provider: "MyMemory Neural MT".into(),
    })
}

pub fn translate_texts_via_free_endpoints(
    source_lang: &str,
    target_lang: &str,
    texts: Vec<String>,
) -> Result<FreeOnlineTranslateResult, String> {
    if texts.is_empty() {
        return Ok(FreeOnlineTranslateResult {
            source_lang: source_lang.to_string(),
            target_lang: target_lang.to_string(),
            translations: Vec::new(),
            provider: "noop".into(),
        });
    }

    if let Ok(res) = try_translate_via_edge(source_lang, target_lang, &texts) {
        return Ok(res);
    }
    if let Ok(res) = try_translate_via_transmart(source_lang, target_lang, &texts) {
        return Ok(res);
    }
    if let Ok(res) = try_translate_via_gtx(source_lang, target_lang, &texts) {
        return Ok(res);
    }
    if let Ok(res) = try_translate_via_mymemory(source_lang, target_lang, &texts) {
        return Ok(res);
    }

    Err("所有免密钥在线神经翻译通道当前均不可达".into())
}

