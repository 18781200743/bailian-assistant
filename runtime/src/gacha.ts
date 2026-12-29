/**
 * 抽卡（英雄招募）运行时：直连游戏酒馆招募服务，按旧版助手流程抽/放弃。
 * 映射来自 assist_mapping.json 的 gacha 段。
 */

import { reportGacha, type GachaPayload } from "./host";
import { detectBuild, mappingForBuild, msgOf } from "./util";
import { currentMap } from "./revive";

const w = window as unknown as Window & Record<string, any>;
const now = () => Date.now();

interface Candidate {
  heroId: number;
  name: string;
  quality: number;
  selected: boolean;
}

const state = {
  running: false,
  refreshing: false,
  action: "",
  error: "",
  stopReason: "",
  lastHero: null as { id: number; name: string; quality: number } | null,
  stats: { draws: 0, kept: 0, abandoned: 0, refreshes: 0, greenSpent: 0, redAppear: 0 },
  records: Object.create(null) as Record<string, { id: number; name: string; quality: number; count: number }>,
  counters: Object.create(null) as Record<string, { appear: number; hit: number }>,
  poolKey: "",
  opts: {
    targets: [] as number[],
    keepQuality: 6,
    maxDraws: 0,
    delayMs: 1200,
    turbo: false,
    refresh: false,
    maxGreen: 0,
    maxBet: true,
    alwaysAbandon: false,
  },
  waitKey: "",
  waitUntil: 0,
  waitSince: 0,
  timer: 0,
  run: 0,
  busySince: 0,
};

/** 给游戏接口调用加超时，避免请求挂起导致整个抽卡流程卡死。 */
function withTimeout<T>(value: any, ms: number, label: string): Promise<T> {
  if (!value || typeof value.then !== "function") return Promise.resolve(value as T);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(label + "超时（" + Math.round(ms / 1000) + " 秒无响应）"));
    }, ms);
    Promise.resolve(value).then(
      (result: T) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(result);
      },
      (cause: unknown) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        reject(cause);
      },
    );
  });
}

function cfg(): any {
  const build = detectBuild();
  const entry = build ? mappingForBuild(build) : null;
  const g = entry && entry.gacha;
  if (!g) throw new Error("当前版本还没有抽卡映射，需要更新映射表");
  return g;
}

function holder(g: any): any {
  const system = w.System;
  const mod = system && typeof system.get === "function" ? system.get(g.holderModule) : null;
  const H = mod && mod[g.holder];
  if (!H) throw new Error("游戏模块尚未就绪，请重新打开招募界面");
  return H;
}

function service(g: any): any {
  const svc = holder(g)[g.service];
  if (!svc) throw new Error("招募服务尚未就绪，请重新打开招募界面");
  return svc;
}

function busy(svc: any, g: any): boolean {
  return (g.busy || []).some((k: string) => svc[k]);
}

function findView(g: any): any {
  try {
    const cc = w.cc;
    const scene = cc && cc.director && cc.director.getScene && cc.director.getScene();
    if (!scene) return null;
    const stack: any[] = [scene];
    while (stack.length) {
      const n = stack.pop();
      if (!n || n.activeInHierarchy === false) continue;
      const comps = n.components || n._components || [];
      for (let i = 0; i < comps.length; i += 1) {
        const c = comps[i];
        if (c && c[g.view.model] && c[g.view.candidates]) return c;
      }
      const ch = n.children || [];
      for (let j = 0; j < ch.length; j += 1) stack.push(ch[j]);
    }
  } catch (_) {
    /* ignore */
  }
  return null;
}

function heroCatalog(g: any): Map<number, number> {
  const out = new Map<number, number>();
  try {
    const H = holder(g);
    const h = g.hero;
    const yx = H[h.service];
    const model = yx && yx[h.model];
    const list = model && model[h.list];
    if (list && typeof list.forEach === "function") {
      list.forEach((m: any, k: any) => {
        const id = Number(k);
        const quality = Number(m && m[h.quality]);
        if (Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(quality)) out.set(id, quality);
      });
    }
  } catch (_) {
    /* ignore */
  }
  return out;
}

