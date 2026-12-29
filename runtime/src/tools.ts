/**
 * 辅助工具：解锁迷雾 + 鼠标瞬移（移植自旧版助手）
 *
 * - 解锁迷雾：隐藏当前地图的 mistLayer / mistShadowLayer（cc.TiledLayer），换图后自动重新隐藏，
 *   关闭时恢复原状。只在开启期间跑一个 500ms 的轻量检查。
 * - 鼠标瞬移：开启后在游戏画布上点击地图区域（避开顶部 HUD 和底部摇杆），
 *   把屏幕坐标换算成地图坐标后直接瞬移过去。
 */

import { reportTools, type ToolsPayload } from "./host";
import { msgOf } from "./util";
import { currentMap } from "./revive";
import {
  teleportNoFx,
  teleportFire,
  teamLeaderSpot,
  dropLoading,
  suppressLanding,
  hideLanding,
} from "./revive";

interface HiddenFog {
  node: any;
  active: boolean;
}

const w = window as unknown as Window & Record<string, any>;
const now = () => Date.now();

const fog = {
  enabled: false,
  reason: "迷雾尚未解锁",
  hidden: [] as HiddenFog[],
  timer: 0,
  lastScene: null as any,
  lastScanAt: 0,
};

const clickTp = {
  enabled: false,
  reason: "鼠标瞬移已关闭",
  error: "",
  count: 0,
  last: null as { x: number; y: number } | null,
  busy: false,
  off: null as (() => void) | null,
};

function snapshot(): ToolsPayload {
  return {
    fog: {
      enabled: fog.enabled,
      reason: fog.reason,
      hidden: fog.hidden.length,
    },
    clickTp: {
      enabled: clickTp.enabled,
      reason: clickTp.reason,
      error: clickTp.error,
      count: clickTp.count,
      last: clickTp.last,
    },
  };
}

let lastSig = "";
let lastPushAt = 0;

function pushState(force = false): void {
  const payload = snapshot();
  const sig = JSON.stringify(payload);
  const t = now();
  if (!force && sig === lastSig && t - lastPushAt < 1000) return;
  lastSig = sig;
  lastPushAt = t;
  reportTools(payload);
}

/* ------------------------------ 解锁迷雾 ------------------------------ */

function fogNodeAlive(node: any): boolean {
  return Boolean(node && (node.isValid === undefined || node.isValid));
}

function fogLayerNodes(): any[] {
  const out: any[] = [];
  try {
    const cc = w.cc;
    const scene = cc && cc.director && typeof cc.director.getScene === "function" ? cc.director.getScene() : null;
    if (!scene) return out;
    const stack: any[] = [scene];
    while (stack.length) {
      const node = stack.pop();
      if (!node) continue;
      const name = String(node.name || "");
      if (/mist|fog/i.test(name)) {
        const comps = node.components || node._components || [];
        let tiled = false;
        for (let i = 0; i < comps.length; i += 1) {
          const comp = comps[i];
          const cls = comp && comp.__classname__;
          if (cls === "cc.TiledLayer") {
            tiled = true;
            break;
          }
        }
        if (!tiled && typeof node.getComponent === "function" && cc) {
          try {
            tiled = Boolean(node.getComponent(cc.TiledLayer));
          } catch (_) {
            tiled = false;
          }
        }
        if (tiled) out.push(node);
      }
      const children = node.children || [];
      for (let i = 0; i < children.length; i += 1) stack.push(children[i]);
    }
  } catch (_) {
    /* 场景还没加载 */
  }
  return out;
}

function hideFogLayers(): void {
  if (!fog.enabled) return;
  const alive: HiddenFog[] = [];
  for (const entry of fog.hidden) {
    if (entry && fogNodeAlive(entry.node)) alive.push(entry);
  }
  fog.hidden = alive;
  for (const node of fogLayerNodes()) {
    if (!fogNodeAlive(node)) continue;
    let already = false;
    for (const entry of fog.hidden) {
      if (entry.node === node) {
        if (entry.node.active) {
          try {
            entry.node.active = false;
          } catch (_) {
            /* ignore */
          }
        }
        already = true;
        break;
      }
    }
    if (already) continue;
    fog.hidden.push({ node, active: Boolean(node.active) });
    try {
      node.active = false;
    } catch (_) {
      /* ignore */
    }
  }
  fog.reason = "迷雾已解锁";
}

