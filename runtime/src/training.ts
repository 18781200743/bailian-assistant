/**
 * 训练营自动升级（普通训练 + 进阶训练）
 *
 * 只要当前可升级节点的材料足够，就自动调用游戏训练营升级逻辑（和手动点节点同一套接口），
 * 材料不足时持续等待，材料够了自动继续升级。
 */

import { reportTraining, type TrainingPayload } from "./host";
import { detectBuild, mappingForBuild, msgOf } from "./util";

const w = window as unknown as Window & Record<string, any>;
const now = () => Date.now();

const state = {
  enabled: false,
  busy: false,
  action: "已关闭",
  error: "",
  upgrades: 0,
  normalLevel: 0,
  advancedLevel: 0,
  build: "",
  cooldownUntil: 0,
  needRefresh: true,
  disposed: false,
};

let stepTimer = 0;
let pushTimer = 0;
let stepping = false;

function conf(): any {
  const build = detectBuild();
  state.build = build;
  const entry = build ? mappingForBuild(build) : null;
  return entry && entry.training ? entry.training : null;
}

function holderOf(t: any): any {
  // System.get 必须带着 this 调用
  const system = w.System;
  const mod = system && typeof system.get === "function" ? system.get(t.holderModule) : null;
  return mod && mod[t.holder];
}

function num(value: any): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function readLevels(model: any, t: any): void {
  try {
    state.normalLevel = num(model[t.normalLevel]);
  } catch (_) {
    /* ignore */
  }
  try {
    state.advancedLevel = num(model[t.advancedLevel]);
  } catch (_) {
    /* ignore */
  }
}

function readField(obj: any, key: string): any {
  if (!obj) return undefined;
  const value = obj[key];
  return typeof value === "function" ? value.call(obj) : value;
}

function costOf(svc: any, t: any, id: number, advanced: boolean): { itemId: number; amount: number } | null {
  try {
    const cost = svc[t.cost](id, advanced);
    if (!cost) return null;
    const itemId = num(readField(cost, t.costItemId));
    const amount = num(readField(cost, t.costAmount));
    return { itemId, amount };
  } catch (_) {
    return null;
  }
}

function balanceOf(inv: any, t: any, itemId: number): number {
  try {
    if (!inv || typeof inv[t.balance] !== "function") return 0;
    return num(inv[t.balance](itemId));
  } catch (_) {
    return 0;
  }
}

interface Pick {
  id: number;
  advanced: boolean;
  row: number;
}

/** 找出当前可升级且材料足够的节点（普通节点与进阶节点都检查）。 */
function pickUpgrade(model: any, svc: any, inv: any, t: any): Pick | null {
  const rows = Array.isArray(model[t.rows]) ? model[t.rows] : [];
  const candidates: Pick[] = [];
  const seen = new Set<string>();
  const pushCandidate = (id: number, advanced: boolean, row: number): void => {
    if (!(id > 0)) return;
    const key = (advanced ? "a" : "n") + id;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ id, advanced, row });
  };

  let curNormal = 0;
  let curAdvanced = 0;
  try {
    curNormal = num(model[t.normalLevel]);
  } catch (_) {
    /* ignore */
  }
  try {
    curAdvanced = num(model[t.advancedLevel]);
  } catch (_) {
    /* ignore */
  }

  let nextNormal: Pick | null = null;
  let nextAdvanced: Pick | null = null;
  for (const row of rows) {
    if (!row) continue;
    const rowLevel = num(row[t.rowLevel]);
    // 注意：不要用 row.QWUH 过滤行！游戏里高阶行的 QWUH 会被进阶训练进度影响，
    // 普通训练的下一节点可能在 QWUH=false 的行里，过滤掉会误报“材料不足”。
    const cells = Array.isArray(row[t.cells]) ? row[t.cells] : [];
    for (const cell of cells) {
      if (!cell) continue;
      const id = num(cell[t.cellId]);
      if (!(id > 0)) continue;
      if (cell[t.cellUnlocked] && !cell[t.cellOwned]) {
        pushCandidate(id, Boolean(cell[t.cellAdvanced]), rowLevel);
      }
      if (id > curNormal && (!nextNormal || id < nextNormal.id)) {
        nextNormal = { id, advanced: false, row: rowLevel };
      }
    }
    const advCell = row[t.rowAdvanced];
    if (advCell) {
      const advId = num(advCell[t.cellId]);
      if (advId > 0) {
        if (advCell[t.cellUnlocked] && !advCell[t.cellOwned]) {
          pushCandidate(advId, true, rowLevel);
        }
        if (advId > curAdvanced && (!nextAdvanced || advId < nextAdvanced.id)) {
          nextAdvanced = { id: advId, advanced: true, row: rowLevel };
        }
      }
    }
  }

  // 兜底：只有游戏节点状态标记完全没刷新出来时，才按当前进度找下一级节点
  if (!candidates.length) {
    if (nextNormal) pushCandidate(nextNormal.id, nextNormal.advanced, nextNormal.row);
    if (nextAdvanced) pushCandidate(nextAdvanced.id, nextAdvanced.advanced, nextAdvanced.row);
  }

  for (const pick of candidates) {
    const cost = costOf(svc, t, pick.id, pick.advanced);
    if (!cost) continue;
    // amount 为 0 视为免费/无需材料
    if (cost.amount <= 0) return pick;
    if (balanceOf(inv, t, cost.itemId) >= cost.amount) return pick;
  }
  return null;
}

