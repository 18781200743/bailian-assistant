#!/usr/bin/env bash
# 百炼助手 · macOS 打包脚本（在 Mac 上运行）
set -e
cd "$(dirname "$0")"

echo "============================================"
echo "  百炼助手 - macOS 打包"
echo "============================================"

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js 20+：https://nodejs.org"
  exit 1
fi
if ! command -v cargo >/dev/null 2>&1; then
  echo "[错误] 未检测到 Rust，请先安装：https://rustup.rs"
  echo "       还需要 Xcode Command Line Tools：xcode-select --install"
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "[1/3] 安装前端依赖..."
  npm install --no-audit --no-fund
fi

echo "[2/3] 构建运行时和前端..."
npm run build

echo "[3/3] 打包 macOS 应用（首次需要几分钟）..."
npm run tauri build

echo
echo "============================================"
echo "  打包完成！"
echo "  应用：src-tauri/target/release/bundle/macos/百炼助手.app"
echo "  安装包：src-tauri/target/release/bundle/dmg/*.dmg"
echo "============================================"
