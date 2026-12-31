/**
 * 快速复活（移植自旧版助手）
 *
 * 支持方式：
 *  - tp      传送回营地复活（默认，免费；全灭时点放弃回城再自动回原图）
 *  - instant 立即复活（原地，消耗绿币，怪不回血）
 *  - item    调英雄服务复活接口（消耗复活道具，失败自动试广告）
 *  - ad      看广告复活
 *  - free    全灭面板直接点返回/放弃（免费回营地）
 *  - local   已停用（客户端原地复活会被服务端判数据不一致）
 *
 * 性能：只有开启后才创建专用定时器（默认 100ms，可调 30~1000ms），关闭立即清理。
 */

import { reportRevive, type RevivePayload } from "./host";
import { detectBuild, mappingForBuild, msgOf } from "./util";

interface Point {
  x: number;
  y: number;
  text?: string;
}

type ReviveMode = "tp" | "instant" | "item" | "ad" | "free" | "local";

interface ReviveBox {
  enabled: boolean;
  mode: ReviveMode;
  delayMs: number;
  scanMs: number;
  memkMs: number;
  cooldownMs: number;
  count: number;
  reason: string;
  phase: string;
  pendingAt: number;
  nextTryAt: number;
  busy: boolean;
  savedMapId: number;
  lastResult: string;
  returnTo: { x: number; y: number; until: number } | null;
  returnNextAt: number;
  deadCount: number;
  confirmAt: Point | null;
  confirmScanAt: number;
  panelScanAt: number;
  lastAt: number;
  rapid: number;
  log: Array<{ t: string; dead: number; pos: [number, number] | null; msg: string }>;
  timer: number;
}

const w = window as unknown as Window & Record<string, any>;

const box: ReviveBox = {
  enabled: false,
  mode: "tp",
  delayMs: 0,
  scanMs: 100,
  memkMs: 500,
  cooldownMs: 200,
  count: 0,
  reason: "尚未开启",
  phase: "",
  pendingAt: 0,
  nextTryAt: 0,
  busy: false,
  savedMapId: 0,
  lastResult: "",
  returnTo: null,
  returnNextAt: 0,
  deadCount: 0,
  confirmAt: null,
  confirmScanAt: 0,
  panelScanAt: 0,
  lastAt: 0,
  rapid: 0,
  log: [],
  timer: 0,
};

const now = () => Date.now();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/* ------------------------------ 映射与上报 ------------------------------ */

function currentMap(): Record<string, any> | null {
  const build = detectBuild();
  return build ? mappingForBuild(build) : null;
}

function rn(map: Record<string, any> | null, name: string): string {
  return String((map && map.runtimeNames && map.runtimeNames[name]) || name);
}

function mapConfig(): Record<string, any> {
  const map = currentMap();
  const cfg = map && map.map;
  if (!cfg || !cfg.unit || !cfg.enter) {
    throw new Error("当前版本还没有地图字段映射，需要更新映射表");
  }
  return cfg;
}

function reviveConfig(): Record<string, any> {
  const map = currentMap();
  if (!map) throw new Error("该游戏版本还没有字段映射，需要更新映射表");
  const cfg = map.revive;
  if (!cfg || !cfg.panel || !cfg.abandon) {
    throw new Error("该游戏版本还没有快速复活映射，需要更新映射表");
  }
  return cfg;
}

function gameBag(cfg: Record<string, any>): Record<string, any> {
  const system = w.System;
  if (!system || typeof system.get !== "function") {
    throw new Error("游戏还没加载完成，请进入游戏主界面后重试");
  }
  const mod = system.get(cfg.holderModule);
  const bag = mod && mod[cfg.holder];
  if (!bag) throw new Error("游戏服务还没就绪，请进入游戏主界面后重试");
  return bag;
}

function snapshotPayload(): RevivePayload {
  const map = currentMap();
  const build = detectBuild();
  return {
    available: Boolean(map && map.revive),
    enabled: box.enabled,
    mode: box.mode,
    delayMs: box.delayMs,
    scanMs: box.scanMs,
    memkMs: box.memkMs,
    cooldownMs: box.cooldownMs,
    count: box.count,
    deadCount: box.deadCount,
    busy: box.busy,
    phase: box.phase,
    reason: box.reason,
    lastResult: box.lastResult,
    confirmAt: box.confirmAt ? { x: box.confirmAt.x, y: box.confirmAt.y, text: box.confirmAt.text } : null,
    build,
    error: map ? "" : build ? `当前游戏版本 ${build} 还没有字段映射` : "等待游戏加载",
  };
}

let lastSig = "";
let lastPushAt = 0;

function pushState(force = false): void {
  const payload = snapshotPayload();
  const sig = JSON.stringify(payload);
  const t = now();
  if (!force && sig === lastSig && t - lastPushAt < 700) return;
  if (!force && sig === lastSig && t - lastPushAt < 300) return;
  lastSig = sig;
  lastPushAt = t;
  reportRevive(payload);
}

/* ------------------------------ 复活日志 ------------------------------ */

function reviveLog(message: string): void {
  try {
    let pos: Point | null = null;
    try {
      pos = teamLeaderSpot();
    } catch (_) {
      pos = null;
    }
    let dead = -1;
    try {
      dead = deadHeroCount();
    } catch (_) {
      dead = -1;
    }
    box.log.push({
      t: new Date().toTimeString().slice(0, 8),
      dead,
      pos: pos ? [Math.round(pos.x), Math.round(pos.y)] : null,
      msg: String(message || "").slice(0, 40),
    });
    if (box.log.length > 12) box.log.splice(0, box.log.length - 12);
  } catch (_) {
    /* ignore */
  }
}

/* ------------------------------ 场景 / 队伍读取 ------------------------------ */

function getWorld(): Record<string, any> {
  const mapCfg = mapConfig();
  const world = w[mapCfg.holder];
  if (!world) throw new Error("还没进入游戏（找不到世界服务），请先进入地图");
  return world;
}

function teamLeaderSpot(): Point | null {
  const mapCfg = mapConfig();
  const world = w[mapCfg.holder];
  if (!world) return null;
  const core = world[mapCfg.core];
  if (!core) return null;
  const mgr = core[mapCfg.manager]();
  const team = core[mapCfg.team](world[mapCfg.player]);
  const ids = mgr[mapCfg.members](team) || [];
  const unit = ids.length ? core[mapCfg.read](ids[0]) : null;
  if (!unit) return null;
  const xKey = (mapCfg.unit && mapCfg.unit.x) || rn(currentMap(), "ADUX");
  const yKey = (mapCfg.unit && mapCfg.unit.y) || rn(currentMap(), "WUZI");
  return { x: Number(unit[xKey]) || 0, y: Number(unit[yKey]) || 0 };
}

