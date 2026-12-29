/**
 * 极速快乐（刷金币）
 * 路线和流程移植自旧版助手「初级打金[快乐]」：
 *   瞬移到刷新点 → 清掉指定怪 → 全部清完刷新地图 → 循环。
 */

import { reportFastFarm, type FastFarmPayload } from "./host";
import { detectBuild, msgOf } from "./util";
import { currentMap, rn, mapConfig, teamLeaderSpot, teleportNoFx, dropLoading, fastTransitionWhile } from "./revive";
import { suppressLanding } from "./revive";

const w = window as unknown as Window & Record<string, any>;
const now = () => Date.now();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const ROUTE: Array<{ name: string; x: number; y: number }> = [
  { name: "树精长老", x: -2511, y: 3901 },
  { name: "巨型蜘蛛", x: -5478, y: 4667 },
  { name: "岩石巨像", x: -8677, y: 1828 },
  { name: "火焰石像", x: -13571, y: 1372 },
  { name: "疯牛魔王", x: -13422, y: -408 },
  { name: "剧毒蝎王", x: -10645, y: -2546 },
  { name: "独眼食人魔", x: -2815, y: 282 },
  { name: "树精领主", x: -5897, y: -1790 },
];

const state = {
  running: false,
  action: "尚未开始",
  error: "",
  stopReason: "",
  selected: ROUTE.map((item) => item.name),
  kills: 0,
  gold: null as number | null,
  lastGold: null as number | null,
  earned: 0,
  startedAt: 0,
  goldTimer: 0,
  runToken: 0,
};

function mapRuntime() {
  const mapCfg = mapConfig();
  const holder = w[mapCfg.holder];
  if (!holder) throw new Error("还没进入地图");
  const core = holder[mapCfg.core];
  const manager = core && typeof core[mapCfg.manager] === "function" ? core[mapCfg.manager]() : null;
  const units = manager && typeof manager[mapCfg.container] === "function" ? manager[mapCfg.container]() : null;
  if (!units || typeof units[mapCfg.each] !== "function") throw new Error("地图单位还没加载完成");
  return { mapCfg, holder, core, units };
}

/** 当前地图里的怪物单位对象列表（用于判断重进地图后怪物是否换了一批）。 */
function monsterObjectList(): any[] {
  const out: any[] = [];
  try {
    const { mapCfg, units } = mapRuntime();
    const u = mapCfg.unit;
    units[mapCfg.each]((_i: number, unit: any) => {
      if (!unit) return false;
      if (typeof unit[u.monster] === "function" && unit[u.monster]() !== true) return false;
      out.push(unit);
      return false;
    });
  } catch (_) {
    /* ignore */
  }
  return out;
}

function livingMonsterCount(): number {
  try {
    const { mapCfg, units } = mapRuntime();
    const u = mapCfg.unit;
    let n = 0;
    units[mapCfg.each]((_i: number, unit: any) => {
      if (!unit) return false;
      if (typeof unit[u.monster] === "function" && unit[u.monster]() !== true) return false;
      if (typeof unit[u.dead] === "function" && unit[u.dead]()) return false;
      n += 1;
      return false;
    });
    return n;
  } catch (_) {
    return -1;
  }
}

function monsterProbe(name: string): { found: boolean; error: boolean; x: number; y: number; hp: number | null } {
  const empty = { found: false, error: false, x: 0, y: 0, hp: null as number | null };
  try {
    const { mapCfg, units } = mapRuntime();
    const u = mapCfg.unit;
    const want = String(name || "");
    if (!want) return empty;
    let exact: any = null;
    let partial: any = null;
    units[mapCfg.each]((_i: number, unit: any) => {
      if (!unit) return false;
      if (typeof unit[u.monster] === "function" && unit[u.monster]() !== true) return false;
      const point = unit[u.point] || {};
      const label = String(point.name || "");
      if (!label) return false;
      const hit = label === want;
      if (!hit && label.indexOf(want) < 0) return false;
      let hp: number | null = null;
      try {
        const hpKey = rn(currentMap(), "VTGJ");
        if (typeof unit[hpKey] === "function") hp = unit[hpKey]();
      } catch (_) {
        hp = null;
      }
      const row = {
        name: label,
        x: Math.round(Number(unit[u.x]) || 0),
        y: Math.round(Number(unit[u.y]) || 0),
        hp: hp !== null && Number.isFinite(hp) ? Math.round(hp) : null,
      };
      if (hit) {
        exact = row;
        return true;
      }
      if (!partial) partial = row;
      return false;
    });
    const row = exact || partial;
    return row ? { found: true, error: false, x: row.x, y: row.y, hp: row.hp } : empty;
  } catch (_) {
    return { found: false, error: true, x: 0, y: 0, hp: null };
  }
}

async function waitStop(ms: number): Promise<void> {
  await sleep(ms);
}