function restoreFogLayers(): void {
  for (const entry of fog.hidden) {
    try {
      if (entry && entry.active && fogNodeAlive(entry.node)) entry.node.active = true;
    } catch (_) {
      /* ignore */
    }
  }
  fog.hidden = [];
  fog.reason = "迷雾已恢复";
}

function tickFog(): void {
  if (!fog.enabled) return;
  const cc = w.cc;
  const scene = cc && cc.director && typeof cc.director.getScene === "function" ? cc.director.getScene() : null;
  const t = now();
  const sceneChanged = scene && scene !== fog.lastScene;
  let hasDead = false;
  for (const entry of fog.hidden) {
    if (!fogNodeAlive(entry.node)) {
      hasDead = true;
      break;
    }
  }
  // 换图、缓存的节点失效、或隔 1.5 秒后再兜底扫一次（防止雾层晚于场景出现）
  if (sceneChanged || hasDead || !fog.hidden.length || t - fog.lastScanAt >= 1500) {
    fog.lastScene = scene || null;
    fog.lastScanAt = t;
    hideFogLayers();
  } else {
    // 同一张图：只确保已隐藏的节点没有被游戏重新打开，不做场景树遍历
    for (const entry of fog.hidden) {
      if (entry.node.active) {
        try {
          entry.node.active = false;
        } catch (_) {
          /* ignore */
        }
      }
    }
  }
  pushState();
}

function resetFogTimer(): void {
  if (fog.timer) {
    clearInterval(fog.timer);
    fog.timer = 0;
  }
  if (!fog.enabled) return;
  fog.timer = window.setInterval(() => {
    if (!fog.enabled) return;
    try {
      tickFog();
    } catch (_) {
      /* ignore */
    }
  }, 500);
}

function setFog(on: unknown): { ok: boolean; message: string } {
  const enabled = Boolean(on);
  if (!enabled) {
    fog.enabled = false;
    restoreFogLayers();
    resetFogTimer();
    pushState(true);
    return { ok: true, message: "已恢复迷雾" };
  }
  fog.enabled = true;
  fog.lastScene = null;
  fog.lastScanAt = 0;
  hideFogLayers();
  resetFogTimer();
  pushState(true);
  return { ok: true, message: "已解锁迷雾" };
}

/* ------------------------------ 鼠标瞬移 ------------------------------ */

function findMapCamera(): { cam: any; baseX: number; baseY: number } {
  const cc = w.cc;
  const scene = cc && cc.director && typeof cc.director.getScene === "function" ? cc.director.getScene() : null;
  let cam: any = null;
  try {
    if (scene) {
      const camNode = cc.find("Root/GameScene/GameMapCamera/Camera", scene);
      if (camNode) cam = camNode.getComponent(cc.Camera);
    }
  } catch (_) {
    cam = null;
  }
  if (!cam && scene) {
    try {
      const walk = (n: any, d: number) => {
        if (!n || cam || d > 10) return;
        const c = n.getComponent && n.getComponent(cc.Camera);
        if (c && c.projection === 1) cam = c;
        const children = n.children || [];
        for (const k of children) walk(k, d + 1);
      };
      walk(scene, 0);
    } catch (_) {
      /* ignore */
    }
  }
  let baseX = 0;
  let baseY = 0;
  try {
    if (scene) {
      const mv = cc.find("Root/GameScene/GameMapCanvas/MapView", scene);
      if (mv) {
        const bp = mv.getWorldPosition();
        baseX = bp.x;
        baseY = bp.y;
      }
    }
  } catch (_) {
    baseX = 0;
    baseY = 0;
  }
  return { cam, baseX, baseY };
}

