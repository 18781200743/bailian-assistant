@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title 百炼助手 - 开发运行

set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"

echo ============================================
echo   百炼助手 - 开发运行
echo ============================================
echo.

rem ---------- Node.js 20+（当前 Node 太旧时自动切到 nvm 里最新的 20+） ----------
set "NODE_OK="
set "NODE_MAJOR="
where node >nul 2>nul
if not errorlevel 1 (
  for /f "usebackq delims=" %%v in (`node -p "process.versions.node.split('.')[0]" 2^>nul`) do set "NODE_MAJOR=%%v"
  if defined NODE_MAJOR if !NODE_MAJOR! GEQ 20 set "NODE_OK=1"
)
if not defined NODE_OK if defined NVM_HOME (
  set "NODE_DIR="
  for /f "usebackq delims=" %%d in (`powershell -NoProfile -Command "Get-ChildItem (Join-Path $env:NVM_HOME 'v*') -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^v(2[0-9]|[3-9][0-9])\.' } | Sort-Object { [version]$_.Name.TrimStart('v') } -Descending | Select-Object -First 1 -ExpandProperty FullName" 2^>nul`) do set "NODE_DIR=%%d"
  if defined NODE_DIR set "PATH=!NODE_DIR!;!PATH!"
  if defined NODE_DIR (
    for /f "usebackq delims=" %%v in (`node -p "process.versions.node.split('.')[0]" 2^>nul`) do set "NODE_MAJOR=%%v"
    if defined NODE_MAJOR if !NODE_MAJOR! GEQ 20 set "NODE_OK=1"
  )
)
if not defined NODE_OK (
  echo [错误] 需要 Node.js 20 或更高版本，当前版本：!NODE_MAJOR!
  echo        请安装新版 Node.js：https://nodejs.org  ^(或用 nvm use 22.22.1^)
  echo.
  pause
  exit /b 1
)
where npm >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 npm，请重新安装 Node.js。
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [依赖] 首次运行，正在安装前端依赖...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo [错误] npm install 失败，请检查网络后重试。
    pause
    exit /b 1
  )
)

rem ---------- Rust 工具链（自动安装，无需询问） ----------
where cargo >nul 2>nul
if errorlevel 1 (
  echo [1/3] 未检测到 Rust，正在自动下载并安装 rustup...
  set "RUSTUP_INIT=%TEMP%\bailian-rustup-init.exe"
  if exist "%RUSTUP_INIT%" del /f /q "%RUSTUP_INIT%" >nul 2>nul
  set "DL_OK="
  powershell -NoProfile -ExecutionPolicy Bypass -Command "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe' -OutFile '!RUSTUP_INIT!' -UseBasicParsing } catch { exit 1 }"
  if not errorlevel 1 set "DL_OK=1"
  if not defined DL_OK (
    where curl >nul 2>nul
    if not errorlevel 1 (
      curl -L -f -o "!RUSTUP_INIT!" "https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe"
      if not errorlevel 1 set "DL_OK=1"
    )
  )
  if not defined DL_OK (
    echo [错误] rustup 下载失败，请检查网络后重试。
    pause
    exit /b 1
  )
  "!RUSTUP_INIT!" -y --profile minimal --default-toolchain stable --default-host x86_64-pc-windows-msvc
  if errorlevel 1 (
    echo [错误] Rust 自动安装失败，请查看上方报错。
    pause
    exit /b 1
  )
  set "PATH=%USERPROFILE%\.cargo\bin;!PATH!"
  echo Rust 安装完成。
  echo.
)

where cargo >nul 2>nul
if errorlevel 1 (
  echo [错误] 仍然找不到 cargo，请重启本窗口后再试，或手动安装：https://rustup.rs
  pause
  exit /b 1
)

rem ---------- Visual Studio C++ 编译工具（自动安装） ----------
set "VC_OK="
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%VSWHERE%" (
  for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2^>nul`) do set "VC_OK=1"
)

if not defined VC_OK (
  echo [2/3] 未检测到 Visual Studio C++ 编译工具，正在自动安装...
  echo       将安装 VS Build Tools 的「使用 C++ 的桌面开发」组件。
  echo       需要管理员权限（会弹 UAC），下载体积较大，请耐心等待...
  echo.
  where winget >nul 2>nul
  if errorlevel 1 (
    echo [错误] 未检测到 winget，无法自动安装编译工具。
    echo        请手动安装 Visual Studio Build Tools 并勾选「使用 C++ 的桌面开发」。
    pause
    exit /b 1
  )
  winget install --id Microsoft.VisualStudio.2022.BuildTools -e --accept-source-agreements --accept-package-agreements --override "--wait --quiet --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
  if errorlevel 1 (
    echo.
    echo [错误] VS Build Tools 自动安装失败或已取消。
    echo        请手动安装后重新双击本文件。
    pause
    exit /b 1
  )
  echo.
  echo VS Build Tools 安装完成（如提示重启，请先重启电脑）。
  echo.
)

rem ---------- 启动 Tauri 开发模式 ----------
echo [3/3] 正在启动开发模式（首次编译需要几分钟）...
echo.
call npm run tauri dev
set "CODE=%ERRORLEVEL%"
echo.
if not "%CODE%"=="0" (
  echo [错误] 开发模式启动失败（退出码 %CODE%）。
  echo        常见原因：C++ 编译工具没有装完整、需要重启电脑，或端口 1420 被占用。
  echo        详细报错见上方输出。
) else (
  echo 开发模式已退出。
)
echo.
pause
exit /b %CODE%