async function teleportTo(tx: number, ty: number): Promise<boolean> {
  const arrive = 280;
  let last: { x: number; y: number } | null = null;
  try {
    last = teamLeaderSpot();
  } catch (_) {
    last = null;
  }
  if (last && Math.hypot(last.x - tx, last.y - ty) <= arrive) return true;
  const deadline = now() + 12000;
  let stalled = 0;
  for (let hop = 0; hop < 80 && state.running && now() < deadline; hop += 1) {
    let sent = true;
    try {
      dropLoading();
      teleportNoFx(tx, ty);
    } catch (_) {
      sent = false;
    }
    if (!sent) break;
    let pos: { x: number; y: number } | null = last;
    let moved = false;
    for (let i = 0; i < 16; i += 1) {
      await waitStop(40);
      if (!state.running) return false;
      try {
        pos = teamLeaderSpot();
      } catch (_) {
        pos = null;
      }
      if (pos) {
        if (Math.hypot(pos.x - tx, pos.y - ty) <= arrive) return true;
        if (last && (Math.abs(pos.x - last.x) > 8 || Math.abs(pos.y - last.y) > 8)) {
          moved = true;
          break;
        }
      }
    }
    if (pos === null) {
      stalled += 1;
      if (stalled >= 3) break;
      continue;
    }
    if (last) {
      const step = Math.hypot(pos.x - last.x, pos.y - last.y);
      stalled = step < 12 ? stalled + 1 : 0;
    }
    last = pos;
    if (stalled >= 4) break;
    if (!moved && Math.hypot(pos.x - tx, pos.y - ty) > arrive) break;
  }
  try {
    const p = teamLeaderSpot();
    return Boolean(p && Math.hypot(p.x - tx, p.y - ty) <= arrive + 120);
  } catch (_) {
    return false;
  }
}

async function killMonster(name: string, timeout = 40): Promise<boolean> {
  state.action = `闪现打「${name}」…`;
  pushState();
  const deadline = now() + Math.max(5, timeout) * 1000;
  let probe = monsterProbe(name);
  let seen = false;
  for (let i = 0; i < 4; i += 1) {
    if (!state.running) return false;
    if (probe.found) {
      seen = true;
      break;
    }
    if (probe.error) break;
    await waitStop(150);
    probe = monsterProbe(name);
    if (probe.error) break;
  }
  if (!seen) {
    state.action = `没找到「${name}」（可能已经死了）`;
    pushState();
    return false;
  }
  let lastTeleport = 0;
  while (state.running && now() < deadline) {
    if (probe.error) {
      probe = monsterProbe(name);
      if (probe.error) {
        await waitStop(100);
        continue;
      }
    }
    if (!probe.found) {
      state.kills += 1;
      state.action = `「${name}」已死亡，下一只`;
      pushState();
      return true;
    }
    if (probe.hp !== null && probe.hp <= 0) {
      state.kills += 1;
      state.action = `「${name}」HP 归零，下一只`;
      pushState();
      return true;
    }
    const tx = probe.x;
    const ty = probe.y;
    let dist: number | null = null;
    try {
      const p = teamLeaderSpot();
      if (p) dist = Math.hypot(p.x - tx, p.y - ty);
    } catch (_) {
      dist = null;
    }
    const first = lastTeleport === 0;
    const tooFar = dist === null || dist > (first ? 300 : 600);
    if ((tx || ty) && tooFar && now() - lastTeleport > 700) {
      await teleportTo(tx, ty);
      lastTeleport = now();
    }
    await waitStop(80);
    probe = monsterProbe(name);
  }
  state.action = `「${name}」超时未死，先打下一只`;
  pushState();
  return false;
}