function reviveBusy(): boolean {
  return Boolean(box.busy);
}

function deadHeroCount(): number {
  const mapCfg = mapConfig();
  const world = w[mapCfg.holder];
  if (!world) return 0;
  const core = world[mapCfg.core];
  if (!core) return 0;
  const mgr = core[mapCfg.manager]();
  const team = core[mapCfg.team](world[mapCfg.player]);
  const ids = mgr[mapCfg.members](team) || [];
  const deadKey = mapCfg.unit && mapCfg.unit.dead;
  let dead = 0;
  for (const id of ids) {
    const unit = core[mapCfg.read](id);
    if (unit && deadKey && typeof unit[deadKey] === "function" && unit[deadKey]()) dead += 1;
  }
  return dead;
}

function findDefeatPanel(cfg: Record<string, any>): any | null {
  const cc = w.cc;
  const scene = cc && cc.director && typeof cc.director.getScene === "function" ? cc.director.getScene() : null;
  if (!scene) return null;
  const stack: any[] = [scene];
  let guard = 0;
  while (stack.length && guard < 8000) {
    guard += 1;
    const node = stack.pop();
    if (!node || node.activeInHierarchy === false) continue;
    const comps = node.components || node._components || [];
    for (let i = 0; i < comps.length; i += 1) {
      const comp = comps[i];
      if (!comp) continue;
      let name = "";
      try {
        name = (cc.js && typeof cc.js.getClassName === "function" && cc.js.getClassName(comp)) || "";
      } catch (_) {
        name = "";
      }
      if (name && name === cfg.panel) return comp;
      if (!name && typeof comp[cfg.abandon] === "function" && comp[cfg.abandonButton]) return comp;
    }
    const children = node.children || [];
    for (let j = 0; j < children.length; j += 1) stack.push(children[j]);
  }
  return null;
}

/** 全灭「放弃」后确认弹窗里的 确认/确定 按钮坐标（CSS 像素）。 */
function findConfirmPoint(): Point | null {
  try {
    const cc = w.cc;
    const scene = cc && cc.director && typeof cc.director.getScene === "function" ? cc.director.getScene() : null;
    if (!scene) return null;
    let W = 700;
    let H = 1501.6;
    try {
      if (cc.view && typeof cc.view.getVisibleSize === "function") {
        const vs = cc.view.getVisibleSize();
        if (vs && vs.width > 0 && vs.height > 0) {
          W = vs.width;
          H = vs.height;
        }
      }
    } catch (_) {
      /* 默认设计分辨率 */
    }
    const stack: any[] = [scene];
    let guard = 0;
    while (stack.length && guard < 6000) {
      guard += 1;
      const node = stack.pop();
      if (!node || node.activeInHierarchy === false) continue;
      const comps = node._components || [];
      for (let i = 0; i < comps.length; i += 1) {
        let cname = "";
        try {
          cname = (cc.js && typeof cc.js.getClassName === "function" && cc.js.getClassName(comps[i])) || "";
        } catch (_) {
          cname = "";
        }
        if (cname !== "cc.Label") continue;
        const text = String(comps[i].string || "").trim();
        if (text !== "确认" && text !== "确定") continue;
        const wp = node.getWorldPosition ? node.getWorldPosition() : null;
        if (!wp) continue;
        return {
          x: Math.round((wp.x / W) * window.innerWidth * 10) / 10,
          y: Math.round(((H - wp.y) / H) * window.innerHeight * 10) / 10,
          text,
        };
      }
      const kids = node.children || [];
      for (let j = 0; j < kids.length; j += 1) stack.push(kids[j]);
    }
  } catch (_) {
    /* 没有就算了 */
  }
  return null;
}

/* ------------------------------ 复活方式实现 ------------------------------ */

function callNativeRevive(cfg: Record<string, any>, useAd: boolean): Promise<{ ok: boolean; code?: unknown; error?: string }> {
  try {
    const yx = gameBag(cfg)[cfg.heroService];
    if (!yx || typeof yx[cfg.revive] !== "function") {
      throw new Error(`英雄服务里没有复活接口（${cfg.revive}），该版本可能改了`);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: { ok: boolean; code?: unknown; error?: string }) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      const timer = setTimeout(() => finish({ ok: false, error: "复活请求超时" }), 8000);
      try {
        yx[cfg.revive](Boolean(useAd), (ok: unknown, resp: any) => {
          clearTimeout(timer);
          finish({ ok: Boolean(ok), code: resp && resp.RUKU ? resp.RUKU.WCHC : undefined });
        });
      } catch (cause) {
        clearTimeout(timer);
        finish({ ok: false, error: msgOf(cause) });
      }
    });
  } catch (cause) {
    return Promise.resolve({ ok: false, error: msgOf(cause) });
  }
}

/** 游戏自带的「立即复活」：服务器复活 + 客户端应用返回数据（原地，消耗绿币）。 */
function instantRevive(cfg: Record<string, any>): Promise<{ ok: boolean; code?: unknown; error?: string }> {
  try {
    const yx = gameBag(cfg)[cfg.heroService];
    const api = (cfg.instant && cfg.instant.api) || cfg.revive;
    const applyName = (cfg.instant && cfg.instant.apply) || "HVLS";
    if (!yx || typeof yx[api] !== "function") {
      throw new Error(`英雄服务里没有复活接口（${api}），该版本可能改了`);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: { ok: boolean; code?: unknown; error?: string }) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      const timer = setTimeout(() => finish({ ok: false, error: "复活请求超时" }), 8000);
      try {
        yx[api](false, (ok: unknown, resp: any) => {
          clearTimeout(timer);
          const code = resp && resp.RUKU ? resp.RUKU.WCHC : undefined;
          if (ok && resp) {
            try {
              const world = getWorld();
              if (world && typeof world[applyName] === "function") world[applyName](resp.EADX);
            } catch (_) {
              /* ignore */
            }
          }
          finish({ ok: Boolean(ok), code });
        });
      } catch (cause) {
        clearTimeout(timer);
        finish({ ok: false, error: msgOf(cause) });
      }
    });
  } catch (cause) {
    return Promise.resolve({ ok: false, error: msgOf(cause) });
  }
}