function heroNames(g: any): Record<string, string> {
  if (g.__names) return g.__names;
  let table: Record<string, string> = {};
  try {
    const system = w.System;
    const mod = system && typeof system.get === "function" ? system.get(g.hero.i18nModule) : null;
    table = (mod && mod[g.hero.i18nExport]) || {};
  } catch (_) {
    table = {};
  }
  g.__names = table;
  return table;
}

const HERO_NAME_FALLBACK: Record<number, string> = {
  84007: "敖丙", 84008: "雅丽娜", 84013: "乌瑟尔", 84016: "卡卡西",
  84017: "达斯坦", 84018: "杜康", 85001: "李白", 85002: "玛法里奥",
  82005: "莱特宁", 83003: "王昭君", 83027: "史矛革", 83030: "卡尔",
  83031: "吉尔", 84003: "亚瑟", 84005: "缘壹", 84009: "拉斐尔",
  84011: "谢必安", 84014: "莉娜", 84019: "甘道夫",
};

function heroName(id: number, g: any): string {
  const table = heroNames(g);
  const full = table[g.hero.namePrefix + id];
  if (typeof full === "string" && full) {
    const parts = full.split(/[·・－\-]/);
    return String(parts[parts.length - 1] || full).trim();
  }
  return HERO_NAME_FALLBACK[Number(id)] || "";
}

function heroInfo(id: number, g: any): { id: number; name: string; quality: number } {
  const heroId = Number(id) || 0;
  const quality = heroCatalog(g).get(heroId) || 0;
  const name = heroName(heroId, g);
  return { id: heroId, name: name || "英雄 " + heroId, quality };
}

function resolveTargets(raw: any[], g: any): number[] {
  const ids: number[] = [];
  const names: string[] = [];
  for (const item of raw || []) {
    const text = String(item === undefined || item === null ? "" : item).trim();
    if (!text) continue;
    if (/^\d+$/.test(text)) ids.push(Number(text));
    else names.push(text);
  }
  if (names.length) {
    const table = heroNames(g);
    const prefix = g.hero.namePrefix;
    for (const [id] of heroCatalog(g)) {
      const full = String(table[prefix + id] || "");
      const short = heroName(id, g);
      if (!full) continue;
      if (names.some((n) => n === full || n === short || full.endsWith(n) || short === n)) ids.push(id);
    }
  }
  return [...new Set(ids.filter((n) => Number.isSafeInteger(n) && n > 0))];
}

function isTarget(hero: { id: number; quality: number } | null, opts: typeof state.opts): boolean {
  if (!hero) return false;
  if (opts.keepQuality > 0 && hero.quality >= opts.keepQuality) return true;
  return (opts.targets || []).indexOf(hero.id) >= 0;
}

function poolHasTarget(candidates: Candidate[], g: any): boolean {
  return candidates.some((item) => {
    if (item.selected) return false;
    const hero = heroInfo(item.heroId, g);
    return isTarget(hero, state.opts);
  });
}