async function reloadMap(): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!state.running) return false;
    let mapCfg: any;
    let holder: any;
    try {
      const ctx = mapRuntime();
      mapCfg = ctx.mapCfg;
      holder = ctx.holder;
    } catch (_) {
      await waitStop(300);
      continue;
    }
    const st = holder[mapCfg.state];
    const mapId = st && st[mapCfg.mapId];
    if (!mapId) {
      await waitStop(300);
      continue;
    }
    const beforeCore = holder[mapCfg.core];
    const beforeUnits = monsterObjectList();
    let raw: any = null;
    let restoreTransition: (() => void) | null = null;
    try {
      raw = holder[mapCfg.enter](mapId);
      // 重进地图期间把过场加载页压透明并加速动画，避免弹出地图加载界面
      try {
        restoreTransition = fastTransitionWhile(raw);
      } catch (_) {
        restoreTransition = null;
      }
    } catch (_) {
      await waitStop(250);
      continue;
    }
    let settled = false;
    let result: boolean | null = null;
    try {
      if (raw && typeof raw.then === "function") {
        raw.then(
          (value: any) => {
            result = value === true;
            settled = true;
          },
          () => {
            result = false;
            settled = true;
          },
        );
      }
    } catch (_) {
      /* ignore */
    }
    const t0 = now();
    let sawLoading = false;
    // 游戏有时重进后不换 core、也没置加载标记，但怪物单位已经换成新的一批：
    // 轮询怪物对象是否换新 + core/加载标记，任意一个信号出现就算刷新成功。
    while (state.running && now() - t0 < 6000) {
      await waitStop(80);
      let coreChanged = false;
      try {
        coreChanged = holder[mapCfg.core] !== beforeCore;
      } catch (_) {
        coreChanged = false;
      }
      if (coreChanged) {
        if (restoreTransition) restoreTransition();
        return true;
      }
      let loading = false;
      try {
        const cur = holder[mapCfg.state];
        loading = Boolean(cur && cur[mapCfg.loading || "MAOP"]);
      } catch (_) {
        loading = false;
      }
      if (loading) sawLoading = true;
      if (sawLoading && !loading && now() - t0 > 300) {
        if (restoreTransition) restoreTransition();
        return true;
      }
      const currentUnits = monsterObjectList();
      if (currentUnits.length > 0 && currentUnits.some((unit) => beforeUnits.indexOf(unit) < 0)) {
        if (restoreTransition) restoreTransition();
        return true;
      }
      if (settled && result === false) break;
    }
    if (restoreTransition) restoreTransition();
    await waitStop(200);
  }
  return false;
}

async function runLoop() {
  const token = ++state.runToken;
  const selectedRoutes = () => ROUTE.filter((item) => state.selected.includes(item.name));
  while (state.running && token === state.runToken) {
    const routes = selectedRoutes();
    if (!routes.length) {
      finish("请至少勾选一只怪物");
      return;
    }
    for (const target of routes) {
      if (!state.running || token !== state.runToken) return;
      state.action = `瞬移到 ${target.name} (${target.x},${target.y})…`;
      pushState();
      await teleportTo(target.x, target.y);
      if (!state.running || token !== state.runToken) return;
      await killMonster(target.name, 40);
    }
    if (!state.running || token !== state.runToken) return;
    state.action = "全部清完，刷新地图…";
    pushState();
    const ok = await reloadMap();
    if (!ok) {
      state.action = "刷新地图未生效，继续尝试…";
      pushState();
      await waitStop(500);
    } else {
      suppressLanding(1500);
    }
    pushState();
  }
}

function finish(reason: string) {
  state.running = false;
  state.stopReason = reason;
  state.action = reason;
  stopGoldTimer();
  pushState(true);
}

function stop(reason?: string) {
  state.runToken += 1;
  state.running = false;
  state.stopReason = reason || "已手动停止";
  state.action = state.stopReason;
  stopGoldTimer();
  pushState(true);
  return snapshot();
}

/* ------------------------------ 金币统计 ------------------------------ */

let goldLabelComp: any = null;

function findGoldLabel(mapCfg: any): any {
  try {
    const cc = w.cc;
    if (!cc || !cc.director) return null;
    const root = cc.director.getScene();
    if (!root) return null;
    if (goldLabelComp && (goldLabelComp.isValid === undefined || goldLabelComp.isValid)
      && goldLabelComp.node && String(goldLabelComp.node.name) === (mapCfg.gold.label || "NumberLabel")) {
      let p = goldLabelComp.node.parent;
      while (p) {
        if (p.name === mapCfg.gold.node) return goldLabelComp;
        p = p.parent;
      }
    }
    let host: any = null;
    const stack: any[] = [root];
    while (stack.length) {
      const node = stack.pop();
      if (node && node.name === mapCfg.gold.node) {
        host = node;
        break;
      }
      const children = node.children || [];
      for (let i = 0; i < children.length; i += 1) stack.push(children[i]);
    }
    if (!host) return null;
    const queue: any[] = [host];
    let fallback: any = null;
    while (queue.length) {
      const node = queue.shift();
      const comps = node._components || [];
      for (const comp of comps) {
        let text: any;
        try {
          text = comp && comp.string;
        } catch (_) {
          continue;
        }
        if (typeof text !== "string") continue;
        if (node.name === mapCfg.gold.label) {
          goldLabelComp = comp;
          return comp;
        }
        if (!fallback && text) fallback = comp;
      }
      const children = node.children || [];
      for (const child of children) queue.push(child);
    }
    goldLabelComp = fallback;
    return fallback;
  } catch (_) {
    return null;
  }
}

function parseAmount(text: string): number | null {
  const cleaned = String(text || "").replace(/[,\s]/g, "");
  const match = cleaned.match(/([0-9]+(?:\.[0-9]+)?)([^0-9.]?)/);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  const unit = (match[2] || "").toLowerCase();
  let scale = 1;
  if (unit === "千" || unit === "k") scale = 1e3;
  else if (unit === "万" || unit === "w") scale = 1e4;
  else if (unit === "亿") scale = 1e8;
  else if (unit === "m") scale = 1e6;
  return Math.round(base * scale);
}

