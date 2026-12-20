use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpdateRestart {
    pub exe_path: String,
    pub old_exe_path: String,
    pub target_version: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub phase: String,
    pub version: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallResult {
    pub ok: bool,
    pub version: String,
    pub error: Option<String>,
}

const ALLOWED_UPDATE_HOSTS: &[&str] = &[
    "releases.kkjss.top",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

const UPDATE_STAGE_FLAG_NAME: &str = "snaplite-update-stage.flag";

pub fn is_allowed_download_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return false;
    };
    let host_port = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host_port.split(':').next().unwrap_or("").to_ascii_lowercase();
    ALLOWED_UPDATE_HOSTS.contains(&host.as_str())
}

pub fn sanitize_installer_filename(raw_name: &str) -> String {
    let base = raw_name
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("");
    let mut cleaned = String::with_capacity(base.len());
    let mut prev_dot = false;
    for ch in base.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            cleaned.push(ch);
            prev_dot = false;
        } else if ch == '.' {
            if !prev_dot {
                cleaned.push('.');
                prev_dot = true;
            }
        } else {
            cleaned.push('_');
            prev_dot = false;
        }
    }
    let trimmed = cleaned.trim_matches('.');
    if trimmed.is_empty() {
        return "SnapLite-Setup.exe".to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with(".exe") || lower.ends_with(".msi") {
        trimmed.to_string()
    } else {
        format!("{trimmed}.exe")
    }
}

fn emit_progress(
    app: &AppHandle,
    phase: &str,
    version: &str,
    downloaded_bytes: u64,
    total_bytes: u64,
    percent: u8,
    message: Option<&str>,
) {
    let _ = app.emit(
        "snaplite://update-progress",
        UpdateProgressEvent {
            phase: phase.to_string(),
            version: version.to_string(),
            downloaded_bytes,
            total_bytes,
            percent: percent.min(100),
            message: message.map(|s| s.to_string()),
        },
    );
}

// ============================================================
// 纯 Rust FIPS 180-4 SHA-256（零额外 Cargo 依赖，严控包体积）
// ============================================================

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        while !data.is_empty() {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
    }

    fn finalize_hex(mut self) -> String {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            for b in &mut self.buf[self.buf_len..64] {
                *b = 0;
            }
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        for b in &mut self.buf[self.buf_len..56] {
            *b = 0;
        }
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);

        let mut out = String::with_capacity(64);
        for word in self.state {
            out.push_str(&format!("{word:08x}"));
        }
        out
    }
}

pub fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("无法打开安装包进行校验：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|e| format!("读取安装包校验失败：{e}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(hasher.finalize_hex())
}

#[cfg(target_os = "windows")]
fn download_file_windows(
    url: &str,
    dest: &Path,
    app: &AppHandle,
    version: &str,
    expected_total_bytes: u64,
) -> Result<u64, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let done = Arc::new(AtomicBool::new(false));
    let done_poll = Arc::clone(&done);
    let dest_poll = dest.to_path_buf();
    let app_poll = app.clone();
    let ver_poll = version.to_string();

    let poller = thread::spawn(move || {
        while !done_poll.load(Ordering::Acquire) {
            if let Ok(meta) = fs::metadata(&dest_poll) {
                let cur = meta.len();
                let pct = if expected_total_bytes > 0 {
                    ((cur as f64 / expected_total_bytes as f64) * 100.0)
                        .round()
                        .clamp(1.0, 99.0) as u8
                } else {
                    50
                };
                emit_progress(
                    &app_poll,
                    "downloading",
                    &ver_poll,
                    cur,
                    expected_total_bytes,
                    pct,
                    None,
                );
            }
            thread::sleep(Duration::from_millis(160));
        }
    });

    // 优先使用 Windows 10/11 内置 curl.exe（启动 ~15ms、支持 TLS1.3 与自动重定向、零弹窗）
    let mut status = Command::new("curl.exe")
        .args(["-fSL", "--retry", "2", "--connect-timeout", "15", "-o"])
        .arg(dest)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();

    // 若极旧系统缺失 curl.exe，自动兜底 PowerShell Invoke-WebRequest
    if let Err(ref e) = status {
        if e.kind() == std::io::ErrorKind::NotFound {
            let esc_url = url.replace('\'', "''");
            let esc_dest = dest.to_string_lossy().replace('\'', "''");
            let ps_script = format!(
                "$ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri '{esc_url}' -OutFile '{esc_dest}'"
            );
            status = Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &ps_script])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }
    }

    done.store(true, Ordering::Release);
    let _ = poller.join();

    let exit = status.map_err(|e| format!("启动下载器失败：{e}"))?;
    if !exit.success() {
        let _ = fs::remove_file(dest);
        return Err(format!("下载安装包失败（退出码 {:?}）", exit.code()));
    }

    let final_size = fs::metadata(dest)
        .map(|m| m.len())
        .map_err(|_| "下载完成后未找到安装包文件".to_string())?;
    if final_size == 0 {
        let _ = fs::remove_file(dest);
        return Err("下载的安装包为空文件，请稍后重试".to_string());
    }
    emit_progress(app, "downloading", version, final_size, final_size, 100, None);
    Ok(final_size)
}