function refreshMode(g: any, svc: any, contextId: number): number {
  const r = g.refresh;
  try {
    const H = holder(g);
    const enums = H[r.enums];
    const freeRoot = enums && enums[r.freeRoot];
    const sceneId = freeRoot ? (contextId === 0 ? freeRoot[r.normalScene] : freeRoot[r.activityScene]) : null;
    const adService = H[r.adService];
    const scene = adService && typeof adService[r.query] === "function" ? adService[r.query](sceneId) : null;
    if (scene) {
      const canFree = typeof scene[r.available] === "function" && scene[r.available]();
      if (canFree) {
        let watched = false;
        try {
          watched = typeof scene[r.watchedFlag] === "function" && Boolean(scene[r.watchedFlag]());
        } catch (_) {
          /* ignore */
        }
        try {
          if (!watched && H[r.alreadyService] && enums && enums[r.trie]
            && typeof H[r.alreadyService][r.alreadyMethod] === "function") {
            watched = Boolean(H[r.alreadyService][r.alreadyMethod](enums[r.trie][r.trieValue]));
          }
        } catch (_) {
          /* ignore */
        }
        try {
          if (!watched && H[r.alreadyService2] && typeof H[r.alreadyService2][r.alreadyMethod2] === "function") {
            watched = Boolean(H[r.alreadyService2][r.alreadyMethod2]());
          }
        } catch (_) {
          /* ignore */
        }
        if (watched) return r.modes.free;
        try {
          if (typeof scene[r.adKeyong] === "function" && scene[r.adKeyong]()
            && typeof scene[r.adPlay] === "function") {
            scene[r.adPlay]();
            return r.modes.free;
          }
        } catch (_) {
          /* ignore */
        }
      }
    }
  } catch (_) {
    /* ignore */
  }
  if (!(state.opts.maxGreen > 0)) return 0;
  try {
    const price = svc[r.price](contextId);
    const amount = Number(price && price.num);
    if (Number(price && price.pid) !== Number(r.greenPid) || !Number.isSafeInteger(amount) || amount < 0) return 0;
    if (state.stats.greenSpent + amount > state.opts.maxGreen) return 0;
    return r.modes.paid;
  } catch (_) {
    return 0;
  }
}

function heroes(): Array<{ id: number; name: string; quality: number }> {
  const g = cfg();
  const out: Array<{ id: number; name: string; quality: number }> = [];
  heroCatalog(g).forEach((quality, id) => {
    if (quality < 5) return;
    out.push({ id, name: heroName(id, g) || String(id), quality });
  });
  return out.sort((a, b) => b.quality - a.quality || a.id - b.id);
}

function pool(): any {
  try {
    const g = cfg();
    const view = findView(g);
    if (!view) throw new Error("请先打开酒馆/招募界面");
    const model = view[g.view.model];
    if (!model) throw new Error("招募面板数据尚未就绪");
    const list = model[g.model.list] || [];
    const heroesOut = list.map((item: any) => {
      const id = Number(item[g.model.candidateHero]);
      const hero = heroInfo(id, g);
      return { id, name: hero.name, quality: hero.quality, selected: item[g.model.selected] === true };
    });
    return { ok: true, contextId: model[g.model.contextId], bet: model[g.model.bet], heroes: heroesOut };
  } catch (cause) {
    return { ok: false, reason: msgOf(cause), heroes: [] };
  }
}

function refreshView(view: any, g: any): void {
  try {
    const c = view[g.view.candidates];
    const m = g.viewMethods;
    if (c && typeof c[m.refreshList] === "function") c[m.refreshList]();
    if (c && typeof c[m.refreshPanel] === "function") {
      const p = c[m.refreshPanel]();
      if (p && typeof p.then === "function") p.catch(() => {});
    }
    if (c && typeof c[m.refreshPity] === "function") c[m.refreshPity](view[g.view.model]);
    if (typeof view[m.updatePanel] === "function") view[m.updatePanel]();
    const model = view[g.view.model];
    if (typeof view[m.available] === "function" && model) {
      const ok = view[m.available]();
      if (typeof view[m.btnA] === "function") view[m.btnA](ok);
      if (typeof view[m.btnB] === "function") view[m.btnB](ok);
      if (typeof view[m.btnC] === "function") view[m.btnC](ok);
    }
  } catch (_) {
    /* ignore */
  }
}

function stop(reason?: string): void {
  state.running = false;
  state.run += 1;
  state.refreshing = false;
  state.busySince = 0;
  state.stopReason = reason || "";
  state.action = reason || "已停止";
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = 0;
  }
  pushState(true);
}

