# SnapLite

对标 **Snipaste** 的极简超轻量桌面效率工具：**截图选区 + 矢量标注 + 原生位图屏幕贴图（Pin）+ 无 FFmpeg 选框录视频（MP4）+ 选框录 GIF**。

- **极致体积（安装包 `< 2.5 MB`）**：前端仅保留 `react`、`react-dom`、`lucide-react`，零 `@tauri-apps/api`、零 `ffmpeg`、零重型 UI 库；通过 `withGlobalTauri: true` 动态桥接 Tauri v2 原生能力。
- **常驻托盘 + `< 50ms` 瞬时唤醒**：桌面端预热隐藏透明覆盖层窗口 `capture-overlay`（`index.html?overlay=1`），按下 `F1` / `F2` 瞬时呈现无闪烁选区。
- **零多 WebView2 内存膨胀**：Windows 屏幕贴图采用原生 Win32 `WS_EX_LAYERED | WS_EX_TOPMOST` 无边框位图窗口（`UpdateLayeredWindow`），单张贴图仅占 `2~4 MB` 内存。
- **零 FFmpeg 选框录制**：Windows MP4 采用 `MediaFoundation` (`IMFSinkWriter`) H.264 硬件编码；GIF 采用 Rust `gif` crate 流式边录边写盘。
- **浏览器 / AI Studio 沙箱 100% 兼容预览**：在无 Tauri 运行时的网页环境中自动切换为高清多窗口动态桌面 + Web 流式 GIF89a / MediaRecorder 完整交互预览。

---

## 本地构建 Windows 客户端（`.exe` / `.msi`）

### 1. 环境准备（Windows 10 / 11）

1. **Node.js** `>= 20`
2. **Rust 工具链** `>= 1.77.2`（`x86_64-pc-windows-msvc`，安装 Visual Studio C++ Build Tools）
3. **WebView2 Runtime**（Windows 10/11 系统自带）
4. 安装 Tauri v2 Cargo 子命令（保持 `package.json` 零重型依赖）：
   ```bash
   cargo install tauri-cli --version "^2.0.0" --locked
   ```

### 2. 开发调试与打包发布

```bash
# 1. 安装前端轻量依赖
npm install

# 2. （可选）重新生成全套 Tauri 多尺寸图标 (.ico / .icns / .png)
npm run icons:tauri

# 3. 启动 Tauri 桌面端实时联调（系统托盘 + F1/F2/F3 全局热键 + 原生贴图与录制）
cargo tauri dev

# 4. 构建极限体积优化的正式版安装包（开启 LTO + opt-level="z" + strip）
cargo tauri build
```

打包产物位于：
- NSIS 安装包：`src-tauri/target/release/bundle/nsis/SnapLite_0.1.2_x64-setup.exe`
- MSI 安装包：`src-tauri/target/release/bundle/msi/SnapLite_0.1.2_x64_en-US.msi`

---

## GitHub Actions 云端一键打包

仓库已内置 [`.github/workflows/release-tauri.yml`](.github/workflows/release-tauri.yml)：
- 推送代码到 `main` 分支（或手动点击 **Run workflow**）即可自动编译 Windows `.exe` / `.msi` 安装包、读取 `docs/releases/v<当前>.md` 发布 GitHub Release，并在发布成功后按逢 10 进 1 规则自动归档 `CHANGELOG.md`、推进下一开发版本号并预建下一版更新记录模板。

---

## Rust / 桌面端改动校验规范

修改 `src-tauri/` 代码后、提交或打包前请先运行：

```bash
npm run lint
npm run check:rust
npm test
```

详细检查项与约定见 [`docs/rust-check-standard.md`](docs/rust-check-standard.md)。
