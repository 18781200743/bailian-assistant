/**
 * 辅助工具：解锁迷雾 + 鼠标瞬移（移植自旧版助手）
 *
 * - 解锁迷雾：隐藏当前地图的 mistLayer / mistShadowLayer（cc.TiledLayer），换图后自动重新隐藏，
 *   关闭时恢复原状。只在开启期间跑一个 500ms 的轻量检查。
 * - 鼠标瞬移：开启后在游戏画布上点击地图区域（避开顶部 HUD 和底部摇杆），
 *   把屏幕坐标换算成地图坐标后直接瞬移过去。
 */

import { reportTools, type ToolsPayload } from "./host";
import { detectBuild, mappingForBuild, msgOf } from "./util";
import { currentMap, mapConfig, deadHeroCount, reviveBusy } from "./revive";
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

const dodge = {
  enabled: false,
  reason: "瞬移躲技能已关闭",
  error: "",
  count: 0,
  last: null as { x: number; y: number } | null,
  timer: 0,
  lastMapKey: "",
  lastTeleportAt: 0,
  threatAt: 0,
  returnSpot: null as { x: number; y: number } | null,
  returnAt: 0,
  returnSkillEntity: 0,
  returnSkills: [] as number[],
  returnSettleAt: 0,
  landing: null as { x: number; y: number } | null,
  landingAt: 0,
  dodgedKeys: {} as Record<string, number>,
  lastZones: -1,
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
    dodge: {
      enabled: dodge.enabled,
      reason: dodge.reason,
      error: dodge.error,
      count: dodge.count,
      last: dodge.last,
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

/* ------------------------------ 瞬移躲BOSS技能（ECS 预警） ------------------------------ */

const DODGE_TICK_MS = 50;
const DODGE_BLINK_COOLDOWN_MS = 350;
const DODGE_HERO_PAD = 18;
const DODGE_LANDING_EXTRA_PAD = 24;
const DODGE_WALK_CLEARANCE = 28;
const DODGE_RETURN_SETTLE_MS = 420;
const DODGE_UNTRACKED_SETTLE_MS = 850;
const DODGE_MAX_RETURN_WAIT_MS = 15000;
const DODGE_MANUAL_CANCEL_DIST = 55;
const DODGE_ACTIVE_FLAGS = 1 | 2 | 4 | 512;

interface DodgePoint {
  x: number;
  y: number;
}

interface DodgeHero {
  id: number;
  x: number;
  y: number;
}

interface DodgeBoss {
  id: number;
  unit: any;
  x: number;
  y: number;
  bodyRadius: number;
  lockRange: number;
}

interface DodgeZone {
  kind: "circle" | "ellipse" | "rect" | "sector";
  x: number;
  y: number;
  radius?: number;
  rx?: number;
  ry?: number;
  length?: number;
  width?: number;
  dirX?: number;
  dirY?: number;
  angleDeg?: number;
  casterId: number;
  summonId: number;
  bossId: number;
  boss: DodgeBoss;
  skillEntity: number;
  effectEntity: number;
  dodgeKey: string;
  at: number;
}

function dodgeMapping(): any {
  try {
    const build = detectBuild();
    const entry = build ? mappingForBuild(build) : null;
    return entry && entry.dodgeSkill ? entry.dodgeSkill : null;
  } catch (_) {
    return null;
  }
}

function dodgeSafeGet(obj: any, key: string): any {
  try {
    return obj && obj[key] !== undefined ? obj[key] : undefined;
  } catch (_) {
    return undefined;
  }
}

function dodgeSafeCall(obj: any, key: string): any {
  try {
    const fn = obj && obj[key];
    return typeof fn === "function" ? fn.call(obj) : undefined;
  } catch (_) {
    return undefined;
  }
}

function dodgeCore(t: any): { w: any; core: any; mapSvc: any } | null {
  try {
    const mapCfg = mapConfig();
    const world = w[mapCfg.holder];
    if (!world) return null;
    const core = world[mapCfg.core];
    if (!core) return null;
    const mapSvcKey = t.core && t.core.mapService ? t.core.mapService : "GYMP";
    let mapSvc: any = null;
    try {
      if (typeof core[mapSvcKey] === "function") mapSvc = core[mapSvcKey]();
    } catch (_) {
      mapSvc = null;
    }
    return { w: world, core, mapSvc };
  } catch (_) {
    return null;
  }
}

function dodgeModule(t: any, name: string): any {
  try {
    if (!name) return null;
    const system = w.System;
    if (!system || typeof system.get !== "function") return null;
    const id = "chunks:///_virtual/" + name + ".ts";
    const exp = system.get(id);
    return exp && exp[name] ? exp[name] : null;
  } catch (_) {
    return null;
  }
}

function dodgeIsDead(unit: any): boolean {
  if (!unit) return true;
  if (dodgeSafeGet(unit, "UGMM") === true) return true;
  const dead = dodgeSafeCall(unit, "VDSH");
  return dead === true;
}

function dodgeFaction(unit: any): number | null {
  if (!unit) return null;
  try {
    const camp = Number(unit.UHMW);
    if (Number.isFinite(camp)) return camp;
  } catch (_) {
    /* ignore */
  }
  try {
    const type = Number(unit.MIQP);
    if (Number.isFinite(type)) return type;
  } catch (_) {
    /* ignore */
  }
  return null;
}

function dodgeIsBossUnit(unit: any): boolean {
  if (!unit || dodgeIsDead(unit)) return false;
  try {
    const o = unit.OPYP;
    if (o) {
      const flag = o.FLRQ;
      const val = typeof flag === "function" ? flag.call(o) : flag;
      if (val === true || Number(val) > 0) return true;
    }
  } catch (_) {
    /* ignore */
  }
  if (
    dodgeSafeCall(unit, "VZYJ") === true ||
    dodgeSafeCall(unit, "LKIR") === true ||
    dodgeSafeCall(unit, "ASLR") === true
  ) {
    return true;
  }
  // 普通怪为怪物类型 3 + 子类型 1；子类型 2/3/8 为首领/精英/世界首领。
  try {
    const type = Number(unit.MIQP);
    const subType = Number(unit.DGMB);
    if (type === 3 && (subType === 2 || subType === 3 || subType === 8)) return true;
  } catch (_) {
    /* ignore */
  }
  return false;
}

function dodgeUnitId(unit: any, t: any): number {
  if (!unit) return 0;
  const key = (t.unit && t.unit.id) || "DDEX";
  const id = Number(dodgeSafeGet(unit, key));
  if (Number.isFinite(id) && id > 0) return id;
  const alt = Number(dodgeSafeGet(unit, "DDEX"));
  return Number.isFinite(alt) ? alt : 0;
}

function dodgeBodyRadius(unit: any): number {
  try {
    const box = unit && (unit.VJDR || unit.SCPE || unit.XKNH);
    if (box) {
      const width = Number(box.BUWL);
      const height = Number(box.JDNO);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return Math.max(18, Math.hypot(width, height) * 0.5);
      }
    }
  } catch (_) {
    /* ignore */
  }
  return 42;
}

function dodgeLockRange(unit: any): number {
  try {
    const o = unit && unit.OPYP;
    if (o) {
      const raw = dodgeSafeCall(o, "DBLY");
      const n = Number(raw);
      if (Number.isFinite(n) && n > 100) return n;
      const key = dodgeSafeGet(o, "DBLY");
      const n2 = Number(key);
      if (Number.isFinite(n2) && n2 > 100) return n2;
    }
  } catch (_) {
    /* ignore */
  }
  return 420;
}

function dodgeBossInfo(unit: any, t: any): DodgeBoss | null {
  if (!unit || dodgeIsDead(unit)) return null;
  const id = dodgeUnitId(unit, t);
  const x = Number(unit.SGEX);
  const y = Number(unit.XAWO);
  if (!Number.isFinite(id) || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    id,
    unit,
    x,
    y,
    bodyRadius: dodgeBodyRadius(unit),
    lockRange: dodgeLockRange(unit),
  };
}

function dodgeResolveBoss(caster: any, myFaction: number | null, t: any): DodgeBoss | null {
  if (!caster || dodgeIsDead(caster)) return null;
  const faction = dodgeFaction(caster);
  if (myFaction !== null && faction !== null && faction === myFaction) return null;
  if (dodgeIsBossUnit(caster)) return dodgeBossInfo(caster, t);
  const directOwner = dodgeSafeGet(caster, "TXIR");
  if (directOwner) {
    const ownerFaction = dodgeFaction(directOwner);
    if (myFaction === null || ownerFaction === null || ownerFaction !== myFaction) {
      if (dodgeIsBossUnit(directOwner)) return dodgeBossInfo(directOwner, t);
    }
  }
  const attackOwner = dodgeSafeGet(caster, "RLMV");
  if (attackOwner && attackOwner !== caster) {
    const ownerFaction = dodgeFaction(attackOwner);
    if (myFaction === null || ownerFaction === null || ownerFaction !== myFaction) {
      if (dodgeIsBossUnit(attackOwner)) return dodgeBossInfo(attackOwner, t);
    }
  }
  return null;
}

function dodgeTeamState(t: any): { leader: DodgeHero; heroes: DodgeHero[]; myFaction: number | null; mapKey: string } | null {
  try {
    const mapCfg = mapConfig();
    const world = w[mapCfg.holder];
    if (!world) return null;
    const core = world[mapCfg.core];
    if (!core) return null;
    const mgr = core[mapCfg.manager]();
    const team = core[mapCfg.team](world[mapCfg.player]);
    const ids = mgr[mapCfg.members](team) || [];
    const u = mapCfg.unit || {};
    const xKey = u.x || "SGEX";
    const yKey = u.y || "XAWO";
    const heroes: DodgeHero[] = [];
    let myFaction: number | null = null;
    for (let i = 0; i < ids.length; i += 1) {
      const unit = core[mapCfg.read](ids[i]);
      if (!unit || dodgeIsDead(unit)) continue;
      const isHero = dodgeSafeCall(unit, "JHTZ");
      if (isHero === false) continue;
      const x = Number(unit[xKey]);
      const y = Number(unit[yKey]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (myFaction === null) myFaction = dodgeFaction(unit);
      const id = dodgeUnitId(unit, t) || Number(ids[i]) || 0;
      heroes.push({ id, x, y });
    }
    if (!heroes.length) return null;
    let mapKey = "";
    try {
      const st = world[mapCfg.state];
      const mapId = st ? st[mapCfg.mapId] : null;
      mapKey = mapId === null || mapId === undefined ? "" : String(mapId);
    } catch (_) {
      mapKey = "";
    }
    if (!mapKey) {
      const scene = w.cc && w.cc.director && w.cc.director.getScene ? w.cc.director.getScene() : null;
      mapKey = scene && scene.uuid ? String(scene.uuid) : "";
    }
    return { leader: heroes[0], heroes, myFaction, mapKey };
  } catch (_) {
    return null;
  }
}

function dodgeNormalizeShape(
  type: number,
  x: number,
  y: number,
  dirX: number,
  dirY: number,
  params: { radius: number; length: number; width: number; angleDeg: number; rx: number; ry: number },
): { kind: DodgeZone["kind"]; x: number; y: number; radius?: number; rx?: number; ry?: number; length?: number; width?: number; dirX?: number; dirY?: number; angleDeg?: number } | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (type === 2 || type === 5) {
    const radius = Number(params.radius);
    return radius > 0 ? { kind: "circle", x, y, radius } : null;
  }
  if (type === 8 || type === 9) {
    const rx = Number(params.rx);
    const ry = Number(params.ry);
    return rx > 0 && ry > 0 ? { kind: "ellipse", x, y, rx, ry } : null;
  }
  if (type === 3 || type === 6) {
    const length = Number(params.length);
    const width = Number(params.width);
    const ux = Number(dirX);
    const uy = Number(dirY);
    return length > 0 && width > 0 && Number.isFinite(ux) && Number.isFinite(uy) && Math.hypot(ux, uy) > 1e-6
      ? { kind: "rect", x, y, length, width, dirX: ux, dirY: uy }
      : null;
  }
  if (type === 4 || type === 7) {
    const radius = Number(params.radius);
    const angleDeg = Number(params.angleDeg);
    const ux = Number(dirX);
    const uy = Number(dirY);
    return radius > 0 && angleDeg > 0 && Number.isFinite(ux) && Number.isFinite(uy) && Math.hypot(ux, uy) > 1e-6
      ? { kind: "sector", x, y, radius, angleDeg, dirX: ux, dirY: uy }
      : null;
  }
  return null;
}

function dodgeZonePenetration(px: number, py: number, zone: DodgeZone, pad: number): number {
  if (!zone || !Number.isFinite(zone.x) || !Number.isFinite(zone.y)) return -Infinity;
  const dx = px - zone.x;
  const dy = py - zone.y;
  if (zone.kind === "circle") {
    return (zone.radius || 0) + pad - Math.hypot(dx, dy);
  }
  if (zone.kind === "ellipse") {
    const rx = zone.rx || 0;
    const ry = zone.ry || 0;
    if (rx <= 0 || ry <= 0) return -Infinity;
    const nx = dx / rx;
    const ny = dy / ry;
    const norm = Math.hypot(nx, ny);
    if (norm <= 1) return pad + (1 - norm) * Math.min(rx, ry);
    const tangentDistance = ((norm - 1) * norm) / Math.hypot(nx / rx, ny / ry);
    const clearance = Math.max(
      tangentDistance,
      Math.abs(dx) - rx,
      Math.abs(dy) - ry,
      Math.hypot(dx, dy) - Math.max(rx, ry),
    );
    return pad - clearance;
  }
  if (zone.kind === "rect") {
    const len = Math.hypot(zone.dirX || 0, zone.dirY || 0);
    if (len <= 1e-6) return -Infinity;
    const ux = (zone.dirX || 0) / len;
    const uy = (zone.dirY || 0) / len;
    const forward = dx * ux + dy * uy;
    const side = Math.abs(-dx * uy + dy * ux);
    const halfWidth = (zone.width || 0) / 2 + pad;
    const length = zone.length || 0;
    const forwardMargin = Math.min(forward + pad, length + pad - forward);
    const sideMargin = halfWidth - side;
    return Math.min(forwardMargin, sideMargin);
  }
  if (zone.kind === "sector") {
    const baseRadius = zone.radius || 0;
    const radius = baseRadius + pad;
    const dist = Math.hypot(dx, dy);
    if (dist > radius) return radius - dist;
    const len = Math.hypot(zone.dirX || 0, zone.dirY || 0);
    if (len <= 1e-6) return radius - dist;
    if (dist <= pad) return radius - dist;
    const ux = (zone.dirX || 0) / len;
    const uy = (zone.dirY || 0) / len;
    const dot = Math.max(-1, Math.min(1, (dx * ux + dy * uy) / dist));
    const angleRad = Math.acos(dot);
    const halfAngleRad = Math.min(Math.PI, (Math.max(0, zone.angleDeg || 60) / 2) * Math.PI / 180);
    if (angleRad <= halfAngleRad) {
      if (dist > baseRadius) return radius - dist;
      if (halfAngleRad >= Math.PI - 1e-6) return radius - dist;
      return pad + Math.min(baseRadius - dist, dist * Math.sin(halfAngleRad - angleRad));
    }
    const outsideRad = angleRad - halfAngleRad;
    const along = dist * Math.cos(outsideRad);
    const perp = dist * Math.sin(outsideRad);
    const clampedAlong = Math.min(baseRadius, Math.max(0, along));
    return pad - Math.hypot(along - clampedAlong, perp);
  }
  return -Infinity;
}

function collectDodgeZones(t: any, team: { myFaction: number | null }, nowMs: number): { zones: DodgeZone[]; core: any; skillComp: any; skillData: any } {
  const empty = { zones: [] as DodgeZone[], core: null as any, skillComp: null as any, skillData: null as any };
  const ctx = dodgeCore(t);
  if (!ctx) return empty;
  const { core } = ctx;
  const warningComp = dodgeModule(t, t.modules && t.modules.warning);
  const skillComp = dodgeModule(t, t.modules && t.modules.skill);
  if (!warningComp || !skillComp) return empty;
  const queryKey = (t.core && t.core.query) || "BPAA";
  const dataKey = (t.core && t.core.data) || "HGSQ";
  const readKey = (t.core && t.core.read) || "IICF";
  const skillsKey = (t.core && t.core.skills) || "ILDK";
  if (typeof core[queryKey] !== "function" || typeof core[dataKey] !== "function" || typeof core[skillsKey] !== "function") return empty;
  let warningIds: number[] = [];
  let warningData: any = null;
  let skillData: any = null;
  let skills: any = null;
  let parser: any = null;
  try {
    warningIds = core[queryKey](warningComp) || [];
    if (!warningIds.length) return { ...empty, core, skillComp, skillData: null };
    warningData = core[dataKey](warningComp);
    skillData = core[dataKey](skillComp);
    skills = core[skillsKey]();
    let services: any = null;
    try {
      const servicesKey = (t.core && t.core.services) || "JSCV";
      if (typeof core[servicesKey] === "function") services = core[servicesKey]();
    } catch (_) {
      services = null;
    }
    const accessor = (t.parser && t.parser.accessor) || "XMIA";
    parser = services && services[accessor] ? services[accessor] : null;
  } catch (_) {
    return empty;
  }
  const wFields = t.warning || {};
  const sFields = t.skill || {};
  const effectFields = t.effect || {};
  const parsedFields = t.parsed || {};
  const skillMgr = t.skills || {};
  const parserMethod = (t.parser && t.parser.method) || "LFSV";
  if (
    !warningData ||
    !skillData ||
    !skills ||
    !parser ||
    typeof parser[parserMethod] !== "function" ||
    typeof skills[skillMgr.effectsOf || "RBWG"] !== "function" ||
    typeof skills[skillMgr.effectConfig || "TJZE"] !== "function"
  ) {
    return empty;
  }
  const zones: DodgeZone[] = [];
  const shapeCache = new Map<number, any>();
  for (let i = 0; i < warningIds.length; i += 1) {
    const warningId = warningIds[i];
    try {
      const hb = warningData[wFields.skill || "UAJE"][warningId];
      if (!hb) continue;
      const casterUnitId = skillData[sFields.owner || "QPCV"][hb];
      if (!casterUnitId) continue;
      const caster = core[readKey](casterUnitId);
      if (!caster || dodgeIsDead(caster)) continue;
      const boss = dodgeResolveBoss(caster, team.myFaction, t);
      if (!boss) continue;
      let cached = shapeCache.get(hb);
      if (!cached) {
        cached = { shape: null };
        const effects = skills[skillMgr.effectsOf || "RBWG"](hb) || [];
        const effectId = Array.isArray(effects) && effects.length ? effects[0] : 0;
        if (!effectId) {
          shapeCache.set(hb, cached);
          continue;
        }
        const effRow = skills[skillMgr.effectConfig || "TJZE"](effectId);
        const config = effRow && effRow[effectFields.shapeConfig || "OEXF"];
        const shapeType = config ? Number(config[effectFields.shapeType || "VVRH"]) : 0;
        if (!config || ![2, 3, 4, 5, 6, 7, 8, 9].includes(shapeType)) {
          shapeCache.set(hb, cached);
          continue;
        }
        const parsedRaw = parser[parserMethod](config);
        if (!parsedRaw) {
          shapeCache.set(hb, cached);
          continue;
        }
        const parsed = {
          radius: Number(parsedRaw[parsedFields.radius || "MRII"]) || 0,
          length: Number(parsedRaw[parsedFields.length || "PSCS"]) || 0,
          width: Number(parsedRaw[parsedFields.width || "MYFO"]) || 0,
          angleDeg: Number(parsedRaw[parsedFields.angleDeg || "DKXS"]) || 0,
          rx: Number(parsedRaw[parsedFields.rx || "XFVU"]) || 0,
          ry: Number(parsedRaw[parsedFields.ry || "FYVH"]) || 0,
        };
        cached = { shapeType, parsed, effectId };
        shapeCache.set(hb, cached);
      }
      if (!cached.shapeType) continue;
      let x = Number(warningData[wFields.x || "UPRX"][warningId]) || 0;
      let y = Number(warningData[wFields.y || "RURQ"][warningId]) || 0;
      if (x === 0 && y === 0) {
        x = Number(caster.SGEX) || boss.x;
        y = Number(caster.XAWO) || boss.y;
      }
      const dirX = Number(warningData[wFields.dirX || "QYTA"][warningId]) || 0;
      const dirY = Number(warningData[wFields.dirY || "KERK"][warningId]) || 0;
      const shape = dodgeNormalizeShape(cached.shapeType, x, y, dirX, dirY, cached.parsed);
      if (!shape) continue;
      const casterId = dodgeUnitId(caster, t) || casterUnitId;
      zones.push({
        ...shape,
        casterId,
        summonId: casterId !== boss.id ? casterId : 0,
        bossId: boss.id,
        boss,
        skillEntity: Number(hb),
        effectEntity: Number(cached.effectId),
        dodgeKey: `warning:${casterUnitId}:${hb}:${warningId}:${cached.effectId}`,
        at: nowMs,
      });
    } catch (_) {
      /* 单条预警数据异常时继续检查其它预警 */
    }
  }
  return { zones, core, skillComp, skillData };
}

function dodgeZoneThreatensPoint(zone: DodgeZone, x: number, y: number, pad: number): boolean {
  return dodgeZonePenetration(x, y, zone, pad) > 0;
}

function dodgeZoneThreatensSquad(zone: DodgeZone, heroes: DodgeHero[], pad: number): boolean {
  for (let i = 0; i < heroes.length; i += 1) {
    const h = heroes[i];
    if (dodgeZoneThreatensPoint(zone, h.x, h.y, pad)) return true;
  }
  return false;
}

function dodgeIsPointSafe(x: number, y: number, zones: DodgeZone[], leader: DodgeHero, heroes: DodgeHero[]): boolean {
  const pad = DODGE_HERO_PAD + DODGE_LANDING_EXTRA_PAD;
  for (let i = 0; i < zones.length; i += 1) {
    if (dodgeZonePenetration(x, y, zones[i], pad) > 0) return false;
  }
  for (let i = 0; i < heroes.length; i += 1) {
    const h = heroes[i];
    const ox = h.x - leader.x;
    const oy = h.y - leader.y;
    if (!Number.isFinite(ox) || !Number.isFinite(oy)) continue;
    for (let j = 0; j < zones.length; j += 1) {
      if (dodgeZonePenetration(x + ox, y + oy, zones[j], DODGE_HERO_PAD) > 0) return false;
    }
  }
  return true;
}

function dodgePointBlocked(mapSvc: any, x: number, y: number): boolean {
  if (!mapSvc) return false;
  try {
    if (typeof mapSvc.BZFA === "function") return mapSvc.BZFA(x, y) === true;
  } catch (_) {
    return false;
  }
  return false;
}

function dodgeLineBlocked(mapSvc: any, x1: number, y1: number, x2: number, y2: number): boolean {
  if (!mapSvc) return false;
  try {
    if (typeof mapSvc.BXRM === "function") return mapSvc.BXRM(x1, y1, x2, y2) === true;
  } catch (_) {
    return false;
  }
  return false;
}

function dodgeTerrainOk(mapSvc: any, x: number, y: number, fromX: number, fromY: number): boolean {
  if (!mapSvc) return true;
  if (dodgePointBlocked(mapSvc, x, y)) return false;
  const c = DODGE_WALK_CLEARANCE;
  if (
    dodgePointBlocked(mapSvc, x - c, y) ||
    dodgePointBlocked(mapSvc, x + c, y) ||
    dodgePointBlocked(mapSvc, x, y - c) ||
    dodgePointBlocked(mapSvc, x, y + c)
  ) {
    return false;
  }
  return !dodgeLineBlocked(mapSvc, fromX, fromY, x, y);
}

function dodgeZoneExtent(zone: DodgeZone): number {
  if (zone.kind === "circle") return (zone.radius || 0) + DODGE_HERO_PAD + DODGE_LANDING_EXTRA_PAD + 8;
  if (zone.kind === "sector") return (zone.radius || 0) + DODGE_HERO_PAD + DODGE_LANDING_EXTRA_PAD + 8;
  if (zone.kind === "ellipse") return Math.max(zone.rx || 0, zone.ry || 0) + DODGE_HERO_PAD + DODGE_LANDING_EXTRA_PAD + 8;
  return Math.hypot(zone.length || 0, (zone.width || 0) / 2) + DODGE_HERO_PAD + DODGE_LANDING_EXTRA_PAD + 8;
}

function dodgeDirectionalRearPenalty(zone: DodgeZone, bx: number, by: number, cx: number, cy: number): number {
  if (zone.kind !== "rect" && zone.kind !== "sector") return 0;
  const len = Math.hypot(zone.dirX || 0, zone.dirY || 0);
  if (len <= 1e-6) return 0;
  const fx = (zone.dirX || 0) / len;
  const fy = (zone.dirY || 0) / len;
  const vx = cx - bx;
  const vy = cy - by;
  const dist = Math.hypot(vx, vy);
  if (dist <= 1e-6) return 0;
  // 尽量绕到技能朝向的正后方：方向相反时夹角代价为 0，正前方代价最大。
  const dot = Math.max(-1, Math.min(1, (vx * fx + vy * fy) / dist));
  const angleFromFrontDeg = (Math.acos(dot) * 180) / Math.PI;
  return Math.abs(180 - angleFromFrontDeg) * 1.1;
}

function chooseDodgeSpot(
  ctx: { core: any; mapSvc: any },
  team: { leader: DodgeHero; heroes: DodgeHero[] },
  zones: DodgeZone[],
  threatened: DodgeZone[],
  home: DodgePoint | null,
  allowFar: boolean,
): DodgePoint | null {
  const leader = team.leader;
  const heroes = team.heroes;
  let boss: DodgeBoss | null = null;
  let bestBossDist = Infinity;
  for (let i = 0; i < threatened.length; i += 1) {
    const b = threatened[i].boss;
    const d = Math.hypot(b.x - leader.x, b.y - leader.y);
    if (b && d < bestBossDist) {
      bestBossDist = d;
      boss = b;
    }
  }
  if (!boss && zones.length) boss = zones[0].boss;
  const directionalZones = zones.filter((z) => boss && z.bossId === boss.id && (z.kind === "rect" || z.kind === "sector"));
  const maxRange = boss ? (allowFar ? 640 : Math.max(240, Math.min(boss.lockRange + 40, 520))) : 520;
  const minBossDist = boss ? Math.max(40, boss.bodyRadius + 42) : 0;
  const idealDist = boss ? Math.max(minBossDist + 30, Math.min(maxRange * 0.62, 240)) : 0;
  const scored: Array<{ x: number; y: number; score: number }> = [];
  const seen = new Set<string>();
  const consider = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const rx = Math.round(x);
    const ry = Math.round(y);
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) return;
    if (Math.hypot(rx - leader.x, ry - leader.y) < 12) return;
    const key = rx + ":" + ry;
    if (seen.has(key)) return;
    seen.add(key);
    if (!dodgeIsPointSafe(rx, ry, zones, leader, heroes)) return;
    let score = 0;
    let bossDist = 0;
    if (boss) {
      bossDist = Math.hypot(rx - boss.x, ry - boss.y);
      if (bossDist < minBossDist) return;
      if (bossDist > maxRange) return;
      score += Math.abs(bossDist - idealDist) * 0.9;
      for (let i = 0; i < directionalZones.length; i += 1) {
        score += dodgeDirectionalRearPenalty(directionalZones[i], boss.x, boss.y, rx, ry);
      }
      score += Math.hypot(rx - leader.x, ry - leader.y) * 0.06;
    } else {
      score = Math.hypot(rx - leader.x, ry - leader.y);
    }
    if (home) {
      const homeDist = Math.hypot(rx - home.x, ry - home.y);
      if (homeDist > 760) return;
      score += homeDist * 0.04;
    }
    scored.push({ x: rx, y: ry, score });
  };

  // 1. 以当前站位为中心向各方向找刚好出圈的安全边。
  const dirs = 36;
  const radii: number[] = [];
  for (let d = 40; d <= 440; d += 25) radii.push(d);
  for (let d = 480; d <= 680; d += 50) radii.push(d);
  for (let a = 0; a < dirs; a += 1) {
    const ang = (a * Math.PI * 2) / dirs;
    const ux = Math.cos(ang);
    const uy = Math.sin(ang);
    for (let ri = 0; ri < radii.length; ri += 1) {
      const d = radii[ri];
      const x = leader.x + ux * d;
      const y = leader.y + uy * d;
      if (dodgeIsPointSafe(x, y, zones, leader, heroes)) {
        consider(x, y);
        break;
      }
    }
  }

  // 2. 沿每个危险区外沿找点，覆盖大范围矩形/扇形/圆形。
  if (zones.length) {
    for (let i = 0; i < zones.length; i += 1) {
      const zone = zones[i];
      const extent = dodgeZoneExtent(zone);
      const around = 24;
      for (let a = 0; a < around; a += 1) {
        const ang = (a * Math.PI * 2) / around;
        consider(zone.x + Math.cos(ang) * extent, zone.y + Math.sin(ang) * extent);
      }
    }
  }

  // 3. 围绕 BOSS 的攻击距离环找点，保证躲避后仍在射程/锁敌范围内。
  if (boss) {
    const around = 32;
    const start = Math.max(minBossDist + 10, boss.bodyRadius + 50);
    for (let r = start; r <= maxRange; r += 26) {
      for (let a = 0; a < around; a += 1) {
        const ang = (a * Math.PI * 2) / around;
        consider(boss.x + Math.cos(ang) * r, boss.y + Math.sin(ang) * r);
      }
    }
  }

  if (!scored.length) return null;
  scored.sort((a, b) => a.score - b.score);
  const limit = Math.min(scored.length, 120);
  for (let i = 0; i < limit; i += 1) {
    const c = scored[i];
    if (dodgeTerrainOk(ctx.mapSvc, c.x, c.y, leader.x, leader.y)) return { x: c.x, y: c.y };
  }
  // 地形接口不可用或所有候选都被挡住时，退而求其次选几何安全的最近点（不放弃躲避）。
  const fallback = scored[0];
  if (fallback && !ctx.mapSvc) return { x: fallback.x, y: fallback.y };
  return fallback ? { x: fallback.x, y: fallback.y } : null;
}