function schedule(delay: number): void {
  if (!state.running) return;
  if (state.timer) clearTimeout(state.timer);
  state.timer = window.setTimeout(() => {
    state.timer = 0;
    tick();
  }, state.opts.turbo ? Math.max(20, delay) : Math.max(200, delay));
}

async function step(): Promise<void> {
  const token = state.run;
  const alive = () => state.running && token === state.run;
  const g = cfg();
  const svc = service(g);
  if (busy(svc, g)) {
    if (!state.busySince) state.busySince = now();
    if (now() - state.busySince > 10000) {
      state.busySince = 0;
      throw new Error("游戏一直处于招募忙碌状态，请关闭并重新打开酒馆/招募界面");
    }
    state.action = "等待游戏执行其他招募…";
    return;
  }
  state.busySince = 0;
  const view = findView(g);
  if (!view) throw new Error("请先打开酒馆/招募界面");
  const model = view[g.view.model];
  if (!model) throw new Error("招募面板数据尚未就绪");
  const contextId = model[g.model.contextId];
  const bet = model[g.model.bet];
  if (!Number.isSafeInteger(contextId)) throw new Error("招募池编号无效");
  if (!Number.isSafeInteger(bet) || bet <= 0) throw new Error("招募倍率无效");
  const list = model[g.model.list];
  if (!Array.isArray(list)) throw new Error("招募候选列表尚未就绪");

  const candidates: Array<{ heroId: number; selected: boolean }> = list.map((item: any) => ({
    heroId: Number(item[g.model.candidateHero]),
    selected: item[g.model.selected] === true,
  }));
  const picked = candidates.find((item) => item.selected);
  const poolKey = contextId + ":" + candidates.map((c) => c.heroId).join(",");

  if (state.waitKey) {
    if (poolKey !== state.waitKey) {
      state.waitKey = "";
      state.waitSince = 0;
    } else if (now() < state.waitUntil) {
      state.action = "等待候选刷新…";
      return;
    } else if (state.waitSince && now() - state.waitSince > 5000) {
      throw new Error("放弃后候选列表长时间没有刷新");
    } else {
      state.action = "等待候选刷新…";
      state.waitUntil = now() + 500;
      return;
    }
  }
  if (poolKey !== state.poolKey) {
    state.poolKey = poolKey;
    for (const item of candidates) {
      if (state.opts.targets.indexOf(item.heroId) < 0) continue;
      const ctr = state.counters[item.heroId] || (state.counters[item.heroId] = { appear: 0, hit: 0 });
      ctr.appear += 1;
    }
    try {
      for (const item of candidates) {
        if (heroInfo(item.heroId, g).quality >= 6) state.stats.redAppear += 1;
      }
    } catch (_) {
      /* ignore */
    }
  }

  if (picked) {
    const hero = heroInfo(picked.heroId, g);
    state.lastHero = hero;
    if (isTarget(hero, state.opts) && !state.opts.alwaysAbandon) {
      state.stats.kept += 1;
      stop("已抽到目标：" + hero.name + "（品级 " + hero.quality + "）");
      return;
    }
    state.action = "放弃 " + hero.name + "…";
    const result = await withTimeout<any>(svc[g.abandon](1, contextId, 0), 12000, "放弃候选");
    if (!alive()) return;
    const rsp = result && (result.rsp || result);
    const code = rsp && rsp[g.response.wrapper] && rsp[g.response.wrapper][g.response.code];
    if (code !== g.response.success) throw new Error("放弃候选失败（回执 " + (code === undefined ? "空" : code) + "）");
    state.stats.abandoned += 1;
    refreshView(view, g);
    if (state.opts.turbo) {
      if (state.waitKey !== poolKey) state.waitSince = now();
      state.waitKey = poolKey;
      state.waitUntil = now() + 700;
    }
    state.action = "放弃 " + hero.name + "，继续抽";
    return;
  }

  if (state.opts.refresh && !poolHasTarget(candidates as Candidate[], g)) {
    const mode = refreshMode(g, svc, contextId);
    if (mode) {
      let price = 0;
      if (mode === g.refresh.modes.paid) {
        try {
          price = Number(svc[g.refresh.price](contextId).num) || 0;
        } catch (_) {
          price = 0;
        }
      }
      state.action = "刷新候选…";
      const rr = await withTimeout<any>(svc[g.refresh.call](mode, contextId, 0), 12000, "刷新候选");
      if (!alive()) return;
      const rrsp = rr && (rr.rsp || rr);
      const rcode = rrsp && rrsp[g.response.wrapper] && rrsp[g.response.wrapper][g.response.code];
      if (rcode !== g.response.success) throw new Error("刷新候选失败（回执 " + (rcode === undefined ? "空" : rcode) + "）");
      state.stats.refreshes += 1;
      state.stats.greenSpent += price;
      refreshView(view, g);
      state.action = (mode === g.refresh.modes.free ? "免费" : "绿钻") + "刷新候选，继续找目标…";
      return;
    }
  }

  if (state.opts.maxDraws > 0 && state.stats.draws >= state.opts.maxDraws) {
    stop("已达到设置的 " + state.opts.maxDraws + " 次抽卡上限");
    return;
  }

  let drawBet = bet;
  if (state.opts.maxBet && typeof svc[g.setBet] === "function") {
    const wantMax = candidates.some((item) => isTarget(heroInfo(item.heroId, g), state.opts));
    svc[g.setBet](contextId, wantMax ? Number.MAX_VALUE : 1);
    drawBet = model[g.model.bet];
    if (!Number.isSafeInteger(drawBet) || drawBet <= 0) throw new Error("招募倍率无效");
  }

  state.action = "抽卡中…";
  const result = await withTimeout<any>(svc[g.draw](contextId, drawBet, 0), 15000, "抽卡");
  if (!alive()) return;
  const rsp = result && (result.rsp || result);
  const code = rsp && rsp[g.response.wrapper] && rsp[g.response.wrapper][g.response.code];
  if (code !== g.response.success) throw new Error("抽卡失败（回执 " + (code === undefined ? "空" : code) + "）");
  state.stats.draws += 1;
  let hitId = 0;
  try {
    hitId = Number(rsp[g.response.hitInfo][g.response.hitModel][g.response.hitHero]) || 0;
  } catch (_) {
    hitId = 0;
  }
  if (hitId) {
    const hero = heroInfo(hitId, g);
    state.lastHero = hero;
    const prev = state.records[hitId];
    state.records[hitId] = {
      id: hitId,
      name: hero.name,
      quality: hero.quality,
      count: (prev ? prev.count : 0) + 1,
    };
    if (state.opts.targets.indexOf(hitId) >= 0) {
      const ctr = state.counters[hitId] || (state.counters[hitId] = { appear: 0, hit: 0 });
      ctr.hit += 1;
    }
    state.action = "抽到 " + hero.name + "（品级 " + hero.quality + "，" + drawBet + " 倍）";
  } else {
    state.action = "抽卡成功，等待候选刷新";
  }
}

