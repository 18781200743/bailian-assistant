/**
 * 地图刷新（小怪/BOSS）、自动开宝箱、快速抢红包
 * 移植自旧版助手；所有定时器都只在对应功能开启时存在。
 */

import { reportFeatures, type FeaturesPayload } from "./host";
import { detectBuild, mappingForBuild, msgOf } from "./util";
import { currentMap, rn, mapConfig, fastEnterMap } from "./revive";

const w = window as unknown as Window & Record<string, any>;
const now = () => Date.now();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface FeatureConfig {
  mobEnabled: boolean;
  mobSeconds: number;
  bossEnabled: boolean;
  bossSeconds: number;
  chestEnabled: boolean;
  autoDismantleEnabled: boolean;
  autoDismantleMaxLevel: number;
  autoDismantleMaxQuality: number;
  autoDismantleIntervalMs: number;
  autoDismantlePositions: number[];
  redEnabled: boolean;
  redGap: string;
  redChannels: { world: boolean; cross: boolean; guild: boolean };
}

const cfg: FeatureConfig = {
  mobEnabled: false,
  mobSeconds: 1,
  bossEnabled: false,
  bossSeconds: 3,
  chestEnabled: false,
  autoDismantleEnabled: false,
  autoDismantleMaxLevel: 105,
  autoDismantleMaxQuality: 5,
  autoDismantleIntervalMs: 400,
  autoDismantlePositions: [1, 2, 3, 4, 5, 6],
  redEnabled: false,
  redGap: "100-200",
  redChannels: { world: true, cross: true, guild: true },
};

/* ============================== 地图刷新 ============================== */

const mapState = {
  mob: { enabled: false, seconds: 1, reason: "已关闭" },
  boss: { enabled: false, seconds: 3, reason: "已关闭" },
  timer: 0,
  entering: false,
  lastEnterAt: 0,
  deathSince: Object.create(null) as Record<string, number>,
  deadCounted: Object.create(null) as Record<string, boolean>,
  handled: Object.create(null) as Record<string, boolean>,
  mobAt: 0,
  bossAt: 0,
  pendingKind: "",
  kills: { mob: 0, boss: 0 },
  lastBossName: "",
  reloadFails: 0,
  enterBlocked: false,
};

function bossMatchers(mapCfg: any) {
  const collect = (list: any, fallback: any) => {
    const out: string[] = [];
    const push = (item: any) => {
      const text = String(item === undefined || item === null ? "" : item).trim();
      if (text) out.push(text);
    };
    if (Array.isArray(list)) list.forEach(push);
    if (Array.isArray(fallback)) fallback.forEach(push);
    return out;
  };
  const extra = w.__zzAssistNames || {};
  const keywords = collect(extra.bossKeywords || extra.boss_keywords, mapCfg.bossKeywords);
  const ids = collect(extra.bossIds || extra.boss_ids, mapCfg.bossIds);
  let minHp = Number(extra.bossHpMin || extra.boss_hp_min || mapCfg.bossHpMin);
  if (!Number.isFinite(minHp) || minHp <= 0) minHp = 500000;
  return { keywords, ids, minHp };
}

function mapRuntime() {
  const map = currentMap();
  const mcfg = map && map.map;
  if (!mcfg || !mcfg.unit || !mcfg.enter) throw new Error("当前版本还没有地图字段映射");
  const holder = w[mcfg.holder];
  if (!holder) throw new Error("还没进入游戏，请先进入地图");
  const state_ = holder[mcfg.state];
  const active = holder[mcfg.scene];
  if (!state_ || !active) throw new Error("当前不在普通地图中");
  const core = holder[mcfg.core];
  if (!core) throw new Error("实体世界还没就绪");
  const manager = typeof core[mcfg.manager] === "function" ? core[mcfg.manager]() : null;
  const units = manager && typeof manager[mcfg.container] === "function" ? manager[mcfg.container]() : null;
  if (!units || typeof units[mcfg.each] !== "function") throw new Error("地图单位还没加载完成");
  let component: any = null;
  if (mcfg.component) {
    try {
      component = w.System.get("chunks:///_virtual/" + mcfg.component + ".ts")[mcfg.component];
    } catch (_) {
      component = null;
    }
  }
  return { map, mcfg, holder, core, units, component, state: state_, active };
}

function mapIsNormal(ctx: any): boolean {
  const mcfg = ctx.mcfg;
  if (!ctx.core || !ctx.state) return false;
  if (mcfg.changing && ctx.holder[mcfg.changing]) return false;
  if (ctx.holder[mcfg.scene] !== ctx.state) return false;
  return true;
}

function unitInfo(unit: any, ctx: any, matchers: any) {
  const cfgm = ctx.mcfg;
  const u = cfgm.unit;
  if (!unit || (u.monster && typeof unit[u.monster] === "function" && unit[u.monster]() !== true)) return null;
  const attr = u.attribute ? unit[u.attribute] : null;
  if (attr && u.server && attr[u.server] === true) return null;
  if (ctx.component && u.has && u.index && ctx.core && typeof ctx.core[u.has] === "function"
    && ctx.core[u.has](unit[u.index], ctx.component)) return null;
  if (u.camp && cfgm.camps && unit[u.camp] !== cfgm.camps.monster) return null;
  const tag = typeof unit[u.tag] === "string" ? unit[u.tag] : "";
  const point = unit[u.point] || {};
  const template = unit[u.template];
  const name = String(point.name || "");
  const text = (tag + " " + name + " " + String(point.pointID || "")).toLowerCase();
  let isBoss = false;
  if (matchers.keywords.some((word: string) => text.indexOf(word.toLowerCase()) >= 0)) isBoss = true;
  if (!isBoss && matchers.ids.some((id: string) => String(template) === String(id) || text.indexOf(String(id).toLowerCase()) >= 0)) isBoss = true;
  if (!isBoss) {
    try {
      const hpMethod = rn(ctx.map, "NXDX");
      const hp = typeof unit[hpMethod] === "function" ? Number(unit[hpMethod]()) : NaN;
      if (Number.isFinite(hp) && hp >= matchers.minHp) isBoss = true;
    } catch (_) {
      /* ignore */
    }
  }
  const entity = unit[u.entity] !== undefined && unit[u.entity] !== null ? unit[u.entity] : unit[u.id];
  if (entity === undefined || entity === null) return null;
  let dead = false;
  try {
    dead = u.dead && typeof unit[u.dead] === "function" ? Boolean(unit[u.dead]()) : false;
  } catch (_) {
    dead = false;
  }
  return { kind: isBoss ? "boss" : "mob", entity, name: name || tag, dead, unit };
}

async function mapEnter() {
  const ctx = mapRuntime();
  const mcfg = ctx.mcfg;
  const normal = mcfg.state ? ctx.holder[mcfg.state] : null;
  const mapId = normal && mcfg.mapId ? normal[mcfg.mapId] : null;
  if (mapId === undefined || mapId === null) throw new Error("拿不到当前地图编号");
  mapState.entering = true;
  mapState.lastEnterAt = now();
  const kind = mapState.pendingKind;
  const label = kind === "boss" ? "BOSS" : "小怪";
  try {
    const ok = await fastEnterMap(ctx.holder, mcfg, mapId);
    if (ok !== true) {
      mapState.entering = false;
      mapState.pendingKind = "";
      mapState.reloadFails += 1;
      const waitMs = Math.min(30000, 10000 * mapState.reloadFails);
      mapState.bossAt = now() + waitMs;
      mapState.mobAt = now() + waitMs;
      const msg = "重进地图没生效，" + Math.round(waitMs / 1000) + " 秒后重试";
      mapState.mob.reason = msg;
      mapState.boss.reason = msg;
      return;
    }
    mapState.reloadFails = 0;
    mapState.deathSince = Object.create(null);
    mapState.enterBlocked = false;
    mapState.mob.reason = label + "死亡后已重新进入地图 " + mapId;
    mapState.boss.reason = label + "死亡后已重新进入地图 " + mapId;
  } catch (cause) {
    mapState.entering = false;
    mapState.pendingKind = "";
    const text = "重新进图失败：" + msgOf(cause);
    mapState.mob.reason = text;
    mapState.boss.reason = text;
  } finally {
    mapState.entering = false;
    mapState.pendingKind = "";
  }
}

function tickMap() {
  const mobOn = mapState.mob.enabled;
  const bossOn = mapState.boss.enabled;
  if (!mobOn && !bossOn) return;
  let ctx: any;
  try {
    ctx = mapRuntime();
  } catch (cause) {
    const text = "等待地图：" + msgOf(cause);
    if (mobOn) mapState.mob.reason = text;
    if (bossOn) mapState.boss.reason = text;
    return;
  }
  if (!mapIsNormal(ctx)) {
    mapState.deathSince = Object.create(null);
    mapState.mobAt = 0;
    mapState.bossAt = 0;
    return;
  }
  const matchers = bossMatchers(ctx.mcfg);
  const nowMs = now();
  const seen: Record<string, any> = Object.create(null);
  ctx.units[ctx.mcfg.each]((_index: number, unit: any) => {
    let info: any = null;
    try {
      info = unitInfo(unit, ctx, matchers);
    } catch (_) {
      info = null;
    }
    if (info) seen[info.entity] = info;
    return false;
  });
  let bossAt = 0;
  let mobAt = 0;
  let bossName = "";
  for (const entity of Object.keys(seen)) {
    const info = seen[entity];
    if (!info.dead) {
      delete mapState.deathSince[entity];
      delete mapState.deadCounted[entity];
      delete mapState.handled[entity];
      continue;
    }
    if (mapState.handled[entity]) continue;
    if (!mapState.deadCounted[entity]) {
      mapState.deadCounted[entity] = true;
      if (info.kind === "boss") {
        mapState.kills.boss += 1;
        bossName = info.name;
      } else {
        mapState.kills.mob += 1;
      }
    }
    if (mapState.deathSince[entity] === undefined) mapState.deathSince[entity] = nowMs;
    const seconds = Math.max(1, info.kind === "boss" ? mapState.boss.seconds : mapState.mob.seconds);
    const due = mapState.deathSince[entity] + seconds * 1000;
    if (info.kind === "boss") {
      if (!bossAt || due < bossAt) bossAt = due;
      if (!bossName) bossName = info.name;
    } else if (!mobAt || due < mobAt) mobAt = due;
  }
  for (const entity of Object.keys(mapState.deathSince)) if (!seen[entity]) delete mapState.deathSince[entity];
  for (const entity of Object.keys(mapState.deadCounted)) if (!seen[entity]) delete mapState.deadCounted[entity];
  mapState.lastBossName = bossName;
  mapState.bossAt = bossAt;
  mapState.mobAt = mobAt;
  if (bossAt && bossOn) {
    mapState.pendingKind = "boss";
    mapState.boss.reason = `BOSS「${bossName || "未知"}」已死亡，${Math.max(0, Math.ceil((bossAt - nowMs) / 1000))} 秒后重进地图`;
  }
  if (mobAt && mobOn && !bossAt) {
    mapState.pendingKind = mapState.pendingKind || "mob";
    mapState.mob.reason = `小怪已死亡，${Math.max(0, Math.ceil((mobAt - nowMs) / 1000))} 秒后重进地图`;
  }
  if (mapState.entering && now() - mapState.lastEnterAt > 20000) {
    mapState.entering = false;
    mapState.pendingKind = "";
    mapState.bossAt = 0;
    mapState.mobAt = 0;
  }
  if (!mapState.entering) {
    const bossDue = bossOn && mapState.bossAt && now() >= mapState.bossAt;
    const mobDue = mobOn && mapState.mobAt && now() >= mapState.mobAt;
    if (bossDue || mobDue) {
      mapState.mobAt = 0;
      mapState.bossAt = 0;
      if (!mapState.enterBlocked) {
        if (!mapState.pendingKind) mapState.pendingKind = bossDue ? "boss" : "mob";
        const pendingKind = mapState.pendingKind;
        for (const entity of Object.keys(mapState.deadCounted)) {
          if (seen[entity] && seen[entity].dead) mapState.handled[entity] = true;
        }
        void mapEnter().then(() => {
          if (pendingKind) {
            const kills = `（今日小怪 ${mapState.kills.mob} / BOSS ${mapState.kills.boss}）`;
            if (mobOn && mapState.mob.reason.indexOf("失败") < 0) mapState.mob.reason = `监控中：小怪死亡后 ${mapState.mob.seconds} 秒重进地图${kills}`;
            if (bossOn && mapState.boss.reason.indexOf("失败") < 0) mapState.boss.reason = `监控中：BOSS 死亡后 ${mapState.boss.seconds} 秒重进地图${kills}`;
          }
        });
      }
    }
  }
  if (!mapState.entering) {
    const kills = `（今日小怪 ${mapState.kills.mob} / BOSS ${mapState.kills.boss}）`;
    if (mobOn && (!mapState.mob.reason || mapState.mob.reason.indexOf("失败") < 0)) {
      mapState.mob.reason = mapState.mobAt
        ? `小怪已死亡，${Math.max(0, Math.ceil((mapState.mobAt - now()) / 1000))} 秒后重进地图`
        : `监控中：小怪死亡后 ${mapState.mob.seconds} 秒重进地图${kills}`;
    }
    if (bossOn && (!mapState.boss.reason || mapState.boss.reason.indexOf("失败") < 0)) {
      mapState.boss.reason = mapState.bossAt
        ? `BOSS 已死亡，${Math.max(0, Math.ceil((mapState.bossAt - now()) / 1000))} 秒后重进地图`
        : `监控中：BOSS 死亡后 ${mapState.boss.seconds} 秒重进地图${kills}`;
    }
  }
}

function resetMapTimer() {
  if (mapState.timer) {
    clearInterval(mapState.timer);
    mapState.timer = 0;
  }
  if (!mapState.mob.enabled && !mapState.boss.enabled) return;
  mapState.timer = window.setInterval(() => {
    if (!mapState.mob.enabled && !mapState.boss.enabled) return;
    try {
      tickMap();
      pushState();
    } catch (_) {
      /* ignore */
    }
  }, 500);
}

function stopMap() {
  mapState.mob.enabled = false;
  mapState.boss.enabled = false;
  mapState.mobAt = 0;
  mapState.bossAt = 0;
  mapState.deathSince = Object.create(null);
  mapState.pendingKind = "";
  mapState.mob.reason = "已关闭";
  mapState.boss.reason = "已关闭";
  resetMapTimer();
}

/* ============================== 自动开宝箱 ============================== */

const chest = {
  enabled: false,
  count: 0,
  busy: false,
  nextAt: 0,
  reason: "已关闭",
  timer: 0,
  service: null as any,
  scope: "",
  done: Object.create(null) as Record<string, any>,
  retry: Object.create(null) as Record<string, number>,
  fails: Object.create(null) as Record<string, number>,
  funcScanAt: 0,
  funcBusy: false,
  funcUntil: 0,
  closeUntil: 0,
  rewardBase: null as any[] | null,
  rewardQuietAt: 0,
  rewardArmedUntil: 0,
  move: null as any,
};