function sampleGold() {
  try {
    const map = currentMap();
    const mcfg = map && map.map;
    let value: number | null = null;
    if (mcfg && mcfg.gold) {
      const label = findGoldLabel(mcfg);
      if (label) value = parseAmount(String(label.string || ""));
    }
    // HUD 读不到时用背包余额接口兜底（和抽卡页同一套 AUJP/PKQL）
    if (value === null) {
      try {
        const g = map && map.gacha;
        if (g && g.refresh) {
          const mod = w.System && typeof w.System.get === "function" ? w.System.get(g.holderModule) : null;
          const holder = mod && g.holder ? mod[g.holder] : null;
          const svc = holder && holder[g.refresh.balanceService];
          const read = svc && svc[g.refresh.balance];
          if (typeof read === "function") {
            const n = Number(read.call(svc, g.refresh.goldPid || 1));
            if (Number.isFinite(n)) value = n;
          }
        }
      } catch (_) {
        /* ignore */
      }
    }
    if (value === null) return;
    state.gold = value;
    if (state.running) {
      if (state.lastGold !== null && value > state.lastGold) state.earned += value - state.lastGold;
      state.lastGold = value;
    }
  } catch (_) {
    /* ignore */
  }
}

function stopGoldTimer() {
  if (state.goldTimer) {
    clearInterval(state.goldTimer);
    state.goldTimer = 0;
  }
}

function startGoldTimer() {
  stopGoldTimer();
  state.goldTimer = window.setInterval(() => {
    try {
      sampleGold();
      pushState();
    } catch (_) {
      /* ignore */
    }
  }, 500);
}

/* ------------------------------ 对外状态与控制 ------------------------------ */

function snapshot(): FastFarmPayload {
  const elapsedSec = state.running && state.startedAt ? Math.max(0, (now() - state.startedAt) / 1000) : 0;
  return {
    running: state.running,
    action: state.action,
    error: state.error,
    stopReason: state.stopReason,
    selected: state.selected.slice(),
    kills: state.kills,
    gold: state.gold,
    earned: state.earned,
    elapsedSec,
    goldRate: elapsedSec > 0 ? Math.round((state.earned / elapsedSec) * 3600) : 0,
    build: detectBuild(),
  };
}

let lastSig = "";
let lastPushAt = 0;

function pushState(force = false): void {
  const payload = snapshot();
  const sig = JSON.stringify({
    ...payload,
    elapsedSec: Math.floor(payload.elapsedSec / 5),
    goldRate: Math.round(payload.goldRate / 100),
  });
  const t = now();
  if (!force && sig === lastSig && t - lastPushAt < 700) return;
  lastSig = sig;
  lastPushAt = t;
  reportFastFarm(payload);
}

function start(opts: any): FastFarmPayload {
  try {
    const raw = opts && Array.isArray(opts.monsters) ? opts.monsters : [];
    const valid = ROUTE.map((item) => item.name).filter((name) => raw.includes(name));
    const selected = valid.length ? valid : ROUTE.map((item) => item.name);
    state.selected = selected;
    state.error = "";
    state.stopReason = "";
    state.kills = 0;
    state.earned = 0;
    state.gold = null;
    state.lastGold = null;
    // 确认当前在地图里
    mapRuntime();
    state.startedAt = now();
    state.running = true;
    state.action = "开始极速快乐刷金币…";
    sampleGold();
    state.lastGold = state.gold;
    startGoldTimer();
    pushState(true);
    void runLoop().catch((cause) => {
      state.error = msgOf(cause);
      finish("刷金币异常：" + state.error);
    });
  } catch (cause) {
    state.error = msgOf(cause);
    state.running = false;
    state.stopReason = state.error;
    state.action = state.error;
    pushState(true);
  }
  return snapshot();
}

function bootstrap(): void {
  if (w.__bailianFastFarm) {
    try {
      w.__bailianFastFarm.dispose();
    } catch (_) {
      /* ignore */
    }
  }
  w.__bailianFastFarm = {
    start,
    stop,
    snapshot,
    dispose: () => {
      state.running = false;
      state.runToken += 1;
      stopGoldTimer();
    },
  };
  window.setInterval(() => {
    try {
      if (!state.running) {
        // 未开始时也持续读取当前金币，工具页「当前金币」不用等点开始才显示
        sampleGold();
        pushState();
      }
    } catch (_) {
      /* ignore */
    }
  }, 1500);
  window.addEventListener("pagehide", () => {
    state.running = false;
    state.runToken += 1;
    stopGoldTimer();
  });
  pushState(true);
}

bootstrap();

export {};