function tick(): void {
  if (!state.running) return;
  if (state.refreshing) {
    schedule(state.opts.delayMs);
    return;
  }
  const token = state.run;
  state.refreshing = true;
  Promise.resolve()
    .then(step)
    .catch((cause) => {
      if (!state.running || token !== state.run) return;
      state.error = msgOf(cause);
      stop("抽卡异常：" + state.error);
    })
    .then(() => {
      if (token !== state.run) return;
      state.refreshing = false;
      if (state.running) schedule(state.opts.delayMs);
    });
}

let fragCache = { at: 0, data: {} as Record<string, number> };

/** 每个英雄的碎片数量：编号 = fragmentItemBase + 英雄编号，3 秒缓存。 */
function allFragments(g: any): Record<string, number> {
  const nowMs = Date.now();
  if (nowMs - fragCache.at < 3000) return fragCache.data;
  const out: Record<string, number> = {};
  try {
    const H = holder(g);
    const svc = H && H[g.refresh.balanceService];
    const readFn = g.refresh.balance;
    const base = Number((g.hero && g.hero.fragmentItemBase) || 700000);
    const heroSvc = H && H[g.hero.service];
    const map = heroSvc && heroSvc[g.hero.model] && heroSvc[g.hero.model][g.hero.list];
    if (svc && typeof svc[readFn] === "function" && map && typeof map.forEach === "function") {
      map.forEach((_entry: any, id: any) => {
        try {
          const n = Number(svc[readFn](base + Number(id)));
          if (Number.isFinite(n)) out[String(id)] = n;
        } catch (_) {
          /* ignore */
        }
      });
    }
  } catch (_) {
    /* ignore */
  }
  fragCache = { at: nowMs, data: out };
  return out;
}