async function step(): Promise<void> {
  if (!state.enabled || state.disposed || stepping) return;
  if (now() < state.cooldownUntil) return;
  const t = conf();
  if (!t) {
    state.error = "当前游戏版本尚未适配训练营自动升级";
    state.action = state.error;
    pushState();
    return;
  }
  let svc: any;
  let inv: any;
  let model: any;
  try {
    const H = holderOf(t);
    if (!H) throw new Error("游戏模块尚未就绪");
    svc = H[t.service];
    inv = H[t.inventory];
    if (!svc || typeof svc[t.upgrade] !== "function") throw new Error("训练营服务尚未就绪");
    if (typeof svc[t.cost] !== "function") throw new Error("训练营配置尚未就绪");
    model = svc[t.model];
    if (!model) throw new Error("训练营数据尚未加载");
  } catch (cause) {
    state.error = msgOf(cause);
    state.action = "等待进入游戏加载训练营…";
    state.needRefresh = true;
    pushState();
    return;
  }

  stepping = true;
  state.busy = true;
  try {
    if (state.needRefresh) {
      state.needRefresh = false;
      try {
        if (typeof svc[t.refresh] === "function") await svc[t.refresh]();
      } catch (_) {
        /* ignore: 下面照常按现有模型尝试 */
      }
      model = svc[t.model] || model;
      if (!model) throw new Error("训练营数据尚未加载");
    }

    readLevels(model, t);
    const pick = pickUpgrade(model, svc, inv, t);
    if (!pick) {
      state.error = "";
      if (state.enabled) state.action = "材料不足，等待中…";
      pushState();
      return;
    }

    const ok = await svc[t.upgrade](pick.id, pick.advanced);
    readLevels(model, t);
    if (ok) {
      state.upgrades += 1;
      state.error = "";
      if (state.enabled) state.action = `已自动升级（累计 ${state.upgrades} 次）`;
      pushState(true);
    } else {
      state.error = "升级请求未成功，稍后重试";
      if (state.enabled) state.action = "升级受阻，重新同步数据…";
      state.needRefresh = true;
      state.cooldownUntil = now() + 5000;
      pushState(true);
    }
  } catch (cause) {
    state.error = msgOf(cause);
    if (state.enabled) state.action = "升级异常，稍后重试";
    state.needRefresh = true;
    state.cooldownUntil = now() + 5000;
    pushState(true);
  } finally {
    stepping = false;
    state.busy = false;
  }
}

function snapshot(): TrainingPayload {
  return {
    enabled: state.enabled,
    busy: state.busy,
    action: state.action,
    error: state.error,
    upgrades: state.upgrades,
    normalLevel: state.normalLevel,
    advancedLevel: state.advancedLevel,
    build: detectBuild(),
  };
}

let lastSig = "";
let lastPushAt = 0;

function pushState(force = false): void {
  const payload = snapshot();
  const sig = JSON.stringify({ ...payload, busy: false });
  const t = now();
  if (!force && sig === lastSig && t - lastPushAt < 700) return;
  lastSig = sig;
  lastPushAt = t;
  reportTraining(payload);
}

function configure(raw: any): void {
  if (!raw || typeof raw !== "object") return;
  if (raw.enabled !== undefined) {
    const on = Boolean(raw.enabled);
    const was = state.enabled;
    state.enabled = on;
    if (on) {
      if (!was) {
        state.error = "";
        state.action = "正在开启自动升级…";
        state.needRefresh = true;
        state.cooldownUntil = 0;
      }
      void step();
    } else {
      state.action = "已关闭";
      state.error = "";
    }
    pushState(true);
  }
}

function dispose(): void {
  state.disposed = true;
  state.enabled = false;
  state.busy = false;
  if (stepTimer) clearInterval(stepTimer);
  if (pushTimer) clearInterval(pushTimer);
  stepTimer = 0;
  pushTimer = 0;
}

function bootstrap(): void {
  if (w.__bailianTraining) {
    try {
      w.__bailianTraining.dispose();
    } catch (_) {
      /* ignore */
    }
  }
  state.disposed = false;
  w.__bailianTraining = {
    configure,
    snapshot,
    dispose,
    step,
  };
  try {
    const invoke = w.__TAURI__?.core?.invoke || w.__TAURI_INTERNALS__?.invoke;
    if (typeof invoke === "function") {
      Promise.resolve(invoke("get_training_config")).then(
        (cfg: any) => {
          if (cfg && typeof cfg === "object") configure(cfg);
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
  stepTimer = window.setInterval(() => {
    try {
      void step();
    } catch (_) {
      /* ignore */
    }
  }, 900);
  pushTimer = window.setInterval(() => {
    try {
      pushState();
    } catch (_) {
      /* ignore */
    }
  }, 1500);
  window.addEventListener("pagehide", dispose);
  pushState(true);
}

bootstrap();

export {};