#[cfg(target_os = "windows")]
fn run_silent_stage_install_windows(installer: &Path) -> Result<PendingUpdateRestart, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let current_exe = std::env::current_exe()
        .map_err(|e| format!("无法获取当前程序路径：{e}"))?;
    let install_dir = current_exe
        .parent()
        .ok_or_else(|| "无法解析当前安装目录".to_string())?;
    let old_exe_path = PathBuf::from(format!("{}.old", current_exe.to_string_lossy()));

    let flag_path = std::env::temp_dir().join(UPDATE_STAGE_FLAG_NAME);
    let _ = fs::write(&flag_path, "1");

    let ext = installer
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let status = if ext == "msi" {
        // MSI 静默后台安装兜底
        Command::new("msiexec.exe")
            .args(["/i"])
            .arg(installer)
            .args(["/qn", "/norestart"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("启动 MSI 安装器失败：{e}"))?
    } else {
        // NSIS 静默后台覆盖安装（/D= 必须是最后一个参数且不加引号）
        let dir_arg = format!("/D={}", install_dir.to_string_lossy());
        Command::new(installer)
            .arg("/S")
            .raw_arg(dir_arg)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("启动安装包失败：{e}"))?
    };

    // 无论安装成败都清理阶段标记，避免影响后续手动安装
    let _ = fs::remove_file(&flag_path);

    if !status.success() {
        return Err(format!("后台安装未完成（退出码 {:?}）", status.code()));
    }

    if !current_exe.exists() {
        return Err("后台安装后未检测到新版本主程序，请稍后重试".to_string());
    }

    Ok(PendingUpdateRestart {
        exe_path: current_exe.to_string_lossy().to_string(),
        old_exe_path: old_exe_path.to_string_lossy().to_string(),
        target_version: String::new(),
    })
}

