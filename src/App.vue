<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from "vue";
import { invoke, listen, type UnlistenFn } from "./host";

interface LoginStatus {
  phase: "idle" | "loading" | "login" | "logged_in" | "error";
  message: string;
  build: string;
  account: string;
  gameOpen: boolean;
}

interface ReviveStatus {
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
  confirmAt: { x: number; y: number; text?: string } | null;
  build: string;
  error: string;
}

interface ReviveConfig {
  enabled: boolean;
  mode: string;
  delayMs: number;
  scanMs: number;
  memkMs: number;
  cooldownMs: number;
}

interface ToolsStatus {
  fog: { enabled: boolean; reason: string; hidden: number };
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

interface ToolsConfig {
  fogEnabled: boolean;
  clickTpEnabled: boolean;
  dodgeSkillEnabled: boolean;
}

interface FeaturesStatus {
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

interface FeaturesConfig {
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

const CONFIG_KEY = "bailian.revive.config.v2";
const TOOLS_KEY = "bailian.tools.config.v1";
const FEATURES_KEY = "bailian.features.config.v1";
const GACHA_KEY = "bailian.gacha.config.v1";
const FASTFARM_KEY = "bailian.fastfarm.config.v1";
const RED_GAPS = ["1-10", "10-50", "50-100", "100-200"];
const QUALITY_OPTIONS = [
  { value: 1, label: "普通（白）及以下" },
  { value: 2, label: "精良（绿）及以下" },
  { value: 3, label: "稀有（蓝）及以下" },
  { value: 4, label: "史诗（紫）及以下" },
  { value: 5, label: "传说（橙）及以下" },
  { value: 6, label: "神话（红）及以下" },
];
const POSITION_OPTIONS = [
  { value: 1, label: "武器" },
  { value: 2, label: "副手" },
  { value: 3, label: "腰带" },
  { value: 4, label: "头盔" },
  { value: 5, label: "铠甲" },
  { value: 6, label: "靴子" },
  { value: 7, label: "手环" },
  { value: 8, label: "护符" },
];
const AUTO_INTERVAL_PRESETS = [
  { ms: 200, label: "0.2 秒（极速）" },
  { ms: 400, label: "0.4 秒（快速，默认）" },
  { ms: 800, label: "0.8 秒（正常）" },
  { ms: 1500, label: "1.5 秒（省资源）" },
  { ms: 3000, label: "3 秒（慢速）" },
  { ms: 5000, label: "5 秒（很慢）" },
];

interface TrainingStatus {
  enabled: boolean;
  busy: boolean;
  action: string;
  error: string;
  upgrades: number;
  normalLevel: number;
  advancedLevel: number;
}

interface TrainingConfig {
  enabled: boolean;
}
const FAST_ROUTE = ["树精长老", "巨型蜘蛛", "岩石巨像", "火焰石像", "疯牛魔王", "剧毒蝎王", "独眼食人魔", "树精领主"];

interface FastFarmStatus {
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
}

interface GachaStatus {
  ready: boolean;
  stateReason: string;
  running: boolean;
  action: string;
  error: string;
  stopReason: string;
  lastHero: { id: number; name: string; quality: number } | null;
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
}

interface GachaConfig {
  targetHeroes: number[];
  keepRed: boolean;
  maxDraws: number;
  delayMs: number;
  turbo: boolean;
  refresh: boolean;
  maxGreen: number;
  maxBet: boolean;
  alwaysAbandon: boolean;
}

const GACHA_HEROES: Array<{ id: number; name: string; quality: number }> = [
  { id: 84007, name: "敖丙", quality: 6 },
  { id: 84008, name: "雅丽娜", quality: 6 },
  { id: 84013, name: "乌瑟尔", quality: 6 },
  { id: 84016, name: "卡卡西", quality: 6 },
  { id: 84017, name: "达斯坦", quality: 6 },
  { id: 84018, name: "杜康", quality: 6 },
  { id: 85001, name: "李白", quality: 6 },
  { id: 85002, name: "玛法里奥", quality: 6 },
  { id: 82005, name: "莱特宁", quality: 5 },
  { id: 83003, name: "王昭君", quality: 5 },
  { id: 83027, name: "史矛革", quality: 5 },
  { id: 83030, name: "卡尔", quality: 5 },
  { id: 83031, name: "吉尔", quality: 5 },
  { id: 84003, name: "亚瑟", quality: 5 },
  { id: 84005, name: "缘壹", quality: 5 },
  { id: 84009, name: "拉斐尔", quality: 5 },
  { id: 84011, name: "谢必安", quality: 5 },
  { id: 84014, name: "莉娜", quality: 5 },
  { id: 84019, name: "甘道夫", quality: 5 },
];

const status = ref<LoginStatus>({
  phase: "idle",
  message: "尚未打开游戏窗口",
  build: "",
  account: "",
  gameOpen: false,
});
const revive = ref<ReviveStatus>({
  available: false,
  enabled: false,
  mode: "tp",
  delayMs: 0,
  scanMs: 100,
  memkMs: 500,
  cooldownMs: 200,
  count: 0,
  deadCount: 0,
  busy: false,
  phase: "",
  reason: "快速复活尚未开启",
  lastResult: "",
  confirmAt: null,
  build: "",
  error: "",
});
const reviveConfig = reactive<ReviveConfig>({
  enabled: false,
  mode: "tp",
  delayMs: 0,
  scanMs: 100,
  memkMs: 500,
  cooldownMs: 200,
});
const tools = ref<ToolsStatus>({
  fog: { enabled: false, reason: "迷雾尚未解锁", hidden: 0 },
  clickTp: { enabled: false, reason: "鼠标瞬移已关闭", error: "", count: 0, last: null },
  dodge: { enabled: false, reason: "瞬移躲技能已关闭", error: "", count: 0, last: null },
});
const toolsConfig = reactive<ToolsConfig>({ fogEnabled: false, clickTpEnabled: false, dodgeSkillEnabled: false });
const features = ref<FeaturesStatus>({
  map: {
    mob: { enabled: false, seconds: 1, reason: "已关闭" },
    boss: { enabled: false, seconds: 3, reason: "已关闭" },
    entering: false,
    kills: { mob: 0, boss: 0 },
  },
  chest: { enabled: false, count: 0, busy: false, reason: "已关闭" },
  autoDismantle: {
    enabled: false,
    maxLevel: 105,
    maxQuality: 5,
    busy: false,
    applied: false,
    action: "已关闭",
    error: "",
  },
  red: {
    enabled: false,
    gapMode: "100-200",
    channels: { world: true, cross: true, guild: true },
    today: 0,
    green: 0,
    pending: 0,
    event: false,
    reason: "已关闭",
    role: "",
  },
});
const featuresConfig = reactive<FeaturesConfig>({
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
});
const featuresError = ref("");
const autoIntervalPreset = computed(() => {
  const ms = Number(featuresConfig.autoDismantleIntervalMs) || 400;
  return AUTO_INTERVAL_PRESETS.some((item) => item.ms === ms) ? ms : 400;
});
const autoIntervalLabel = computed(() => {
  const hit = AUTO_INTERVAL_PRESETS.find((item) => item.ms === autoIntervalPreset.value);
  return hit ? hit.label.replace(/（.*）$/, "") : "0.4 秒";
});
const gacha = ref<GachaStatus>({
  ready: false,
  stateReason: "请先打开酒馆/招募界面",
  running: false,
  action: "",
  error: "",
  stopReason: "",
  lastHero: null,
  stats: { draws: 0, kept: 0, abandoned: 0, refreshes: 0, greenSpent: 0, redAppear: 0 },
  candidates: [],
  records: [],
  counters: {},
  fragments: {},
  gold: null,
  green: null,
});
const gachaFragBase = ref<Record<string, number>>({});
let gachaFragBaseSet = false;
const gachaGoldBase = ref<number | null>(null);
const gachaElapsed = ref(0);
let gachaStartedAt = 0;
let gachaClock = 0;
const gachaGoldSpent = computed(() => {
  const base = gachaGoldBase.value;
  const cur = gacha.value.gold;
  if (base === null || typeof cur !== "number") return 0;
  return Math.max(0, Math.round(base - cur));
});
const gachaConfig = reactive<GachaConfig>({
  targetHeroes: [],
  keepRed: true,
  maxDraws: 0,
  delayMs: 1200,
  turbo: false,
  refresh: false,
  maxGreen: 0,
  maxBet: true,
  alwaysAbandon: true,
});
const gachaError = ref("");
const fastfarm = ref<FastFarmStatus>({
  running: false,
  action: "尚未开始",
  error: "",
  stopReason: "",
  selected: [...FAST_ROUTE],
  kills: 0,
  gold: null,
  earned: 0,
  elapsedSec: 0,
  goldRate: 0,
});
const fastfarmSelected = ref<string[]>([...FAST_ROUTE]);
const fastfarmError = ref("");
const training = ref<TrainingStatus>({
  enabled: false,
  busy: false,
  action: "已关闭",
  error: "",
  upgrades: 0,
  normalLevel: 0,
  advancedLevel: 0,
});
const trainingConfig = reactive<TrainingConfig>({ enabled: false });
const trainingError = ref("");

const page = ref<"home" | "features">("home");
const isAndroid = typeof (window as unknown as { __bailianAndroid?: unknown }).__bailianAndroid !== "undefined";
const busy = ref(false);
const errorText = ref("");
const reviveError = ref("");
const toolsError = ref("");
const stuckMessage = ref("");
let unlistenLogin: UnlistenFn | undefined;
let unlistenRevive: UnlistenFn | undefined;
let unlistenTools: UnlistenFn | undefined;
let unlistenFeatures: UnlistenFn | undefined;
let unlistenGacha: UnlistenFn | undefined;
let unlistenFastFarm: UnlistenFn | undefined;
let unlistenTraining: UnlistenFn | undefined;

const phaseLabel = computed(() => {
  switch (status.value.phase) {
    case "loading":
      return "加载中";
    case "login":
      return "等待登录";
    case "logged_in":
      return "已登录";
    case "error":
      return "打开失败";
    default:
      return "未启动";
  }
});

const phaseTone = computed(() => {
  switch (status.value.phase) {
    case "logged_in":
      return "ok";
    case "login":
      return "wait";
    case "error":
      return "bad";
    case "loading":
      return "wait";
    default:
      return "idle";
  }
});

const reviveTone = computed(() => {
  if (revive.value.enabled) return revive.value.busy ? "wait" : "ok";
  return revive.value.available ? "idle" : "idle";
});

function loadSavedConfig(): void {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as Partial<ReviveConfig>;
    reviveConfig.mode = "tp";
    reviveConfig.delayMs = 0;
    if (Number.isFinite(saved.scanMs)) reviveConfig.scanMs = Number(saved.scanMs);
    if (Number.isFinite(saved.memkMs)) reviveConfig.memkMs = Number(saved.memkMs);
    if (Number.isFinite(saved.cooldownMs)) reviveConfig.cooldownMs = Number(saved.cooldownMs);
  } catch (_) {
    /* ignore */
  }
}

function saveConfig(): void {
  try {
    reviveConfig.mode = "tp";
    reviveConfig.delayMs = 0;
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ ...reviveConfig }));
  } catch (_) {
    /* ignore */
  }
}