/** 把屏幕点击换算成地图坐标（和旧版助手同一套相机矩阵算法）。 */
function screenToMap(clientX: number, clientY: number, rect: DOMRect): { x: number | null; y: number | null } {
  const cc = w.cc;
  const vp = cc.view.getVisibleSizeInPixel();
  const cx = clientX - rect.left;
  const cy = clientY - rect.top;
  // 避开顶部 HUD 和底部摇杆/按钮区
  if (cy < rect.height * 0.12 || cy > rect.height * 0.84) return { x: null, y: null };
  const sx = (cx * vp.width) / rect.width;
  const sy = vp.height - (cy * vp.height) / rect.height;
  const { cam, baseX, baseY } = findMapCamera();
  let wx: number | null = null;
  let wy: number | null = null;
  if (cam) {
    try {
      const cp = cam.node.getWorldPosition();
      const gx0 = cp.x - baseX;
      const gy0 = cp.y - baseY;
      const toScreen = (gx: number, gy: number) => {
        const sc = cam.worldToScreen(new cc.Vec3(gx + baseX, gy + baseY, 0));
        return [sc.x, sc.y];
      };
      const p0 = toScreen(gx0, gy0);
      const p1 = toScreen(gx0 + 1000, gy0);
      const p2 = toScreen(gx0, gy0 + 1000);
      const m00 = (p1[0] - p0[0]) / 1000;
      const m01 = (p2[0] - p0[0]) / 1000;
      const m10 = (p1[1] - p0[1]) / 1000;
      const m11 = (p2[1] - p0[1]) / 1000;
      const det = m00 * m11 - m01 * m10;
      if (Math.abs(det) > 1e-9) {
        const dx = sx - p0[0];
        const dy = sy - p0[1];
        wx = Math.round(gx0 + (m11 * dx - m01 * dy) / det);
        wy = Math.round(gy0 + (-m10 * dx + m00 * dy) / det);
      }
    } catch (_) {
      wx = null;
      wy = null;
    }
  }
  if (wx === null || wy === null) {
    try {
      if (cam && typeof cam.screenToWorld === "function") {
        const p = cam.screenToWorld(new cc.Vec3(sx, sy, 0));
        if (p) {
          wx = Math.round(p.x - baseX);
          wy = Math.round(p.y - baseY);
        }
      }
    } catch (_) {
      /* ignore */
    }
  }
  return { x: wx, y: wy };
}

async function teleportByClick(x: number, y: number): Promise<void> {
  if (clickTp.busy) {
    clickTp.error = "上一次闪现还没结束";
    pushState(true);
    return;
  }
  clickTp.busy = true;
  clickTp.error = "";
  clickTp.reason = "正在闪现…";
  pushState(true);
  const began = now();
  try {
    teleportNoFx(x, y);
    suppressLanding(1500);
    let arrived = false;
    let retried = false;
    const deadline = now() + 4000;
    while (now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
      hideLanding();
      dropLoading();
      let p: { x: number; y: number } | null = null;
      try {
        p = teamLeaderSpot();
      } catch (_) {
        p = null;
      }
      if (p && Math.abs(p.x - x) < 260 && Math.abs(p.y - y) < 260) {
        arrived = true;
        break;
      }
      if (now() - began > 700 && !arrived && !retried) {
        retried = true;
        try {
          teleportFire(x, y);
        } catch (_) {
          /* ignore */
        }
      }
    }
    clickTp.reason = arrived
      ? `已闪现到 (${Math.round(x)},${Math.round(y)})`
      : "闪现没到位（可以再点一次）";
  } catch (cause) {
    clickTp.error = msgOf(cause);
    clickTp.reason = "移动失败：" + msgOf(cause);
  } finally {
    clickTp.busy = false;
    pushState(true);
  }
}

function setClickTp(on: unknown): { ok: boolean; message?: string; error?: string } {
  const enabled = Boolean(on);
  if (clickTp.off) {
    try {
      clickTp.off();
    } catch (_) {
      /* ignore */
    }
    clickTp.off = null;
  }
  clickTp.enabled = false;
  if (!enabled) {
    clickTp.reason = "鼠标瞬移已关闭";
    clickTp.error = "";
    pushState(true);
    return { ok: true, message: "鼠标瞬移已关闭" };
  }
  const canvas = w.cc && w.cc.game && w.cc.game.canvas;
  if (!canvas) {
    clickTp.reason = "开启失败：找不到画布";
    clickTp.error = "找不到画布";
    pushState(true);
    return { ok: false, error: "找不到画布" };
  }
  const handler = (ev: PointerEvent) => {
    try {
      if (!clickTp.enabled) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const { x, y } = screenToMap(ev.clientX, ev.clientY, rect);
      if (x === null || y === null) {
        clickTp.error = "坐标换算失败";
        return;
      }
      clickTp.last = { x, y };
      clickTp.count += 1;
      clickTp.error = "";
      void teleportByClick(x, y);
    } catch (cause) {
      try {
        clickTp.error = msgOf(cause);
        pushState(true);
      } catch (_) {
        /* ignore */
      }
    }
  };
  canvas.addEventListener("pointerdown", handler, true);
  clickTp.off = () => {
    try {
      canvas.removeEventListener("pointerdown", handler, true);
    } catch (_) {
      /* ignore */
    }
    clickTp.enabled = false;
  };
  clickTp.enabled = true;
  clickTp.reason = "已开启：点击地图位置即可瞬移";
  clickTp.error = "";
  pushState(true);
  return { ok: true, message: "鼠标瞬移已开启" };
}

