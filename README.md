# 百炼助手（重写版）

按「轻量跨平台」方案从零搭建：桌面端用 **Tauri 2（Rust）+ Vue + TypeScript**，游戏脚本用 **TypeScript**，后续安卓用 Kotlin 壳复用同一份脚本源码。

当前进度：**登录 + 快速复活（桌面端 Windows / macOS）**

## 已实现

- 独立游戏窗口：移动端 UA、390×844、可调大小；Windows 上使用独立的 WebView2 用户数据目录，Cookie / 登录态本地持久化
- 登录页辅助（`runtime/src/login-bridge.ts`，构建后注入游戏窗口）：
  - 阻止游戏页面脚本误关窗口
  - 隐藏「添加到主屏幕」引导遮罩
  - 补出官方微信扫码登录入口
- 登录状态检测：通过 localStorage 的 `OpenID` / `RoleID` 判断登录，读取 `mainScripts/index.<build>.js` 得到客户端版本
- 状态同步：游戏页通过 Tauri IPC 上报，失败时自动走 `document.title` 事件兜底；主界面实时显示「未启动 / 加载中 / 等待登录 / 已登录」
- **快速复活**（移植自旧版助手，`runtime/src/revive.ts`）：
  - 方式：传送回营地复活（默认/免费）、立即复活（20 绿币）、道具复活、广告复活、免费回营地
  - 全灭面板自动点「放弃/返回」，确认弹窗由宿主发真鼠标点击（Windows 用 user32，macOS 用 CGEvent）
  - 支持手动复活、检测间隔 / MEMK 等待 / 冷却设置，配置自动保存
  - 只有开启后才创建专用定时器（默认 100ms），关闭立即清理
  - 游戏字段映射从 `src-tauri/mapping.json` 注入（沿用旧版映射表）
- **辅助工具**（`runtime/src/tools.ts`，放在「功能模块」页）：
  - 解锁迷雾：隐藏 mist/fog 的 `cc.TiledLayer`，换图自动重新隐藏，关闭恢复；开启时 500ms 轻量检查
  - 鼠标瞬移：开启后在游戏画布地图区域点击，按旧版相机矩阵换算坐标并瞬移（自动避开顶部 HUD 和底部摇杆区）
- 登录桥只有一个 1 秒（登录后 3 秒）的轻量定时器，不遍历 Cocos 场景树

## 目录

```
bailian/
  src/                        主界面（Vue 3 + TS）
  runtime/src/index.ts        注入游戏页的运行时入口（登录 + 快速复活）
  runtime/src/login-bridge.ts 登录页辅助与状态检测
  runtime/src/revive.ts       快速复活逻辑
  runtime/src/host.ts         游戏页→宿主上报通道（IPC + title 兜底）
  src-tauri/
    src/lib.rs                打开游戏窗口、注入脚本、登录/复活命令、确认弹窗真实点击
    scripts/runtime.js        运行时构建产物（由 npm run build:runtime 生成）
    mapping.json              各游戏 build 字段映射
    capabilities/             Tauri 权限：主窗口 + 游戏页远程上报
```

## 开发 / 打包

前置：

- Node.js 20+
- Rust stable（<https://rustup.rs>）
- Windows：安装 Visual Studio Build Tools，勾选「使用 C++ 的桌面开发」；Win10 需有 WebView2 Runtime
- macOS：Xcode Command Line Tools（使用系统 WKWebView，不再内嵌 Chrome）

Windows 直接双击项目根目录的 **`开发运行.bat`** 即可（自动安装依赖、检查 Rust，然后启动开发模式；没装 Rust 时会提示可一键用 winget 安装）。

也可以手动执行：

```bash
npm install
npm run build:runtime   # 生成 src-tauri/scripts/login-bridge.js
npm run tauri dev       # 开发运行
npm run tauri build     # 打 Windows / macOS 安装包
```

当前开发机只装了 Node 与 .NET，没有 Rust 工具链，所以前端和登录桥已构建通过，Tauri 外壳需要装好 Rust 前置后再执行 `npm run tauri dev`。

## 后续

1. 在 Windows / macOS 实测登录页（手机验证码 + 微信扫码）
2. 接入运行时框架（事件总线监听、功能级定时器、快照协议）
3. 安卓 Kotlin 壳复用 `runtime/` 的 TS 源码
