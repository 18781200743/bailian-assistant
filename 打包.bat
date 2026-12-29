@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title 百炼助手 - 打包

set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"

echo ============================================
echo   百炼助手 - 打包发布
echo ============================================
echo.

rem ---------- Node.js 20+ ----------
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
  echo        请安装新版 Node.js：https://nodejs.org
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

rem ---------- Rust + VC ----------
where cargo >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Rust，请先双击「开发运行.bat」自动安装。
  pause
  exit /b 1
)

set "VC_OK="
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%VSWHERE%" (
  for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2^>nul`) do set "VC_OK=1"
)
if not defined VC_OK (
  echo [错误] 未检测到 Visual Studio C++ 编译工具，请先双击「开发运行.bat」自动安装。
  pause
  exit /b 1
)

echo [1/2] 正在构建运行时和前端...
call npm run build
if errorlevel 1 (
  echo [错误] 前端构建失败。
  pause
  exit /b 1
)

echo [2/2] 正在打包（首次编译需要几分钟）...
echo.
call npm run tauri build
set "CODE=%ERRORLEVEL%"
echo.
if not "%CODE%"=="0" (
  echo [错误] 打包失败（退出码 %CODE%），详细报错见上方。
  pause
  exit /b %CODE%
)

echo ============================================
echo   打包完成！
echo   安装包目录：src-tauri\target\release\bundle\
echo    - Windows：nsis\*.exe 或 msi\*.msi
echo    - macOS：dmg\*.dmg 或 macos\*.app
echo ============================================
echo.
pause
exit /b 0
