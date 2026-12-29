/**
 * 百炼助手 · 游戏页登录桥（桌面端：Windows WebView2 / macOS WKWebView）
 *
 * 由 Tauri 在文档创建前注入到游戏窗口：
 *  1. 阻止游戏页面脚本误关窗口
 *  2. 登录页隐藏「添加到主屏幕」遮罩，并补出官方微信扫码入口
 *  3. 检测登录状态、客户端版本号，回报给宿主 Rust
 *
 * 性能约束：
 *  - 只存在一个 1 秒（登录后 3 秒）的轻量定时器；
 *  - 不做 Cocos 场景树遍历，不访问游戏业务对象；
 *  - 登录完成后停止 DOM 遮罩/扫码辅助，只保留低频状态检测。
 */

import { reportLogin, type LoginPayload } from "./host";
import { detectBuild } from "./util";

const w = window as unknown as Window & {
  __bailianLoginBridge?: boolean;
  __bailianLoginSnapshot?: LoginPayload;
  cc?: { director?: { getScene?: () => unknown } };
  AladinConfig?: { appIdConfig?: { h5?: string } };
  close: typeof window.close;
};

const GAME_HOST_RE = /(^|\.)boomegg\.cn$/i;
const QR_APPID = "wx565e856587e12457";
const QR_REDIRECT =
  "https%3A%2F%2Fsprogram.xnxykj.cn%2Fbox%2Fh5%2Fwxpc_login_redirect";
const DEFAULT_APPID = "wx77200645d1c7f35f";

function isGameHost(): boolean {
  return GAME_HOST_RE.test(location.hostname);
}

function safeGet(key: string): string {
  try {
    return localStorage.getItem(key) || "";
  } catch (_) {
    return "";
  }
}

function mask(value: string): string {
  const text = String(value || "").trim();
  if (!text) return "";
  return text.length > 8 ? `${text.slice(0, 3)}***${text.slice(-3)}` : text;
}

/** 阻止游戏页面脚本调用 window.close() 把整个游戏窗口关掉。 */
function installKeepOpen(): void {
  try {
    w.close = function blockedClose(): void {
      try {
        localStorage.setItem("bl_close_blocked", String(Date.now()));
      } catch (_) {
        /* ignore */
      }
    };
  } catch (_) {
    /* ignore */
  }
}

function hasGameScene(): boolean {
  try {
    return Boolean(w.cc?.director?.getScene?.());
  } catch (_) {
    return false;
  }
}

function hasLoginUi(): boolean {
  if (!isGameHost()) return false;
  try {
    const frames = document.querySelectorAll("iframe");
    for (let i = 0; i < frames.length; i += 1) {
      if (String(frames[i].src || "").includes("phone.html")) return true;
    }
    const text = (document.body?.innerText || "").slice(0, 600);
    return /验证码|手机号登录|微信登录|扫码登录|微信扫码/.test(text);
  } catch (_) {
    return false;
  }
}

function hideNode(el: Element | null): void {
  if (!el || !(el instanceof HTMLElement)) return;
  el.style.setProperty("display", "none", "important");
  el.style.setProperty("visibility", "hidden", "important");
  el.style.setProperty("pointer-events", "none", "important");
  try {
    el.remove();
  } catch (_) {
    /* ignore */
  }
}

function looksLikeGuide(text: string): boolean {
  if (!text) return false;
  return (
    text.includes("添加到主屏幕") ||
    text.includes("从桌面进入") ||
    text.includes("分享按钮")
  );
}

/** 去掉「添加到主屏幕」引导遮罩，只改 DOM，不碰游戏逻辑。 */
function sweepGuide(): void {
  try {
    const all = document.querySelectorAll("div,section,aside,article");
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      const text = (el.textContent || "").slice(0, 800);
      if (!looksLikeGuide(text)) continue;
      let target: Element = el;
      let parent = target.parentElement;
      for (let depth = 0; depth < 4 && parent; depth += 1) {
        if (parent === document.body || parent === document.documentElement) break;
        const parentText = (parent.textContent || "").slice(0, 800);
        if (!looksLikeGuide(parentText)) break;
        target = parent;
        parent = parent.parentElement;
      }
      hideNode(target);
    }
    const masks = document.querySelectorAll(
      '[class*="guide"],[class*="mask"],[class*="overlay"],[id*="guide"],[id*="mask"]',
    );
    for (let j = 0; j < masks.length; j += 1) {
      const node = masks[j];
      const text = (node.textContent || "").slice(0, 800);
      if (looksLikeGuide(text)) hideNode(node);
    }
  } catch (_) {
    /* ignore */
  }
  try {
    Object.defineProperty(navigator, "standalone", {
      configurable: true,
      get: () => true,
    });
  } catch (_) {
    /* ignore */
  }
}

function isWechatLink(link: string): boolean {
  return /^https:\/\/open\.weixin\.qq\.com\/connect\/qrconnect\?/.test(String(link || ""));
}

