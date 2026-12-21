# SnapLite Rust / 桌面端改动校验规范

由于日常开发或云端沙箱环境可能未安装 Windows `cargo` / MSVC 工具链，凡是修改 `src-tauri/` 下任何 Rust 代码时，提交或触发打包前**必须**执行以下三道防线：

## 1. 提交前必跑的零依赖静态预检（秒级）

```bash
npm run check:rust
npm run lint
npm test
```

`scripts/check-rust-static.mjs` 会自动扫描 `src-tauri/src/**/*.rs`，在没有 `cargo` 的环境下提前拦截以下高频编译错误：

1. **定界符失衡**：`()` / `{}` / `[]` 未闭合或错位（自动跳过注释、`r#"..."#` 原始字符串与字符字面量）。
2. **模块声明缺失**：`mod foo;` 对应的 `foo.rs` 或 `foo/mod.rs` 不存在。
3. **非法枚举变体**：例如 `PlatformError::Native`、`PlatformError::Unsupported` 等不存在的 `Enum::Variant` 引用。
4. **`platform/` 漏导类型**：`windows.rs` / `macos.rs` 使用了 `platform/mod.rs` 导出类型（如 `LocalOcrResult`），但顶部 `use super::{ ... }` 漏写。
5. **Tauri 命令双向不一致**：`#[tauri::command]` 函数忘记注册进 `tauri::generate_handler![]`，或注册了不存在的函数名。
6. **跨模块可见性错误**：`crate::foo::bar` 调用了非 `pub` 导出的符号。
7. **Win32 FFI 重复声明**：`win32_ffi.rs` 中同名 `pub const` / `pub struct` / `pub type` / `pub fn` 冲突。

## 2. 本机装有 Rust 时的额外检查（推荐）

在 Windows 或装有 Rust 工具链的机器上，打包前加跑：

```bash
cd src-tauri && cargo check --target x86_64-pc-windows-msvc
```

## 3. GitHub Actions 快速失败（CI Gate）

`.github/workflows/release-tauri.yml` 已在耗时的 `cargo tauri build` 之前依次执行：

1. `npm run lint`（TypeScript 类型检查）
2. `npm run check:rust`（Rust 静态预检）
3. `npm test`（前端与脚本单元测试，含 Rust 预检回归测试）

只要出现上述任何静态错误，CI 会在几秒内直接报错并指出**文件名与行号**，避免白等构建完成才失败。

## 4. 新增跨文件符号的 30 秒习惯

每次向 `src-tauri/src/` 新增 `struct` / `enum` / `#[tauri::command]` / `pub fn` 时，按顺序核对：
- 在 `platform/mod.rs` 新增类型 → 同步检查 `windows.rs` / `macos.rs` 顶部 `use super::{ ... }`。
- 使用 `PlatformError::...` → 只用 `mod.rs` 中已定义的变体（`PlatformNotSupported` / `PermissionDenied` / `InvalidArgument` / `SessionNotFound` / `InternalError`）。
- 新增 `#[tauri::command]` → 同步加入 `lib.rs` 的 `tauri::generate_handler![]`。
- 改完立即运行 `npm run check:rust && npm test`。