function dodgeSkillStillActive(t: any, core: any, skillComp: any, skillData: any, skillEntity: number, zones: DodgeZone[]): boolean {
  if (!skillEntity) return false;
  for (let i = 0; i < zones.length; i += 1) {
    if (zones[i].skillEntity === skillEntity) return true;
  }
  try {
    const hasKey = (t.core && t.core.has) || "HXTG";
    if (typeof core[hasKey] === "function") {
      const present = core[hasKey](skillEntity, skillComp);
      if (present !== true) return false;
      const flagsKey = (t.skill && t.skill.flags) || "DMCN";
      const flags = Number(skillData && skillData[flagsKey] ? skillData[flagsKey][skillEntity] : 0) || 0;
      return (flags & DODGE_ACTIVE_FLAGS) !== 0;
    }
    const flagsKey = (t.skill && t.skill.flags) || "DMCN";
    const flags = Number(skillData && skillData[flagsKey] ? skillData[flagsKey][skillEntity] : 0) || 0;
    return (flags & DODGE_ACTIVE_FLAGS) !== 0;
  } catch (_) {
    return false;
  }
}

function resetDodgeReturn(): void {
  dodge.returnSpot = null;
  dodge.returnAt = 0;
  dodge.returnSkillEntity = 0;
  dodge.returnSkills = [];
  dodge.returnSettleAt = 0;
  dodge.landing = null;
  dodge.landingAt = 0;
}