pub fn download_and_install_update_blocking(
    app: &AppHandle,
    url: &str,
    asset_name: &str,
    version: &str,
    expected_sha256: Option<&str>,
    total_bytes: u64,
) -> Result<PendingUpdateRestart, String> {
    if !is_allowed_download_url(url) {
        return Err("更新下载地址不在受信任的白名单域名内（仅允许 HTTPS）".to_string());
    }

    let safe_name = sanitize_installer_filename(asset_name);
    let update_dir = std::env::temp_dir().join("SnapLite-Update");
    let _ = fs::create_dir_all(&update_dir);
    let dest = update_dir.join(&safe_name);

    emit_progress(app, "downloading", version, 0, total_bytes, 1, Some("正在下载新版本安装包..."));

    #[cfg(target_os = "windows")]
    {
        let downloaded_size = download_file_windows(url, &dest, app, version, total_bytes)?;

        if let Some(expected) = expected_sha256.map(|s| s.trim().to_ascii_lowercase()) {
            if expected.len() == 64 && expected.chars().all(|c| c.is_ascii_hexdigit()) {
                emit_progress(
                    app,
                    "verifying",
                    version,
                    downloaded_size,
                    downloaded_size,
                    100,
                    Some("正在校验安装包 SHA-256 完整性..."),
                );
                let actual = sha256_file_hex(&dest)?;
                if actual != expected {
                    let _ = fs::remove_file(&dest);
                    return Err("安装包 SHA-256 校验失败，已自动清理损坏文件".to_string());
                }
            }
        }

        emit_progress(
            app,
            "installing",
            version,
            downloaded_size,
            downloaded_size,
            100,
            Some("正在后台静默安装新版本..."),
        );

        let mut pending = run_silent_stage_install_windows(&dest)?;
        pending.target_version = version.trim().trim_start_matches(['v', 'V']).to_string();

        // 后台安装成功后立即清理临时安装包节省磁盘空间
        let _ = fs::remove_file(&dest);

        emit_progress(
            app,
            "ready-to-restart",
            &pending.target_version,
            downloaded_size,
            downloaded_size,
            100,
            Some("新版本已在后台安装完成，点击「更新并重启」即可使用"),
        );

        Ok(pending)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (dest, expected_sha256);
        Err("自动后台覆盖安装目前仅支持 Windows 客户端".to_string())
    }
}

pub fn spawn_relaunch_after_exit(pending: &PendingUpdateRestart) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;

        let pid = std::process::id();
        let esc_new = pending.exe_path.replace('\'', "''");
        let esc_old = pending.old_exe_path.replace('\'', "''");

        // 等待当前旧进程完全退出以释放 single-instance 互斥锁，再清理 .old 并拉起新版本
        let ps_cmd = format!(
            "Wait-Process -Id {pid} -Timeout 8 -ErrorAction SilentlyContinue; \
             Start-Sleep -Milliseconds 180; \
             Remove-Item -LiteralPath '{esc_old}' -Force -ErrorAction SilentlyContinue; \
             Start-Process -FilePath '{esc_new}'"
        );

        let spawned = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                &ps_cmd,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
            .spawn();

        if spawned.is_err() {
            // 极端环境下兜底 cmd 延迟启动
            let exe_path = pending.exe_path.replace('"', "");
            let cmd_line = format!("ping 127.0.0.1 -n 3 >NUL & start \"\" \"{exe_path}\"");
            Command::new("cmd.exe")
                .args(["/C", &cmd_line])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
                .spawn()
                .map_err(|e| format!("拉起新版本客户端失败：{e}"))?;
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = pending;
        Err("重启应用更新目前仅支持 Windows 客户端".to_string())
    }
}

pub fn cleanup_old_binary_on_startup() {
    #[cfg(target_os = "windows")]
    if let Ok(current_exe) = std::env::current_exe() {
        let old_exe = PathBuf::from(format!("{}.old", current_exe.to_string_lossy()));
        if old_exe.exists() {
            let _ = fs::remove_file(&old_exe);
        }
        let flag_path = std::env::temp_dir().join(UPDATE_STAGE_FLAG_NAME);
        if flag_path.exists() {
            let _ = fs::remove_file(&flag_path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_nist_vectors() {
        let mut h = Sha256::new();
        h.update(b"abc");
        assert_eq!(
            h.finalize_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn validates_download_url_allowlist() {
        assert!(is_allowed_download_url(
            "https://releases.kkjss.top/snaplite/SnapLite_0.1.9_x64-setup.exe"
        ));
        assert!(is_allowed_download_url(
            "https://github.com/a8655099449/SnapLite/releases/download/v0.1.9/SnapLite_0.1.9_x64-setup.exe"
        ));
        assert!(!is_allowed_download_url("http://releases.kkjss.top/a.exe"));
        assert!(!is_allowed_download_url("https://evil.example.com/a.exe"));
    }

    #[test]
    fn sanitizes_installer_names() {
        assert_eq!(
            sanitize_installer_filename("../../evil/SnapLite_0.1.9_x64-setup.exe"),
            "SnapLite_0.1.9_x64-setup.exe"
        );
        assert_eq!(sanitize_installer_filename("..."), "SnapLite-Setup.exe");
    }
}