function parseHudAmount(text: string): number | null {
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

/** 余额接口读不到金币时，从 HUD 金币数字兜底读取。 */
function hudGold(g: any): number | null {
  try {
    const map = currentMap();
    const mcfg = map && map.map;
    if (!mcfg || !mcfg.gold) return null;
    const cc = w.cc;
    if (!cc || !cc.director) return null;
    const root = cc.director.getScene();
    if (!root) return null;
    let host: any = null;
    const stack: any[] = [root];
    while (stack.length) {
      const node = stack.pop();
      if (node && node.name === mcfg.gold.node) {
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
        if (node.name === mcfg.gold.label) return parseHudAmount(text);
        if (!fallback && text) fallback = comp;
      }
      const children = node.children || [];
      for (const child of children) queue.push(child);
    }
    return fallback ? parseHudAmount(String(fallback.string || "")) : null;
  } catch (_) {
    return null;
  }
}

function snapshot(): GachaPayload {
  let ready = false;
  let stateReason = "";
  const candidatesOut: Candidate[] = [];
  let contextId: number | null = null;
  let bet: number | null = null;
  let drawCount: number | null = null;
  let gold: number | null = null;
  let green: number | null = null;
  let fragments: Record<string, number> = {};
  let g: any = null;
  try {
    g = cfg();
    const view = findView(g);
    if (!view) throw new Error("请先打开酒馆/招募界面");
    const model = view[g.view.model];
    if (!model) throw new Error("招募面板数据尚未就绪");
    contextId = model[g.model.contextId];
    bet = model[g.model.bet];
    drawCount = Number(model[g.model.drawCount]);
    const list = model[g.model.list] || [];
    for (const item of list) {
      const heroId = Number(item[g.model.candidateHero]);
      const hero = heroInfo(heroId, g);
      candidatesOut.push({
        heroId,
        name: hero.name,
        quality: hero.quality,
        selected: item[g.model.selected] === true,
      });
    }
    ready = true;
    try {
      fragments = allFragments(g);
    } catch (_) {
      fragments = {};
    }
    try {
      const H = holder(g);
      const bal = H && H[g.refresh.balanceService];
      if (bal && typeof bal[g.refresh.balance] === "function") {
        gold = Number(bal[g.refresh.balance](g.refresh.goldPid || 1));
        green = Number(bal[g.refresh.balance](g.refresh.greenPid || 88));
      }
    } catch (_) {
      gold = null;
      green = null;
    }
    if (gold === null) {
      try {
        gold = hudGold(g);
      } catch (_) {
        gold = null;
      }
    }
  } catch (cause) {
    stateReason = msgOf(cause);
  }
  void g;
  return {
    ready,
    stateReason,
    running: state.running,
    action: state.action,
    error: state.error,
    stopReason: state.stopReason,
    lastHero: state.lastHero,
    stats: { ...state.stats },
    candidates: candidatesOut,
    records: Object.values(state.records),
    counters: state.counters,
    fragments,
    gold,
    green,
    contextId,
    bet,
    drawCount,
    build: detectBuild(),
  };
}

function start(opts: any): GachaPayload {
  try {
    const g = cfg();
    const o = opts || {};
    const turbo = Boolean(o.turbo);
    state.opts = {
      targets: resolveTargets(o.targets || [], g),
      keepQuality: Number(o.keepQuality) || 0,
      maxDraws: Math.max(0, Number(o.maxDraws) || 0),
      turbo,
      delayMs: turbo ? Math.max(50, Number(o.delayMs) || 50) : Math.max(300, Number(o.delayMs) || 1200),
      refresh: Boolean(o.refresh),
      maxGreen: Math.max(0, Number(o.maxGreen) || 0),
      maxBet: o.maxBet !== false,
      alwaysAbandon: Boolean(o.alwaysAbandon),
    };
    if (!state.opts.targets.length && !state.opts.keepQuality) {
      throw new Error("请至少填目标英雄名称/编号，或勾选「只保留红色」");
    }
    const view = findView(g);
    if (!view) throw new Error("请先打开酒馆/招募界面再开始");
    state.stats = { draws: 0, kept: 0, abandoned: 0, refreshes: 0, greenSpent: 0, redAppear: 0 };
    state.records = Object.create(null);
    state.counters = Object.create(null);
    state.poolKey = "";
    state.waitKey = "";
    state.waitUntil = 0;
    state.waitSince = 0;
    state.error = "";
    state.stopReason = "";
    state.action = "开始抽卡…";
    state.lastHero = null;
    state.run += 1;
    state.refreshing = false;
    state.busySince = 0;
    state.running = true;
    pushState(true);
    tick();
  } catch (cause) {
    state.error = msgOf(cause);
    state.running = false;
    state.stopReason = state.error;
    state.action = state.error;
    pushState(true);
  }
  return snapshot();
}

function stopGacha(reason?: string): GachaPayload {
  stop(reason || "已手动停止");
  return snapshot();
}

/** 强制重置：停止抽卡、清理游戏客户端的招募忙碌标记并刷新面板。 */
function clearStats(): GachaPayload {
  if (state.running) return snapshot();
  state.stats = { draws: 0, kept: 0, abandoned: 0, refreshes: 0, greenSpent: 0, redAppear: 0 };
  state.records = Object.create(null);
  state.counters = Object.create(null);
  state.lastHero = null;
  state.error = "";
  state.stopReason = "";
  state.action = "统计已清空";
  pushState(true);
  return snapshot();
}

function resetState(): GachaPayload {
  stop("已重置抽卡状态");
  state.busySince = 0;
  state.refreshing = false;
  state.waitKey = "";
  state.waitUntil = 0;
  state.waitSince = 0;
  state.run += 1;
  try {
    const g = cfg();
    const svc = service(g);
    for (const key of g.busy || []) {
      try {
        if (typeof svc[key] === "boolean") svc[key] = false;
      } catch (_) {
        /* ignore */
      }
    }
    const view = findView(g);
    if (view) refreshView(view, g);
  } catch (_) {
    /* ignore */
  }
  pushState(true);
  return snapshot();
}

function heroList(): Array<{ id: number; name: string; quality: number }> {
  try {
    return heroes();
  } catch (_) {
    return [];
  }
}

function poolInfo(): any {
  return pool();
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
  reportGacha(payload);
}

function bootstrap(): void {
  if (w.__bailianGacha) {
    try {
      w.__bailianGacha.dispose();
    } catch (_) {
      /* ignore */
    }
  }
  w.__bailianGacha = {
    snapshot,
    heroes: heroList,
    pool: poolInfo,
    start,
    stop: stopGacha,
    clearStats,
    reset: resetState,
    dispose: () => {
      state.running = false;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = 0;
      }
    },
  };
  window.setInterval(() => {
    try {
      pushState();
    } catch (_) {
      /* ignore */
    }
  }, 800);
  window.addEventListener("pagehide", () => {
    state.running = false;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = 0;
    }
  });
  pushState(true);
}

bootstrap();

export {};