function handleDodgeReturn(
  t: any,
  ctx: { core: any; mapSvc: any },
  collected: { zones: DodgeZone[]; core: any; skillComp: any; skillData: any },
  team: { leader: DodgeHero; heroes: DodgeHero[] },
  nowMs: number,
): void {
  if (!dodge.returnSpot) return;
  const home = dodge.returnSpot;
  const landing = dodge.landing;
  // 玩家手动走开则取消自动回位，避免和玩家抢控制权。
  if (landing && nowMs - dodge.landingAt >= 500) {
    if (Math.hypot(team.leader.x - landing.x, team.leader.y - landing.y) > DODGE_MANUAL_CANCEL_DIST) {
      resetDodgeReturn();
      if (dodge.reason !== "监控中：手动移动，已取消回位") {
        dodge.reason = "监控中：手动移动，已取消回位";
        dodge.error = "";
        pushState(true);
      }
      return;
    }
  }
  if (nowMs - dodge.returnAt > DODGE_MAX_RETURN_WAIT_MS) {
    resetDodgeReturn();
    if (dodge.reason !== "监控中：等待回位超时，已取消回位") {
      dodge.reason = "监控中：等待回位超时，已取消回位";
      dodge.error = "";
      pushState(true);
    }
    return;
  }
  const skillIds = new Set<number>(dodge.returnSkills);
  if (dodge.returnSkillEntity) skillIds.add(dodge.returnSkillEntity);
  let active = false;
  for (const skillEntity of skillIds) {
    if (dodgeSkillStillActive(t, ctx.core, collected.skillComp, collected.skillData, skillEntity, collected.zones)) {
      active = true;
      break;
    }
  }
  if (active) {
    dodge.returnSettleAt = 0;
    return;
  }
  if (!dodge.returnSettleAt) {
    dodge.returnSettleAt = nowMs;
    return;
  }
  const settleMs = skillIds.size ? DODGE_RETURN_SETTLE_MS : DODGE_UNTRACKED_SETTLE_MS;
  if (nowMs - dodge.returnSettleAt < settleMs) return;
  // 回位点仍有 BOSS 技能预警覆盖时继续等待，不往回送。
  let homeSafe = true;
  for (let i = 0; i < collected.zones.length; i += 1) {
    if (dodgeZonePenetration(home.x, home.y, collected.zones[i], DODGE_HERO_PAD) > 0) {
      homeSafe = false;
      break;
    }
  }
  if (!homeSafe) {
    dodge.returnSettleAt = nowMs;
    return;
  }
  try {
    dropLoading();
    teleportNoFx(home.x, home.y);
    dodge.lastTeleportAt = nowMs;
    dodge.count += 0;
    dodge.reason = `技能结束，回到原位 (${Math.round(home.x)},${Math.round(home.y)}) 继续打`;
    dodge.error = "";
    resetDodgeReturn();
    pushState(true);
  } catch (cause) {
    dodge.error = msgOf(cause);
    dodge.reason = "回位失败：" + dodge.error;
    pushState(true);
  }
}