function leaveBattle(): boolean {
  try {
    const world = getWorld();
    const key = rn(currentMap(), "MEMK");
    if (world && typeof world[key] === "function") {
      world[key]();
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

function teleportApi(): { world: Record<string, any>; api: string } {
  const map = currentMap();
  const reviveCfg = (map && map.revive) || {};
  const api = (reviveCfg.campTeleport && reviveCfg.campTeleport.api) || rn(map, "ZAVH");
  const world = getWorld();
  if (!world || typeof world[api] !== "function") {
    throw new Error("游戏没有传送入口（ZAVH）");
  }
  return { world, api };
}

function teleportNoFx(x: number, y: number): void {
  const { world, api } = teleportApi();
  dropLoading();
  world[api](x, y, false, () => {
    /* 回调是同步的 */
  });
}

function teleportFire(x: number, y: number): void {
  const { world, api } = teleportApi();
  dropLoading();
  world[api](x, y, true, () => {
    /* 不等它 */
  });
}

function campSpot(core: Record<string, any>, cfg: any): Point | null {
  try {
    const mapCfg = mapConfig();
    const holder = w[mapCfg.holder];
    const st = holder && mapCfg.state ? holder[mapCfg.state] : null;
    const id = st ? st[mapCfg.mapId] : null;
    const table = (cfg && cfg.byMap) || {};
    const fixed = id === null || id === undefined ? null : table[String(id)];
    if (fixed && fixed.length === 2) return { x: Number(fixed[0]), y: Number(fixed[1]) };
  } catch (_) {
    /* 用游戏自己的 */
  }
  const names = (cfg && cfg.campCoords) || ["TCLA", "CLAT"];
  for (const name of names) {
    try {
      if (!core || typeof core[name] !== "function") continue;
      const p = core[name]();
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return p;
    } catch (_) {
      /* 换下一个 */
    }
  }
  return null;
}

async function waitWorldReady(limitMs: number): Promise<boolean> {
  const began = now();
  let ok = 0;
  while (now() - began < limitMs) {
    await sleep(150);
    let ready = false;
    try {
      const mapCfg = mapConfig();
      const world = w[mapCfg.holder];
      const st = world && mapCfg.state ? world[mapCfg.state] : null;
      const c = world && world[mapCfg.core];
      const loadingKey = mapCfg.loading || "MAOP";
      ready = Boolean(c && typeof c[mapCfg.manager] === "function" && c[mapCfg.manager]())
        && !(st && Boolean(st[loadingKey]))
        && !(st && mapCfg.changing && st[mapCfg.changing]);
    } catch (_) {
      ready = false;
    }
    ok = ready ? ok + 1 : 0;
    if (ok >= 3) return true;
  }
  return false;
}

/* ------------------------ 传送表现辅助（隐藏加载页 / 落地特效） ------------------------ */

function hideLanding(): void {
  try {
    const cc = w.cc;
    const scene = cc && cc.director && typeof cc.director.getScene === "function" ? cc.director.getScene() : null;
    if (!scene) return;
    const stack: any[] = [scene];
    let guard = 0;
    while (stack.length && guard < 4000) {
      guard += 1;
      const n = stack.pop();
      if (!n) continue;
      if (n.active && String(n.name || "").indexOf("TransitionSprite") >= 0) n.active = false;
      const kids = n.children || [];
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
  } catch (_) {
    /* 没有就算了 */
  }
}

function forceHeroVisible(): void {
  try {
    const cc = w.cc;
    const scene = cc && cc.director && typeof cc.director.getScene === "function" ? cc.director.getScene() : null;
    if (!scene) return;
    const stack: any[] = [scene];
    let guard = 0;
    while (stack.length && guard < 4000) {
      guard += 1;
      const n = stack.pop();
      if (!n) continue;
      if (/^HeroUnit/.test(String(n.name || ""))) {
        if (!n.active) n.active = true;
        try {
          const sp = n.getComponent ? n.getComponent(cc.Sprite) : null;
          if (sp && sp.color && sp.color.a !== 255) sp.color = cc.color(255, 255, 255, 255);
        } catch (_) {
          /* ignore */
        }
        try {
          const op = n.getComponent ? n.getComponent(cc.UIOpacity) : null;
          if (op && op.opacity !== 255) op.opacity = 255;
        } catch (_) {
          /* ignore */
        }
      }
      const kids = n.children || [];
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
  } catch (_) {
    /* ignore */
  }
}

function suppressLanding(ms: number): void {
  const until = now() + (ms || 3000);
  const tick = () => {
    try {
      hideLanding();
    } catch (_) {
      /* ignore */
    }
    try {
      forceHeroVisible();
    } catch (_) {
      /* ignore */
    }
    try {
      const mapCfg = mapConfig();
      const world = w[mapCfg.holder];
      if (world) {
        const umKey = rn(currentMap(), "UMID");
        if (world[umKey]) world[umKey][mapCfg.loading || "MAOP"] = false;
        const st = world[mapCfg.state];
        if (st) st[mapCfg.loading || "MAOP"] = false;
      }
    } catch (_) {
      /* ignore */
    }
    if (now() < until) setTimeout(tick, 60);
  };
  tick();
}

function dropLoading(): void {
  try {
    const mapCfg = mapConfig();
    const world = w[mapCfg.holder];
    if (!world) return;
    const loadingKey = mapCfg.loading || "MAOP";
    try {
      const umKey = rn(currentMap(), "UMID");
      const um = world[umKey];
      if (um) {
        um[loadingKey] = false;
        const anio = rn(currentMap(), "ANIO");
        if (typeof um[anio] === "function") um[anio]();
      }
    } catch (_) {
      /* 没有就算了 */
    }
    try {
      if (world[mapCfg.state]) world[mapCfg.state][loadingKey] = false;
    } catch (_) {
      /* ignore */
    }
    hideLanding();
  } catch (_) {
    /* ignore */
  }
}

const TRANSITION_SPEED = 4;
let transitionOpacityClass: any = null;

function transitionRootNode(): any | null {
  try {
    const scene = w.cc && w.cc.director && w.cc.director.getScene();
    if (!scene) return null;
    const stack: any[] = [scene];
    let guard = 0;
    while (stack.length && guard < 6000) {
      guard += 1;
      const n = stack.pop();
      if (!n) continue;
      if (String(n.name || "") === "Transition") return n;
      const kids = n.children || [];
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
  } catch (_) {
    /* ignore */
  }
  return null;
}

function opacityClassOf(root: any): any {
  if (transitionOpacityClass) return transitionOpacityClass;
  try {
    const cc = w.cc;
    if (cc && cc.UIOpacity) {
      transitionOpacityClass = cc.UIOpacity;
      return transitionOpacityClass;
    }
  } catch (_) {
    /* 继续反查 */
  }
  try {
    const cc = w.cc;
    const stack: any[] = [root];
    let guard = 0;
    while (stack.length && guard < 400) {
      guard += 1;
      const n = stack.pop();
      if (!n) continue;
      const comps = n._components || [];
      for (let i = 0; i < comps.length; i += 1) {
        let name = "";
        try {
          name = cc.js.getClassName(comps[i]) || "";
        } catch (_) {
          name = "";
        }
        if (name === "cc.UIOpacity") {
          transitionOpacityClass = comps[i].constructor;
          return transitionOpacityClass;
        }
      }
      const kids = n.children || [];
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
  } catch (_) {
    /* ignore */
  }
  return null;
}

function setTransitionVisible(visible: boolean): boolean {
  try {
    const root = transitionRootNode();
    if (!root) return false;
    const cls = opacityClassOf(root);
    if (!cls) return false;
    const op = root.getComponent(cls) || root.addComponent(cls);
    if (!op) return false;
    const target = visible ? 255 : 0;
    if (op.opacity !== target) op.opacity = target;
    return true;
  } catch (_) {
    return false;
  }
}

function transitionSkeletons(): any[] {
  const out: any[] = [];
  try {
    const root = transitionRootNode();
    if (!root) return out;
    const stack: any[] = [root];
    let guard = 0;
    while (stack.length && guard < 3000) {
      guard += 1;
      const n = stack.pop();
      if (!n) continue;
      const comps = n._components || [];
      for (let i = 0; i < comps.length; i += 1) {
        const c = comps[i];
        if (c && typeof c.timeScale === "number" && typeof c.setAnimation === "function") out.push(c);
      }
      const kids = n.children || [];
      for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
    }
  } catch (_) {
    /* ignore */
  }
  return out;
}

function fastTransitionWhile(running: any): () => void {
  const touched: any[] = [];
  const tick = () => {
    try {
      setTransitionVisible(false);
      for (const skel of transitionSkeletons()) {
        if (skel.timeScale === TRANSITION_SPEED) continue;
        if (touched.indexOf(skel) < 0) touched.push(skel);
        skel.timeScale = TRANSITION_SPEED;
      }
    } catch (_) {
      /* ignore */
    }
  };
  tick();
  const timer = setInterval(tick, 50);
  let stopped = false;
  const restore = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    setTimeout(() => {
      for (const skel of touched) {
        try {
          if (skel && skel.isValid !== false && skel.timeScale !== 1) skel.timeScale = 1;
        } catch (_) {
          /* ignore */
        }
      }
      setTransitionVisible(true);
    }, 200);
  };
  let settled = false;
  let hasPromise = false;
  try {
    if (running && typeof running.then === "function") {
      hasPromise = true;
      running.then(
        () => {
          settled = true;
          restore();
        },
        () => {
          settled = true;
          restore();
        },
      );
    }
  } catch (_) {
    /* ignore */
  }
  if (!hasPromise) {
    setTimeout(restore, 3000);
    return restore;
  }
  const startedAt = now();
  const guard = () => {
    if (stopped) return;
    if (settled || now() - startedAt > 15000) {
      restore();
      return;
    }
    setTimeout(guard, 500);
  };
  setTimeout(guard, 1000);
  return restore;
}

function fastEnterMap(holder: Record<string, any>, cfg: Record<string, any>, mapId: number, timeoutMs?: number): Promise<boolean> {
  const name = cfg.enter || rn(currentMap(), "XIPH");
  if (!holder || typeof holder[name] !== "function") {
    throw new Error("游戏里没有地图重进接口，需要更新映射");
  }
  const mapCfg = mapConfig();
  const before = holder[mapCfg.core];
  const loadingKey = cfg.loading || "MAOP";
  let raw: any = null;
  try {
    raw = holder[name](mapId);
  } catch (cause) {
    throw cause;
  }
  try {
    fastTransitionWhile(raw);
  } catch (_) {
    /* 隐藏/加速失败不影响进图 */
  }
  let promiseResult: boolean | null = null;
  let settled = false;
  try {
    if (raw && typeof raw.then === "function") {
      raw.then(
        (v: unknown) => {
          promiseResult = v === true;
          settled = true;
        },
        () => {
          promiseResult = false;
          settled = true;
        },
      );
    }
  } catch (_) {
    /* ignore */
  }
  const limit = Math.max(3000, Number(timeoutMs) || 12000);
  return new Promise((resolve) => {
    const t0 = now();
    let done = false;
    let sawLoading = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const check = () => {
      if (done) return;
      let world: any = null;
      let loading = false;
      try {
        world = holder[mapCfg.core];
      } catch (_) {
        world = null;
      }
      try {
        const st = holder[cfg.state];
        loading = Boolean(st && st[loadingKey]);
      } catch (_) {
        loading = false;
      }
      if (loading) sawLoading = true;
      if (world && world !== before) {
        finish(true);
        return;
      }
      if (sawLoading && !loading && now() - t0 > 800) {
        finish(true);
        return;
      }
      if (settled) {
        if (promiseResult === true) {
          if (now() - t0 > limit) finish(true);
          else setTimeout(check, 80);
          return;
        }
        finish(false);
        return;
      }
      if (now() - t0 > limit) {
        finish(false);
        return;
      }
      setTimeout(check, 80);
    };
    setTimeout(check, 80);
  });
}

function reviveByCamp(cfg: Record<string, any>, panel: any): Promise<{ ok: boolean; how: string }> {
  const mapCfg = mapConfig();
  const holder = w[mapCfg.holder];
  const stateObj = holder && mapCfg.state ? holder[mapCfg.state] : null;
  const mapId = stateObj && mapCfg.mapId ? stateObj[mapCfg.mapId] : null;
  if (typeof panel[cfg.abandon] !== "function") throw new Error("全灭面板没有「放弃/返回」入口");
  box.savedMapId = mapId || 0;
  panel[cfg.abandon]();
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      try {
        if (!box.savedMapId) {
          resolve({ ok: true, how: "已放弃回营地（没记到地图编号，不自动回图）" });
          return;
        }
        if (!holder || typeof holder[mapCfg.enter] !== "function") {
          throw new Error(`游戏里没有地图重进接口，无法回到地图 ${box.savedMapId}`);
        }
        const result = fastEnterMap(holder, mapCfg, box.savedMapId);
        Promise.resolve(result).then(
          (ok) => {
            if (ok === false) {
              reject(new Error("回营地后返回地图失败（游戏返回 false）"));
              return;
            }
            resolve({ ok: true, how: `已放弃回营地复活并返回地图 ${box.savedMapId}` });
          },
          reject,
        );
      } catch (cause) {
        reject(cause);
      }
    }, 2500);
  });
}

function memkWaitMs(): number {
  let ms = Number(box.memkMs);
  if (!Number.isFinite(ms)) ms = 500;
  return clamp(ms, 0, 5000);
}

function reviveCooldownMs(minMs: number): number {
  let ms = Number(box.cooldownMs);
  if (!Number.isFinite(ms)) ms = 200;
  ms = clamp(ms, 0, 5000);
  return Math.max(Number(minMs) || 0, ms);
}

function campTeleport(camp: Point): boolean {
  leaveBattle();
  reviveLog("MEMK + 瞬移营地");
  teleportNoFx(camp.x, camp.y);
  return true;
}

function reviveReset(): void {
  box.phase = "";
  box.pendingAt = 0;
  box.nextTryAt = 0;
  box.busy = false;
}

/* ------------------------------ 手动复活 ------------------------------ */

async function manualRevive(): Promise<string> {
  const cfg = reviveConfig();
  const mapCfg = mapConfig();
  const world = w[mapCfg.holder];
  const core = world && world[mapCfg.core];
  const spot = teamLeaderSpot();
  if (!spot) throw new Error("读不到队伍坐标（先进入地图）");

  // 全灭：游戏不接受传送，只能放弃回城
  const panel = findDefeatPanel(cfg);
  if (panel) {
    box.reason = "全灭：正在放弃回城…";
    // 手动复活时自动开关可能还没开，临时扫描确认弹窗坐标交给宿主点击
    const confirmTimer = setInterval(() => {
      try {
        const hit = findConfirmPoint();
        box.confirmAt = hit;
        if (hit) pushState(true);
      } catch (_) {
        /* ignore */
      }
    }, 400);
    try {
      await reviveByCamp(cfg, panel);
      box.reason = "已回城复活，等地图就绪…";
      pushState(true);
      await waitWorldReady(20000);
      try {
        teleportNoFx(spot.x, spot.y);
      } catch (_) {
        try {
          teleportFire(spot.x, spot.y);
        } catch (_) {
          /* ignore */
        }
      }
      await sleep(400);
      box.count += 1;
      box.lastResult = "手动复活（全灭回城）";
      return "全灭：已回城复活并传回原地";
    } finally {
      clearInterval(confirmTimer);
      box.confirmAt = null;
    }
  }

  const dead0 = deadHeroCount();
  if (!dead0) return "现在没有英雄倒地，不需要复活";

  // ① 先试只结束战斗（原地复活，0.1 秒，不传送）
  box.reason = "手动复活中…";
  pushState(true);
  leaveBattle();
  const tMemk = now();
  while (now() - tMemk < memkWaitMs()) {
    await sleep(40);
    if (deadHeroCount() === 0) {
      box.count += 1;
      box.lastResult = "手动复活完成（原地）";
      return `已原地复活 ${dead0} 个英雄（0.1 秒）`;
    }
  }

  // ② 没起来就走营地瞬移
  const camp = campSpot(core, cfg.campTeleport);
  if (!camp) throw new Error("读不到营地坐标（TCLA/CLAT）");
  leaveBattle();
  teleportNoFx(camp.x, camp.y);
  await sleep(80);
  try {
    teleportNoFx(spot.x, spot.y);
  } catch (_) {
    /* ignore */
  }

  const t = now();
  while (now() - t < 3000) {
    await sleep(50);
    if (deadHeroCount() === 0) {
      box.count += 1;
      box.lastResult = "手动复活完成";
      return `已复活 ${dead0} 个英雄，已回到原地`;
    }
  }

  // 兜底：等到真的复活再回来
  leaveBattle();
  teleportNoFx(camp.x, camp.y);
  const t2 = now();
  while (now() - t2 < 5000) {
    await sleep(80);
    if (deadHeroCount() === 0) break;
  }
  try {
    teleportNoFx(spot.x, spot.y);
  } catch (_) {
    /* ignore */
  }
  box.count += 1;
  box.lastResult = "手动复活完成（兜底）";
  return deadHeroCount() === 0 ? "已复活并回到原地" : "复活没成功（营地坐标可能不对）";
}

/* ------------------------------ 自动复活主循环 ------------------------------ */

let reviveScanAt = 0;

function tickRevive(): void {
  if (!box.enabled) return;
  const map = currentMap();
  if (!map) return;

  if (box.mode === "local") {
    box.reason = "「原地复活」会被服务端判为数据不一致，已停用；请用「传送回营地复活」";
    return;
  }

  // 上一轮复活成功但没传回原位：继续补传
  if (box.returnTo && now() < box.returnTo.until) {
    let p: Point | null = null;
    try {
      p = teamLeaderSpot();
    } catch (_) {
      p = null;
    }
    if (p && Math.abs(p.x - box.returnTo.x) < 320 && Math.abs(p.y - box.returnTo.y) < 320) {
      box.returnTo = null;
      box.reason = "已回到刚才的位置";
    } else if (!box.busy) {
      if (now() >= (box.returnNextAt || 0)) {
        box.returnNextAt = now() + 1500;
        try {
          teleportFire(box.returnTo.x, box.returnTo.y);
          box.reason = "正在传回刚才的位置…";
        } catch (_) {
          /* ignore */
        }
      }
      return;
    }
  } else if (box.returnTo) {
    box.returnTo = null;
  }

  const nowMs = now();
  if (box.busy) {
    if (nowMs >= (box.confirmScanAt || 0)) {
      box.confirmScanAt = nowMs + 500;
      try {
        box.confirmAt = findConfirmPoint();
      } catch (_) {
        box.confirmAt = null;
      }
      pushState();
    }
    return;
  }
  box.confirmAt = null;
  box.confirmScanAt = 0;
  if (nowMs < box.nextTryAt) return;

  const scanGap = clamp(Number(box.scanMs) || 100, 30, 1000);
  if (nowMs < reviveScanAt) return;
  reviveScanAt = nowMs + Math.max(20, scanGap - 10);

  let cfg: Record<string, any>;
  let panel: any = null;
  let quickDead = 0;
  try {
    cfg = reviveConfig();
    try {
      quickDead = deadHeroCount();
    } catch (_) {
      quickDead = 0;
    }
    const panelDue = nowMs >= (box.panelScanAt || 0);
    if (quickDead > 0 || panelDue) {
      if (panelDue) box.panelScanAt = nowMs + 800;
      try {
        panel = findDefeatPanel(cfg);
      } catch (_) {
        panel = null;
      }
    }
  } catch (cause) {
    box.reason = "复活未就绪：" + msgOf(cause);
    return;
  }
  box.deadCount = quickDead;

  if (!panel) {
    const dead = box.mode === "instant" || box.mode === "tp" || box.mode === "item" || box.mode === "ad" ? quickDead : 0;
    box.deadCount = dead;
    if (!dead) {
      if (box.phase === "waiting") {
        reviveReset();
        box.reason =
          box.mode === "instant"
            ? "监控中：英雄倒地就原地立即复活（20 绿币/次，怪不回血）"
            : box.mode === "tp"
              ? "监控中：英雄倒地就传营地复活，约 0.3 秒回原位（全灭约 11 秒）"
              : `监控中：英雄倒地或全灭后 ${(box.delayMs / 1000).toFixed(1)} 秒自动复活`;
      }
      return;
    }
  }

  try {
    box.confirmAt = panel ? findConfirmPoint() : null;
  } catch (_) {
    box.confirmAt = null;
  }

  if (!box.pendingAt) {
    box.pendingAt = nowMs + (box.mode === "tp" ? 0 : box.mode === "instant" ? 500 : box.delayMs);
    box.phase = "waiting";
    const deadNow = box.deadCount || 0;
    box.reason = `${panel ? "检测到全灭" : `检测到 ${deadNow} 个英雄倒地`}，${(box.delayMs / 1000).toFixed(1)} 秒后复活…`;
    if (box.pendingAt > nowMs) return;
  }
  if (nowMs < box.pendingAt) return;

  // 立即复活（原地，消耗绿币）
  if (box.mode === "instant") {
    if (box.busy) return;
    box.busy = true;
    box.pendingAt = 0;
    box.phase = "instant";
    box.reason = "立即复活中…";
    pushState(true);
    const price = Number((cfg.instant && cfg.instant.price) || 20);
    const currencyId = (cfg.instant && cfg.instant.currencyId) || 0;
    instantRevive(cfg)
      .then((res) => {
        if (res.ok) {
          box.count += 1;
          let left: unknown = null;
          try {
            const bag = gameBag(cfg);
            const curSvc = bag[rn(map, "AUJP")];
            const fn = curSvc && curSvc[rn(map, "PKQL")];
            left = typeof fn === "function" ? fn.call(curSvc, currencyId) : null;
          } catch (_) {
            left = null;
          }
          box.lastResult = `立即复活（原地，-${price} 绿${left === null ? "" : `，剩 ${left}`}）`;
          box.reason = `${box.lastResult} · 今日 ${box.count} 次`;
          box.returnTo = null;
          box.nextTryAt = now() + reviveCooldownMs(500);

          // 防烧钱：刚复活又秒死，连续 3 次就停 10 秒
          const gap = now() - (box.lastAt || 0);
          box.lastAt = now();
          box.rapid = gap < 5000 ? (box.rapid || 0) + 1 : 0;
          if (box.rapid >= 3) {
            box.rapid = 0;
            box.nextTryAt = now() + 10000;
            box.reason = "连续秒死，暂停 10 秒（不然绿币一直掉，换个图或升级再来）";
          }
        } else {
          box.reason = `立即复活失败：${res.error || `错误码 ${res.code}`}（绿币不够就换成「传送回营地复活」）`;
          box.nextTryAt = now() + 3000;
        }
      })
      .catch((cause) => {
        box.reason = "立即复活失败：" + msgOf(cause);
        box.nextTryAt = now() + 3000;
      })
      .then(() => {
        box.busy = false;
        box.phase = "";
        pushState(true);
      });
    return;
  }

  // 传送回营地复活（默认）
  if (box.mode === "tp") {
    if (box.busy) return;
    box.busy = true;
    box.pendingAt = 0;
    box.phase = "tp";
    const reviveCfg = (map.revive && map.revive.campTeleport) || {};
    const began = now();

    // 全灭（失败面板已弹）：只能点面板的「放弃」回城复活，回城后再自动回图
    if (panel) {
      let spot: Point | null = null;
      try {
        spot = teamLeaderSpot();
      } catch (_) {
        spot = null;
      }
      const began2 = now();
      pushState(true);
      Promise.resolve()
        .then(() => reviveByCamp(cfg, panel))
        .then(async () => {
          if (spot) {
            box.reason = "已回城复活，等地图就绪…";
            pushState(true);
            await waitWorldReady(20000);
            box.reason = "已回城复活，正在传回原地…";
            pushState(true);
            for (let attempt = 0; attempt < 2; attempt += 1) {
              try {
                dropLoading();
              } catch (_) {
                /* ignore */
              }
              try {
                teleportFire(spot.x, spot.y);
              } catch (_) {
                break;
              }
              let arrived = false;
              const t = now();
              while (now() - t < 4000) {
                await sleep(100);
                let p: Point | null = null;
                try {
                  p = teamLeaderSpot();
                } catch (_) {
                  p = null;
                }
                if (p && Math.abs(p.x - spot.x) < 300 && Math.abs(p.y - spot.y) < 300) {
                  arrived = true;
                  break;
                }
              }
              if (arrived) break;
              await waitWorldReady(6000);
            }
            try {
              dropLoading();
            } catch (_) {
              /* ignore */
            }
            suppressLanding(3500);
          }
          box.count += 1;
          const cost = ((now() - began2) / 1000).toFixed(1);
          box.lastResult = `全灭回城复活完成（${cost} 秒）`;
          box.reason = `${box.lastResult} · 今日 ${box.count} 次`;
        })
        .catch((cause) => {
          box.reason = "全灭回城失败：" + msgOf(cause);
        })
        .then(() => {
          box.busy = false;
          box.phase = "";
          box.nextTryAt = now() + 4000;
          pushState(true);
        });
      return;
    }

    let spot: Point | null = null;
    box.reason = "正在复活…";
    pushState(true);
    Promise.resolve()
      .then(async () => {
        spot = teamLeaderSpot();
        if (!spot) throw new Error("读不到队伍坐标");
        const world = w[mapConfig().holder];
        const core = world && world[mapConfig().core];
        const camp = campSpot(core, reviveCfg);
        if (!camp) throw new Error("读不到营地坐标（TCLA/CLAT）");

        const near2 = (p: Point | null, t: Point | null) =>
          Boolean(p && t && Math.abs(p.x - t.x) < 320 && Math.abs(p.y - t.y) < 320);

        let atCamp = false;
        try {
          atCamp = near2(teamLeaderSpot(), camp);
        } catch (_) {
          atCamp = false;
        }
        let revived = false;

        // ① 最快：只调 MEMK（结束战斗），游戏会原地把倒地英雄拉起来
        reviveLog("开始：dead=" + (() => {
          try {
            return deadHeroCount();
          } catch (_) {
            return -1;
          }
        })());
        leaveBattle();
        const tMemk = now();
        while (now() - tMemk < memkWaitMs()) {
          await sleep(40);
          let left = 1;
          try {
            left = deadHeroCount();
          } catch (_) {
            left = 1;
          }
          if (left === 0) {
            revived = true;
            break;
          }
        }
        if (revived) reviveLog("MEMK 原地复活");

        if (!revived && !atCamp) {
          // ① 极速模式：传营地 → 80ms → 立刻传回
          reviveLog("开始：dead=" + (() => {
            try {
              return deadHeroCount();
            } catch (_) {
              return -1;
            }
          })());
          box.reason = "快速复活中…";
          pushState(true);
          campTeleport(camp);
          await sleep(80);
          const safeSpot = spot;
          try {
            teleportNoFx(safeSpot.x, safeSpot.y);
          } catch (_) {
            /* ignore */
          }
          const tFast = now();
          while (now() - tFast < 420) {
            await sleep(40);
            let left = 1;
            try {
              left = deadHeroCount();
            } catch (_) {
              left = 1;
            }
            if (left === 0) {
              revived = true;
              break;
            }
          }
          if (revived) reviveLog("极速复活成功");
        }

        if (!revived) {
          // ② 稳妥模式：等真的复活了再回来（最多 10 秒）
          box.reason = "正在传送到营地…";
          pushState(true);
          campTeleport(camp);
          const t1 = now();
          while (now() - t1 < 10000) {
            await sleep(50);
            let left = 1;
            try {
              left = deadHeroCount();
            } catch (_) {
              left = 1;
            }
            if (left === 0) {
              revived = true;
              break;
            }
            hideLanding();
          }
          if (!revived) {
            reviveLog("等复活超时");
            dropLoading();
            throw new Error("到营地后英雄没有复活（这张图的复活点可能和其它图不一样）");
          }
          reviveLog("已复活");
        }

        // 第二跳：回原地，最多重试 8 秒
        const safeSpot = spot;
        box.reason = "已复活，正在回原地…";
        pushState(true);
        let back = false;
        let here0: Point | null = null;
        try {
          here0 = teamLeaderSpot();
        } catch (_) {
          here0 = null;
        }
        if (near2(here0, safeSpot)) {
          back = true;
          box.returnTo = null;
        } else {
          box.returnTo = { x: safeSpot.x, y: safeSpot.y, until: now() + 20000 };
          const t2 = now();
          while (now() - t2 < 8000) {
            let here: Point | null = null;
            try {
              here = teamLeaderSpot();
            } catch (_) {
              here = null;
            }
            if (near2(here, safeSpot)) {
              back = true;
              break;
            }
            try {
              teleportNoFx(safeSpot.x, safeSpot.y);
            } catch (_) {
              teleportFire(safeSpot.x, safeSpot.y);
            }
            const t3 = now();
            while (now() - t3 < 600) {
              await sleep(40);
              let p: Point | null = null;
              try {
                p = teamLeaderSpot();
              } catch (_) {
                p = null;
              }
              if (near2(p, safeSpot)) {
                back = true;
                break;
              }
            }
            if (back) break;
            try {
              teleportFire(safeSpot.x, safeSpot.y);
            } catch (_) {
              /* ignore */
            }
            const t4 = now();
            while (now() - t4 < 1200) {
              await sleep(100);
              let p: Point | null = null;
              try {
                p = teamLeaderSpot();
              } catch (_) {
                p = null;
              }
              if (near2(p, safeSpot)) {
                back = true;
                break;
              }
            }
            if (back) break;
            await sleep(200);
          }
          if (back) box.returnTo = null;
        }
        dropLoading();
        suppressLanding(3500);
        reviveLog(back ? "已回到原地" : "回原地失败，转补传");

        box.count += 1;
        const cost = ((now() - began) / 1000).toFixed(1);
        box.lastResult = back ? `快速复活完成（${cost} 秒）` : `已复活，正在补传回原地（${cost} 秒）`;
        box.reason = `${box.lastResult} · 今日 ${box.count} 次`;
      })
      .catch((cause) => {
        try {
          if (spot) teleportFire(spot.x, spot.y);
        } catch (_) {
          /* ignore */
        }
        box.reason = "传送复活失败：" + msgOf(cause);
      })
      .then(() => {
        box.busy = false;
        box.phase = "";
        box.nextTryAt = now() + reviveCooldownMs(0);
        pushState(true);
      });
    return;
  }

  // 免费回营地：面板一出现就点「返回」
  if (box.mode === "free") {
    try {
      if (typeof panel[cfg.abandon] !== "function") throw new Error("全灭面板没有返回入口");
      panel[cfg.abandon]();
      box.count += 1;
      box.lastResult = "已回营地复活（免费）";
      box.reason = `${box.lastResult} · 今日 ${box.count} 次`;
    } catch (cause) {
      box.reason = "回营地失败：" + msgOf(cause);
    }
    box.pendingAt = 0;
    box.phase = "";
    box.nextTryAt = now() + reviveCooldownMs(0);
    return;
  }

  // 道具 / 广告复活
  box.busy = true;
  box.phase = "acting";
  box.reason = "正在复活…";
  pushState(true);
  Promise.resolve()
    .then(() => callNativeRevive(cfg, box.mode === "ad"))
    .then((result) => {
      // 道具不够时自动改试广告复活
      if (!result.ok && box.mode !== "ad") {
        return callNativeRevive(cfg, true).then((ad) => {
          if (ad.ok) return { ...ad, viaAd: true };
          return ad;
        });
      }
      return result as { ok: boolean; code?: unknown; error?: string; viaAd?: boolean };
    })
    .then((result) => {
      if (result.ok) {
        box.count += 1;
        const how = box.mode === "ad" || result.viaAd ? "看广告复活" : "道具复活";
        box.lastResult = how;
        box.reason = `已${how}成功（今日 ${box.count} 次）`;
        box.pendingAt = 0;
        box.phase = "";
        box.nextTryAt = now() + reviveCooldownMs(0);
      } else {
        box.reason = `复活没成功：${result.error || (box.mode === "ad" ? "广告复活没成功（可能没有可用广告）" : "道具不足或当前不让复活，可以改成「广告复活」或「回营地复活」")}`;
        box.pendingAt = 0;
        box.phase = "";
        box.nextTryAt = now() + 5000;
      }
    })
    .catch((cause) => {
      box.reason = "复活失败：" + msgOf(cause);
      box.pendingAt = 0;
      box.phase = "";
      box.nextTryAt = now() + 5000;
    })
    .then(() => {
      box.busy = false;
      pushState(true);
    });
}

/* ------------------------------ 对外控制接口 ------------------------------ */

function resetTimer(): void {
  if (box.timer) {
    clearInterval(box.timer);
    box.timer = 0;
  }
  if (!box.enabled) return;
  const ms = clamp(Number(box.scanMs) || 100, 30, 1000);
  box.timer = window.setInterval(() => {
    if (!box.enabled) return;
    try {
      tickRevive();
      pushState();
    } catch (cause) {
      box.reason = "复活异常：" + msgOf(cause);
      pushState(true);
    }
  }, ms);
}

function disableRevive(): { ok: boolean; message: string } {
  box.enabled = false;
  box.reason = "已关闭";
  reviveReset();
  resetTimer();
  pushState(true);
  return { ok: true, message: "快速复活已关闭" };
}

function configure(raw: any): { ok: boolean; message: string } {
  const off = raw === 0 || raw === false || raw === null || raw === undefined;
  if (off) return disableRevive();
  const wantEnabled = typeof raw === "object" && raw.enabled !== undefined ? Boolean(raw.enabled) : true;
  if (!wantEnabled) return disableRevive();

  const validModes = ["instant", "local", "item", "ad", "free", "tp"];
  const mode: ReviveMode = raw && validModes.indexOf(raw.mode) >= 0 ? raw.mode : "tp";

  let delayMs = Number(raw && raw.delayMs);
  if (!Number.isFinite(delayMs)) {
    const seconds = Number(raw && raw.delay);
    delayMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 0;
  }
  delayMs = clamp(Math.round(delayMs), 0, 10000);

  let scanMs = Number(raw && raw.scanMs);
  if (!Number.isFinite(scanMs)) scanMs = Number(box.scanMs) || 100;
  scanMs = clamp(Math.round(scanMs), 30, 1000);

  let memkMs = Number(raw && raw.memkMs);
  if (!Number.isFinite(memkMs)) memkMs = Number.isFinite(Number(box.memkMs)) ? Number(box.memkMs) : 500;
  memkMs = clamp(Math.round(memkMs), 0, 5000);

  let cooldownMs = Number(raw && raw.cooldownMs);
  if (!Number.isFinite(cooldownMs)) cooldownMs = Number.isFinite(Number(box.cooldownMs)) ? Number(box.cooldownMs) : 200;
  cooldownMs = clamp(Math.round(cooldownMs), 0, 5000);

  const timingOnly = box.enabled && box.mode === mode && box.delayMs === delayMs;
  if (timingOnly && box.scanMs === scanMs && box.memkMs === memkMs && box.cooldownMs === cooldownMs) {
    return { ok: true, message: "快速复活已在运行（无需重复开启）" };
  }

  if (mode === "item" || mode === "ad") {
    try {
      const cfg = reviveConfig();
      const yx = gameBag(cfg)[cfg.heroService];
      if (!yx || typeof yx[cfg.revive] !== "function") {
        throw new Error(`英雄服务里没有复活接口（${cfg.revive}），该版本可能改了`);
      }
    } catch (cause) {
      box.enabled = false;
      box.reason = "未开启：" + msgOf(cause);
      resetTimer();
      pushState(true);
      return { ok: false, message: msgOf(cause) };
    }
  }

  box.enabled = true;
  box.mode = mode;
  box.delayMs = delayMs;
  box.memkMs = memkMs;
  box.cooldownMs = cooldownMs;
  const scanChanged = box.scanMs !== scanMs;
  box.scanMs = scanMs;
  if (!timingOnly) {
    box.pendingAt = 0;
    box.phase = "";
    box.nextTryAt = 0;
  }
  box.reason =
    "监控中：" +
    (mode === "local"
      ? "英雄倒地就立刻原地复活"
      : mode === "instant"
        ? "英雄倒地就原地立即复活（每次 20 绿币）"
        : `全灭后 ${(delayMs / 1000).toFixed(1)} 秒自动` +
          (mode === "tp" ? "传送回营地复活" : mode === "free" ? "免费回营地复活" : mode === "ad" ? "看广告复活" : "用道具复活"));
  const label =
    mode === "local"
      ? "原地秒复活"
      : mode === "instant"
        ? "立即复活（原地）"
        : mode === "tp"
          ? "传送回营地复活"
          : mode === "free"
            ? "免费回营地复活"
            : mode === "ad"
              ? "广告复活"
              : "道具复活";
  if (!timingOnly || scanChanged) resetTimer();
  pushState(true);
  return {
    ok: true,
    message: `快速复活已开启（${label}，检测 ${scanMs}ms，MEMK 等待 ${memkMs}ms，冷却 ${cooldownMs}ms）`,
  };
}

function reviveNow(): { ok: boolean; message: string } {
  if (box.busy) return { ok: false, message: "上一次复活还没结束" };
  box.busy = true;
  box.reason = "手动复活中…";
  pushState(true);
  Promise.resolve()
    .then(() => manualRevive())
    .then((msg) => {
      box.reason = String(msg || "复活完成");
    })
    .catch((cause) => {
      box.reason = "手动复活失败：" + msgOf(cause);
    })
    .then(() => {
      box.busy = false;
      pushState(true);
    });
  return { ok: true, message: "开始手动复活" };
}

function snapshot(): RevivePayload {
  return snapshotPayload();
}

function bootstrap(): void {
  if (w.__bailianRevive) {
    try {
      w.__bailianRevive.dispose();
    } catch (_) {
      /* ignore */
    }
  }
  w.__bailianRevive = {
    configure,
    reviveNow,
    stop: disableRevive,
    snapshot,
    dispose: () => {
      box.enabled = false;
      resetTimer();
    },
  };
  // 宿主在页面加载完成后也会下发配置；这里主动拉一次当前保存的配置
  try {
    const invoke = w.__TAURI__?.core?.invoke || w.__TAURI_INTERNALS__?.invoke;
    if (typeof invoke === "function") {
      Promise.resolve(invoke("get_revive_config")).then(
        (cfg: any) => {
          if (cfg && typeof cfg === "object" && cfgenabled(cfg)) configure(cfg);
          else pushState(true);
        },
        () => pushState(true),
      );
    } else {
      pushState(true);
    }
  } catch (_) {
    pushState(true);
  }

  // 定期刷新一次状态（关闭时 1.5 秒一次，仅上报状态，不做游戏对象扫描）
  window.setInterval(() => {
    try {
      if (!box.enabled) pushState();
      else pushState();
    } catch (_) {
      /* ignore */
    }
  }, 1500);

  window.addEventListener("pagehide", () => {
    if (box.timer) {
      clearInterval(box.timer);
      box.timer = 0;
    }
    box.enabled = false;
  });
}

function cfgenabled(cfg: any): boolean {
  return cfg.enabled === undefined ? true : Boolean(cfg.enabled);
}

// 给同页其他功能模块（鼠标瞬移）复用的地图辅助能力
export {
  teleportNoFx,
  teleportFire,
  teamLeaderSpot,
  dropLoading,
  suppressLanding,
  hideLanding,
  currentMap,
  rn,
  mapConfig,
  fastEnterMap,
  fastTransitionWhile,
  deadHeroCount,
  reviveBusy,
};

bootstrap();

export {};
