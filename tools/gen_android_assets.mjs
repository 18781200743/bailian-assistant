import { cpSync, existsSync, mkdirSync, rmSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const assets = join(root, "android_app", "app", "src", "main", "assets");
const webOut = join(assets, "web");

if (!existsSync(join(root, "dist", "index.html"))) {
  console.error("请先运行 npm run build 生成 dist");
  process.exit(1);
}

rmSync(assets, { recursive: true, force: true });
mkdirSync(webOut, { recursive: true });
cpSync(join(root, "dist"), webOut, { recursive: true });
cpSync(join(root, "src-tauri", "scripts", "runtime.js"), join(assets, "runtime.js"));
cpSync(join(root, "src-tauri", "mapping.json"), join(assets, "mapping.json"));

const iconDir = join(root, "android_app", "app", "src", "main", "res", "mipmap-xxxhdpi");
mkdirSync(iconDir, { recursive: true });
const icon = join(root, "src-tauri", "icons", "128x128@2x.png");
if (existsSync(icon)) copyFileSync(icon, join(iconDir, "ic_launcher.png"));
else copyFileSync(join(root, "src-tauri", "icons", "icon.png"), join(iconDir, "ic_launcher.png"));

console.log("[OK] Android assets 已生成:", assets);