/* ------------------------------ 清除卡图 ------------------------------ */

function clearStuck(): { ok: boolean; message: string } {
  try {
    const map = currentMap() || {};
    const mapCfg = map.map || {};
    const buildCfg = map || {};
    const cs = buildCfg.clearStuck || mapCfg.clearStuck || {};
    const flags: string[] = Array.isArray(cs.flags) && cs.flags.length ? cs.flags : ["XXNL", "FZJB"];
    const loadingHolder = cs.loadingHolder || "HOFK";
    const loadingField = cs.loadingField || mapCfg.loading || "MAOP";
    let world: any = null;
    try {
      world = mapCfg.holder ? w[mapCfg.holder] : null;
    } catch (_) {
      world = null;
    }
    if (!world) return { ok: false, message: "还没进入游戏（找不到世界服务）" };
    let beforeFlags: Record<string, boolean> = {};
    let beforeLoading = false;
    try {
      beforeLoading = Boolean(world[loadingHolder] && world[loadingHolder][loadingField]);
      flags.forEach((name) => {
        if (world[name]) beforeFlags[name] = true;
      });
    } catch (_) {
      beforeFlags = {};
    }
    flags.forEach((name) => {
      try {
        world[name] = false;
      } catch (_) {
        /* ignore */
      }
    });
    try {
      if (world[loadingHolder]) world[loadingHolder][loadingField] = false;
    } catch (_) {
      /* ignore */
    }
    try {
      const st = mapCfg.state ? world[mapCfg.state] : null;
      if (st && loadingField && st[loadingField] !== undefined) st[loadingField] = false;
    } catch (_) {
      /* ignore */
    }
    const flagState = beforeFlags[flags[0]] ? "卡住" : "正常";
    return {
      ok: true,
      message: `已清除卡住的切图标记（清除前：${flags[0]}=${flagState}，加载中=${beforeLoading ? "是" : "否"}）`,
    };
  } catch (cause) {
    return { ok: false, message: "清除卡图失败：" + msgOf(cause) };
  }
}

/* ------------------------------ 控制接口与兜底 ------------------------------ */

function configure(raw: any): void {
  if (!raw || typeof raw !== "object") return;
  if (raw.fogEnabled !== undefined) setFog(raw.fogEnabled);
  if (raw.clickTpEnabled !== undefined) setClickTp(raw.clickTpEnabled);
}

function bootstrap(): void {
  if (w.__bailianTools) {
    try {
      w.__bailianTools.dispose();
    } catch (_) {
      /* ignore */
    }
  }
  w.__bailianTools = {
    setFog,
    setClickTp,
    clearStuck,
    configure,
    snapshot,
    dispose: () => {
      fog.enabled = false;
      restoreFogLayers();
      resetFogTimer();
      if (clickTp.off) clickTp.off();
      clickTp.enabled = false;
    },
  };

  try {
    const invoke = w.__TAURI__?.core?.invoke || w.__TAURI_INTERNALS__?.invoke;
    if (typeof invoke === "function") {
      Promise.resolve(invoke("get_tools_config")).then(
        (cfg: any) => {
          configure(cfg);
          pushState(true);
        },
        () => pushState(true),
      );
    } else {
      pushState(true);
    }
  } catch (_) {
    pushState(true);
  }

  window.setInterval(() => {
    try {
      pushState();
    } catch (_) {
      /* ignore */
    }
  }, 1500);

  window.addEventListener("pagehide", () => {
    fog.enabled = false;
    resetFogTimer();
    if (clickTp.off) {
      try {
        clickTp.off();
      } catch (_) {
        /* ignore */
      }
      clickTp.off = null;
    }
    clickTp.enabled = false;
  });
}

bootstrap();

export {};