function tickDodge(): void {
  if (!dodge.enabled) return;
  const t = dodgeMapping();
  if (!t) {
    if (dodge.reason !== "当前版本还没适配瞬移躲BOSS技能") {
      dodge.reason = "当前版本还没适配瞬移躲BOSS技能";
      pushState(true);
    }
    return;
  }
  let reviveBlocked = false;
  try {
    reviveBlocked = reviveBusy() || deadHeroCount() > 0;
  } catch (_) {
    reviveBlocked = false;
  }
  if (reviveBlocked) return;
  const team = dodgeTeamState(t);
  if (!team) return;
  const ctx = dodgeCore(t);
  if (!ctx) return;
  if (team.mapKey && team.mapKey !== dodge.lastMapKey) {
    dodge.lastMapKey = team.mapKey;
    resetDodgeReturn();
    dodge.threatAt = 0;
    dodge.dodgedKeys = {};
    dodge.lastZones = -1;
  }
  const nowMs = now();
  const collected = collectDodgeZones(t, team, nowMs);
  const zones = collected.zones;
  if (!collected.core && zones.length) return;
  const threatened = zones.filter((z) => dodgeZoneThreatensSquad(z, team.heroes, DODGE_HERO_PAD));
  const threatenedCount = threatened.length;

  if (!threatenedCount) {
    dodge.threatAt = 0;
    handleDodgeReturn(t, ctx, collected, team, nowMs);
    if (dodge.returnSpot) return;
    if (nowMs - dodge.lastTeleportAt < DODGE_TICK_MS * 2) return;
    const msg = zones.length ? `监控中：发现 ${zones.length} 个BOSS技能预警（当前安全）` : "监控中：没有技能预警";
    if (dodge.reason !== msg || dodge.lastZones !== zones.length) {
      dodge.lastZones = zones.length;
      dodge.reason = msg;
      dodge.error = "";
      pushState();
    }
    return;
  }

  if (nowMs - dodge.lastTeleportAt < DODGE_BLINK_COOLDOWN_MS) return;
  if (!dodge.threatAt) dodge.threatAt = nowMs;
  // 真实 ECS 预警至少已签发，等到下一巡检再执行，避免瞬移后残余坐标立刻二次触发。
  if (nowMs - dodge.threatAt < 30) return;

  const home = dodge.returnSpot || { x: team.leader.x, y: team.leader.y };
  let spot = chooseDodgeSpot(ctx, team, zones, threatened, dodge.returnSpot, false);
  if (!spot) spot = chooseDodgeSpot(ctx, team, zones, threatened, dodge.returnSpot, true);
  if (!spot) {
    const waitMsg = `检测到 ${threatenedCount} 个BOSS技能预警，正在找安全位置…`;
    if (dodge.reason !== waitMsg) {
      dodge.reason = waitMsg;
      dodge.error = "";
      pushState(true);
    }
    return;
  }
  try {
    if (!dodge.returnSpot) {
      dodge.returnSpot = { x: Math.round(home.x), y: Math.round(home.y) };
      dodge.returnAt = nowMs;
      dodge.returnSkills = [];
    }
    for (let i = 0; i < threatened.length; i += 1) {
      const skillEntity = threatened[i].skillEntity;
      if (skillEntity && dodge.returnSkills.indexOf(skillEntity) < 0) dodge.returnSkills.push(skillEntity);
    }
    dodge.returnSkillEntity = threatened[0].skillEntity || 0;
    if (dodge.returnSkills.length) dodge.returnSkillEntity = dodge.returnSkills[0];
    dodge.returnSettleAt = 0;
    for (let i = 0; i < threatened.length; i += 1) dodge.dodgedKeys[threatened[i].dodgeKey] = nowMs;
    dropLoading();
    teleportNoFx(spot.x, spot.y);
    dodge.count += 1;
    dodge.last = spot;
    dodge.lastTeleportAt = now();
    dodge.landing = spot;
    dodge.landingAt = dodge.lastTeleportAt;
    dodge.threatAt = 0;
    dodge.error = "";
    dodge.lastZones = zones.length;
    dodge.reason = `已躲避BOSS技能，瞬移到 (${spot.x},${spot.y})`;
    pushState(true);
  } catch (cause) {
    dodge.error = msgOf(cause);
    dodge.reason = "躲避失败：" + dodge.error;
    pushState(true);
  }
}