function loadSavedTools(): void {
  try {
    const raw = localStorage.getItem(TOOLS_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as Partial<ToolsConfig>;
    toolsConfig.fogEnabled = Boolean(saved.fogEnabled);
    toolsConfig.clickTpEnabled = Boolean(saved.clickTpEnabled);
    toolsConfig.dodgeSkillEnabled = Boolean(saved.dodgeSkillEnabled);
  } catch (_) {
    /* ignore */
  }
}

function saveTools(): void {
  try {
    localStorage.setItem(TOOLS_KEY, JSON.stringify({ ...toolsConfig }));
  } catch (_) {
    /* ignore */
  }
}

function loadSavedFeatures(): void {
  try {
    const raw = localStorage.getItem(FEATURES_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as Partial<FeaturesConfig>;
    if (Number.isFinite(saved.mobSeconds)) featuresConfig.mobSeconds = Number(saved.mobSeconds);
    if (Number.isFinite(saved.bossSeconds)) featuresConfig.bossSeconds = Number(saved.bossSeconds);
    if (Number.isFinite(saved.autoDismantleMaxLevel)) featuresConfig.autoDismantleMaxLevel = Number(saved.autoDismantleMaxLevel);
    if (Number.isFinite(saved.autoDismantleMaxQuality)) featuresConfig.autoDismantleMaxQuality = Number(saved.autoDismantleMaxQuality);
    if (Number.isFinite(saved.autoDismantleIntervalMs)) {
      const savedMs = Number(saved.autoDismantleIntervalMs);
      featuresConfig.autoDismantleIntervalMs = AUTO_INTERVAL_PRESETS.some((item) => item.ms === savedMs) ? savedMs : 400;
    }
    if (Array.isArray(saved.autoDismantlePositions)) {
      const valid = saved.autoDismantlePositions
        .map((value) => Math.round(Number(value)))
        .filter((value) => Number.isFinite(value) && value >= 1 && value <= 8);
      featuresConfig.autoDismantlePositions = Array.from(new Set(valid)).sort((a, b) => a - b);
    }
    if (saved.redGap && RED_GAPS.includes(saved.redGap)) featuresConfig.redGap = saved.redGap;
    if (saved.redChannels) {
      featuresConfig.redChannels.world = saved.redChannels.world !== false;
      featuresConfig.redChannels.cross = saved.redChannels.cross !== false;
      featuresConfig.redChannels.guild = saved.redChannels.guild !== false;
    }
  } catch (_) {
    /* ignore */
  }
}

function saveFeatures(): void {
  try {
    localStorage.setItem(FEATURES_KEY, JSON.stringify({
      mobSeconds: featuresConfig.mobSeconds,
      bossSeconds: featuresConfig.bossSeconds,
      autoDismantleMaxLevel: featuresConfig.autoDismantleMaxLevel,
      autoDismantleMaxQuality: featuresConfig.autoDismantleMaxQuality,
      autoDismantleIntervalMs: featuresConfig.autoDismantleIntervalMs,
      autoDismantlePositions: featuresConfig.autoDismantlePositions,
      redGap: featuresConfig.redGap,
      redChannels: featuresConfig.redChannels,
    }));
  } catch (_) {
    /* ignore */
  }
}

function loadSavedGacha(): void {
  try {
    const raw = localStorage.getItem(GACHA_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as Partial<GachaConfig>;
    if (Array.isArray(saved.targetHeroes)) {
      const valid = new Set(GACHA_HEROES.map((item) => item.id));
      gachaConfig.targetHeroes = saved.targetHeroes.filter((id) => valid.has(Number(id))).map(Number);
    }
    if (typeof saved.keepRed === "boolean") gachaConfig.keepRed = saved.keepRed;
    if (Number.isFinite(saved.maxDraws)) gachaConfig.maxDraws = Number(saved.maxDraws);
    if (Number.isFinite(saved.delayMs)) gachaConfig.delayMs = Number(saved.delayMs);
    if (typeof saved.turbo === "boolean") gachaConfig.turbo = saved.turbo;
    if (typeof saved.refresh === "boolean") gachaConfig.refresh = saved.refresh;
    if (Number.isFinite(saved.maxGreen)) gachaConfig.maxGreen = Number(saved.maxGreen);
    if (typeof saved.maxBet === "boolean") gachaConfig.maxBet = saved.maxBet;
    if (typeof saved.alwaysAbandon === "boolean") gachaConfig.alwaysAbandon = saved.alwaysAbandon;
  } catch (_) {
    /* ignore */
  }
}

function saveGacha(): void {
  try {
    localStorage.setItem(GACHA_KEY, JSON.stringify({ ...gachaConfig }));
  } catch (_) {
    /* ignore */
  }
}

function applyGachaState(next: GachaStatus): void {
  const wasRunning = gacha.value.running;
  gacha.value = next;
  if (next.running && !wasRunning) {
    gachaStartedAt = Date.now();
    gachaElapsed.value = 0;
  }
  if (!next.running) gachaStartedAt = 0;
  if (next.running && !gachaFragBaseSet && next.fragments && Object.keys(next.fragments).length) {
    gachaFragBase.value = { ...next.fragments };
    gachaFragBaseSet = true;
  }
  if (next.running && gachaGoldBase.value === null && typeof next.gold === "number") {
    gachaGoldBase.value = next.gold;
  }
}

function gachaTimeText(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function candidateName(item: { heroId: number; name: string }): string {
  const hit = GACHA_HEROES.find((hero) => hero.id === Number(item.heroId));
  return hit ? hit.name : item.name;
}

/** 格式：出现 / 命中 / 本次获得碎片（和旧版助手一致）。 */
function heroCounter(heroId: number): string {
  const key = String(heroId);
  const ctr = gacha.value.counters && gacha.value.counters[key];
  const appear = Number(ctr && ctr.appear) || 0;
  const hit = Number(ctr && ctr.hit) || 0;
  const cur = gacha.value.fragments && gacha.value.fragments[key];
  const base = gachaFragBase.value[key];
  let gained = 0;
  if (cur !== undefined && base !== undefined) gained = Math.max(0, Number(cur) - Number(base));
  return `${appear}/${hit}/${gained}`;
}

async function gachaStart(): Promise<void> {
  gachaError.value = "";
  saveGacha();
  gachaFragBase.value = {};
  gachaFragBaseSet = false;
  gachaGoldBase.value = typeof gacha.value.gold === "number" ? gacha.value.gold : null;
  gachaStartedAt = Date.now();
  gachaElapsed.value = 0;
  const targets = gachaConfig.targetHeroes.map((id) => String(id));
  try {
    await invoke("gacha_start", {
      opts: {
        targets,
        keepQuality: 0,
        maxDraws: Math.max(0, Math.round(Number(gachaConfig.maxDraws) || 0)),
        delayMs: Math.max(gachaConfig.turbo ? 50 : 300, Math.round(Number(gachaConfig.delayMs) || (gachaConfig.turbo ? 50 : 1200))),
        turbo: gachaConfig.turbo,
        refresh: false,
        maxGreen: Math.max(0, Number(gachaConfig.maxGreen) || 0),
        maxBet: true,
        alwaysAbandon: true,
      },
    });
  } catch (error) {
    gachaError.value = String(error);
  }
}

function toggleGachaTurbo(): void {
  gachaConfig.turbo = !gachaConfig.turbo;
  if (gachaConfig.turbo && (gachaConfig.delayMs > 300 || gachaConfig.delayMs < 50)) {
    gachaConfig.delayMs = 50;
  }
  saveGacha();
}

async function gachaStop(): Promise<void> {
  gachaError.value = "";
  try {
    await invoke("gacha_stop");
  } catch (error) {
    gachaError.value = String(error);
  }
}

async function gachaClear(): Promise<void> {
  if (gacha.value.running) {
    gachaError.value = "先点「停止」再清空";
    return;
  }
  gachaError.value = "";
  gachaFragBase.value = {};
  gachaFragBaseSet = false;
  gachaGoldBase.value = null;
  gachaElapsed.value = 0;
  gachaStartedAt = 0;
  try {
    await invoke("gacha_clear_stats");
  } catch (error) {
    gachaError.value = String(error);
  }
}

async function gachaReload(): Promise<void> {
  gachaError.value = "";
  try {
    applyGachaState(await invoke<GachaStatus>("get_gacha_state"));
  } catch (error) {
    gachaError.value = String(error);
  }
}

function selectAllHeroes(on: boolean): void {
  gachaConfig.targetHeroes = on ? GACHA_HEROES.map((item) => item.id) : [];
  saveGacha();
}

function loadSavedFastFarm(): void {
  try {
    const raw = localStorage.getItem(FASTFARM_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as { selected?: string[] };
    if (Array.isArray(saved.selected)) {
      const picked = FAST_ROUTE.filter((name) => saved.selected!.includes(name));
      if (picked.length) fastfarmSelected.value = picked;
    }
  } catch (_) {
    /* ignore */
  }
}

function saveFastFarm(): void {
  try {
    localStorage.setItem(FASTFARM_KEY, JSON.stringify({ selected: fastfarmSelected.value }));
  } catch (_) {
    /* ignore */
  }
}

function toggleFastMonster(name: string, checked: boolean): void {
  const set = new Set(fastfarmSelected.value);
  if (checked) set.add(name);
  else set.delete(name);
  fastfarmSelected.value = FAST_ROUTE.filter((item) => set.has(item));
  saveFastFarm();
}

async function fastfarmStart(): Promise<void> {
  fastfarmError.value = "";
  if (!fastfarmSelected.value.length) {
    fastfarmError.value = "请至少勾选一只怪物";
    return;
  }
  saveFastFarm();
  try {
    await invoke("fastfarm_start", { opts: { monsters: [...fastfarmSelected.value] } });
  } catch (error) {
    fastfarmError.value = String(error);
  }
}

async function fastfarmStop(): Promise<void> {
  fastfarmError.value = "";
  try {
    await invoke("fastfarm_stop");
  } catch (error) {
    fastfarmError.value = String(error);
  }
}

async function toggleTraining(): Promise<void> {
  trainingError.value = "";
  trainingConfig.enabled = !training.value.enabled;
  try {
    training.value = await invoke<TrainingStatus>("set_training_config", {
      config: { ...trainingConfig },
    });
  } catch (error) {
    trainingError.value = String(error);
  }
}

async function refresh(): Promise<void> {
  try {
    status.value = await invoke<LoginStatus>("get_login_state");
    revive.value = await invoke<ReviveStatus>("get_revive_state");
    tools.value = await invoke<ToolsStatus>("get_tools_state");
    features.value = await invoke<FeaturesStatus>("get_features_state");
    applyGachaState(await invoke<GachaStatus>("get_gacha_state"));
    fastfarm.value = await invoke<FastFarmStatus>("get_fastfarm_state");
    training.value = await invoke<TrainingStatus>("get_training_state");
    // 同步界面上次保存的配置到宿主（仅当运行时没在跑时避免覆盖运行状态）
    if (!revive.value.enabled) {
      await invoke("set_revive_config", { config: { ...reviveConfig } });
    }
    if (!tools.value.fog.enabled && !tools.value.clickTp.enabled && !tools.value.dodge.enabled) {
      await invoke("set_tools_config", { config: { ...toolsConfig } });
    }
    if (
      !features.value.map.mob.enabled
      && !features.value.map.boss.enabled
      && !features.value.chest.enabled
      && !features.value.autoDismantle.enabled
      && !features.value.red.enabled
    ) {
      await invoke("set_features_config", { config: { ...featuresConfig, redChannels: { ...featuresConfig.redChannels } } });
    }
    if (!training.value.enabled) {
      await invoke("set_training_config", { config: { ...trainingConfig } });
    }
  } catch (error) {
    errorText.value = String(error);
  }
}

async function applyToolsConfig(): Promise<void> {
  toolsError.value = "";
  saveTools();
  try {
    tools.value = await invoke<ToolsStatus>("set_tools_config", { config: { ...toolsConfig } });
  } catch (error) {
    toolsError.value = String(error);
  }
}

async function toggleFog(): Promise<void> {
  toolsConfig.fogEnabled = !tools.value.fog.enabled;
  await applyToolsConfig();
}

async function toggleClickTp(): Promise<void> {
  toolsConfig.clickTpEnabled = !tools.value.clickTp.enabled;
  await applyToolsConfig();
}

async function toggleDodge(): Promise<void> {
  toolsConfig.dodgeSkillEnabled = !tools.value.dodge.enabled;
  await applyToolsConfig();
}

async function clearStuck(): Promise<void> {
  stuckMessage.value = "";
  try {
    stuckMessage.value = await invoke<string>("clear_stuck");
  } catch (error) {
    stuckMessage.value = String(error);
  }
}

async function applyFeaturesConfig(): Promise<void> {
  featuresError.value = "";
  saveFeatures();
  try {
    features.value = await invoke<FeaturesStatus>("set_features_config", {
      config: { ...featuresConfig, redChannels: { ...featuresConfig.redChannels } },
    });
  } catch (error) {
    featuresError.value = String(error);
  }
}

async function toggleMob(): Promise<void> {
  featuresConfig.mobEnabled = !features.value.map.mob.enabled;
  await applyFeaturesConfig();
}

async function toggleBoss(): Promise<void> {
  featuresConfig.bossEnabled = !features.value.map.boss.enabled;
  await applyFeaturesConfig();
}

async function toggleChest(): Promise<void> {
  featuresConfig.chestEnabled = !features.value.chest.enabled;
  await applyFeaturesConfig();
}

async function toggleAutoDismantle(): Promise<void> {
  featuresConfig.autoDismantleEnabled = !features.value.autoDismantle.enabled;
  await applyFeaturesConfig();
}

function onAutoDismantleChange(): void {
  featuresConfig.autoDismantleMaxLevel = Math.min(
    999,
    Math.max(0, Math.round(Number(featuresConfig.autoDismantleMaxLevel) || 0)),
  );
  featuresConfig.autoDismantleMaxQuality = Math.min(
    9,
    Math.max(1, Math.round(Number(featuresConfig.autoDismantleMaxQuality) || 5)),
  );
  featuresConfig.autoDismantleIntervalMs = Math.min(
    60000,
    Math.max(100, Math.round(Number(featuresConfig.autoDismantleIntervalMs) || 400)),
  );
  void applyFeaturesConfig();
}

function onAutoIntervalPresetChange(event: Event): void {
  const ms = Number((event.target as HTMLSelectElement).value);
  if (!Number.isFinite(ms) || ms <= 0) return;
  featuresConfig.autoDismantleIntervalMs = ms;
  void applyFeaturesConfig();
}

async function toggleRed(): Promise<void> {
  featuresConfig.redEnabled = !features.value.red.enabled;
  await applyFeaturesConfig();
}

function onFeatureTimeChange(): void {
  featuresConfig.mobSeconds = Math.min(600, Math.max(1, Math.round(Number(featuresConfig.mobSeconds) || 1)));
  featuresConfig.bossSeconds = Math.min(600, Math.max(1, Math.round(Number(featuresConfig.bossSeconds) || 3)));
  void applyFeaturesConfig();
}

async function stopAll(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  errorText.value = "";
  const errors: string[] = [];
  reviveConfig.enabled = false;
  toolsConfig.fogEnabled = false;
  toolsConfig.clickTpEnabled = false;
  toolsConfig.dodgeSkillEnabled = false;
  featuresConfig.mobEnabled = false;
  featuresConfig.bossEnabled = false;
  featuresConfig.chestEnabled = false;
  featuresConfig.autoDismantleEnabled = false;
  featuresConfig.redEnabled = false;
  trainingConfig.enabled = false;
  saveConfig();
  saveTools();
  saveFeatures();
  const push = (label: string, task: Promise<unknown>) =>
    task.catch((error) => {
      errors.push(`${label}：${String(error)}`);
    });
  await Promise.all([
    push("复活", invoke<ReviveStatus>("set_revive_config", { config: { ...reviveConfig } }).then((v) => { revive.value = v; })),
    push("辅助工具", invoke<ToolsStatus>("set_tools_config", { config: { ...toolsConfig } }).then((v) => { tools.value = v; })),
    push(
      "功能模块",
      invoke<FeaturesStatus>("set_features_config", {
        config: { ...featuresConfig, redChannels: { ...featuresConfig.redChannels } },
      }).then((v) => {
        features.value = v;
      }),
    ),
    push("抽卡", invoke("gacha_stop")),
    push("极速快乐", invoke("fastfarm_stop")),
    push(
      "训练营",
      invoke<TrainingStatus>("set_training_config", { config: { ...trainingConfig } }).then((v) => {
        training.value = v;
      }),
    ),
    ...(status.value.gameOpen
      ? [
          push(
            "清除卡图",
            invoke<string>("clear_stuck").then((message) => {
              stuckMessage.value = message;
            }),
          ),
        ]
      : []),
  ]);
  await refresh();
  if (errors.length) errorText.value = errors.join("；");
  busy.value = false;
}

async function openGame(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  errorText.value = "";
  try {
    status.value = await invoke<LoginStatus>("open_game_window");
  } catch (error) {
    errorText.value = String(error);
    await refresh();
  } finally {
    busy.value = false;
  }
}

async function closeGame(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  errorText.value = "";
  try {
    await invoke("close_game_window");
  } catch (error) {
    errorText.value = String(error);
  } finally {
    busy.value = false;
  }
}

async function reloadGame(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  errorText.value = "";
  try {
    status.value = await invoke<LoginStatus>("reload_game_window");
  } catch (error) {
    errorText.value = String(error);
    await refresh();
  } finally {
    busy.value = false;
  }
}

async function applyReviveConfig(): Promise<void> {
  reviveError.value = "";
  saveConfig();
  try {
    revive.value = await invoke<ReviveStatus>("set_revive_config", { config: { ...reviveConfig } });
  } catch (error) {
    reviveError.value = String(error);
  }
}

async function toggleRevive(): Promise<void> {
  reviveConfig.enabled = !revive.value.enabled;
  reviveConfig.mode = "tp";
  reviveConfig.delayMs = 0;
  await applyReviveConfig();
}

async function reviveNow(): Promise<void> {
  reviveError.value = "";
  try {
    await invoke("revive_now");
  } catch (error) {
    reviveError.value = String(error);
  }
}

function onTimingChange(): void {
  reviveConfig.scanMs = Math.min(1000, Math.max(30, Math.round(Number(reviveConfig.scanMs) || 100)));
  reviveConfig.memkMs = Math.min(5000, Math.max(0, Math.round(Number(reviveConfig.memkMs) || 0)));
  reviveConfig.cooldownMs = Math.min(5000, Math.max(0, Math.round(Number(reviveConfig.cooldownMs) || 0)));
  void applyReviveConfig();
}

onMounted(async () => {
  loadSavedConfig();
  loadSavedTools();
  loadSavedFeatures();
  loadSavedGacha();
  loadSavedFastFarm();
  unlistenLogin = await listen<LoginStatus>("login-state", (event) => {
    status.value = event.payload;
  });
  unlistenRevive = await listen<ReviveStatus>("revive-state", (event) => {
    revive.value = event.payload;
    if (!event.payload.enabled) reviveConfig.enabled = false;
  });
  unlistenTools = await listen<ToolsStatus>("tools-state", (event) => {
    tools.value = event.payload;
    toolsConfig.fogEnabled = event.payload.fog.enabled;
    toolsConfig.clickTpEnabled = event.payload.clickTp.enabled;
    toolsConfig.dodgeSkillEnabled = event.payload.dodge.enabled;
  });
  unlistenFeatures = await listen<FeaturesStatus>("features-state", (event) => {
    features.value = event.payload;
    featuresConfig.mobEnabled = event.payload.map.mob.enabled;
    featuresConfig.bossEnabled = event.payload.map.boss.enabled;
    featuresConfig.chestEnabled = event.payload.chest.enabled;
    featuresConfig.autoDismantleEnabled = event.payload.autoDismantle.enabled;
    featuresConfig.redEnabled = event.payload.red.enabled;
  });
  unlistenGacha = await listen<GachaStatus>("gacha-state", (event) => {
    applyGachaState(event.payload);
  });
  gachaClock = window.setInterval(() => {
    if (gacha.value.running && gachaStartedAt) {
      gachaElapsed.value = Math.floor((Date.now() - gachaStartedAt) / 1000);
    }
  }, 1000);
  unlistenFastFarm = await listen<FastFarmStatus>("fastfarm-state", (event) => {
    fastfarm.value = event.payload;
  });
  unlistenTraining = await listen<TrainingStatus>("training-state", (event) => {
    training.value = event.payload;
    trainingConfig.enabled = event.payload.enabled;
  });
  await refresh();
});

onUnmounted(() => {
  unlistenLogin?.();
  unlistenRevive?.();
  unlistenTools?.();
  unlistenFeatures?.();
  unlistenGacha?.();
  unlistenFastFarm?.();
  unlistenTraining?.();
  if (gachaClock) window.clearInterval(gachaClock);
});
</script>

<template>
  <main class="page">
    <header class="brand">
      <div class="logo">百</div>
      <div>
        <h1>百炼助手</h1>
        <p>登录游戏 · 功能模块</p>
      </div>
      <span class="version">v0.1.0</span>
    </header>

    <nav class="nav">
      <button class="tab" :class="{ active: page === 'home' }" @click="page = 'home'">首页</button>
      <button class="tab" :class="{ active: page === 'features' }" @click="page = 'features'">功能模块</button>
    </nav>

    <div v-if="page === 'features'" class="stop-all-row">
      <button class="stop-all-btn" :disabled="busy" @click="stopAll">全部关闭所有功能</button>
    </div>

    <div v-if="isAndroid && status.gameOpen" class="return-bar">
      <button class="primary" :disabled="busy" @click="openGame">返回游戏（脚本继续运行）</button>
    </div>

    <section v-if="page === 'home'" class="card">
      <div class="status-head">
        <span class="dot" :class="phaseTone"></span>
        <span class="phase">{{ phaseLabel }}</span>
        <span class="open-flag">{{ status.gameOpen ? "游戏窗口已打开" : "游戏窗口未打开" }}</span>
      </div>
      <p class="message">{{ status.message }}</p>

      <dl class="meta">
        <div>
          <dt>客户端版本</dt>
          <dd>{{ status.build || "—" }}</dd>
        </div>
        <div>
          <dt>当前角色</dt>
          <dd>{{ status.account || "—" }}</dd>
        </div>
      </dl>

      <p v-if="errorText" class="error">{{ errorText }}</p>

      <div class="actions">
        <button class="primary" :disabled="busy" @click="openGame">
          {{ status.gameOpen ? "返回游戏窗口" : "打开游戏窗口" }}
        </button>
        <button v-if="!isAndroid" class="ghost" :disabled="busy || !status.gameOpen" @click="reloadGame">
          刷新游戏页面
        </button>
        <button class="ghost" :disabled="busy || !status.gameOpen" @click="closeGame">
          关闭游戏窗口
        </button>
      </div>
    </section>

    <section v-if="page === 'features'" class="card">
      <div class="status-head">
        <span class="dot" :class="features.map.mob.enabled || features.map.boss.enabled ? 'ok' : 'idle'"></span>
        <span class="phase">地图刷新</span>
        <span class="open-flag">今日小怪 {{ features.map.kills.mob }} / BOSS {{ features.map.kills.boss }}</span>
      </div>

      <div class="timing">
        <label>
          <span>小怪</span>
          <input v-model.number="featuresConfig.mobSeconds" type="number" min="1" max="600" @change="onFeatureTimeChange" />
          <em>秒</em>
        </label>
        <button class="ghost small-btn" :disabled="!status.gameOpen || busy" @click="toggleMob">
          {{ features.map.mob.enabled ? "关闭" : "开启" }}
        </button>
        <label>
          <span>BOSS</span>
          <input v-model.number="featuresConfig.bossSeconds" type="number" min="1" max="600" @change="onFeatureTimeChange" />
          <em>秒</em>
        </label>
        <button class="ghost small-btn" :disabled="!status.gameOpen || busy" @click="toggleBoss">
          {{ features.map.boss.enabled ? "关闭" : "开启" }}
        </button>
      </div>

      <div class="actions tools-actions">
        <label class="switch">
          <input type="checkbox" :checked="features.chest.enabled" :disabled="!status.gameOpen || busy" @change="toggleChest" />
          <span>自动开宝箱</span>
        </label>
      </div>

      <p class="hint">小怪：{{ features.map.mob.reason }}</p>
      <p class="hint">BOSS：{{ features.map.boss.reason }}</p>
      <p class="hint">自动开宝箱：{{ features.chest.reason }}（已开 {{ features.chest.count }} 次）</p>
    </section>

    <section v-if="page === 'features'" class="card">
      <div class="status-head">
        <span class="dot" :class="features.autoDismantle.applied ? 'ok' : features.autoDismantle.enabled ? 'wait' : 'idle'"></span>
        <span class="phase">自动分解装备</span>
        <span class="open-flag">{{ features.autoDismantle.applied ? "已生效" : features.autoDismantle.enabled ? "设置中" : "已关闭" }}</span>
      </div>

      <div class="row">
        <label for="auto-dis-level">最高等级</label>
        <input
          id="auto-dis-level"
          v-model.number="featuresConfig.autoDismantleMaxLevel"
          type="number"
          min="0"
          max="999"
          @change="onAutoDismantleChange"
        />
        <select
          v-model.number="featuresConfig.autoDismantleMaxQuality"
          :disabled="features.autoDismantle.enabled"
          @change="onAutoDismantleChange"
        >
          <option v-for="item in QUALITY_OPTIONS" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select>
      </div>

      <div class="row">
        <label for="auto-dis-interval">检查间隔</label>
        <select id="auto-dis-interval" :value="autoIntervalPreset" @change="onAutoIntervalPresetChange">
          <option v-for="item in AUTO_INTERVAL_PRESETS" :key="item.ms" :value="item.ms">{{ item.label }}</option>
        </select>
      </div>

      <div class="channels auto-dis-positions">
        <span>分解部位</span>
        <label v-for="item in POSITION_OPTIONS" :key="item.value">
          <input
            v-model="featuresConfig.autoDismantlePositions"
            type="checkbox"
            :value="item.value"
            @change="applyFeaturesConfig"
          />
          {{ item.label }}
        </label>
      </div>

      <div class="actions">
        <button class="primary" :disabled="!status.gameOpen || busy || features.autoDismantle.busy" @click="toggleAutoDismantle">
          {{ features.autoDismantle.enabled ? "关闭自动分解" : "开启自动分解" }}
        </button>
      </div>

      <p class="hint">开启后每 {{ autoIntervalLabel }} 检查背包，发现符合条件的一批立即用游戏一键分解接口清掉并继续扫描：{{ featuresConfig.autoDismantleMaxLevel }} 级及以下、{{ QUALITY_OPTIONS.find((item) => item.value === Number(featuresConfig.autoDismantleMaxQuality))?.label || "传说（橙）及以下" }}、仅限上面勾选的部位（已穿戴/锁定装备不会动；手环、护符默认不勾选）。</p>
      <p class="hint">{{ features.autoDismantle.action }}</p>
      <p v-if="features.autoDismantle.error" class="error">{{ features.autoDismantle.error }}</p>
      <p v-if="featuresError" class="error">{{ featuresError }}</p>
    </section>

    <section v-if="page === 'features'" class="card">
      <div class="status-head">
        <span class="dot" :class="features.red.enabled ? 'ok' : 'idle'"></span>
        <span class="phase">红包</span>
        <span class="open-flag">已领 {{ features.red.today }} 个红包 · {{ features.red.green }} 绿钻</span>
      </div>

      <div class="actions">
        <button class="primary" :disabled="!status.gameOpen || busy" @click="toggleRed">
          {{ features.red.enabled ? "关闭" : "快速抢红包" }}
        </button>
      </div>

      <div class="row">
        <label for="red-gap">领取间隔</label>
        <select id="red-gap" v-model="featuresConfig.redGap" @change="applyFeaturesConfig">
          <option v-for="gap in RED_GAPS" :key="gap" :value="gap">{{ gap }}ms 随机</option>
        </select>
      </div>

      <div class="channels">
        <span>领取频道</span>
        <label><input v-model="featuresConfig.redChannels.world" type="checkbox" @change="applyFeaturesConfig" /> 世界</label>
        <label><input v-model="featuresConfig.redChannels.cross" type="checkbox" @change="applyFeaturesConfig" /> 跨服</label>
        <label><input v-model="featuresConfig.redChannels.guild" type="checkbox" @change="applyFeaturesConfig" /> 公会</label>
      </div>

      <p class="hint">{{ features.red.reason || "尚未开启" }}</p>
      <p v-if="featuresError" class="error">{{ featuresError }}</p>
    </section>

    <section v-if="page === 'features'" class="card">
      <div class="status-head">
        <span class="dot" :class="gacha.running ? 'ok' : gacha.ready ? 'wait' : 'idle'"></span>
        <span class="phase">英雄招募</span>
        <span class="open-flag">{{ gacha.running ? "招募中" : gacha.ready ? "已就绪" : "等待面板" }}</span>
      </div>

      <p class="message">{{ gacha.action || gacha.stopReason || gacha.stateReason || "打开酒馆/招募界面，再点「开始招募」" }}</p>

      <div class="gacha-settings">
        <label>
          <span>抽奖次数</span>
          <input v-model.number="gachaConfig.maxDraws" type="number" min="0" />
          <em>0 为无限</em>
        </label>
        <label>
          <span>绿钻消耗</span>
          <input v-model.number="gachaConfig.maxGreen" type="number" min="0" />
          <em>0 为不花</em>
        </label>
        <label>
          <span>每次间隔</span>
          <input v-model.number="gachaConfig.delayMs" type="number" :min="gachaConfig.turbo ? 50 : 300" />
          <em>毫秒（普通最低 300，极速最低 50）</em>
        </label>
      </div>

      <dl class="meta">
        <div>
          <dt>总次数</dt>
          <dd>{{ gacha.stats.draws }}</dd>
        </div>
        <div>
          <dt>红出现</dt>
          <dd>{{ gacha.stats.redAppear }}</dd>
        </div>
        <div>
          <dt>总消耗</dt>
          <dd>{{ gachaGoldSpent.toLocaleString() }}</dd>
        </div>
        <div>
          <dt>绿钻消耗</dt>
          <dd>{{ gacha.stats.greenSpent }}</dd>
        </div>
        <div>
          <dt>总时间</dt>
          <dd>{{ gachaTimeText(gachaElapsed) }}</dd>
        </div>
      </dl>

      <div class="actions gacha-btns">
        <button class="ghost gacha-clear-btn" :disabled="gacha.running" @click="gachaClear">清空</button>
        <button
          class="turbo-btn"
          :class="{ active: gachaConfig.turbo }"
          @click="toggleGachaTurbo"
        >
          {{ gachaConfig.turbo ? "极速：开" : "极速模式" }}
        </button>
        <button v-if="!gacha.running" class="gacha-start-btn" :disabled="!status.gameOpen || busy" @click="gachaStart">
          开始招募
        </button>
        <button v-else class="gacha-stop-btn" @click="gachaStop">停止</button>
      </div>

      <div class="gacha-line2">
        <span class="gacha-status-text">{{ gacha.action || gacha.stopReason || gacha.stateReason || "待开始" }}</span>
        <button class="mini-btn" @click="gachaReload">重载</button>
        <button class="mini-btn" @click="selectAllHeroes(false)">全不选</button>
        <button class="mini-btn" @click="selectAllHeroes(true)">全选</button>
      </div>

      <div class="gacha-heroes">
        <div class="gacha-hero-head">
          <span class="gacha-hero-title">最大倍数招募（已选 {{ gachaConfig.targetHeroes.length }}）</span>
          <span class="gacha-hero-note">出现 / 中 / 碎片（红=品级6+）</span>
        </div>
        <div class="hero-cards">
          <label
            v-for="hero in GACHA_HEROES"
            :key="hero.id"
            class="hero-card"
            :class="hero.quality >= 6 ? 'hero-card-red' : 'hero-card-orange'"
          >
            <span class="hero-check">
              <input
                v-model="gachaConfig.targetHeroes"
                type="checkbox"
                :value="hero.id"
                :disabled="gacha.running"
              />
              {{ hero.name }}
            </span>
            <span class="hero-counter">{{ heroCounter(hero.id) }}</span>
          </label>
        </div>
      </div>

      <p v-if="gacha.candidates.length" class="hint">
        当前候选：
        <template v-for="(item, idx) in gacha.candidates" :key="item.heroId + '-' + idx">
          {{ candidateName(item) }}({{ item.quality }}){{ item.selected ? "[已占]" : "" }}{{ idx < gacha.candidates.length - 1 ? "、" : "" }}
        </template>
      </p>
      <p v-if="gachaError || gacha.error" class="error">{{ gachaError || gacha.error }}</p>
    </section>

    <section v-if="page === 'features'" class="card">
      <div class="status-head">
        <span class="dot" :class="fastfarm.running ? 'ok' : 'idle'"></span>
        <span class="phase">极速快乐</span>
        <span class="open-flag">{{ fastfarm.running ? "刷金币中" : "未开始" }}</span>
      </div>

      <p class="message">{{ fastfarm.action || "选择怪物后点开始，自动瞬移清怪 → 刷新地图循环" }}</p>

      <dl class="meta">
        <div>
          <dt>本次收益</dt>
          <dd>{{ fastfarm.earned }}</dd>
        </div>
        <div>
          <dt>效率（每小时）</dt>
          <dd>{{ fastfarm.goldRate }}</dd>
        </div>
        <div>
          <dt>当前金币</dt>
          <dd>{{ fastfarm.gold ?? "—" }}</dd>
        </div>
        <div>
          <dt>已清怪</dt>
          <dd>{{ fastfarm.kills }}</dd>
        </div>
      </dl>

      <div class="channels">
        <label v-for="name in FAST_ROUTE" :key="name">
          <input
            type="checkbox"
            :checked="fastfarmSelected.includes(name)"
            :disabled="fastfarm.running"
            @change="toggleFastMonster(name, ($event.target as HTMLInputElement).checked)"
          />
          {{ name }}
        </label>
      </div>

      <div class="actions">
        <button v-if="!fastfarm.running" class="primary" :disabled="!status.gameOpen || busy" @click="fastfarmStart">
          开始
        </button>
        <button v-else class="ghost" @click="fastfarmStop">停止</button>
      </div>

      <p v-if="fastfarmError || fastfarm.error" class="error">{{ fastfarmError || fastfarm.error }}</p>
    </section>

    <section v-if="page === 'features'" class="card">
      <div class="status-head">
        <span class="dot" :class="training.enabled ? 'ok' : 'idle'"></span>
        <span class="phase">训练营</span>
        <span class="open-flag">{{ training.enabled ? "自动升级中" : "未开启" }}</span>
      </div>

      <p class="message">{{ training.action || "材料足够时自动升级训练营" }}</p>

      <dl class="meta">
        <div>
          <dt>已自动升级</dt>
          <dd>{{ training.upgrades }} 次</dd>
        </div>
        <div>
          <dt>当前进度</dt>
          <dd>{{ training.normalLevel || "—" }} / {{ training.advancedLevel || "—" }}</dd>
        </div>
      </dl>

      <div class="actions">
        <button class="primary" :disabled="!status.gameOpen || busy" @click="toggleTraining">
          {{ training.enabled ? "关闭自动升级" : "开启自动升级" }}
        </button>
      </div>

      <p class="hint">开启后只要普通训练或进阶训练的材料足够就会自动升级，材料不足时自动等待。</p>
      <p v-if="trainingError || training.error" class="error">{{ trainingError || training.error }}</p>
    </section>

    <section v-if="page === 'features'" class="card revive-card">
      <div class="status-head">
        <span class="dot" :class="reviveTone"></span>
        <span class="phase">快速复活</span>
        <span class="open-flag">{{ revive.enabled ? (revive.busy ? "执行中" : "监控中") : "未开启" }}</span>
      </div>
      <p class="message">{{ revive.reason || "快速复活尚未开启" }}</p>

      <dl class="meta">
        <div>
          <dt>今日复活</dt>
          <dd>{{ revive.count }} 次</dd>
        </div>
        <div>
          <dt>当前倒地</dt>
          <dd>{{ revive.deadCount }} 个</dd>
        </div>
      </dl>

      <div class="actions">
        <button class="primary" :disabled="!status.gameOpen || busy" @click="toggleRevive">
          {{ revive.enabled ? "关闭" : "快速复活" }}
        </button>
        <button class="ghost" :disabled="!status.gameOpen || revive.busy" @click="reviveNow">
          手动复活
        </button>
        <button class="ghost" :disabled="!status.gameOpen || busy" @click="clearStuck">
          清除卡图
        </button>
      </div>

      <p v-if="stuckMessage" class="hint">{{ stuckMessage }}</p>

      <div class="timing">
        <label>
          <span>检测间隔</span>
          <input v-model.number="reviveConfig.scanMs" type="number" min="30" max="1000" @change="onTimingChange" />
          <em>毫秒</em>
        </label>
        <label>
          <span>MEMK 等待</span>
          <input v-model.number="reviveConfig.memkMs" type="number" min="0" max="5000" @change="onTimingChange" />
          <em>毫秒</em>
        </label>
        <label>
          <span>复活冷却</span>
          <input v-model.number="reviveConfig.cooldownMs" type="number" min="0" max="5000" @change="onTimingChange" />
          <em>毫秒</em>
        </label>
      </div>

      <p v-if="reviveError" class="error">{{ reviveError }}</p>
      <p v-if="revive.error" class="hint">{{ revive.error }}</p>
      <p v-else-if="revive.lastResult" class="hint">上次结果：{{ revive.lastResult }}</p>
    </section>

    <section v-if="page === 'features'" class="card">
      <div class="status-head">
        <span class="dot" :class="tools.fog.enabled || tools.clickTp.enabled || tools.dodge.enabled ? 'ok' : 'idle'"></span>
        <span class="phase">辅助工具</span>
      </div>

      <div class="actions tools-actions">
        <button class="primary" :disabled="!status.gameOpen || busy" @click="toggleFog">
          {{ tools.fog.enabled ? "恢复迷雾" : "解锁迷雾" }}
        </button>
        <label class="switch">
          <input type="checkbox" :checked="tools.clickTp.enabled" :disabled="!status.gameOpen || busy" @change="toggleClickTp" />
          <span>鼠标瞬移</span>
        </label>
        <label class="switch">
          <input type="checkbox" :checked="tools.dodge.enabled" :disabled="!status.gameOpen || busy" @change="toggleDodge" />
          <span>瞬移躲BOSS技能</span>
        </label>
      </div>

      <p class="hint">解锁迷雾：{{ tools.fog.reason }}</p>
      <p class="hint">
        鼠标瞬移：{{ tools.clickTp.error || tools.clickTp.reason }}
        <template v-if="tools.clickTp.last">
          （上次坐标 {{ Math.round(tools.clickTp.last.x) }}, {{ Math.round(tools.clickTp.last.y) }}）
        </template>
      </p>
      <p v-if="toolsError" class="error">{{ toolsError }}</p>
    </section>

    <section v-if="page === 'home'" class="tips">
      <h2>登录步骤</h2>
      <ol>
        <li>点「打开游戏窗口」，使用手机验证码登录；登录页已自动补上微信扫码入口。</li>
        <li>登录成功后这里会自动显示「已登录」和当前客户端版本。</li>
        <li>登录完成后，点上方「功能模块」使用快速复活等功能。</li>
        <li>安卓：进游戏后点右上角「助手」悬浮球呼出本页；开启脚本后点「返回游戏」，脚本会在游戏窗口里自动执行。</li>
      </ol>
    </section>

    <section v-if="page === 'features'" class="tips">
      <h2>使用说明</h2>
      <ol>
        <li>先打开游戏窗口并完成登录，进入地图后开启「快速复活」。</li>
        <li>默认使用传送回营地复活（免费）：英雄倒地后自动结束战斗并回营地复活，再传回原位。</li>
        <li>全灭时会自动点放弃并处理确认弹窗，回城复活后自动回到原地图。</li>
        <li>安卓：在工具页点顶部「返回游戏」回到游戏窗口；游戏窗口右上角「助手」悬浮球可随时切回工具页。</li>
      </ol>
    </section>
  </main>
</template>

<style>
:root {
  font-family: "Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif;
  color: #1f2937;
  background: #eef2f7;
  font-synthesis: none;
  text-rendering: optimizeLegibility;
}

* {
  box-sizing: border-box;
}

html,
body {
  margin: 0;
  min-height: 100%;
}

.page {
  max-width: 520px;
  margin: 0 auto;
  padding: 16px 18px 28px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}

.logo {
  width: 44px;
  height: 44px;
  border-radius: 12px;
  display: grid;
  place-items: center;
  color: #fff;
  font-size: 22px;
  font-weight: 700;
  background: linear-gradient(135deg, #2563eb, #7c3aed);
  box-shadow: 0 6px 16px rgba(37, 99, 235, 0.25);
}

.brand h1 {
  margin: 0;
  font-size: 20px;
  line-height: 1.2;
}

.brand p {
  margin: 3px 0 0;
  font-size: 12px;
  color: #64748b;
}

.version {
  margin-left: auto;
  font-size: 12px;
  color: #64748b;
  background: #fff;
  border-radius: 999px;
  padding: 4px 10px;
}

.nav {
  display: flex;
  gap: 8px;
  margin-bottom: 14px;
  background: #fff;
  border-radius: 12px;
  padding: 5px;
  box-shadow: 0 4px 14px rgba(15, 23, 42, 0.05);
}

.return-bar {
  display: flex;
  margin-bottom: 12px;
}

.tab {
  flex: 1;
  padding: 8px 10px;
  border-radius: 9px;
  background: transparent;
  color: #64748b;
  font-size: 13px;
  font-weight: 600;
}

.tab.active {
  color: #fff;
  background: linear-gradient(135deg, #2563eb, #4f46e5);
}

.card {
  background: #fff;
  border-radius: 16px;
  padding: 16px 18px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.06);
  margin-bottom: 14px;
}

.status-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #94a3b8;
}

.dot.ok {
  background: #16a34a;
  box-shadow: 0 0 0 4px rgba(22, 163, 74, 0.14);
}

.dot.wait {
  background: #f59e0b;
  box-shadow: 0 0 0 4px rgba(245, 158, 11, 0.14);
}

.dot.bad {
  background: #dc2626;
  box-shadow: 0 0 0 4px rgba(220, 38, 38, 0.14);
}

.phase {
  font-weight: 600;
  font-size: 15px;
}

.open-flag {
  margin-left: auto;
  font-size: 12px;
  color: #64748b;
}

.message {
  margin: 8px 0 12px;
  font-size: 13px;
  line-height: 1.6;
  color: #475569;
  word-break: break-all;
}

.meta {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin: 0;
}

.meta > div {
  background: #f8fafc;
  border-radius: 10px;
  padding: 8px 11px;
  min-width: 0;
}

.meta dt {
  font-size: 11px;
  color: #64748b;
  margin-bottom: 3px;
}

.meta dd {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
}

.row label {
  font-size: 12px;
  color: #64748b;
  white-space: nowrap;
}

select,
input {
  width: 100%;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 7px 9px;
  font-size: 13px;
  font-family: inherit;
  color: #1f2937;
  background: #fff;
}

select:disabled {
  background: #f1f5f9;
  color: #64748b;
}

.error {
  margin: 10px 0 0;
  font-size: 12px;
  color: #dc2626;
  word-break: break-all;
}

.hint {
  margin: 10px 0 0;
  font-size: 12px;
  color: #64748b;
  line-height: 1.5;
}

.actions {
  display: flex;
  gap: 10px;
  margin-top: 14px;
}

.stop-all-row {
  display: flex;
  margin: 0 0 12px;
}

.stop-all-btn {
  flex: 1;
  background: #dc2626;
  color: #fff;
}

.stop-all-btn:hover {
  background: #b91c1c;
}

button {
  flex: 1;
  border: 0;
  border-radius: 10px;
  padding: 10px 14px;
  font-size: 14px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  transition: opacity 0.15s, transform 0.15s;
}

button:active {
  transform: scale(0.99);
}

button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.primary {
  color: #fff;
  background: linear-gradient(135deg, #2563eb, #4f46e5);
}

.ghost {
  color: #334155;
  background: #e2e8f0;
}

.tools-actions {
  align-items: center;
}

.small-btn {
  flex: none;
  padding: 6px 12px;
  font-size: 12px;
}

.channels {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
  font-size: 12px;
  color: #64748b;
}

.channels label {
  display: flex;
  align-items: center;
  gap: 4px;
  color: #334155;
}

.channels input {
  width: 15px;
  height: 15px;
  margin: 0;
  padding: 0;
  accent-color: #2563eb;
}

.gacha-settings {
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: #f6f8fa;
  border: 1px solid #dde3ea;
  border-radius: 10px;
  padding: 10px 12px;
  margin-bottom: 12px;
}

.gacha-settings label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #374151;
}

.gacha-settings input {
  width: 70px;
  padding: 5px 6px;
  text-align: center;
}

.gacha-settings em {
  font-style: normal;
  font-size: 11px;
  color: #64748b;
}

.gacha-btns {
  align-items: stretch;
  gap: 8px;
}

.gacha-btns button {
  flex: 1;
  padding: 10px 8px;
  font-size: 14px;
  border-radius: 8px;
}

.gacha-clear-btn {
  flex: 0.7 !important;
  background: #e9edf2 !important;
  color: #374151 !important;
}

.turbo-btn {
  background: #fff3e0;
  color: #b45309;
}

.turbo-btn.active {
  background: #e67e22;
  color: #fff;
}

.gacha-start-btn {
  background: #2f9e5f !important;
  color: #fff !important;
}

.gacha-stop-btn {
  background: #c0392b !important;
  color: #fff !important;
}

.gacha-line2 {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 10px;
}

.gacha-status-text {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  color: #555;
  line-height: 1.4;
  word-break: break-all;
}

.mini-btn {
  flex: none;
  padding: 3px 8px;
  border-radius: 6px;
  background: #eef1f6;
  color: #374151;
  font-size: 11px;
  font-weight: 500;
}

.gacha-heroes {
  margin-top: 12px;
}

.gacha-hero-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.gacha-hero-title {
  font-size: 13px;
  font-weight: 600;
  color: #1f2937;
}

.gacha-hero-note {
  font-size: 11px;
  color: #64748b;
}

.hero-cards {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 4px 6px;
}

.hero-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid transparent;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  user-select: none;
}

.hero-card-red {
  background: #fdecea;
  border-color: #f0c4be;
  color: #b3261e;
}

.hero-card-orange {
  background: #fff8e1;
  border-color: #efe0b4;
  color: #8a6100;
}

.hero-check {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.hero-card input {
  width: 14px;
  height: 14px;
  margin: 0;
  padding: 0;
  accent-color: #2563eb;
}

.hero-counter {
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  opacity: 0.9;
}

.switch {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 10px 14px;
  border-radius: 10px;
  background: #e2e8f0;
  color: #334155;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  user-select: none;
}

.switch input {
  width: 16px;
  height: 16px;
  margin: 0;
  padding: 0;
  accent-color: #2563eb;
}

.link-btn {
  flex: none;
  width: 100%;
  margin-top: 10px;
  padding: 4px 0;
  background: transparent;
  color: #2563eb;
  font-size: 12px;
  font-weight: 500;
  text-align: left;
}

.timing {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 14px;
  margin-top: 14px;
}

.timing label {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: #64748b;
}

.timing label span {
  white-space: nowrap;
}

.timing input {
  width: 64px;
  padding: 5px 6px;
  text-align: center;
}

.timing em {
  font-style: normal;
  font-size: 12px;
  color: #64748b;
}

.tips {
  background: rgba(255, 255, 255, 0.6);
  border-radius: 14px;
  padding: 12px 18px;
}

.tips h2 {
  margin: 0 0 6px;
  font-size: 13px;
  color: #334155;
}

.tips ol {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.75;
  color: #64748b;
}
</style>
