import {
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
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

// 安卓 WebView 用 file:///android_asset/web/index.html 加载时：
// 1. <script type="module" crossorigin> 会被当成跨域模块请求拦截（file:// 的 origin 是 null），导致白屏；
//    打包产物是单文件 IIFE（无 import/export），直接改成普通 defer 脚本即可。
// 2. <link crossorigin> 同样会走 CORS，去掉 crossorigin 属性。
const indexPath = join(webOut, "index.html");
let html = readFileSync(indexPath, "utf8");
const originalHtml = html;

html = html.replace(/<script\b[^>]*\btype=["']module["'][^>]*>\s*<\/script>/gi, (tag) => {
  const srcMatch = tag.match(/\bsrc=["']([^"']+)["']/i);
  if (!srcMatch) return tag;
  return `<script defer src="${srcMatch[1]}"></script>`;
});
html = html.replace(/\s+crossorigin(?=[\s/>])/gi, "");

if (html !== originalHtml) {
  writeFileSync(indexPath, html, "utf8");
}

if (/\btype=["']module["']/i.test(html)) {
  console.error("[ERROR] Android index.html 仍包含 type=\"module\"，file:// 加载会被拦截：");
  console.error(html);
  process.exit(1);
}

const iconDir = join(root, "android_app", "app", "src", "main", "res", "mipmap-xxxhdpi");
mkdirSync(iconDir, { recursive: true });
const icon = join(root, "src-tauri", "icons", "128x128@2x.png");
if (existsSync(icon)) copyFileSync(icon, join(iconDir, "ic_launcher.png"));
else copyFileSync(join(root, "src-tauri", "icons", "icon.png"), join(iconDir, "ic_launcher.png"));

console.log("[OK] Android assets 已生成:", assets);
console.log("[OK] Android index.html:\n" + html.trim());