function setDodge(on: unknown): { ok: boolean; message: string } {
  const enabled = Boolean(on);
  if (dodge.timer) {
    clearInterval(dodge.timer);
    dodge.timer = 0;
  }
  dodge.enabled = enabled;
  dodge.lastMapKey = "";
  dodge.lastTeleportAt = 0;
  dodge.threatAt = 0;
  dodge.dodgedKeys = {};
  dodge.lastZones = -1;
  resetDodgeReturn();
  dodge.error = "";
  if (!enabled) {
    dodge.reason = "瞬移躲技能已关闭";
    pushState(true);
    return { ok: true, message: "瞬移躲技能已关闭" };
  }
  dodge.reason = "监控中：等待BOSS技能预警…";
  dodge.timer = window.setInterval(() => {
    if (!dodge.enabled) return;
    try {
      tickDodge();
    } catch (_) {
      /* ignore */
    }
  }, DODGE_TICK_MS);
  pushState(true);
  return { ok: true, message: "瞬移躲技能已开启" };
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
  if (raw.dodgeSkillEnabled !== undefined) setDodge(raw.dodgeSkillEnabled);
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
    setDodge,
    clearStuck,
    configure,
    snapshot,
    dispose: () => {
      fog.enabled = false;
      restoreFogLayers();
      resetFogTimer();
      if (clickTp.off) clickTp.off();
      clickTp.enabled = false;
      setDodge(false);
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
    if (dodge.timer) {
      clearInterval(dodge.timer);
      dodge.timer = 0;
    }
    dodge.enabled = false;
  });
}

bootstrap();

export {};