/** 给手机 H5 登录页补上官方微信扫码入口（与旧版助手保持同一行为）。 */
function ensureWechatLogin(): void {
  try {
    let link = safeGet("wxPcLoginLink");
    // 手机 UA 下游戏接口可能不返回 wxPcLoginLink，或写入 "undefined"/"null"，这里统一修正成官方扫码链接
    if (!isWechatLink(link)) {
      const appid = w.AladinConfig?.appIdConfig?.h5 || DEFAULT_APPID;
      link =
        `https://open.weixin.qq.com/connect/qrconnect?appid=${QR_APPID}` +
        `&redirect_uri=${QR_REDIRECT}` +
        `&response_type=code&scope=snsapi_login&state=${encodeURIComponent(appid)}#wechat_redirect`;
      try {
        localStorage.setItem("wxPcLoginLink", link);
      } catch (_) {
        /* ignore */
      }
    }
    // 兼容登录页放在 iframe（phone.html）或直接渲染在顶层页面的情况，不依赖 iframe.src 判断
    const docs: Document[] = [];
    try {
      if (document) docs.push(document);
    } catch (_) {
      /* ignore */
    }
    const frames = document.querySelectorAll("iframe");
    for (let i = 0; i < frames.length; i += 1) {
      try {
        const doc = frames[i].contentDocument;
        if (doc) docs.push(doc);
      } catch (_) {
        /* 跨域 iframe 忽略 */
      }
    }
    for (const doc of docs) {
      try {
        const section = doc.getElementById("other-login-section") as HTMLElement | null;
        if (!section) continue;
        section.style.setProperty("display", "flex", "important");
        const loginItems = section.querySelectorAll("img, button, a");
        for (let j = 0; j < loginItems.length; j += 1) {
          const item = loginItems[j] as HTMLElement;
          if (item.style.display === "none" || item.style.visibility === "hidden") {
            item.style.setProperty("display", "block", "important");
            item.style.setProperty("visibility", "visible", "important");
          }
        }
      } catch (_) {
        /* ignore */
      }
    }
  } catch (_) {
    /* 跨域 iframe 或游戏改版时忽略 */
  }
}

function computeState(): LoginPayload {
  const openId = safeGet("OpenID");
  const roleId = safeGet("RoleID");
  const build = detectBuild();
  const pageUrl = `${location.origin}${location.pathname}`;
  const loggedIn = Boolean(openId && roleId) || Boolean(openId && hasGameScene());

  if (loggedIn) {
    const account = roleId
      ? `角色 ${mask(roleId)}`
      : openId
        ? `账号 ${mask(openId)}`
        : "已登录";
    return {
      phase: "logged_in",
      message: `已登录 · ${account}${build ? ` · 版本 ${build}` : ""}`,
      build,
      account,
      pageUrl,
    };
  }

  if (hasLoginUi()) {
    return {
      phase: "login",
      message: "请在游戏窗口完成登录（手机验证码或微信扫码）",
      build,
      account: "",
      pageUrl,
    };
  }

  return {
    phase: "loading",
    message: "正在加载游戏页面…",
    build,
    account: "",
    pageUrl,
  };
}

function invokeHost(payload: LoginPayload): void {
  reportLogin(payload);
}

function boot(): void {
  if (w.top !== w) return; // 只在顶层页面运行，子 frame 由登录页辅助逻辑访问
  if (w.__bailianLoginBridge) return;
  w.__bailianLoginBridge = true;

  installKeepOpen();

  let lastSignature = "";
  let lastSentAt = 0;
  let timer = 0;
  let sentAny = false;
  let guideSweepDone = false;

  const tick = (): void => {
    const payload = computeState();
    w.__bailianLoginSnapshot = payload;

    // 登录页辅助：本地上次登录缓存可能让阶段仍是 logged_in，但登录页其实已经弹出来了，
    // 所以微信扫码入口每个 tick 都补一次，不按 phase 跳过。
    if (isGameHost() && document.body) {
      if (payload.phase !== "logged_in") {
        if (!guideSweepDone) {
          sweepGuide();
          guideSweepDone = true;
        }
        sweepGuideOnceForMasks();
      }
      ensureWechatLogin();
    }

    const signature = [
      payload.phase,
      payload.message,
      payload.build,
      payload.account,
      payload.pageUrl,
    ].join("|");
    const now = Date.now();
    if (signature !== lastSignature || now - lastSentAt >= 5000) {
      lastSignature = signature;
      lastSentAt = now;
      sentAny = true;
      invokeHost(payload);
    }

    // 登录后降到 3 秒一次，仅检测退出/切号；登录前 1 秒一次。
    timer = window.setTimeout(tick, payload.phase === "logged_in" ? 3000 : 1000);
  };

  // 登录页上遮罩可能晚于首帧出现，登录前每轮都补扫一次轻量的遮罩选择器即可。
  function sweepGuideOnceForMasks(): void {
    try {
      const masks = document.querySelectorAll(
        '[class*="guide"],[class*="mask"],[class*="overlay"],[id*="guide"],[id*="mask"]',
      );
      for (let j = 0; j < masks.length; j += 1) {
        const node = masks[j];
        const text = (node.textContent || "").slice(0, 800);
        if (looksLikeGuide(text)) hideNode(node);
      }
    } catch (_) {
      /* ignore */
    }
  }

  window.addEventListener("pagehide", () => {
    window.clearTimeout(timer);
    if (sentAny) invokeHost(computeState());
  });

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        tick();
      },
      { once: true },
    );
  } else {
    tick();
  }
}

boot();

export {};