function chestMapping() {
  const build = detectBuild();
  const m = build ? mappingForBuild(build) : null;
  if (!m || !m.chest) throw new Error("当前版本还没有自动宝箱映射");
  return m.chest;
}

function chestService() {
  const info = chestMapping();
  const openName = info.open || "OUSX";
  if (chest.service && typeof chest.service[openName] === "function") return chest.service;
  const moduleName = info.registryModule || "chunks:///_virtual/LTID.ts";
  const registryName = info.registry || "LTID";
  const module = w.System && typeof w.System.get === "function" ? w.System.get(moduleName) : null;
  const registry = module && typeof module[registryName] === "function" ? module[registryName]() : null;
  const serviceName = info.service || "AUYX";
  const service = registry && typeof registry.get === "function" ? registry.get(serviceName) : null;
  if (!service || typeof service[openName] !== "function") throw new Error("当前版本没有找到自动宝箱服务（" + serviceName + "）");
  chest.service = service;
  return service;
}

function chestContext() {
  const mcfg = mapConfig();
  const info = chestMapping();
  const holder = w[mcfg.holder];
  const view = holder && holder[mcfg.scene];
  if (!view) throw new Error("还没进入地图");
  const mapId = Number(view[mcfg.mapId]);
  const locHolder = info.locHolder || "LXVH";
  const locKey = info.locId || "VGHO";
  const loc = view[locHolder];
  const locId = Number(loc && loc[locKey]);
  if (!mapId || !locId) throw new Error("当前地图位置还没就绪");
  return { mapId, locId, view };
}

function ensureChestScope(ctx: any) {
  const key = ctx.mapId + ":" + ctx.locId;
  if (key === chest.scope) return;
  chest.scope = key;
  chest.closeUntil = 0;
  chest.rewardBase = null;
  chest.rewardQuietAt = 0;
  chest.rewardArmedUntil = 0;
  chest.done = Object.create(null);
  chest.retry = Object.create(null);
  chest.fails = Object.create(null);
}

function chestPlayerPos(view: any) {
  try {
    const mcfg = mapConfig();
    const ctrl = view && view[mcfg.playerCtrl || rn(currentMap(), "ZSQK")];
    const posFn = ctrl && ctrl[mcfg.playerPos || rn(currentMap(), "QFJJ")];
    if (typeof posFn === "function") {
      const p = posFn.call(ctrl);
      if (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) return { x: Number(p.x), y: Number(p.y) };
    }
  } catch (_) {
    /* fallback */
  }
  try {
    const ctx = mapRuntime();
    let found: any = null;
    ctx.units[ctx.mcfg.each]((_i: number, unit: any) => {
      if (unit && Number(unit[ctx.mcfg.unit.template]) === 1) {
        found = {
          x: Number(unit[ctx.mcfg.unit.x]),
          y: Number(unit[ctx.mcfg.unit.y]),
        };
        return true;
      }
      return false;
    });
    return found;
  } catch (_) {
    return null;
  }
}

function chestWorldPos(point: any, tiled: any) {
  if (!point) return null;
  const x = Number(point.x);
  const y = Number(point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (point.initPos) return { x, y };
  let info: any = {};
  try {
    info = chestMapping();
  } catch (_) {
    info = {};
  }
  const scaleKey = info.tileScale || "STOR";
  const zeroKey = info.tileZero || "ZHCQ";
  const scale = Number(tiled && tiled[scaleKey]) || 0.8333333333333334;
  const zero = Number(tiled && tiled[zeroKey]) || 0;
  return { x: (x - y) * scale, y: zero - (x + y) / 2 };
}

function chestServerPoints(ctx: any, service: any, info: any, prefix: string) {
  const store = service[info.store || "CCXU"];
  const points = store && store[info.storeName || "SSUP"];
  const mapName = info.pointsMap || "MVLO";
  const map = points && points[mapName];
  if (!map || typeof map.get !== "function") return [];
  const byLoc = map.get(ctx.mapId);
  if (!byLoc || typeof byLoc.get !== "function") return [];
  const list = byLoc.get(ctx.locId) || [];
  const tiled = ctx.view[info.tiled || "JRQV"] && ctx.view[info.tiled || "JRQV"][info.tiledMap || "BIAY"];
  const player = chestPlayerPos(ctx.view);
  const pointKey = info.pointId || "PRQZ";
  const out: any[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!entry) continue;
    const pid = String(entry.pointID || entry[pointKey] || "");
    if (!prefix || pid.indexOf(prefix) !== 0) continue;
    const wp = chestWorldPos(entry, tiled);
    const dist = wp && player ? Math.hypot(wp.x - player.x, wp.y - player.y) : null;
    out.push({ pid, entry, wp, dist });
  }
  return out;
}

function chestResultCode(res: any): number | null {
  if (!res || typeof res !== "object") return null;
  let wrapKey = "HONC";
  let codeKey = "YEFP";
  try {
    const m = currentMap();
    const resp = m && m.redPacket && m.redPacket.response;
    if (resp) {
      wrapKey = resp.wrapper || wrapKey;
      codeKey = resp.code || codeKey;
    }
  } catch (_) {
    /* defaults */
  }
  const honc = res[wrapKey];
  if (!honc || typeof honc !== "object") return null;
  const code = Number(honc[codeKey]);
  return Number.isFinite(code) ? code : null;
}

function chestStopMove() {
  // 只有确实发过自动寻路才需要停止；之前每 500ms 无条件调用移动接口(0)，
  // 会把玩家手动摇杆移动反复打断，表现为开启自动宝箱后走路一卡一卡。
  if (!chest.move) return;
  chest.move = null;
  try {
    const info = chestMapping();
    const mcfg = mapConfig();
    const holder = w[mcfg.holder];
    const name = info.move || "UUPR";
    if (holder && typeof holder[name] === "function") holder[name](0);
  } catch (_) {
    /* ignore */
  }
}

// 场景树很大，不能每次轮询都整棵树 DFS 查找，否则会周期性卡顿。
// 节点/UI 管理器都是常驻对象，缓存引用并用 isValid 判断是否被销毁。
const chestNodeCache = Object.create(null) as Record<string, any>;
// 场景中暂时找不到某节点时的扫描冷却，避免每帧整树 DFS 造成卡顿。
const chestNodeMissAt = Object.create(null) as Record<string, number>;
const CHEST_NODE_MISS_COOLDOWN = 120;

