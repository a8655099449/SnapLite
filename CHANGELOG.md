# SnapLite Changelog

## v0.1.4 (2026-12-19)

> 预建日期：2026-12-19 · 下一版本迭代记录

### 本次更新内容

- 持续优化桌面端截图、贴图与无 FFmpeg 录制体验。

---

## v0.1.3 (2026-12-19)

> 更新日期：2026-12-19 · Windows 真机实测 P0 原生体验修复版

### 本次更新内容

- **纯托盘静默启动与原生开机自启**：桌面端启动后直接静默驻留系统托盘（不弹出主界面，彻底停用模拟桌面 Canvas 刷新以保持近零空闲 CPU/内存占用）；仅在右键托盘点击「偏好设置...」时打开设置与历史中心，并基于 Win32 注册表 `HKCU\...\Run` 补齐 0 额外体积的开机自启动同步开关。
- **单击 / 双击托盘图标瞬时截图**：左键单击或双击系统托盘图标（内置 350ms 防抖）均直接进入全屏选区截图，无需再绕经主窗口。
- **应用外全局快捷键可靠性升级**：消除主窗与暖覆盖层双窗重复注册竞态，升级显式 `Code + Modifiers` 热键解析与按热键 ID 匹配机制，新增系统热键占用冲突检测提示与一键切换 `Alt+A / Alt+R` 备用方案。
- **高分屏（125% / 150% / 200% DPI）窗口自动吸附对齐**：统一 DWM 物理像素窗口边界与覆盖层 CSS 逻辑坐标换算，支持鼠标悬停窗口高对比度吸附高亮、顶边防裁切标题尺寸角标与左键单击一键锁定整窗。
- **原生贴图 Win32 右键上下文菜单与跨窗口历史同步**：移除贴图右键误关闭逻辑，新增原生 Win32 右键菜单（复制图片、重置/缩放、100%/70%/40% 透明度、鼠标穿透、关闭单张或全部贴图），并通过跨窗口原子合并存储与广播事件确保截图、贴图、录制历史在设置中心实时同步不丢失。

---

## v0.1.2 (2026-12-19)

> 发布日期：2026-12-19 · 修复 GitHub Actions 无锁文件构建报错与 Windows `rc.exe` 图标资源兼容性

### 本次更新内容

- **修复 GitHub Actions 云端打包失败问题（`.github/workflows/release-tauri.yml`）**：
  - 修复 AI Studio 同步到 GitHub 时默认不含 `package-lock.json` 导致 `actions/setup-node`（`cache: npm`）报 `Dependencies lock file is not found` 以及 `npm ci` 中断的问题；改为自动探测锁文件存在时走 `npm ci`、无锁文件时走 `npm install --no-audit --no-fund`。
  - 将 `actions/checkout`、`actions/setup-node`、`actions/upload-artifact` 升级至 `@v6`，消除 GitHub Actions Runner Node.js 20 弃用警告。
  - 将原本耗时的源码编译 `cargo install tauri-cli` 优化为直接下载官方预编译二进制 `cargo-tauri-x86_64-pc-windows-msvc.zip`（保留自动回退），将云端构建耗时缩短约 8～10 分钟；同时支持在 Actions 页面手动点击 **Run workflow** 直接下载 `.exe` / `.msi` 构建产物或勾选一键发布 GitHub Release。
- **升级 Windows `.ico` 为标准 Win32 3.00 DIB 多层图标（`scripts/generate-tauri-icons.mjs`）**：
  - 将 `src-tauri/icons/icon.ico` 升级为 `16 / 24 / 32 / 48 / 64` 标准 Win32 3.00 DIB 位图帧（Bottom-Up BGRA + DWORD 对齐 1-bpp AND 掩码）+ `256x256` RGBA PNG 帧（由小到大排列），确保 Windows SDK `rc.exe`、WiX（`.msi`）与 NSIS（`.exe`）编译 100% 零格式报错。
- **默认更新仓库源对齐**：
  - 将内置 GitHub Releases 更新检查默认仓库源更新为 `a8655099449/SnapLite`。
- **消除 `esbuild` 依赖冲突与重复图标覆盖**：
  - 移除 `package.json` 中与 `vite@^8.3.0` peer 依赖范围冲突的冗余 `esbuild@^0.25.0`，彻底解决 `npm install` 的 `ERESOLVE` 中断报错。
  - 移除 CI 构建步骤中重复执行的 `cargo tauri icon`，避免二次覆盖 `scripts/generate-tauri-icons.mjs` 已生成的标准 6 层 Win32 3.00 DIB `.ico` 图标。
- **单实例保护与推送 `main` 自动发版流水线**：
  - 接入 `tauri-plugin-single-instance` 单实例保护，防止重复双击启动出现多个托盘图标，并在二次启动时自动恢复并聚焦主设置窗口。
  - 新增 `scripts/bump-version.mjs` 并升级 GitHub Actions 为推送 `main` 自动构建发版流水线：自动读取 `docs/releases/v<当前>.md` 发布 Release，发布成功后按逢 10 进 1 规则自动归档 `CHANGELOG.md`、推进下一开发版本号并预建下一版更新记录模板。
