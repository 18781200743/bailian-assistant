/**
 * 游戏页 → 宿主（Rust）的状态上报通道。
 * 主通道 Tauri IPC；兜底通道 document.title（远程页面没有 IPC 权限时宿主仍能收到）。
 */

export interface LoginPayload {
  phase: "loading" | "login" | "logged_in";
  message: string;
  build: string;
  account: string;
  pageUrl: string;
}

export interface HostPoint {
  x: number;
  y: number;
  text?: string;
}

export interface RevivePayload {
  available: boolean;
  enabled: boolean;
  mode: string;
  delayMs: number;
  scanMs: number;
  memkMs: number;
  cooldownMs: number;
  count: number;
  deadCount: number;
  busy: boolean;
  phase: string;
  reason: string;
  lastResult: string;
  confirmAt: HostPoint | null;
  build: string;
  error: string;
}

export interface ToolsPayload {
  fog: {
    enabled: boolean;
    reason: string;
    hidden: number;
  };
  clickTp: {
    enabled: boolean;
    reason: string;
    error: string;
    count: number;
    last: { x: number; y: number } | null;
  };
  dodge: {
    enabled: boolean;
    reason: string;
    error: string;
    count: number;
    last: { x: number; y: number } | null;
  };
}

export interface FeaturesPayload {
  map: {
    mob: { enabled: boolean; seconds: number; reason: string };
    boss: { enabled: boolean; seconds: number; reason: string };
    entering: boolean;
    kills: { mob: number; boss: number };
  };
  chest: { enabled: boolean; count: number; busy: boolean; reason: string };
  autoDismantle: {
    enabled: boolean;
    maxLevel: number;
    maxQuality: number;
    busy: boolean;
    applied: boolean;
    action: string;
    error: string;
  };
  red: {
    enabled: boolean;
    gapMode: string;
    channels: { world: boolean; cross: boolean; guild: boolean };
    today: number;
    green: number;
    pending: number;
    event: boolean;
    reason: string;
    role: string;
  };
}

export interface GachaHero {
  id: number;
  name: string;
  quality: number;
}

export interface GachaPayload {
  ready: boolean;
  stateReason: string;
  running: boolean;
  action: string;
  error: string;
  stopReason: string;
  lastHero: GachaHero | null;
  stats: {
    draws: number;
    kept: number;
    abandoned: number;
    refreshes: number;
    greenSpent: number;
    redAppear: number;
  };
  candidates: Array<{ heroId: number; name: string; quality: number; selected: boolean }>;
  records: Array<{ id: number; name: string; quality: number; count: number }>;
  counters: Record<string, { appear: number; hit: number }>;
  fragments: Record<string, number>;
  gold: number | null;
  green: number | null;
  contextId: number | null;
  bet: number | null;
  drawCount: number | null;
  build: string;
}

export interface FastFarmPayload {
  running: boolean;
  action: string;
  error: string;
  stopReason: string;
  selected: string[];
  kills: number;
  gold: number | null;
  earned: number;
  elapsedSec: number;
  goldRate: number;
  build: string;
}

export interface TrainingPayload {
  enabled: boolean;
  busy: boolean;
  action: string;
  error: string;
  upgrades: number;
  normalLevel: number;
  advancedLevel: number;
  build: string;
}

interface HostWindow extends Window {
  __TAURI__?: {
    core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
  };
  __TAURI_INTERNALS__?: {
    invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
}

const w = window as unknown as HostWindow;

let lastLogin: LoginPayload | null = null;
let lastRevive: RevivePayload | null = null;
let lastTools: ToolsPayload | null = null;
let lastFeatures: FeaturesPayload | null = null;
let lastGacha: GachaPayload | null = null;
let lastFastFarm: FastFarmPayload | null = null;
let lastTraining: TrainingPayload | null = null;
let titleTimer = 0;

function invokeHost(cmd: string, args: Record<string, unknown>): void {
  const invoke = w.__TAURI__?.core?.invoke || w.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== "function") return;
  try {
    void Promise.resolve(invoke(cmd, args)).catch(() => {
      /* 宿主暂不可用时忽略，下一轮会重报 */
    });
  } catch (_) {
    /* ignore */
  }
}

function scheduleTitle(): void {
  if (titleTimer) return;
  titleTimer = window.setTimeout(() => {
    titleTimer = 0;
    try {
      document.title = `BL_STATE:${JSON.stringify({ login: lastLogin, revive: lastRevive, tools: lastTools, features: lastFeatures, gacha: lastGacha, fastfarm: lastFastFarm, training: lastTraining })}`;
    } catch (_) {
      /* ignore */
    }
  }, 30);
}

export function reportLogin(payload: LoginPayload): void {
  lastLogin = payload;
  invokeHost("report_login", { payload });
  scheduleTitle();
}

export function reportRevive(payload: RevivePayload): void {
  lastRevive = payload;
  invokeHost("report_revive", { payload });
  scheduleTitle();
}

export function reportTools(payload: ToolsPayload): void {
  lastTools = payload;
  invokeHost("report_tools", { payload });
  scheduleTitle();
}

export function reportFeatures(payload: FeaturesPayload): void {
  lastFeatures = payload;
  invokeHost("report_features", { payload });
  scheduleTitle();
}

export function reportGacha(payload: GachaPayload): void {
  lastGacha = payload;
  invokeHost("report_gacha", { payload });
  scheduleTitle();
}

export function reportFastFarm(payload: FastFarmPayload): void {
  lastFastFarm = payload;
  invokeHost("report_fastfarm", { payload });
  scheduleTitle();
}

export function reportTraining(payload: TrainingPayload): void {
  lastTraining = payload;
  invokeHost("report_training", { payload });
  scheduleTitle();
}