function chestFindNode(name: string, activeOnly: boolean): any {
  try {
    const cached = chestNodeCache[name];
    if (cached) {
      // 游戏对象池会复用节点并改名（例如旧的 Modal_RewardDisplayView 被复用成 TasksBoardView），
      // 所以缓存必须同时校验 isValid 和当前 name；只判断 isValid 会拿到早已改名的旧节点。
      if (cached.isValid === false || cached.name !== name) {
        delete chestNodeCache[name];
      } else if (!activeOnly || cached.activeInHierarchy) {
        return cached;
      } else {
        // 缓存节点还在但已隐藏：同名的新弹窗可能已经重新创建，必须重新扫描场景，
        // 不能因为旧缓存 inactive 就永久返回 null。
        delete chestNodeCache[name];
      }
    }
    const cc = w.cc;
    const scene = cc && cc.director && cc.director.getScene();
    if (!scene) return null;
    const missKey = name + (activeOnly ? "|1" : "|0");
    const ts = now();
    if (chestNodeMissAt[missKey] && ts - chestNodeMissAt[missKey] < CHEST_NODE_MISS_COOLDOWN) {
      return null;
    }
    const stack: any[] = [scene];
    while (stack.length) {
      const n = stack.pop();
      if (!n) continue;
      if (n.name === name && (!activeOnly || n.activeInHierarchy)) {
        chestNodeCache[name] = n;
        chestNodeMissAt[missKey] = 0;
        return n;
      }
      const kids = n.children || [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    chestNodeMissAt[missKey] = ts;
  } catch (_) {
    /* ignore */
  }
  return null;
}

let chestUiManager: any = null;
let chestUiManagerNextAt = 0;

function chestGetUiManager(): any {
  if (chestUiManager && chestUiManager.isValid !== false && chestUiManager.KLML instanceof Map) {
    return chestUiManager;
  }
  const ts = now();
  if (ts < chestUiManagerNextAt) return null;
  chestUiManagerNextAt = ts + 1500;
  chestUiManager = null;
  try {
    const cc = w.cc;
    const scene = cc && cc.director && cc.director.getScene && cc.director.getScene();
    if (!scene) return null;
    const stack: any[] = [scene];
    let guard = 0;
    while (stack.length && guard < 8000) {
      guard += 1;
      const n = stack.pop();
      if (!n || n.activeInHierarchy === false) continue;
      const comps = n._components || [];
      for (let i = 0; i < comps.length; i += 1) {
        const c = comps[i];
        if (c && c.KLML instanceof Map && typeof c.KTGX === "function") {
          chestUiManager = c;
          return c;
        }
      }
      const kids = n.children || [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
  } catch (_) {
    /* ignore */
  }
  return null;
}

function chestBlockedViewName(name: string): boolean {
  if (!name) return false;
  if (
    name === "BagMainView" ||
    name === "BagOneKeyDismentView" ||
    name === "BagOneKeyEquipDismentView" ||
    name === "BagElementalAutoDecomposeView" ||
    name === "CommonDiaglogView" ||
    name === "CommonDialogView" ||
    name === "ConfirmPopupView" ||
    name === "PubNewHeroView"
  ) {
    return true;
  }
  return /^(Bag|Equip|Disment|Decompose|Dismantle)/i.test(name) && /(View|Popup)$/i.test(name);
}

/** 只检查背包/分解/确认框等真正会阻挡自动宝箱的界面（不含奖励弹窗）。 */
function chestBlockedUiOpen(): boolean {
  try {
    const uiManager = chestGetUiManager();
    if (uiManager && uiManager.KLML instanceof Map) {
      let hit = false;
      uiManager.KLML.forEach((info: any) => {
        if (hit || !info) return;
        if (chestBlockedViewName(String(info.name || ""))) hit = true;
      });
      return hit;
    }
    const cc = w.cc;
    const scene = cc && cc.director && typeof cc.director.getScene === "function" ? cc.director.getScene() : null;
    if (!scene) return false;
    const stack: any[] = [scene];
    let guard = 0;
    while (stack.length && guard < 8000) {
      guard += 1;
      const n = stack.pop();
      if (!n || n.activeInHierarchy === false) continue;
      if (chestBlockedViewName(String(n.name || ""))) return true;
      const kids = n.children || [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
  } catch (_) {
    /* ignore */
  }
  return false;
}

/** 检测背包/装备分解/确认弹窗等其它界面是否打开；打开时自动宝箱必须暂停，避免误点其它按钮。 */
function chestOtherUiOpen(allowReward: boolean): boolean {
  try {
    // 优先按 UI 管理器当前真正打开的视图列表判断：O(打开界面数)，不用扫整棵场景树
    const uiManager = chestGetUiManager();
    if (uiManager && uiManager.KLML instanceof Map) {
      let hit = false;
      uiManager.KLML.forEach((info: any) => {
        if (hit || !info) return;
        const name = String(info.name || "");
        if (chestBlockedViewName(name)) hit = true;
        else if (!allowReward && (name === "RewardDisplayView" || name === "Modal_RewardDisplayView")) hit = true;
      });
      return hit;
    }
    // 兜底：管理器还没拿到时只扫一遍，同时检查阻挡界面和奖励弹窗
    const cc = w.cc;
    const scene = cc && cc.director && cc.director.getScene && cc.director.getScene();
    if (!scene) return false;
    const stack: any[] = [scene];
    let guard = 0;
    while (stack.length && guard < 8000) {
      guard += 1;
      const n = stack.pop();
      if (!n || n.activeInHierarchy === false) continue;
      const name = String(n.name || "");
      if (chestBlockedViewName(name)) return true;
      if (!allowReward && (name === "RewardDisplayView" || name === "Modal_RewardDisplayView")) return true;
      const kids = n.children || [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
  } catch (_) {
    /* ignore */
  }
  return false;
}

function chestFindPreview(fc: any): any {
  const node = chestFindNode(fc.preview || "FunctionChestPreviewView", true);
  if (!node) return null;
  const method = fc.claimMethod || "KLJN";
  const comps = node._components || [];
  for (let i = 0; i < comps.length; i += 1) {
    if (comps[i] && typeof comps[i][method] === "function") return comps[i];
  }
  return null;
}

function chestFindButton(fc: any, info: any): any {
  const view = chestFindNode(fc.buttonView || "MapButtonView", true);
  if (!view) return null;
  const mcfg = mapConfig();
  const unitKey = info.buttonUnit || "HJZR";
  const attrKey = (mcfg.unit && mcfg.unit.attribute) || "EJOX";
  const funcKey = info.unitFunctionId || "TEQN";
  const prefix = fc.buttonPrefix || "BuildingButton";
  const compName = fc.buttonComponent || "WHQK";
  const funcId = Number(fc.functionId) || 0;
  const kids = view.children || [];
  for (let i = 0; i < kids.length; i += 1) {
    const n = kids[i];
    if (!n || String(n.name).indexOf(prefix) !== 0 || !n.activeInHierarchy) continue;
    let comp: any = null;
    const comps = n._components || [];
    for (let j = 0; j < comps.length; j += 1) {
      try {
        if (w.cc.js.getClassName(comps[j]) === compName) {
          comp = comps[j];
          break;
        }
      } catch (_) {
        /* ignore */
      }
    }
    const unit = comp && comp[unitKey];
    if (!comp || !unit) continue;
    let qhuf = 0;
    try {
      qhuf = Number(unit[attrKey] && unit[attrKey][funcKey]) || 0;
    } catch (_) {
      /* ignore */
    }
    if (funcId && qhuf !== funcId) continue;
    const btnNode = (n.children || []).find((k: any) => k && k.name === "Button") || n;
    return { node: btnNode, parent: n, unit };
  }
  return null;
}

/** 奖励界面是否仍在 UI 管理器里处于打开状态；已经移除但节点还在播关闭动画时不能再重复点击。 */
function chestRewardUiManaged(): boolean {
  try {
    const uiManager = chestGetUiManager();
    if (uiManager && uiManager.KLML instanceof Map) {
      let open = false;
      uiManager.KLML.forEach((entry: any) => {
        if (open || !entry) return;
        const name = String(entry.name || "");
        const assetPath = String(entry.assetPath || "");
        if (
          name === "RewardDisplayView"
          || name === "Modal_RewardDisplayView"
          || /(RewardDisplayView|Modal_RewardDisplayView)$/.test(assetPath)
        ) {
          open = true;
        }
      });
      return open;
    }
  } catch (_) {
    /* fall through */
  }
  return true;
}

function chestCloseRewardPopup(info: any): boolean {
  const rewardCls = info.rewardView || "XQYC";
  const closeMethod = info.rewardClose || "QRBE";
  // 游戏收到关闭后先把界面从 UI 管理器移除，再播放关闭动画；动画期间节点仍然 active。
  // 这时绝不能继续点遮罩，否则会反复重置关闭流程，界面永远卡在屏幕上。
  if (!chestRewardUiManaged()) return false;
  const modal = chestFindNode("Modal_RewardDisplayView", true);
  if (modal) {
    const comps = modal._components || [];
    let btn: any = null;
    for (let i = 0; i < comps.length; i += 1) {
      try {
        if (w.cc.js.getClassName(comps[i]) === "cc.Button") {
          btn = comps[i];
          break;
        }
      } catch (_) {
        /* ignore */
      }
    }
    try {
      modal.emit("click", btn || modal);
      return true;
    } catch (_) {
      /* next */
    }
  }
  const reward = chestFindNode("RewardDisplayView", true);
  if (reward) {
    const comps = reward._components || [];
    let comp: any = null;
    for (let i = 0; i < comps.length; i += 1) {
      try {
        if (w.cc.js.getClassName(comps[i]) === rewardCls) {
          comp = comps[i];
          break;
        }
      } catch (_) {
        /* ignore */
      }
    }
    try {
      if (comp && typeof comp[closeMethod] === "function") {
        comp[closeMethod]();
        return true;
      }
      reward.emit("click", comp || reward);
      return true;
    } catch (_) {
      /* next */
    }
  }
  // 只关闭“开箱后新出现”的弹窗：对照开箱前记录的 Popup 子节点，老界面（背包/分解等）一律不碰
  const popup = chestFindNode("Popup", true);
  if (!popup) return false;
  const base = chest.rewardBase || [];
  const skipNames: Record<string, boolean> = {
    TopView: true,
    SaveArea: true,
    FunctionChestPreviewView: true,
    RewardDisplayView: true,
    Modal_RewardDisplayView: true,
  };
  const words = [
    "确定",
    "确认",
    "继续",
    "点击继续",
    "关闭",
    "好的",
    "知道了",
    "点击关闭",
    "点击空白处关闭",
    "点击空白区域关闭界面",
    "点击任意处关闭",
  ];
  const views = popup.children || [];
  for (let v = 0; v < views.length; v += 1) {
    const view = views[v];
    if (!view || !view.activeInHierarchy) continue;
    if (base.indexOf(view) >= 0) continue;
    if (skipNames[String(view.name || "")]) continue;
    let hit: any = null;
    let fallback: any = null;
    const stack: any[] = [view];
    let guard = 0;
    while (stack.length && guard < 800) {
      guard += 1;
      const n = stack.pop();
      if (!n || n.activeInHierarchy === false) continue;
      const comps = n._components || [];
      for (let i = 0; i < comps.length; i += 1) {
        let cls = "";
        try {
          cls = w.cc.js.getClassName(comps[i]);
        } catch (_) {
          cls = "";
        }
        if (cls === "cc.Button" && !fallback) fallback = { node: n, comp: comps[i] };
        if (cls === "cc.Label") {
          const text = String(comps[i].string || "").trim();
          if (text && words.indexOf(text) >= 0) {
            hit = n;
            break;
          }
        }
      }
      if (hit) break;
      const kids = n.children || [];
      for (let j = 0; j < kids.length; j += 1) stack.push(kids[j]);
    }
    let target: any = null;
    if (hit) {
      let p = hit;
      let btn: any = null;
      while (p && p !== popup) {
        const cs = p._components || [];
        for (let i = 0; i < cs.length; i += 1) {
          try {
            if (w.cc.js.getClassName(cs[i]) === "cc.Button") {
              btn = cs[i];
              break;
            }
          } catch (_) {
            /* ignore */
          }
        }
        if (btn) break;
        p = p.parent;
      }
      target = { node: (btn && btn.node) || hit, comp: btn || null };
    } else if (fallback && /Reward|Result|Award|Obtain|Chest|Tips/i.test(String(view.name))) {
      target = fallback;
    }
    if (target) {
      try {
        target.node.emit("click", target.comp || target.node);
        return true;
      } catch (_) {
        /* next */
      }
    }
  }
  return false;
}

/** 记录开箱前的 Popup 弹窗列表，之后只清理开箱新出现的奖励弹窗。 */
function chestPopupBaseNodes(): any[] {
  try {
    const popup = chestFindNode("Popup", true);
    if (!popup) return [];
    const views = popup.children || [];
    const out: any[] = [];
    for (let i = 0; i < views.length; i += 1) {
      const v = views[i];
      if (v && v.activeInHierarchy) out.push(v);
    }
    return out;
  } catch (_) {
    return [];
  }
}

/** 开箱成功后登记一段奖励弹窗清理窗口，双倍领取可能连续弹出两次奖励界面。 */
function armChestReward(rewardBase: any[]): void {
  chest.rewardBase = rewardBase;
  chest.closeUntil = now() + 9000;
  // 回包和首个弹窗之间可能有网络/展示延迟，先等待一段时间再判定“没有弹窗”。
  chest.rewardQuietAt = now() + 2500;
  // 双倍领取的第二次奖励界面可能在第一次关闭后延迟出现，保留一段尾部观察时间。
  chest.rewardArmedUntil = now() + 30000;
}

/** 是否仍有开箱后新出现、尚未关闭的奖励/提示弹窗。 */
function chestHasNewPopup(): boolean {
  if (chestFindNode("Modal_RewardDisplayView", true) || chestFindNode("RewardDisplayView", true)) return true;
  const popup = chestFindNode("Popup", true);
  if (!popup) return false;
  const base = chest.rewardBase || [];
  const skip: Record<string, boolean> = {
    TopView: true,
    SaveArea: true,
    FunctionChestPreviewView: true,
    RewardDisplayView: true,
    Modal_RewardDisplayView: true,
  };
  const views = popup.children || [];
  for (let i = 0; i < views.length; i += 1) {
    const view = views[i];
    if (!view || !view.activeInHierarchy) continue;
    if (base.indexOf(view) >= 0) continue;
    if (skip[String(view.name || "")]) continue;
    return true;
  }
  return false;
}

/** 开箱后给奖励弹窗留出关闭窗口；连续弹窗（双倍领取）逐个关闭，确认清空后再继续开下一个箱子。 */
function tickChestReward(info: any): boolean {
  const ts = now();
  if (ts >= chest.closeUntil) {
    if (chest.closeUntil) {
      chest.closeUntil = 0;
      chest.rewardQuietAt = 0;
    }
    return false;
  }
  // 背包/分解/确认框打开时绝不点任何弹窗按钮
  if (chestOtherUiOpen(true)) {
    chest.closeUntil = 0;
    chest.rewardQuietAt = 0;
    return false;
  }
  if (!chest.funcBusy) {
    if (chestCloseRewardPopup(info)) {
      // 第一次关闭后继续保持观察，双倍领取的第二次界面可能在关闭后立刻出现。
      chest.rewardQuietAt = now() + 1500;
      return true;
    }
    if (chest.rewardQuietAt && ts >= chest.rewardQuietAt) {
      if (!chestHasNewPopup()) {
        // 结束连续关闭等待，但保留尾部的延迟双倍弹窗兜底观察。
        chest.closeUntil = 0;
        chest.rewardQuietAt = 0;
        return false;
      }
      // 还有新弹窗但当前帧没点到（动画/按钮尚未就绪），稍后继续尝试。
      chest.rewardQuietAt = ts + 400;
    }
  }
  return now() < chest.closeUntil;
}

function tickFunctionChest(service: any, info: any): boolean {
  const fc = info.functionChest;
  if (!fc) return false;
  const ts = now();
  if (chest.funcBusy && ts > chest.funcUntil) chest.funcBusy = false;
  if (chestOtherUiOpen(false)) {
    chest.reason = "检测到背包/分解等界面，已暂停自动宝箱";
    return true;
  }
  if (ts < chest.funcScanAt) return chest.funcBusy;
  chest.funcScanAt = ts + 350;
  if (chest.funcBusy) return true;
  const exhaustedName = info.exhausted || "CQNO";
  const preview = chestFindPreview(fc);
  if (preview) {
    if (typeof service[exhaustedName] === "function") {
      try {
        if (service[exhaustedName]()) {
          chest.reason = "宝箱次数已用完";
          return true;
        }
      } catch (_) {
        /* ignore */
      }
    }
    let method = fc.claimMethod || "KLJN";
    let doubled = false;
    try {
      const dbl = preview[fc.doubleButton || "QXRJ"];
      if (dbl && dbl.node && dbl.node.activeInHierarchy) {
        method = fc.doubleMethod || "ODGK";
        doubled = true;
      }
    } catch (_) {
      doubled = false;
    }
    chest.funcBusy = true;
    chest.funcUntil = ts + Math.max(5000, Number(fc.claimTimeoutMs) || 20000);
    chest.reason = doubled ? "正在双倍领取宝箱…" : "正在领取宝箱…";
    const rewardBase = chestPopupBaseNodes();
    Promise.resolve(preview[method]())
      .then(() => {
        chest.count += 1;
        chest.reason = (doubled ? "已双倍领取宝箱（" : "已领取宝箱（") + chest.count + " 次）";
        chest.funcBusy = false;
        armChestReward(rewardBase);
        pushState();
      })
      .catch((cause) => {
        chest.funcBusy = false;
        chest.rewardBase = null;
        chest.closeUntil = 0;
        chest.reason = "领取宝箱失败：" + msgOf(cause);
        pushState();
      });
    return true;
  }
  if (typeof service[exhaustedName] === "function") {
    try {
      if (service[exhaustedName]()) {
        chest.reason = "宝箱次数已用完";
        return true;
      }
    } catch (_) {
      /* ignore */
    }
  }
  const btn = chestFindButton(fc, info);
  if (btn) {
    if (ts < chest.nextAt) return true;
    chest.nextAt = ts + Math.max(600, Number(fc.intervalMs) || 1200);
    try {
      const comps = btn.node._components || [];
      let btnComp: any = null;
      for (let i = 0; i < comps.length; i += 1) {
        try {
          if (w.cc.js.getClassName(comps[i]) === "cc.Button") {
            btnComp = comps[i];
            break;
          }
        } catch (_) {
          /* ignore */
        }
      }
      btn.node.emit("click", btnComp || btn.node);
      chest.reason = "发现宝箱按钮，已点击";
    } catch (cause) {
      chest.reason = "点宝箱按钮失败：" + msgOf(cause);
    }
    return true;
  }
  return false;
}

function tickChest() {
  if (!chest.enabled) return;
  let service: any;
  let ctx: any;
  let info: any;
  try {
    info = chestMapping();
    service = chestService();
    ctx = chestContext();
  } catch (cause) {
    chestStopMove();
    chest.reason = "等待地图：" + msgOf(cause);
    return;
  }
  ensureChestScope(ctx);
  if (tickChestReward(info)) {
    chestStopMove();
    return;
  }
  // 双倍领取的第二个奖励页可能比第一页晚很多才弹出；尾部观察期内出现就继续关闭。
  const rewardTs = now();
  if (chest.rewardArmedUntil && rewardTs >= chest.rewardArmedUntil) {
    chest.rewardArmedUntil = 0;
    chest.rewardBase = null;
  }
  if (chest.rewardArmedUntil && !chest.funcBusy && !chestOtherUiOpen(true)) {
    if (chestCloseRewardPopup(info)) {
      chest.closeUntil = rewardTs + 1500;
      chest.rewardQuietAt = rewardTs + 1500;
      chestStopMove();
      return;
    }
  }
  if (chestOtherUiOpen(false)) {
    // 如果只是奖励界面还留在屏幕上（包括双倍领取延迟弹窗），继续关闭它，不能永久暂停。
    if (!chestBlockedUiOpen() && !chest.funcBusy) {
      if (chestCloseRewardPopup(info)) {
        chest.closeUntil = rewardTs + 1500;
        chest.rewardQuietAt = rewardTs + 1500;
        chest.rewardArmedUntil = Math.max(chest.rewardArmedUntil, rewardTs + 15000);
        chest.reason = "正在关闭奖励弹窗，继续自动开宝箱…";
        chestStopMove();
        pushState();
        return;
      }
    }
    chestStopMove();
    chest.reason = "检测到背包/分解等界面，已暂停自动宝箱";
    return;
  }
  try {
    if (tickFunctionChest(service, info)) {
      chestStopMove();
      return;
    }
  } catch (_) {
    /* ignore */
  }
  const surpriseRadius = Math.max(1, Number(info.surpriseRadius) || 320);
  // 惊喜宝箱：同一地图位置内（服务端开箱接口只校验地图+位置），按监控半径直接开。
  // 注意不要用映射里的 openRadius(20)，否则屏幕里看着就在旁边的箱子也会被判定太远。
  const openRadius = Math.max(10, surpriseRadius);
  try {
    const prefix = info.surprisePrefix || "SurpriseChest";
    const list = chestServerPoints(ctx, service, info, prefix);
    const radius = surpriseRadius;
    let best: any = null;
    const ts = now();
    for (const item of list) {
      if (chest.done[item.pid]) continue;
      if (chest.retry[item.pid] && chest.retry[item.pid] > ts) continue;
      // 坐标算不出来时也按“就在当前地图位置”处理，直接尝试开，不再因为拿不到距离而跳过
      const dist = item.dist === null ? 0 : item.dist;
      if (!best || dist < best.dist) best = { pklj: item.pid, dist, within: dist <= radius };
    }
    if (best) {
      if (best.dist <= openRadius) {
        chestStopMove();
        if (chest.busy || now() < chest.nextAt) return;
        chest.nextAt = now() + Math.max(2000, Number(info.intervalMs) || 8000);
        chest.busy = true;
        chest.reason = "正在开宝箱（惊喜宝箱）…";
        const rewardBase = chestPopupBaseNodes();
        try {
          const pending = service[info.open || "PHMN"](ctx.mapId, ctx.locId);
          chest.count += 1;
          chest.busy = false;
          chest.retry[best.pklj] = now() + 15000;
          chest.reason = "已发送开宝箱请求（" + chest.count + " 次）";
          if (pending && typeof pending.then === "function") {
            pending.then((res: any) => {
              const code = chestResultCode(res);
              if (code === null) chest.reason = "已尝试开启宝箱（" + chest.count + " 次）";
              else if (code === 0) chest.reason = "已开启宝箱（" + chest.count + " 次）";
              else chest.reason = "开宝箱失败：错误码 " + code;
              if (code === null || code === 0) armChestReward(rewardBase);
              pushState();
            }, (cause: unknown) => {
              chest.reason = "开宝箱失败：" + msgOf(cause);
              pushState();
            });
          }
        } catch (cause) {
          chest.busy = false;
          chest.reason = "开宝箱失败：" + msgOf(cause);
        }
        return;
      }
      chestStopMove();
      chest.reason = "惊喜宝箱距离 " + Math.round(best.dist) + "（不会移动人物）";
      return;
    }
  } catch (_) {
    /* ignore */
  }
  chestStopMove();
  // 服务端普通宝箱
  let target: any = null;
  try {
    const store = service[info.store || "DKFM"];
    const points = store && store[info.storeName || "PWZB"];
    const prefix = info.pointPrefix || "chest";
    const pointKey = info.pointId || "PRQZ";
    const ts = now();
    const pick = (list: any) => {
      if (!list || !list.length) return null;
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i];
        if (!entry || entry.visible === false) continue;
        const pid = String(entry.pointID || entry[pointKey] || "");
        if (!pid || pid.indexOf(prefix) !== 0) continue;
        if (chest.done[pid]) continue;
        if (chest.retry[pid] && chest.retry[pid] > ts) continue;
        const openedName = info.opened || "GPWQ";
        if (typeof service[openedName] === "function" && service[openedName](ctx.mapId, pid)) continue;
        const id = Number(pid.slice(prefix.length));
        if (!Number.isFinite(id) || id <= 0) continue;
        return { pklj: pid, zskd: id, source: "server" };
      }
      return null;
    };
    const mapName = info.pointsMap || "BOHO";
    const map = points && points[mapName];
    if (map && typeof map.get === "function") {
      const byLoc = map.get(ctx.mapId);
      if (byLoc && typeof byLoc.get === "function") target = pick(byLoc.get(ctx.locId));
    }
    if (!target) {
      const atName = info.pointsAt || "JHDK";
      if (points && typeof points[atName] === "function") {
        let list: any = null;
        try {
          list = points[atName](ctx.mapId, ctx.locId);
        } catch (_) {
          list = null;
        }
        target = pick(list);
      }
    }
  } catch (_) {
    target = null;
  }
  // 地图本地宝箱点
  if (!target) {
    try {
      const guide = ctx.view[info.guide || "BPKM"];
      const points = guide && guide[info.points || "RTHG"];
      const list = points && typeof points.get === "function" ? points.get(ctx.locId) || [] : [];
      const tiled = ctx.view[info.tiled || "JRQV"] && ctx.view[info.tiled || "JRQV"][info.tiledMap || "JALV"];
      const player = chestPlayerPos(ctx.view);
      const openedName = info.opened || "GPWQ";
      const pointKey = info.pointId || "PRQZ";
      const posKey = info.worldPos || "PJPC";
      const idKey = info.interactId || "RDVO";
      const radius = Math.max(1, Number(info.radius) || 320);
      const ts = now();
      let best: any = null;
      for (const entry of list) {
        const pklj = entry[pointKey];
        if (!pklj || chest.done[pklj]) continue;
        if (chest.retry[pklj] && chest.retry[pklj] > ts) continue;
        if (typeof service[openedName] === "function" && service[openedName](ctx.mapId, pklj)) continue;
        const wp = chestWorldPos(entry[posKey], tiled);
        if (!wp || !player) continue;
        const dist = Math.hypot(wp.x - player.x, wp.y - player.y);
        if (dist <= radius && (!best || dist < best.dist)) best = { pklj, zskd: entry[idKey], dist, source: "local" };
      }
      if (best) target = best;
    } catch (_) {
      /* ignore */
    }
  }
  if (!target) {
    chest.reason = "监控中：当前地图暂时没有宝箱";
    return;
  }
  if (chest.busy || now() < chest.nextAt) return;
  chest.nextAt = now() + Math.max(2000, Number(info.intervalMs) || 8000);
  chest.busy = true;
  chest.reason = "正在开宝箱（" + target.pklj + "）…";
  const normalRewardBase = chestPopupBaseNodes();
  try {
    const pending = service[info.interact || "AIYE"](target.zskd, ctx.mapId, ctx.locId);
    chest.count += 1;
    chest.busy = false;
    if (target.source === "server") chest.retry[target.pklj] = now() + 15000;
    else chest.done[target.pklj] = 1;
    chest.reason = "已发送开宝箱请求（" + target.pklj + "）";
    if (pending && typeof pending.then === "function") {
      pending.then((res: any) => {
        const code = chestResultCode(res);
        if (code === null) chest.reason = "已尝试开启宝箱（" + chest.count + " 次）";
        else if (code === 0) chest.reason = "已开启宝箱（" + chest.count + " 次）";
        else {
          delete chest.done[target.pklj];
          chest.fails[target.pklj] = (chest.fails[target.pklj] || 0) + 1;
          if (chest.fails[target.pklj] >= 3) chest.done[target.pklj] = 1;
          chest.retry[target.pklj] = now() + 60000;
          chest.reason = "开宝箱失败：错误码 " + code;
        }
        if (code === null || code === 0) armChestReward(normalRewardBase);
        pushState();
      }, (cause: unknown) => {
        delete chest.done[target.pklj];
        chest.fails[target.pklj] = (chest.fails[target.pklj] || 0) + 1;
        if (chest.fails[target.pklj] >= 3) chest.done[target.pklj] = 1;
        chest.retry[target.pklj] = now() + 60000;
        chest.reason = "开宝箱失败：" + msgOf(cause);
        pushState();
      });
    }
  } catch (cause) {
    chest.busy = false;
    chest.reason = "开宝箱失败：" + msgOf(cause);
  }
}

let chestStateSig = "";

function resetChestTimer() {
  if (chest.timer) {
    clearInterval(chest.timer);
    chest.timer = 0;
  }
  if (!chest.enabled) {
    chestStopMove();
    return;
  }
  chest.nextAt = 0;
  chest.funcScanAt = 0;
  chestStateSig = "";
  chest.timer = window.setInterval(() => {
    if (!chest.enabled) return;
    try {
      tickChest();
      // 空闲时状态没变就不重复上报宿主/改写标题，避免每秒一次无意义的 IPC
      const sig = chest.reason + "|" + chest.count + "|" + (chest.busy ? 1 : 0);
      if (sig !== chestStateSig) {
        chestStateSig = sig;
        pushState();
      }
    } catch (cause) {
      chest.reason = "宝箱异常：" + msgOf(cause);
    }
  }, 500);
}

/* ============================== 自动分解装备 ============================== */

const autoDis = {
  enabled: false,
  maxLevel: 105,
  maxQuality: 5,
  intervalMs: 400,
  positions: [1, 2, 3, 4, 5, 6] as number[],
  busy: false,
  applied: false,
  action: "已关闭",
  error: "",
  count: 0,
  timer: 0,
  token: 0,
  fetchAt: 0,
};

function autoDismantleMapping() {
  const build = detectBuild();
  const m = build ? mappingForBuild(build) : null;
  if (!m || !m.autoDismantle) throw new Error("当前版本还没有自动分解映射");
  return m.autoDismantle;
}

function autoDisHolder(t: any): any {
  const system = w.System;
  const mod = system && typeof system.get === "function" ? system.get(t.holderModule) : null;
  return mod && mod[t.holder];
}

function readEquipField(item: any, key: string): any {
  if (!item) return undefined;
  try {
    const v = item[key];
    return typeof v === "function" ? v.call(item) : v;
  } catch (_) {
    return undefined;
  }
}

function stopAutoDisTimer(): void {
  if (autoDis.timer) {
    clearInterval(autoDis.timer);
    autoDis.timer = 0;
  }
}

async function scanAutoDismantle(): Promise<void> {
  if (!autoDis.enabled || autoDis.busy) return;
  const token = autoDis.token;
  const beforeSig = `${autoDis.action}|${autoDis.error}|${autoDis.applied}|${autoDis.count}`;
  autoDis.busy = true;
  try {
    const t = autoDismantleMapping();
    const H = autoDisHolder(t);
    const svc = H && H[t.service];
    if (!svc || typeof svc[t.dismantle] !== "function") throw new Error("背包服务尚未就绪，请先进入游戏");
    const model = svc[t.model];
    if (!model || typeof model[t.map] !== "function") throw new Error("背包数据尚未加载");
    let map: any = model[t.map]();
    let loaded = true;
    try {
      if (typeof model.JYUK === "function") loaded = Boolean(model.JYUK());
    } catch (_) {
      loaded = true;
    }
    if ((!map || map.size === 0) && !loaded && typeof svc[t.fetch] === "function" && now() >= autoDis.fetchAt) {
      autoDis.fetchAt = now() + 10000;
      try {
        await svc[t.fetch]();
      } catch (_) {
        /* 拉取背包失败时下一轮再试 */
      }
      map = model[t.map]();
      try {
        if (typeof model.JYUK === "function") loaded = Boolean(model.JYUK());
      } catch (_) {
        /* ignore */
      }
    }
    if (token !== autoDis.token || !autoDis.enabled) return;
    if (!map || map.size === 0) {
      autoDis.applied = true;
      autoDis.error = "";
      autoDis.action = loaded
        ? `监控中：背包里暂时没有符合条件（≤${autoDis.maxLevel}级、≤${autoDis.maxQuality}品质）的装备`
        : "等待背包数据加载…";
      return;
    }
    if (!autoDis.positions.length) {
      autoDis.applied = false;
      autoDis.error = "请先勾选要分解的装备部位";
      autoDis.action = "未选择分解部位";
      return;
    }
    const qualities: number[] = [];
    for (let q = 0; q <= 60; q += 1) qualities.push(q);
    let list: any[] = [];
    if (typeof model[t.filterQualities] === "function") {
      list = model[t.filterQualities](qualities) || [];
    }
    const ids: any[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (!item) continue;
      const q = Number(readEquipField(item, t.quality));
      const lv = Number(readEquipField(item, t.level));
      const pos = Number(readEquipField(item, t.position));
      if (!Number.isFinite(q) || !Number.isFinite(lv) || !Number.isFinite(pos)) continue;
      if (autoDis.positions.indexOf(pos) < 0) continue;
      if (q > autoDis.maxQuality || lv > autoDis.maxLevel) continue;
      let id: any = null;
      try {
        id = typeof item.IWUQ === "function" ? item.IWUQ() : null;
      } catch (_) {
        id = null;
      }
      if (id === null || id === undefined) continue;
      if (ids.indexOf(id) < 0) ids.push(id);
    }
    if (!ids.length) {
      autoDis.applied = true;
      autoDis.error = "";
      autoDis.action = `监控中：没有符合条件（≤${autoDis.maxLevel}级、≤${autoDis.maxQuality}品质、选中部位）的装备`;
      return;
    }
    autoDis.action = `发现 ${ids.length} 件低品质装备，正在自动分解…`;
    pushState(true);
    await svc[t.dismantle](ids);
    if (token !== autoDis.token || !autoDis.enabled) return;
    let left = 0;
    try {
      const still = model[t.map]();
      for (let i = 0; i < ids.length; i += 1) {
        try {
          if (still && typeof still.has === "function" && still.has(ids[i])) left += 1;
        } catch (_) {
          /* ignore */
        }
      }
    } catch (_) {
      left = 0;
    }
    const removed = Math.max(0, ids.length - left);
    if (removed > 0) {
      autoDis.count += removed;
      autoDis.applied = true;
      autoDis.error = "";
      autoDis.action = `已自动分解 ${removed} 件（累计 ${autoDis.count} 件）`;
      // 连续掉落时立刻再扫一轮，避免一批没清完又进新装备
      window.setTimeout(() => {
        if (autoDis.enabled) void scanAutoDismantle();
      }, 200);
    } else {
      autoDis.applied = false;
      autoDis.error = "游戏没有分解这些装备（可能已锁定或正在穿戴）";
      autoDis.action = "自动分解未生效：" + autoDis.error;
    }
  } catch (cause) {
    if (token === autoDis.token && autoDis.enabled) {
      autoDis.applied = false;
      autoDis.error = msgOf(cause);
      autoDis.action = "自动分解失败：" + autoDis.error;
    }
  } finally {
    if (token === autoDis.token) autoDis.busy = false;
    const afterSig = `${autoDis.action}|${autoDis.error}|${autoDis.applied}|${autoDis.count}`;
    if (afterSig !== beforeSig) pushState(true);
  }
}

function configureAutoDismantle(raw: any): void {
  const enabled = Boolean(raw.autoDismantleEnabled);
  let maxLevel = Number(raw.autoDismantleMaxLevel);
  if (!Number.isFinite(maxLevel)) maxLevel = 105;
  maxLevel = Math.max(0, Math.min(999, Math.round(maxLevel)));
  let maxQuality = Number(raw.autoDismantleMaxQuality);
  if (!Number.isFinite(maxQuality)) maxQuality = 5;
  maxQuality = Math.max(1, Math.min(9, Math.round(maxQuality)));
  let intervalMs = Number(raw.autoDismantleIntervalMs);
  if (!Number.isFinite(intervalMs)) intervalMs = 400;
  intervalMs = Math.max(100, Math.min(60000, Math.round(intervalMs)));
  const intervalChanged = intervalMs !== autoDis.intervalMs;
  const rawPositions = Array.isArray(raw.autoDismantlePositions) ? raw.autoDismantlePositions : [1, 2, 3, 4, 5, 6];
  const positions: number[] = [];
  for (let i = 0; i < rawPositions.length; i += 1) {
    const p = Math.round(Number(rawPositions[i]));
    if (Number.isFinite(p) && p >= 1 && p <= 8 && positions.indexOf(p) < 0) positions.push(p);
  }
  positions.sort((a, b) => a - b);
  const positionsChanged =
    positions.length !== autoDis.positions.length || positions.some((p, i) => p !== autoDis.positions[i]);
  const changed =
    enabled !== autoDis.enabled ||
    maxLevel !== autoDis.maxLevel ||
    maxQuality !== autoDis.maxQuality ||
    intervalChanged ||
    positionsChanged;
  autoDis.maxLevel = maxLevel;
  autoDis.maxQuality = maxQuality;
  autoDis.intervalMs = intervalMs;
  autoDis.positions = positions;
  if (!enabled) {
    autoDis.token += 1;
    autoDis.enabled = false;
    autoDis.busy = false;
    autoDis.applied = false;
    autoDis.error = "";
    autoDis.action = "已关闭";
    stopAutoDisTimer();
    return;
  }
  autoDis.enabled = true;
  if (changed) {
    autoDis.applied = false;
    autoDis.error = "";
    autoDis.action = "监控中：自动分解装备";
  }
  if (intervalChanged) stopAutoDisTimer();
  if (!autoDis.timer) {
    autoDis.timer = window.setInterval(() => {
      if (autoDis.enabled) void scanAutoDismantle();
    }, autoDis.intervalMs);
  }
  if (changed) void scanAutoDismantle();
}

/* ============================== 快速抢红包 ============================== */

interface RedCtx {
  map: any;
  reg: Map<string, any>;
  redPacket: any;
  chat: any;
  hub: any;
  redCfg: any;
  chatCfg: any;
  statusCodes: any;
  build: string;
  system: any;
  cacheKey: string;
  limitFields: string[];
}

const GAP_MODES: Record<string, [number, number]> = {
  "1-10": [1, 10],
  "10-50": [10, 50],
  "50-100": [50, 100],
  "100-200": [100, 200],
};
const RED_SEEN_MAX = 600;
const RED_SCAN_MSG = 100;
const CLAIM_QUEUE_MAX = 64;
const CLAIM_TIMEOUT_MS = 3000;
const CLAIM_TOOFAST_BACKOFF_MS = 300;
const CLAIM_MAX_ATTEMPTS = 5;
const CLAIM_RETRY_MS = 450;
const RED_LIMIT_MSG = "今日红包已达上限，等待次日恢复";

const red = {
  enabled: false,
  ctx: null as RedCtx | null,
  timer: 0,
  reason: "已关闭",
  gapMode: "100-200",
  channels: { world: true, cross: true, guild: true },
  seen: Object.create(null) as Record<string, number>,
  claims: Object.create(null) as Record<string, any>,
  attempts: Object.create(null) as Record<string, number>,
  retryAt: Object.create(null) as Record<string, number>,
  infos: Object.create(null) as Record<string, any>,
  chanOf: Object.create(null) as Record<string, string>,
  queue: [] as Array<{ info: any; id: string; fromEvent: boolean; urgent: boolean }>,
  pending: 0,
  pumpTimer: 0,
  nextClaimAt: 0,
  tooFastUntil: 0,
  lastCode: 0,
  day: "",
  role: "",
  today: 0,
  green: 0,
  greenSeen: null as number | null,
  greenUntil: 0,
  exactGreen: 0,
  exactCount: 0,
  credited: Object.create(null) as Record<string, boolean>,
  handlers: null as Array<{ event: number; handler: any }> | null,
  owner: {},
  event: false,
  subscribed: false,
  eventCount: 0,
  chatSig: [] as any[],
  chatPackets: [] as any[],
  nextCacheAt: 0,
  receiveHooked: false,
  sendHooked: false,
};

const RED_EVENT_ADD = "ACTIVITY_RED_PACKET_ADD_PACKET";
const RED_EVENT_OPEN = "ACTIVITY_RED_PACKET_OPEN_LIST";

function redRoleId(): string {
  try {
    const stored = localStorage.getItem("RoleID") || localStorage.getItem("roleId") || "";
    if (stored && stored.trim()) return stored.trim();
    const openId = localStorage.getItem("OpenID") || localStorage.getItem("openId") || "";
    return openId.trim();
  } catch (_) {
    return "";
  }
}

function redStoreKey(): string {
  return "zz_red_daily_v2:" + (red.role || redRoleId() || "default");
}

function loadRedDay() {
  const role = redRoleId();
  red.role = role;
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  try {
    const raw = localStorage.getItem(redStoreKey());
    const saved = raw ? JSON.parse(raw) : null;
    if (saved && saved.date === day) {
      red.day = day;
      red.today = Math.max(0, Number(saved.count !== undefined ? saved.count : saved.today) || 0);
      red.exactGreen = Math.max(0, Number(saved.exactGreen) || 0);
      red.exactCount = Math.max(0, Number(saved.exactCount) || 0);
      // 旧版按余额增量记的 green 可能虚高：没有精确记录时先清掉，等 reconcile 用领取记录重算
      red.green = red.exactCount > 0 ? Math.max(0, Number(saved.green) || 0) : 0;
    } else {
      red.day = day;
      red.today = 0;
      red.green = 0;
      red.exactGreen = 0;
      red.exactCount = 0;
    }
  } catch (_) {
    red.day = day;
    red.green = 0;
    red.exactGreen = 0;
    red.exactCount = 0;
  }
  red.greenSeen = greenBalance();
}

function saveRedDay() {
  try {
    localStorage.setItem(redStoreKey(), JSON.stringify({
      date: red.day,
      count: red.today,
      today: red.today,
      green: red.green,
      exactGreen: red.exactGreen,
      exactCount: red.exactCount,
      v: 2,
    }));
  } catch (_) {
    /* ignore */
  }
}

function rollRedDay() {
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  if (day !== red.day) {
    red.day = day;
    red.today = 0;
    red.green = 0;
    red.exactGreen = 0;
    red.exactCount = 0;
    red.credited = Object.create(null);
    red.seen = Object.create(null);
    red.attempts = Object.create(null);
    red.retryAt = Object.create(null);
    red.greenSeen = greenBalance();
    saveRedDay();
  }
}

function greenBalance(): number | null {
  try {
    const map = currentMap();
    const g = map && map.gacha;
    if (!g || !g.refresh) return null;
    const mod = w.System && typeof w.System.get === "function" ? w.System.get(g.holderModule) : null;
    const holder = mod && g.holder ? mod[g.holder] : null;
    const svc = holder && holder[g.refresh.balanceService];
    const read = svc && svc[g.refresh.balance];
    if (typeof read !== "function") return null;
    const value = Number(read.call(svc, g.refresh.greenPid || 88));
    return Number.isFinite(value) ? value : null;
  } catch (_) {
    return null;
  }
}

/** 显示用：精确金额优先；余额增量只是没拿到精确记录时的兜底，避免把打怪/任务/邮件绿钻算进红包。 */
function redGreenValue(): number {
  const exactGreen = Math.max(0, Number(red.exactGreen) || 0);
  if (red.exactCount > 0) return exactGreen;
  return Math.max(0, Number(red.green) || 0);
}

function syncGreen() {
  const balance = greenBalance();
  if (balance === null) return;
  if (red.greenSeen === null || balance < red.greenSeen) {
    red.greenSeen = balance;
    return;
  }
  const delta = balance - red.greenSeen;
  if (delta <= 0) return;
  red.greenSeen = balance;
  red.green = Math.max(0, Number(red.green) || 0) + delta;
  saveRedDay();
  if (red.enabled) red.reason = `今日已领 ${red.today} 个红包 · ${redGreenValue()} 绿钻`;
}

function registry(): Map<string, any> {
  const system = w.System;
  if (!system || typeof system.entries !== "function") throw new Error("游戏尚未加载完成");
  for (const pair of system.entries()) {
    const exports_ = pair && pair[1];
    if (!exports_ || (typeof exports_ !== "object" && typeof exports_ !== "function")) continue;
    let keys: string[] = [];
    try {
      keys = Object.getOwnPropertyNames(exports_);
    } catch (_) {
      continue;
    }
    if (keys.length > 12) continue;
    for (const key of keys) {
      let value: any;
      try {
        value = exports_[key];
      } catch (_) {
        continue;
      }
      if (typeof value !== "function") continue;
      let source = "";
      try {
        source = Function.prototype.toString.call(value);
      } catch (_) {
        continue;
      }
      if (source.indexOf('new Map([["') < 0) continue;
      if ((source.match(/\],\["/g) || []).length < 100) continue;
      let map: any = null;
      try {
        map = value();
      } catch (_) {
        continue;
      }
      if (map && typeof map.get === "function" && typeof map.forEach === "function" && map.size > 100) return map;
    }
  }
  throw new Error("找不到游戏服务注册表");
}

function serviceClass(name: string): any {
  const system = w.System;
  if (!system || typeof system.entries !== "function") return null;
  for (const pair of system.entries()) {
    const exports_ = pair && pair[1];
    if (!exports_) continue;
    let value: any;
    try {
      value = exports_[name];
    } catch (_) {
      continue;
    }
    if (typeof value === "function" && value.prototype) return value;
  }
  return null;
}

function serviceExport(name: string): any {
  const system = w.System;
  if (!system || typeof system.entries !== "function") return null;
  for (const pair of system.entries()) {
    const exports_ = pair && pair[1];
    if (!exports_) continue;
    let value: any;
    try {
      value = exports_[name];
    } catch (_) {
      continue;
    }
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function singletonOf(cls: any, preferred: string): any {
  let cursor = cls;
  let guard = 0;
  while (cursor && guard < 8) {
    guard += 1;
    let names: string[] = [];
    try {
      names = Object.getOwnPropertyNames(cursor);
    } catch (_) {
      names = [];
    }
    for (const name of names) {
      if (name === "prototype" || name === "length" || name === "name") continue;
      if (preferred && name !== preferred) continue;
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(cursor, name);
      } catch (_) {
        continue;
      }
      if (!desc || typeof desc.get !== "function") continue;
      let value: any = null;
      try {
        value = desc.get.call(cls);
      } catch (_) {
        continue;
      }
      if (value && typeof value === "object") return value;
    }
    try {
      cursor = Object.getPrototypeOf(cursor);
    } catch (_) {
      cursor = null;
    }
  }
  if (preferred) return singletonOf(cls, "");
  return null;
}

function methodsOf(owner: any): Map<string, any> {
  const out = new Map<string, any>();
  let cursor = owner;
  let guard = 0;
  while (cursor && cursor !== Object.prototype && guard < 8) {
    guard += 1;
    let names: string[] = [];
    try {
      names = Object.getOwnPropertyNames(cursor);
    } catch (_) {
      names = [];
    }
    for (const name of names) {
      if (name === "constructor" || out.has(name)) continue;
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(cursor, name);
      } catch (_) {
        continue;
      }
      if (desc && typeof desc.value === "function") out.set(name, desc.value);
      else if (desc && typeof desc.get === "function") {
        try {
          const value = owner[name];
          if (typeof value === "function") out.set(name, value);
        } catch (_) {
          /* ignore */
        }
      }
    }
    try {
      cursor = Object.getPrototypeOf(cursor);
    } catch (_) {
      cursor = null;
    }
  }
  return out;
}

function busEventId(bus: any, wanted: string): number {
  if (!bus || !wanted) return 0;
  const name = String(wanted).toUpperCase();
  const maps: any[] = [];
  const addMap = (key: string) => {
    let map: any = null;
    try {
      map = bus[key];
    } catch (_) {
      return;
    }
    if (!map || typeof map.forEach !== "function") return;
    if (!(map instanceof Map) && typeof map.get !== "function" && typeof map.has !== "function") return;
    maps.push(map);
  };
  try {
    for (const key of Object.getOwnPropertyNames(bus)) addMap(key);
  } catch (_) {
    /* ignore */
  }
  addMap("eventTypes");
  addMap("events");
  for (const map of maps) {
    let found = 0;
    try {
      map.forEach((value: any, id: any) => {
        if (found) return;
        const label = String(value || "").toUpperCase();
        if (label === name || label.indexOf(name) >= 0) found = Number(id);
      });
    } catch (_) {
      /* ignore */
    }
    if (found) return found;
  }
  return 0;
}

function redEventApi(svc: any, bus: any) {
  const map = currentMap() || {};
  const redCfg = map.redPacket || {};
  const hubCfg = map.hub || {};
  const out = { sub: String(redCfg.subscribe || ""), unsub: String(redCfg.unsubscribe || ""), add: 0, open: 0, cache: "", limits: [] as string[] };
  if (Array.isArray(redCfg.limitFields)) {
    for (const key of redCfg.limitFields) {
      if (typeof key === "string" && key && out.limits.indexOf(key) < 0) out.limits.push(key);
    }
  }
  const enums = hubCfg.events ? serviceExport(hubCfg.events) : null;
  const enumId = (name: string) => {
    if (!enums) return 0;
    try {
      if (enums[name] !== undefined) return Number(enums[name]);
    } catch (_) {
      /* ignore */
    }
    try {
      for (const key of Object.keys(enums)) {
        if (String(enums[key]) === name) return Number(key);
        if (String(key).toUpperCase() === name.toUpperCase()) return Number(enums[key]);
      }
    } catch (_) {
      /* ignore */
    }
    return 0;
  };
  out.add = Number(redCfg.eventAdd) || busEventId(bus, RED_EVENT_ADD) || enumId(RED_EVENT_ADD);
  out.open = Number(redCfg.eventOpen) || busEventId(bus, RED_EVENT_OPEN) || enumId(RED_EVENT_OPEN);
  let regSrc = "";
  try {
    regSrc = String(svc[redCfg.register] || "");
  } catch (_) {
    regSrc = "";
  }
  if (!out.sub && regSrc) {
    const m = /\.([A-Za-z0-9_$]+)\(\s*[^,;]{0,120}\.ACTIVITY_RED_PACKET_ADD_PACKET/.exec(regSrc);
    if (m) out.sub = m[1];
  }
  let recvSrc = "";
  try {
    recvSrc = String(svc[redCfg.onReceive] || "");
  } catch (_) {
    recvSrc = "";
  }
  if (recvSrc) {
    const re = /this\.([A-Za-z0-9_$]{4})\s*!=\s*[A-Za-z0-9_$]+\.[A-Za-z0-9_$]+\.[A-Za-z0-9_$]+\)\s*return/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(recvSrc)) && out.limits.length < 3) out.limits.push(m[1]);
    if (!out.cache) {
      const cm = /this\.([A-Za-z0-9_$]+)\[/.exec(recvSrc);
      if (cm) out.cache = cm[1];
    }
  }
  const methods = methodsOf(bus);
  if (!out.sub) {
    for (const [name, fn] of methods) {
      const source = String(fn);
      if (/\.on\s*\(/.test(source) && /event type/.test(source)) {
        out.sub = name;
        break;
      }
    }
  }
  if (!out.unsub) {
    for (const [name, fn] of methods) {
      if (/\.off\s*\(/.test(String(fn))) {
        out.unsub = name;
        break;
      }
    }
  }
  if (!out.cache) {
    const chatCfg = map.chat || {};
    try {
      for (const key of Object.getOwnPropertyNames(svc)) {
        const value = svc[key];
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const sample = Object.values(value)[0] as any;
        if (sample && chatCfg.detail && chatCfg.info && sample[chatCfg.detail] && sample[chatCfg.detail][chatCfg.info]) {
          out.cache = key;
          break;
        }
      }
    } catch (_) {
      /* ignore */
    }
  }
  return out;
}

function redCtx(): RedCtx {
  const build = detectBuild();
  const system = w.System;
  if (red.ctx && red.ctx.build === build && red.ctx.system === system) return red.ctx;
  const map = currentMap();
  if (!map) throw new Error("当前游戏版本还没有字段映射");
  const reg = registry();
  const redCfg = map.redPacket || {};
  const chatCfg = map.chat || {};
  const redPacket = reg.get(redCfg.service);
  if (!redPacket || typeof redPacket[redCfg.status] !== "function" || typeof redPacket[redCfg.claim] !== "function") {
    throw new Error(`映射里的红包服务（${redCfg.service}）在游戏里对不上，需要更新映射`);
  }
  let chat = reg.get(chatCfg.service) || null;
  if (chat && !(chat[chatCfg.messages] && typeof chat[chatCfg.messages].forEach === "function")) chat = null;
  let hub: any = null;
  const hubCfg = map.hub || {};
  if (hubCfg.service) {
    const cls = serviceClass(hubCfg.service);
    if (cls) hub = singletonOf(cls, hubCfg.singleton || "");
  }
  const api = redEventApi(redPacket, hub);
  red.ctx = {
    map,
    reg,
    redPacket,
    chat,
    hub,
    redCfg,
    chatCfg,
    statusCodes: map.statusCodes || {},
    build,
    system,
    cacheKey: api.cache || "",
    limitFields: api.limits,
  };
  installRedHooks();
  return red.ctx;
}

function packetId(info: any): string {
  const key = (red.ctx && red.ctx.redCfg.fields && red.ctx.redCfg.fields.id) || "";
  if (!key) return "";
  const value = info && info[key];
  return value === undefined || value === null ? "" : String(value);
}

function redKindFromObject(obj: any): string {
  if (!obj || typeof obj !== "object") return "";
  try {
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length && i < 40; i += 1) {
      const value = obj[keys[i]];
      if (typeof value === "string") {
        const kind = redChannelKind(value);
        if (kind) return kind;
      }
    }
  } catch (_) {
    /* ignore */
  }
  return "";
}

function redChannelKind(raw: any): string {
  const rawText = String(raw === undefined || raw === null ? "" : raw).trim();
  if (!rawText || rawText.length > 48) return "";
  // 游戏协议里的频道枚举：0=世界，1=公会，2=跨服（Group）。
  if (/^\d+$/.test(rawText)) {
    const num = Number(rawText);
    if (num === 0) return "world";
    if (num === 1) return "guild";
    if (num === 2) return "cross";
    return "";
  }
  const text = rawText.toLowerCase();
  if (text === "cross" || text.indexOf("cross_") === 0 || text.indexOf("cross_v") === 0 || text.indexOf("kuafu") === 0 || text === "跨服" || text === "group") return "cross";
  if (text === "guild" || text.indexOf("guild_") === 0 || text.indexOf("gonghui") === 0 || text.indexOf("union_") === 0 || text === "公会") return "guild";
  if (text === "world" || text.indexOf("world_") === 0 || text.indexOf("shijie") === 0 || text === "世界") return "world";
  return "";
}

function packetChannelKind(info: any): string {
  try {
    const fields = (red.ctx && red.ctx.redCfg && red.ctx.redCfg.fields) || {};
    let kind = "";
    if (fields.channel && info) {
      const raw = info[fields.channel];
      if (typeof raw === "string" || typeof raw === "number") kind = redChannelKind(raw);
    }
    if (info) {
      const id = packetId(info);
      if (!kind && id) kind = redChannelKind(red.chanOf[id]);
      if (!kind && id) {
        const low = String(id).toLowerCase();
        if (low.indexOf("guild") >= 0) kind = "guild";
        else if (low.indexOf("group") >= 0 || low.indexOf("cross") >= 0) kind = "cross";
        else if (low.indexOf("world") >= 0) kind = "world";
      }
    }
    return kind;
  } catch (_) {
    return "";
  }
}

function redChannelAllowed(info: any): boolean {
  const kind = packetChannelKind(info);
  const sel = red.channels || { world: true, cross: true, guild: true };
  if (kind) return sel[kind as keyof typeof sel] !== false;
  return sel.world !== false && sel.cross !== false && sel.guild !== false;
}

function redExtractFromEvent(args: any[]): any | null {
  const cfgm = red.ctx && red.ctx.redCfg;
  if (!cfgm) return null;
  const fields = cfgm.fields || {};
  if (!fields.id) return null;
  const looksLikePacket = (obj: any) => {
    if (!obj || typeof obj !== "object") return false;
    if (obj[fields.id] === undefined) return false;
    return obj[fields.channel] !== undefined || obj[fields.type] !== undefined
      || obj[fields.total] !== undefined || obj[fields.expire] !== undefined;
  };
  const find = (obj: any, depth: number): any => {
    if (!obj || typeof obj !== "object" || depth > 3) return null;
    if (looksLikePacket(obj)) return obj;
    let keys: string[] = [];
    try {
      keys = Object.keys(obj);
    } catch (_) {
      return null;
    }
    for (const key of keys) {
      const value = obj[key];
      if (value && typeof value === "object") {
        const hit = find(value, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (const arg of args) {
    if (!arg || typeof arg !== "object") continue;
    const hit = find(arg, 0);
    if (hit) return hit;
  }
  if (args.length >= 2) {
    const first = args[0];
    if ((typeof first === "string" || typeof first === "number") && String(first)) {
      const info: any = {};
      info[fields.id] = first;
      if (args[1] !== undefined) info[fields.channel] = args[1];
      if (args[2] !== undefined) info[fields.type] = args[2];
      if (args[3] !== undefined) info[fields.total] = args[3];
      if (args[4] !== undefined) info[fields.expire] = args[4];
      return info;
    }
  }
  return null;
}

function redValidPacket(packet: any): any | null {
  if (!packet || typeof packet !== "object") return null;
  const fields = (red.ctx && red.ctx.redCfg && red.ctx.redCfg.fields) || {};
  if (!fields.id) return null;
  const id = packet[fields.id];
  if (id === undefined || id === null || id === "") return null;
  if (fields.type && packet[fields.type] !== undefined && Number(packet[fields.type]) !== 1) return null;
  return packet;
}

function redPacketFromNotification(notification: any): any | null {
  if (!notification || typeof notification !== "object" || !red.ctx) return null;
  const chatCfg = red.ctx.chatCfg || {};
  const redCfg = red.ctx.redCfg || {};
  try {
    const detail = notification[chatCfg.detail];
    const packet = detail && detail[chatCfg.info];
    const valid = redValidPacket(packet);
    if (valid) return valid;
  } catch (_) {
    /* continue */
  }
  try {
    const detailKey = redCfg.hb_xiaoxi || redCfg.detail;
    const infoKey = redCfg.hb_xiangqing || redCfg.info;
    if (detailKey && infoKey) {
      const packet = notification[detailKey] && notification[detailKey][infoKey];
      const valid = redValidPacket(packet);
      if (valid) return valid;
    }
  } catch (_) {
    /* ignore */
  }
  return redValidPacket(redExtractFromEvent([notification]));
}

function claimResponseCode(value: any): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  if (value && typeof value === "object") {
    const respCfg = (red.ctx && red.ctx.redCfg && red.ctx.redCfg.response) || {};
    try {
      const wrap = respCfg.wrapper ? value[respCfg.wrapper] : null;
      let code = wrap && respCfg.code ? Number(wrap[respCfg.code]) : NaN;
      if (!Number.isFinite(code) && value.code !== undefined) code = Number(value.code);
      if (Number.isFinite(code)) return code;
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

function claimVerdict(value: any): boolean | null {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return null;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? null : false;
  if (typeof value === "string") {
    if (!/^\d+$/.test(value)) return null;
    return Number(value) === 1 ? true : Number(value) === 0 ? null : false;
  }
  if (typeof value === "object") {
    const respCfg = (red.ctx && red.ctx.redCfg && red.ctx.redCfg.response) || {};
    const wrap = respCfg.wrapper ? value[respCfg.wrapper] : null;
    let code = wrap && respCfg.code ? Number(wrap[respCfg.code]) : NaN;
    if (!Number.isFinite(code) && value.code !== undefined) code = Number(value.code);
    if (Number.isFinite(code)) return code === 0;
  }
  return null;
}

function noteRedTooFast() {
  red.tooFastUntil = now() + CLAIM_TOOFAST_BACKOFF_MS;
}

function redAtDailyLimit(): boolean {
  const ctx = red.ctx;
  if (!ctx || !ctx.limitFields || !ctx.limitFields.length) return false;
  for (const key of ctx.limitFields) {
    try {
      const value = Number(ctx.redPacket[key]);
      // XMRC 枚举：1=可领取；2/3=次数或数量已达上限。
      if (value === 2 || value === 3) return true;
    } catch (_) {
      /* ignore */
    }
  }
  return false;
}

function noteRedAtDailyLimit(): void {
  if (red.reason !== RED_LIMIT_MSG) {
    red.reason = RED_LIMIT_MSG;
    pushState(true);
  }
}

function claim(info: any) {
  const ctx = red.ctx;
  if (!ctx) return;
  const id = packetId(info);
  if (!id || red.claims[id]) return;
  red.infos[id] = info;
  red.pending += 1;
  let settled = false;
  const success = () => {
    red.seen[id] = 1;
    red.lastCode = 0;
    rollRedDay();
    red.today += 1;
    saveRedDay();
    // 精确金额：回包解析到就直接记；没解析到就在缓存更新后再找几次（按编号去重）
    setTimeout(() => {
      try {
        creditFromCache(id);
      } catch (_) {
        /* ignore */
      }
    }, 0);
    setTimeout(() => {
      try {
        creditFromCache(id);
      } catch (_) {
        /* ignore */
      }
    }, 350);
    setTimeout(() => {
      try {
        creditFromCache(id);
      } catch (_) {
        /* ignore */
      }
    }, 1200);
    setTimeout(() => {
      try {
        if (red.infos) delete red.infos[id];
      } catch (_) {
        /* ignore */
      }
    }, 5000);
    red.greenUntil = now() + 2500;
    setTimeout(() => {
      syncGreen();
    }, 50);
    setTimeout(() => {
      if (red.enabled) scanRedCache();
    }, 150);
    setTimeout(() => {
      try {
        syncGreen();
      } catch (_) {
        /* ignore */
      }
    }, 400);
    red.reason = `今日已领 ${red.today} 个红包 · ${redGreenValue()} 绿钻`;
    pushState();
  };
  const finish = (ok: boolean, code?: number | null) => {
    if (settled) return;
    settled = true;
    if (red.claims[id] === finish) delete red.claims[id];
    red.pending = Math.max(0, red.pending - 1);
    if (ok) {
      delete red.attempts[id];
      delete red.retryAt[id];
      success();
    } else {
      red.lastCode = Number(code) || 0;
      const tries = (Number(red.attempts[id]) || 0) + 1;
      red.attempts[id] = tries;
      if (tries < CLAIM_MAX_ATTEMPTS) {
        // 跨服红包可能因为并发太快/网络超时短暂失败，给一次重试机会，不要永久标记跳过。
        delete red.seen[id];
        red.retryAt[id] = now() + (Number(code) === 303005 ? CLAIM_TOOFAST_BACKOFF_MS + 150 : CLAIM_RETRY_MS);
      } else {
        delete red.attempts[id];
        delete red.retryAt[id];
        red.seen[id] = -1;
      }
    }
    schedulePump(0);
  };
  red.claims[id] = finish;
  try {
    const fields = ctx.redCfg.fields || {};
    const done = ctx.redPacket[ctx.redCfg.claim](id, info[fields.channel], info[fields.type], () => {});
    const settle = (value: any) => {
      if (settled) return;
      const verdict = claimVerdict(value);
      if (verdict === true) finish(true);
      else if (verdict === false) {
        const code = claimResponseCode(value);
        if (Number(code) === 303005) {
          red.lastCode = 303005;
          noteRedTooFast();
        }
        finish(false, code);
      }
    };
    if (done && typeof done.then === "function") done.then(settle, () => finish(false));
    else settle(done);
    setTimeout(() => finish(false), CLAIM_TIMEOUT_MS);
  } catch (_) {
    finish(false);
  }
}

/** 按红包编号找详情模型：先看最新可领，再强制扫一遍红包来源缓存。 */
function freshClaimInfo(id: string): any | null {
  try {
    const ctx = red.ctx;
    if (!ctx || !ctx.redCfg.claimable) return null;
    const newest = ctx.redPacket[ctx.redCfg.claimable];
    if (newest && typeof newest === "object" && packetId(newest) === id) return newest;
  } catch (_) {
    /* ignore */
  }
  try {
    const ctx = red.ctx;
    if (!ctx) return null;
    const fields = ctx.redCfg.fields || {};
    const listKey = fields.claimList || "JWTZ";
    const list = packetSources(true);
    for (let i = 0; i < list.length; i += 1) {
      const packet = list[i];
      if (packet && String(packetId(packet)) === String(id) && Array.isArray(packet[listKey])) return packet;
    }
  } catch (_) {
    /* ignore */
  }
  return null;
}

function claimInfoFor(id: string, resp?: any): any | null {
  try {
    const ctx = red.ctx;
    const fields = (ctx && ctx.redCfg && ctx.redCfg.fields) || {};
    const infoKey = fields.claimInfo || "TSXZ";
    const listKey = fields.claimList || "HYUL";
    const fromResp = resp && resp[infoKey];
    if (fromResp && Array.isArray(fromResp[listKey])) return fromResp;
    const cached = red.infos && red.infos[id];
    if (cached && Array.isArray(cached[listKey])) return cached;
  } catch (_) {
    /* ignore */
  }
  return freshClaimInfo(id);
}

/** 找红包详情里“自己的领取记录”：优先用游戏自带的查找方法（映射 selfRow）。 */
function selfClaimRow(info: any): any | null {
  if (!info) return null;
  const ctx = red.ctx;
  const cfg = (ctx && ctx.redCfg) || ({} as any);
  const svc = ctx && ctx.redPacket;
  const method = cfg.selfRow;
  if (svc && method && typeof svc[method] === "function") {
    try {
      const row = svc[method](info);
      if (row) return row;
    } catch (_) {
      /* ignore */
    }
  }
  try {
    const fields = cfg.fields || {};
    const rows = info[fields.claimList || "HYUL"];
    if (!Array.isArray(rows) || !rows.length) return null;
    const selfId = redRoleId();
    const selfKey = fields.claimSelf || "ACHI";
    const playerKey = fields.claimPlayer || "GZZR";
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;
      if (row[selfKey]) return row;
      if (selfId && String(row[playerKey] || "") === selfId) return row;
    }
  } catch (_) {
    /* ignore */
  }
  return null;
}

function claimedRowFor(id: string, resp?: any): any | null {
  const info = claimInfoFor(id, resp);
  let row = info && selfClaimRow(info);
  if (!row) {
    const fresh = freshClaimInfo(id);
    if (fresh) row = selfClaimRow(fresh);
  }
  return row;
}

/** 精确记一个红包：同一个包只记一次。 */
function creditRedAmount(id: string, amount: any): number {
  if (!id) return 0;
  if (red.credited[id]) return 0;
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0) return 0;
  red.credited[id] = true;
  rollRedDay();
  red.exactGreen = Math.max(0, Number(red.exactGreen || 0) + value);
  red.exactCount = Math.max(0, Number(red.exactCount || 0) + 1);
  saveRedDay();
  if (red.enabled) red.reason = `今日已领 ${red.today} 个红包 · ${redGreenValue()} 绿钻`;
  return value;
}

/** 领取回包没带金额时，稍后从游戏红包缓存里找自己那一行补记。 */
function creditFromCache(id: string): number {
  if (!id || red.credited[id]) return 0;
  try {
    const ctx = red.ctx;
    const fields = (ctx && ctx.redCfg && ctx.redCfg.fields) || {};
    const row = claimedRowFor(id);
    if (!row) return 0;
    const value = Number(row[fields.claimAmount || "KMEA"]);
    if (!Number.isFinite(value)) return 0;
    return creditRedAmount(id, value);
  } catch (_) {
    return 0;
  }
}

/** 用领取回包直接解析精确金额。 */
function creditFromClaimResponse(request: any, resp: any): number {
  try {
    const ctx = red.ctx;
    const fields = (ctx && ctx.redCfg && ctx.redCfg.fields) || {};
    const id = String(request[fields.id || "BGBI"]);
    const row = claimedRowFor(id, resp);
    if (!row) return 0;
    const value = Number(row[fields.claimAmount || "KMEA"]);
    if (!Number.isFinite(value)) return 0;
    return creditRedAmount(id, value);
  } catch (_) {
    return 0;
  }
}

/** 旧版余额增量可能虚高；第一次拿到精确金额前，用游戏缓存里的领取记录重算今天。 */
function reconcileRedDay(): number {
  try {
    if (!red.enabled || !red.ctx || red.today <= 0) return 0;
    rollRedDay();
    if (red.exactCount > 0) return 0;
    const fields = (red.ctx.redCfg && red.ctx.redCfg.fields) || {};
    const timeKey = fields.time || "UXEH";
    const amountKey = fields.claimAmount || "KMEA";
    const seen: Record<string, boolean> = Object.create(null);
    const rows: Array<{ time: number; amount: number }> = [];
    const list = packetSources(true);
    for (let i = 0; i < list.length; i += 1) {
      const info = list[i];
      const id = packetId(info);
      if (!id || seen[id]) continue;
      const row = selfClaimRow(info);
      if (!row) continue;
      const value = Number(row[amountKey]);
      if (!Number.isFinite(value)) continue;
      seen[id] = true;
      rows.push({ time: Number(info[timeKey]) || 0, amount: value });
    }
    if (!rows.length) return 0;
    rows.sort((a, b) => b.time - a.time);
    const take = rows.slice(0, Math.max(1, red.today));
    let sum = 0;
    for (let i = 0; i < take.length; i += 1) sum += take[i].amount;
    red.exactGreen = sum;
    red.exactCount = take.length;
    red.green = 0;
    saveRedDay();
    if (red.enabled) red.reason = `今日已领 ${red.today} 个红包 · ${redGreenValue()} 绿钻`;
    return take.length;
  } catch (_) {
    return 0;
  }
}

function requestClaim(info: any, fromEvent: boolean, urgent = false) {
  if (!red.enabled || !redChannelAllowed(info)) return false;
  if (redAtDailyLimit()) {
    noteRedAtDailyLimit();
    return false;
  }
  const id = packetId(info);
  if (!id) return false;
  if (red.seen[id] !== undefined || red.claims[id]) return false;
  const retryAt = Number(red.retryAt[id]) || 0;
  if (retryAt && now() < retryAt) return false;
  if (red.queue.some((item) => item.id === id)) return false;
  if (red.queue.length >= CLAIM_QUEUE_MAX) return false;
  const item = { info, id, fromEvent, urgent };
  if (urgent) red.queue.unshift(item);
  else red.queue.push(item);
  schedulePump(0);
  return true;
}

function schedulePump(ms: number) {
  if (red.pumpTimer) return;
  red.pumpTimer = window.setTimeout(() => {
    red.pumpTimer = 0;
    try {
      pumpClaims();
    } catch (_) {
      /* ignore */
    }
  }, Math.max(0, Number(ms) || 0));
}

function pumpClaims() {
  if (!red.enabled) return;
  if (!red.queue.length) return;
  const nowMs = now();
  if (redAtDailyLimit()) {
    noteRedAtDailyLimit();
    red.queue.length = 0;
    return;
  }
  if (red.pending >= 1) {
    schedulePump(20);
    return;
  }
  const waitUntil = Math.max(red.nextClaimAt || 0, red.tooFastUntil || 0);
  if (nowMs < waitUntil) {
    schedulePump(Math.max(5, waitUntil - nowMs));
    return;
  }
  const gapRange = GAP_MODES[red.gapMode] || GAP_MODES["100-200"];
  const gap = gapRange[0] + Math.floor(Math.random() * (gapRange[1] - gapRange[0] + 1));
  while (red.queue.length && red.pending < 1) {
    const item = red.queue.shift();
    if (!item || !item.info) continue;
    const id = item.id || packetId(item.info);
    if (!id || red.claims[id] || !redChannelAllowed(item.info)) continue;
    if (red.seen[id] !== undefined) continue;
    if (!item.urgent) {
      try {
        const fresh = freshClaimInfo(id);
        if (fresh) item.info = fresh;
      } catch (_) {
        /* ignore */
      }
      let status = -1;
      try {
        status = Number(red.ctx!.redPacket[red.ctx!.redCfg.status](item.info));
      } catch (_) {
        continue;
      }
      const claimable = Number(red.ctx!.statusCodes.claimable ?? 1);
      if (status !== claimable) {
        if (status === 2 || status === 3 || status === 4) red.seen[id] = status;
        continue;
      }
    }
    red.seen[id] = 9;
    red.nextClaimAt = nowMs + gap;
    claim(item.info);
    break;
  }
  if (red.queue.length) {
    const nextAt = Math.max(red.nextClaimAt || 0, red.tooFastUntil || 0);
    schedulePump(Math.max(5, nextAt - now()));
  } else {
    // 失败的包会在 retryAt 到期后由下一次轮询重新入队，这里补一个定时确保不会干等。
    let nextRetry = 0;
    for (const id of Object.keys(red.retryAt)) {
      const at = Number(red.retryAt[id]) || 0;
      if (at > now() && (!nextRetry || at < nextRetry)) nextRetry = at;
    }
    if (nextRetry) schedulePump(Math.max(20, nextRetry - now()));
  }
}

function pruneRedSeen(list: any[]) {
  const keys = Object.keys(red.seen);
  if (keys.length <= RED_SEEN_MAX) return;
  const live: Record<string, boolean> = Object.create(null);
  for (const info of list || []) {
    const id = packetId(info);
    if (id) live[id] = true;
  }
  for (const id of keys) {
    if (!live[id]) delete red.seen[id];
  }
  const left = Object.keys(red.seen);
  if (left.length > RED_SEEN_MAX) {
    for (let i = 0; i < left.length - RED_SEEN_MAX; i += 1) delete red.seen[left[i]];
  }
}

function packetSources(force: boolean): any[] {
  const ctx = red.ctx;
  if (!ctx) return [];
  const out: any[] = [];
  if (ctx.redCfg.claimable) {
    try {
      const newest = ctx.redPacket[ctx.redCfg.claimable];
      if (newest && typeof newest === "object") out.push(newest);
    } catch (_) {
      /* ignore */
    }
  }
  if (ctx.chat) {
    const groups = ctx.chat[ctx.chatCfg.messages];
    const signatures = red.chatSig;
    const packetsCache = red.chatPackets;
    try {
      let index = 0;
      groups.forEach((list: any, groupKey: any) => {
        const slot = index;
        index += 1;
        if (!Array.isArray(list)) {
          signatures[slot] = null;
          packetsCache[slot] = [];
          return;
        }
        const last = list.length ? list[list.length - 1] : null;
        const previous = signatures[slot];
        if (!force && previous && previous.list === list && previous.len === list.length && previous.last === last) {
          const cached = packetsCache[slot];
          if (cached && cached.length) for (const packet of cached) out.push(packet);
          return;
        }
        signatures[slot] = { list, len: list.length, last };
        const packets: any[] = [];
        let groupKind = "";
        for (let g = list.length - 1; g >= 0 && !groupKind; g -= 1) groupKind = redKindFromObject(list[g]);
        if (!groupKind) {
          const groupNum = Number(groupKey);
          if (groupNum === 0) groupKind = "world";
          else if (groupNum === 1) groupKind = "cross";
          else if (groupNum === 2) groupKind = "guild";
        }
        const start = Math.max(0, list.length - RED_SCAN_MSG);
        for (let i = list.length - 1; i >= start; i -= 1) {
          const message = list[i];
          const detail = message && message[ctx.chatCfg.detail];
          const info = detail && detail[ctx.chatCfg.info];
          if (info && typeof info === "object") {
            const pid = packetId(info);
            if (pid) red.chanOf[pid] = redKindFromObject(message) || groupKind || "";
            packets.push(info);
          }
        }
        packetsCache[slot] = packets;
        for (const packet of packets) out.push(packet);
      });
    } catch (_) {
      /* ignore */
    }
  }
  return out;
}

function scanRedCache(): number {
  const ctx = red.ctx;
  if (!ctx || !red.enabled || !ctx.cacheKey) return 0;
  let cache: any = null;
  try {
    cache = ctx.redPacket[ctx.cacheKey];
  } catch (_) {
    return 0;
  }
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) return 0;
  let list: any[] = [];
  try {
    list = Object.values(cache);
  } catch (_) {
    return 0;
  }
  let queued = 0;
  for (const notification of list) {
    const packet = redPacketFromNotification(notification);
    if (packet && claimPacketNow(packet)) queued += 1;
  }
  return queued;
}

function claimPacketNow(info: any): boolean {
  if (!red.enabled || !red.ctx) return false;
  const packet = redValidPacket(info);
  if (!packet || !redChannelAllowed(packet)) return false;
  if (redAtDailyLimit()) {
    noteRedAtDailyLimit();
    return false;
  }
  const id = packetId(packet);
  if (!id || red.seen[id] !== undefined || red.claims[id]) return false;
  const retryAt = Number(red.retryAt[id]) || 0;
  if (retryAt && now() < retryAt) return false;
  let status = -1;
  try {
    status = Number(red.ctx.redPacket[red.ctx.redCfg.status](packet));
  } catch (_) {
    return false;
  }
  const claimable = Number(red.ctx.statusCodes.claimable ?? 1);
  if (status !== claimable) {
    if (status === 2 || status === 3 || status === 4) red.seen[id] = status;
    return false;
  }
  return requestClaim(packet, true);
}

function tickRed(force: boolean) {
  rollRedDay();
  if (!red.enabled) return;
  let ctx: RedCtx;
  try {
    ctx = redCtx();
  } catch (cause) {
    red.reason = "红包未就绪：" + msgOf(cause);
    return;
  }
  if (red.greenUntil && now() < red.greenUntil) syncGreen();
  if (redAtDailyLimit()) {
    noteRedAtDailyLimit();
    return;
  }
  if (red.reason === RED_LIMIT_MSG) {
    red.reason = `今日已领 ${red.today} 个红包 · ${redGreenValue()} 绿钻`;
  }
  if (force) {
    try {
      scanRedCache();
    } catch (_) {
      /* ignore */
    }
  }
  let list: any[] = [];
  try {
    list = packetSources(force);
  } catch (_) {
    return;
  }
  if (!list.length) return;
  pruneRedSeen(list);
  const claimable = Number(ctx.statusCodes.claimable ?? 1);
  const fields = ctx.redCfg.fields || {};
  const nowMs = now();
  const candidates: Array<{ info: any; id: string; ts: number; seq: number }> = [];
  for (const info of list) {
    const id = packetId(info);
    if (!id) continue;
    if (fields.type && info[fields.type] !== undefined && Number(info[fields.type]) !== 1) continue;
    if (!redChannelAllowed(info)) continue;
    if (red.seen[id] !== undefined) continue;
    let status = -1;
    try {
      status = Number(ctx.redPacket[ctx.redCfg.status](info));
    } catch (_) {
      continue;
    }
    if (status !== claimable) {
      if (status === 2 || status === 3 || status === 4) red.seen[id] = status;
      continue;
    }
    const timeKey = fields.time;
    const ts = timeKey ? Number(info[timeKey]) || 0 : 0;
    candidates.push({ info, id, ts, seq: candidates.length });
  }
  candidates.sort((a, b) => (b.ts - a.ts) || (a.seq - b.seq));
  for (const item of candidates) requestClaim(item.info, false);
  void nowMs;
}

function stopRedEvents() {
  if (red.ctx && red.ctx.hub && red.handlers) {
    const api = redEventApi(red.ctx.redPacket, red.ctx.hub);
    if (api.unsub && typeof red.ctx.hub[api.unsub] === "function") {
      for (const item of red.handlers) {
        try {
          red.ctx.hub[api.unsub](item.event, item.handler, red.owner);
        } catch (_) {
          /* ignore */
        }
      }
    }
  }
  red.handlers = null;
  red.event = false;
  red.subscribed = false;
  if (red.receiveHooked && red.ctx && red.ctx.redPacket && red.ctx.redCfg) {
    try {
      const recv = red.ctx.redCfg.onReceive;
      if (recv && red.ctx.redPacket.__blOrigRecv) {
        red.ctx.redPacket[recv] = red.ctx.redPacket.__blOrigRecv;
        red.ctx.redPacket.__blOrigRecv = null;
      }
    } catch (_) {
      /* ignore */
    }
  }
  red.receiveHooked = false;
  red.claims = Object.create(null);
  red.attempts = Object.create(null);
  red.retryAt = Object.create(null);
  red.pending = 0;
  if (red.pumpTimer) {
    clearTimeout(red.pumpTimer);
    red.pumpTimer = 0;
  }
  red.queue.length = 0;
}

function ensureRedSendHook() {
  const ctx = red.ctx;
  if (!ctx || !ctx.redPacket || !ctx.redCfg) return;
  const svc = ctx.redPacket;
  const send = ctx.redCfg.send;
  if (!send || typeof svc[send] !== "function" || svc.__blOrigSend) return;
  const origSend = svc[send];
  svc.__blOrigSend = origSend;
  svc[send] = function (request: any) {
    const promise = origSend.apply(this, arguments);
    try {
      const fields = ctx.redCfg.fields || {};
      const respCfg = ctx.redCfg.response || {};
      if (promise && typeof promise.then === "function" && request
        && request[fields.id] !== undefined && request[fields.type] !== undefined) {
        const claimId = String(request[fields.id]);
        promise.then((resp: any) => {
          const wrap = resp && respCfg.wrapper ? resp[respCfg.wrapper] : null;
          const code = wrap && respCfg.code ? Number(wrap[respCfg.code]) : null;
          const finish = red.claims[claimId];
          if (code !== null && code !== 0) {
            red.lastCode = code;
            if (Number(code) === 303005) {
              noteRedTooFast();
              if (finish) finish(false, code);
            } else if (finish) finish(false, code);
          } else {
            creditFromClaimResponse(request, resp);
            if (finish) finish(true);
          }
        }, () => {
          if (red.claims[claimId]) red.claims[claimId](false);
        });
      }
    } catch (_) {
      /* ignore */
    }
    return promise;
  };
}

function installRedHooks() {
  try {
    const ctx = red.ctx;
    if (!ctx || !ctx.redPacket || !ctx.redCfg) return;
    const svc = ctx.redPacket;
    const bus = ctx.hub;
    const api = redEventApi(svc, bus);
    ensureRedSendHook();
    let subscribed = red.subscribed;
    if (!subscribed && bus && api.sub && typeof bus[api.sub] === "function" && (api.add || api.open)) {
      const handlers: Array<{ event: number; handler: any }> = [];
      const onNew = (notification: any) => {
        red.eventCount += 1;
        if (!red.enabled) return;
        try {
          const packet = redPacketFromNotification(notification);
          if (!packet) {
            setTimeout(() => {
              try {
                tickRed(true);
              } catch (_) {
                /* ignore */
              }
            }, 30);
            return;
          }
          try {
            const nid = packetId(packet);
            const nkind = redKindFromObject(notification);
            if (nid && nkind) red.chanOf[nid] = nkind;
          } catch (_) {
            /* ignore */
          }
          const sentAt = Number(notification && notification.ETHD) || 0;
          const fresh = sentAt > 0 && Math.abs(Date.now() - sentAt) <= 4000;
          if (fresh && requestClaim(packet, true, true)) return;
          if (claimPacketNow(packet)) return;
          setTimeout(() => {
            try {
              tickRed(true);
            } catch (_) {
              /* ignore */
            }
          }, 30);
        } catch (_) {
          /* ignore */
        }
      };
      const onOpen = () => {
        red.eventCount += 1;
        if (!red.enabled) return;
        if (now() < red.nextCacheAt) return;
        red.nextCacheAt = now() + 500;
        setTimeout(() => {
          try {
            scanRedCache();
          } catch (_) {
            /* ignore */
          }
        }, 0);
      };
      if (api.add) {
        try {
          bus[api.sub](api.add, onNew, red.owner);
          handlers.push({ event: api.add, handler: onNew });
          subscribed = true;
        } catch (_) {
          /* fallback */
        }
      }
      if (subscribed && api.open && api.open !== api.add) {
        try {
          bus[api.sub](api.open, onOpen, red.owner);
          handlers.push({ event: api.open, handler: onOpen });
        } catch (_) {
          /* ignore */
        }
      }
      red.handlers = handlers;
      red.event = subscribed;
      red.subscribed = subscribed;
    }
    if (!subscribed) {
      const recv = ctx.redCfg.onReceive;
      if (recv && typeof svc[recv] === "function" && !svc.__blOrigRecv) {
        const orig = svc[recv];
        svc.__blOrigRecv = orig;
        svc[recv] = function () {
          const args = Array.prototype.slice.call(arguments);
          const result = orig.apply(this, arguments);
          try {
            const direct = redExtractFromEvent(args);
            if (direct && claimPacketNow(direct)) return result;
            setTimeout(() => {
              try {
                tickRed(true);
              } catch (_) {
                /* ignore */
              }
            }, 0);
          } catch (_) {
            /* ignore */
          }
          return result;
        };
        red.receiveHooked = true;
      }
    }
  } catch (_) {
    /* ignore */
  }
}

function resetRedTimer() {
  if (red.timer) {
    clearInterval(red.timer);
    red.timer = 0;
  }
  if (!red.enabled) return;
  // 事件为主，轮询负责兜底（只扫有变化的聊天分组）
  red.timer = window.setInterval(() => {
    if (!red.enabled) return;
    try {
      tickRed(false);
      pushState();
    } catch (cause) {
      red.reason = "红包异常：" + msgOf(cause);
    }
  }, 80);
}

function enableRed() {
  red.reason = "正在启动…";
  try {
    redCtx();
    installRedHooks();
    loadRedDay();
    red.seen = Object.create(null);
    red.attempts = Object.create(null);
    red.retryAt = Object.create(null);
    red.greenSeen = greenBalance();
    // 老版本按余额增量算出的绿钻可能虚高，开启时用领取记录重算今天
    try {
      reconcileRedDay();
    } catch (_) {
      /* ignore */
    }
    setTimeout(() => {
      if (!red.enabled) return;
      try {
        scanRedCache();
      } catch (_) {
        /* ignore */
      }
      try {
        reconcileRedDay();
      } catch (_) {
        /* ignore */
      }
      try {
        tickRed(true);
      } catch (_) {
        /* ignore */
      }
    }, 0);
    resetRedTimer();
    red.reason = `今日已领 ${red.today} 个红包 · ${redGreenValue()} 绿钻`;
  } catch (cause) {
    red.enabled = false;
    red.reason = "未开启：" + msgOf(cause);
    resetRedTimer();
  }
}

function disableRed() {
  red.enabled = false;
  stopRedEvents();
  resetRedTimer();
  red.reason = "已关闭";
}

/* ============================== 状态与配置 ============================== */

function snapshot(): FeaturesPayload {
  return {
    map: {
      mob: { enabled: mapState.mob.enabled, seconds: mapState.mob.seconds, reason: mapState.mob.reason },
      boss: { enabled: mapState.boss.enabled, seconds: mapState.boss.seconds, reason: mapState.boss.reason },
      entering: mapState.entering,
      kills: { ...mapState.kills },
    },
    chest: { enabled: chest.enabled, count: chest.count, busy: chest.busy, reason: chest.reason },
    autoDismantle: {
      enabled: autoDis.enabled,
      maxLevel: autoDis.maxLevel,
      maxQuality: autoDis.maxQuality,
      busy: autoDis.busy,
      applied: autoDis.applied,
      action: autoDis.action,
      error: autoDis.error,
    },
    red: {
      enabled: red.enabled,
      gapMode: red.gapMode,
      channels: { ...red.channels },
      today: red.today,
      green: redGreenValue(),
      pending: red.pending,
      event: red.event,
      reason: red.reason,
      role: red.role,
    },
  };
}

let lastSig = "";
let lastPushAt = 0;

function pushState(force = false): void {
  const payload = snapshot();
  const sig = JSON.stringify(payload);
  const t = now();
  if (!force && sig === lastSig && t - lastPushAt < 700) return;
  lastSig = sig;
  lastPushAt = t;
  reportFeatures(payload);
}

function configure(raw: any): { ok: boolean; message: string } {
  if (!raw || typeof raw !== "object") return { ok: false, message: "配置无效" };

  // 地图刷新
  const mobEnabled = Boolean(raw.mobEnabled);
  const bossEnabled = Boolean(raw.bossEnabled);
  let mobSeconds = Number(raw.mobSeconds);
  if (!Number.isFinite(mobSeconds)) mobSeconds = mapState.mob.seconds || 1;
  mobSeconds = clampNum(mobSeconds, 1, 600);
  let bossSeconds = Number(raw.bossSeconds);
  if (!Number.isFinite(bossSeconds)) bossSeconds = mapState.boss.seconds || 3;
  bossSeconds = clampNum(bossSeconds, 1, 600);
  const mapChanged =
    mobEnabled !== mapState.mob.enabled || bossEnabled !== mapState.boss.enabled
    || mobSeconds !== mapState.mob.seconds || bossSeconds !== mapState.boss.seconds;
  if (mapChanged) {
    if (!mobEnabled && !bossEnabled) {
      stopMap();
    } else {
      const wasRunning = mapState.mob.enabled || mapState.boss.enabled;
      mapState.mob.enabled = mobEnabled;
      mapState.boss.enabled = bossEnabled;
      mapState.mob.seconds = mobSeconds;
      mapState.boss.seconds = bossSeconds;
      if (mobEnabled) mapState.mob.reason = `监控中：小怪死亡后 ${mobSeconds} 秒重进地图`;
      else mapState.mob.reason = "已关闭";
      if (bossEnabled) mapState.boss.reason = `监控中：BOSS 死亡后 ${bossSeconds} 秒重进地图`;
      else mapState.boss.reason = "已关闭";
      if (!wasRunning) {
        mapState.deathSince = Object.create(null);
        mapState.handled = Object.create(null);
        mapState.mobAt = 0;
        mapState.bossAt = 0;
        mapState.enterBlocked = false;
      }
      resetMapTimer();
    }
  }

  // 自动开宝箱
  const chestEnabled = Boolean(raw.chestEnabled);
  if (chestEnabled !== chest.enabled) {
    chest.enabled = chestEnabled;
    if (chestEnabled) {
      chest.reason = "监控中：自动开宝箱";
      try {
        chestService();
      } catch (cause) {
        chest.enabled = false;
        chest.reason = "未开启：" + msgOf(cause);
      }
    } else {
      chest.reason = "已关闭";
    }
    resetChestTimer();
  }

  // 自动分解装备
  configureAutoDismantle(raw);

  // 快速抢红包
  const redEnabled = Boolean(raw.redEnabled);
  if (raw.redGap && GAP_MODES[raw.redGap]) red.gapMode = raw.redGap;
  if (raw.redChannels && typeof raw.redChannels === "object") {
    red.channels = {
      world: raw.redChannels.world !== false,
      cross: raw.redChannels.cross !== false,
      guild: raw.redChannels.guild !== false,
    };
  }
  if (redEnabled !== red.enabled) {
    red.enabled = redEnabled;
    if (redEnabled) enableRed();
    else disableRed();
  } else if (redEnabled) {
    // 间隔/频道更新后立即生效，无需重开
    resetRedTimer();
  }

  pushState(true);
  return { ok: true, message: "配置已应用" };
}

function clampNum(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value * 10) / 10));
}

/* ============================== 跨服聊天刷新（规避游戏 100 条后不追加） ============================== */

const crossChatWatch: { view: any; last: any; len: number; scanAt: number } = {
  view: null,
  last: null,
  len: -1,
  scanAt: 0,
};
let crossChatTimer = 0;

function refreshCrossChat(): void {
  try {
    const cc = w.cc;
    if (!cc || !cc.director || typeof cc.director.getScene !== "function") return;
    const scene = cc.director.getScene();
    if (!scene) return;
    const ts = now();
    let view = crossChatWatch.view;
    if (view && (view.isValid === false || !view.node || view.node.activeInHierarchy === false)) {
      crossChatWatch.view = null;
      crossChatWatch.last = null;
      crossChatWatch.len = -1;
      view = null;
    }
    if (!view) {
      // 聊天面板没打开时不必每 300ms 全场景遍历，限制到 800ms 扫一次。
      if (ts < crossChatWatch.scanAt) return;
      crossChatWatch.scanAt = ts + 800;
      const stack: any[] = [scene];
      while (stack.length) {
        const n = stack.pop();
        if (!n) continue;
        const name = String(n.name || "");
        if (/^ChatView - /.test(name) && n.activeInHierarchy) {
          const comps = n.components || n._components || [];
          for (let ci = 0; ci < comps.length; ci += 1) {
            const c = comps[ci];
            try {
              const listFn = c && (c.RZOW || c.EYGX);
              const refreshFn = c && (c.PWKI || c.YWIY);
              if (typeof listFn !== "function" || typeof refreshFn !== "function") continue;
              const tag = String(c.WKJT || c.TCZI || "").toLowerCase();
              const isCross = tag.indexOf("cross") >= 0 || Number(c.TCZI) === 1 || name === "ChatView - 1";
              if (!isCross) continue;
              view = c;
              crossChatWatch.view = c;
              crossChatWatch.last = null;
              crossChatWatch.len = -1;
              break;
            } catch (_) {
              /* ignore */
            }
          }
        }
        if (view) break;
        const kids = n.children || [];
        for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
      }
    }
    if (!view) return;
    // 当前版本 ChatView：EYGX() 取频道消息列表，YWIY() 清空并重插整个列表。
    // 游戏自身在列表达到 100 条上限后只追加不刷新，会卡到重开窗口或自己发消息才更新。
    const listFn = view.RZOW || view.EYGX;
    const refreshFn = view.PWKI || view.YWIY;
    let list: any[] = [];
    try {
      list = listFn.call(view) || [];
    } catch (_) {
      return;
    }
    const last = list.length ? list[list.length - 1] : null;
    if (crossChatWatch.last === null && crossChatWatch.len < 0) {
      crossChatWatch.last = last;
      crossChatWatch.len = list.length;
      return;
    }
    if (last !== crossChatWatch.last || list.length !== crossChatWatch.len) {
      crossChatWatch.last = last;
      crossChatWatch.len = list.length;
      try {
        refreshFn.call(view);
      } catch (_) {
        /* ignore */
      }
    }
  } catch (_) {
    /* ignore */
  }
}

function startCrossChatWatch(): void {
  if (crossChatTimer) return;
  crossChatWatch.view = null;
  crossChatWatch.last = null;
  crossChatWatch.len = -1;
  crossChatWatch.scanAt = 0;
  crossChatTimer = window.setInterval(() => {
    try {
      refreshCrossChat();
    } catch (_) {
      /* ignore */
    }
  }, 300);
}

function stopCrossChatWatch(): void {
  if (crossChatTimer) {
    clearInterval(crossChatTimer);
    crossChatTimer = 0;
  }
  crossChatWatch.view = null;
  crossChatWatch.last = null;
  crossChatWatch.len = -1;
  crossChatWatch.scanAt = 0;
}

function dispose(): void {
  stopMap();
  chest.enabled = false;
  resetChestTimer();
  autoDis.token += 1;
  autoDis.enabled = false;
  autoDis.busy = false;
  stopAutoDisTimer();
  disableRed();
  stopCrossChatWatch();
}

function bootstrap(): void {
  if (w.__bailianFeatures) {
    try {
      w.__bailianFeatures.dispose();
    } catch (_) {
      /* ignore */
    }
  }
  w.__bailianFeatures = {
    configure,
    snapshot,
    dispose,
  };
  try {
    const invoke = w.__TAURI__?.core?.invoke || w.__TAURI_INTERNALS__?.invoke;
    if (typeof invoke === "function") {
      Promise.resolve(invoke("get_features_config")).then(
        (remote: any) => {
          if (remote && typeof remote === "object") {
            Object.assign(cfg, remote);
            configure(remote);
          } else pushState(true);
        },
        () => pushState(true),
      );
    } else {
      pushState(true);
    }
  } catch (_) {
    pushState(true);
  }
  startCrossChatWatch();
  window.setInterval(() => {
    try {
      pushState();
    } catch (_) {
      /* ignore */
    }
  }, 1500);
  window.addEventListener("pagehide", () => {
    dispose();
  });
}

bootstrap();

export {};
