//! 百炼助手 · 桌面端（Windows / macOS）
//!
//! 当前功能：
//!  - 登录：独立游戏窗口（移动端 UA、会话持久化、登录页辅助、状态检测）
//!  - 快速复活：移植自旧版助手（tp/instant/item/ad/free 等方式，开启才建定时器）

use serde::{Deserialize, Serialize};
use std::net::TcpListener;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

const GAME_LABEL: &str = "game";
const MAIN_LABEL: &str = "main";

/// 当前进程的多开实例编号（1 = 主实例，2+ = 第 2、3… 个实例）。
static INSTANCE_SLOT: OnceLock<u32> = OnceLock::new();

/// 兼容模式：关闭 WebView2 显卡加速，解决部分 Win10 机器渲染进程崩溃。
static GAME_COMPAT_MODE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn requested_instance_slot() -> Option<u32> {
    if let Ok(value) = std::env::var("BAILIAN_INSTANCE") {
        if let Ok(slot) = value.trim().parse::<u32>() {
            if slot >= 1 {
                return Some(slot);
            }
        }
    }
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if let Some(rest) = arg.strip_prefix("--instance=") {
            if let Ok(slot) = rest.trim().parse::<u32>() {
                if slot >= 1 {
                    return Some(slot);
                }
            }
            continue;
        }
        if arg == "--instance" {
            if let Some(value) = args.next() {
                if let Ok(slot) = value.trim().parse::<u32>() {
                    if slot >= 1 {
                        return Some(slot);
                    }
                }
            }
        }
    }
    None
}

/// 自动分配实例槽位：用本机端口占位保持整个进程生命周期；
/// 显式指定 --instance N 时优先用 N，被占用就往后找空位。
fn claim_instance_slot() -> u32 {
    *INSTANCE_SLOT.get_or_init(|| {
        let preferred = requested_instance_slot().unwrap_or(1);
        for offset in 0..64u32 {
            let slot = ((preferred.saturating_sub(1) + offset) % 64) + 1;
            let port = 38940 + slot as u16;
            if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
                // 监听器故意泄漏，随进程退出自动释放端口
                Box::leak(Box::new(listener));
                return slot;
            }
        }
        preferred
    })
}

fn current_instance_slot() -> u32 {
    *INSTANCE_SLOT.get().unwrap_or(&1)
}

/// 游戏窗口独立的 WebView2 数据目录：每个多开实例保存各自的账号 Cookie。
#[cfg(target_os = "windows")]
fn game_profile_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    let slot = current_instance_slot();
    let base = app.path().app_data_dir().ok()?;
    let dir = if slot <= 1 {
        base.join("game-profile")
    } else {
        base.join(format!("game-profile-{slot}"))
    };
    if std::fs::create_dir_all(&dir).is_ok() {
        Some(dir)
    } else {
        None
    }
}

/// 清理 WebView2 的 GPU/着色器/代码缓存（保留 Cookie 和登录态）。
/// 这些缓存损坏时会导致渲染进程 STATUS_ACCESS_VIOLATION 崩溃、页面显示“此页存在问题”。
#[cfg(target_os = "windows")]
fn clear_game_gpu_cache(profile: &std::path::Path) {
    let root = profile.join("EBWebView");
    let candidates = [
        "Default/GPUCache",
        "Default/GrShaderCache",
        "Default/ShaderCache",
        "Default/DawnGraphiteCache",
        "Default/DawnWebGPUCache",
        "Default/Code Cache",
        "Default/Cache",
        "GrShaderCache",
        "ShaderCache",
        "GraphiteDawnCache",
    ];
    for rel in candidates {
        let path = root.join(rel);
        if path.exists() {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}
const GAME_TITLE: &str = "百炼游戏";

const GAME_URL: &str = "https://mprogram.boomegg.cn/box/game/wx77200645d1c7f35f/h5?appid=wx77200645d1c7f35f&game_platform=h5";

/// 使用 Android UA 打开 H5 游戏，和旧版助手保持一致，登录页才会按手机页面渲染。
const MOBILE_UA: &str = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

/// 由 runtime/src/index.ts 经 esbuild 生成，文档创建前注入游戏窗口。
const RUNTIME_JS: &str = include_str!("../scripts/runtime.js");

/// 字段映射（按游戏 build 区分），文档创建前一并注入为 window.__bailianMapping。
const MAPPING_JSON: &str = include_str!("../mapping.json");

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct LoginStatus {
    /// idle | loading | login | logged_in | error
    phase: String,
    message: String,
    build: String,
    account: String,
    page_url: String,
    game_open: bool,
}

impl Default for LoginStatus {
    fn default() -> Self {
        Self {
            phase: "idle".to_string(),
            message: "尚未打开游戏窗口".to_string(),
            build: String::new(),
            account: String::new(),
            page_url: String::new(),
            game_open: false,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct LoginReport {
    phase: Option<String>,
    message: Option<String>,
    build: Option<String>,
    account: Option<String>,
    page_url: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ReviveConfig {
    enabled: bool,
    mode: String,
    delay_ms: u32,
    scan_ms: u32,
    memk_ms: u32,
    cooldown_ms: u32,
}

impl Default for ReviveConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: "tp".to_string(),
            delay_ms: 0,
            scan_ms: 100,
            memk_ms: 500,
            cooldown_ms: 200,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct RevivePoint {
    x: f64,
    y: f64,
    text: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RevivePayload {
    available: bool,
    enabled: bool,
    mode: String,
    delay_ms: u32,
    scan_ms: u32,
    memk_ms: u32,
    cooldown_ms: u32,
    count: u64,
    dead_count: u32,
    busy: bool,
    phase: String,
    reason: String,
    last_result: String,
    confirm_at: Option<RevivePoint>,
    build: String,
    error: String,
}

impl Default for RevivePayload {
    fn default() -> Self {
        Self {
            available: false,
            enabled: false,
            mode: "tp".to_string(),
            delay_ms: 0,
            scan_ms: 100,
            memk_ms: 500,
            cooldown_ms: 200,
            count: 0,
            dead_count: 0,
            busy: false,
            phase: String::new(),
            reason: "快速复活尚未开启".to_string(),
            last_result: String::new(),
            confirm_at: None,
            build: String::new(),
            error: String::new(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ToolsConfig {
    fog_enabled: bool,
    click_tp_enabled: bool,
    dodge_skill_enabled: bool,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct PointXY {
    x: f64,
    y: f64,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct FogStatus {
    enabled: bool,
    reason: String,
    hidden: u32,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ClickTpStatus {
    enabled: bool,
    reason: String,
    error: String,
    count: u64,
    last: Option<PointXY>,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct DodgeStatus {
    enabled: bool,
    reason: String,
    error: String,
    count: u64,
    last: Option<PointXY>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ToolsPayload {
    fog: FogStatus,
    click_tp: ClickTpStatus,
    dodge: DodgeStatus,
}

impl Default for ToolsPayload {
    fn default() -> Self {
        Self {
            fog: FogStatus {
                enabled: false,
                reason: "迷雾尚未解锁".to_string(),
                hidden: 0,
            },
            click_tp: ClickTpStatus {
                enabled: false,
                reason: "鼠标瞬移已关闭".to_string(),
                error: String::new(),
                count: 0,
                last: None,
            },
            dodge: DodgeStatus {
                enabled: false,
                reason: "瞬移躲技能已关闭".to_string(),
                error: String::new(),
                count: 0,
                last: None,
            },
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RedChannels {
    world: bool,
    cross: bool,
    guild: bool,
}

impl Default for RedChannels {
    fn default() -> Self {
        Self {
            world: true,
            cross: true,
            guild: true,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct FeaturesConfig {
    mob_enabled: bool,
    mob_seconds: f64,
    boss_enabled: bool,
    boss_seconds: f64,
    chest_enabled: bool,
    auto_dismantle_enabled: bool,
    auto_dismantle_max_level: f64,
    auto_dismantle_max_quality: f64,
    auto_dismantle_interval_ms: f64,
    auto_dismantle_positions: Vec<u32>,
    red_enabled: bool,
    red_gap: String,
    red_channels: RedChannels,
}

impl Default for FeaturesConfig {
    fn default() -> Self {
        Self {
            mob_enabled: false,
            mob_seconds: 1.0,
            boss_enabled: false,
            boss_seconds: 3.0,
            chest_enabled: false,
            auto_dismantle_enabled: false,
            auto_dismantle_max_level: 105.0,
            auto_dismantle_max_quality: 5.0,
            auto_dismantle_interval_ms: 400.0,
            auto_dismantle_positions: vec![1, 2, 3, 4, 5, 6],
            red_enabled: false,
            red_gap: "100-200".to_string(),
            red_channels: RedChannels::default(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct TogglePart {
    enabled: bool,
    seconds: f64,
    reason: String,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct KillsPart {
    mob: u64,
    boss: u64,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct MapFeaturePart {
    mob: TogglePart,
    boss: TogglePart,
    entering: bool,
    kills: KillsPart,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ChestPart {
    enabled: bool,
    count: u64,
    busy: bool,
    reason: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct AutoDismantlePart {
    enabled: bool,
    max_level: f64,
    max_quality: f64,
    busy: bool,
    applied: bool,
    action: String,
    error: String,
}

impl Default for AutoDismantlePart {
    fn default() -> Self {
        Self {
            enabled: false,
            max_level: 105.0,
            max_quality: 5.0,
            busy: false,
            applied: false,
            action: "已关闭".to_string(),
            error: String::new(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RedPart {
    enabled: bool,
    gap_mode: String,
    channels: RedChannels,
    today: u64,
    green: u64,
    pending: u32,
    event: bool,
    reason: String,
    role: String,
}

impl Default for RedPart {
    fn default() -> Self {
        Self {
            enabled: false,
            gap_mode: "100-200".to_string(),
            channels: RedChannels::default(),
            today: 0,
            green: 0,
            pending: 0,
            event: false,
            reason: "已关闭".to_string(),
            role: String::new(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct FeaturesPayload {
    map: MapFeaturePart,
    chest: ChestPart,
    auto_dismantle: AutoDismantlePart,
    red: RedPart,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct GachaHero {
    id: u64,
    name: String,
    quality: u32,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct GachaStats {
    draws: u64,
    kept: u64,
    abandoned: u64,
    refreshes: u64,
    green_spent: f64,
    red_appear: u64,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct GachaCandidate {
    hero_id: u64,
    name: String,
    quality: u32,
    selected: bool,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct GachaRecord {
    id: u64,
    name: String,
    quality: u32,
    count: u64,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct GachaCounter {
    appear: u64,
    hit: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct GachaPayload {
    ready: bool,
    state_reason: String,
    running: bool,
    action: String,
    error: String,
    stop_reason: String,
    last_hero: Option<GachaHero>,
    stats: GachaStats,
    candidates: Vec<GachaCandidate>,
    records: Vec<GachaRecord>,
    counters: std::collections::HashMap<String, GachaCounter>,
    fragments: std::collections::HashMap<String, f64>,
    gold: Option<f64>,
    green: Option<f64>,
    context_id: Option<i64>,
    bet: Option<i64>,
    draw_count: Option<i64>,
    build: String,
}

impl Default for GachaPayload {
    fn default() -> Self {
        Self {
            ready: false,
            state_reason: "尚未连接游戏".to_string(),
            running: false,
            action: String::new(),
            error: String::new(),
            stop_reason: String::new(),
            last_hero: None,
            stats: GachaStats::default(),
            candidates: Vec::new(),
            records: Vec::new(),
            counters: std::collections::HashMap::new(),
            fragments: std::collections::HashMap::new(),
            gold: None,
            green: None,
            context_id: None,
            bet: None,
            draw_count: None,
            build: String::new(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct GachaStartOpts {
    targets: Vec<String>,
    keep_quality: u32,
    max_draws: u64,
    delay_ms: u64,
    turbo: bool,
    refresh: bool,
    max_green: f64,
    max_bet: bool,
    always_abandon: bool,
}

impl Default for GachaStartOpts {
    fn default() -> Self {
        Self {
            targets: Vec::new(),
            keep_quality: 6,
            max_draws: 0,
            delay_ms: 1200,
            turbo: false,
            refresh: false,
            max_green: 0.0,
            max_bet: true,
            always_abandon: false,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct FastFarmPayload {
    running: bool,
    action: String,
    error: String,
    stop_reason: String,
    selected: Vec<String>,
    kills: u64,
    gold: Option<f64>,
    earned: f64,
    elapsed_sec: f64,
    gold_rate: f64,
    build: String,
}

impl Default for FastFarmPayload {
    fn default() -> Self {
        Self {
            running: false,
            action: "尚未开始".to_string(),
            error: String::new(),
            stop_reason: String::new(),
            selected: Vec::new(),
            kills: 0,
            gold: None,
            earned: 0.0,
            elapsed_sec: 0.0,
            gold_rate: 0.0,
            build: String::new(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct FastFarmStartOpts {
    monsters: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct TrainingConfig {
    enabled: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct TrainingPayload {
    enabled: bool,
    busy: bool,
    action: String,
    error: String,
    upgrades: u64,
    normal_level: u64,
    advanced_level: u64,
    build: String,
}

impl Default for TrainingPayload {
    fn default() -> Self {
        Self {
            enabled: false,
            busy: false,
            action: "已关闭".to_string(),
            error: String::new(),
            upgrades: 0,
            normal_level: 0,
            advanced_level: 0,
            build: String::new(),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct TitleState {
    login: Option<LoginReport>,
    revive: Option<RevivePayload>,
    tools: Option<ToolsPayload>,
    features: Option<FeaturesPayload>,
    gacha: Option<GachaPayload>,
    fastfarm: Option<FastFarmPayload>,
    training: Option<TrainingPayload>,
}

/// 宿主主动从游戏页读取的运行时快照（不依赖页面 IPC 回传，macOS WKWebView 也稳定）。
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct RuntimeSnapshot {
    injected: bool,
    login: Option<LoginReport>,
    revive: Option<RevivePayload>,
    tools: Option<ToolsPayload>,
    features: Option<FeaturesPayload>,
    fastfarm: Option<FastFarmPayload>,
    gacha: Option<GachaPayload>,
    training: Option<TrainingPayload>,
}

struct AppData {
    login: LoginStatus,
    revive: RevivePayload,
    revive_config: ReviveConfig,
    tools: ToolsPayload,
    tools_config: ToolsConfig,
    features: FeaturesPayload,
    features_config: FeaturesConfig,
    gacha: GachaPayload,
    gacha_progress_at: Option<Instant>,
    gacha_progress_sig: String,
    fastfarm: FastFarmPayload,
    training: TrainingPayload,
    training_config: TrainingConfig,
    last_confirm_click: Option<Instant>,
}

struct AppState {
    data: Mutex<AppData>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            data: Mutex::new(AppData {
                login: LoginStatus::default(),
                revive: RevivePayload::default(),
                revive_config: ReviveConfig::default(),
                tools: ToolsPayload::default(),
                tools_config: ToolsConfig::default(),
                features: FeaturesPayload::default(),
                features_config: FeaturesConfig::default(),
                gacha: GachaPayload::default(),
                gacha_progress_at: None,
                gacha_progress_sig: String::new(),
                fastfarm: FastFarmPayload::default(),
                training: TrainingPayload::default(),
                training_config: TrainingConfig::default(),
                last_confirm_click: None,
            }),
        }
    }
}

fn cap_text(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    let mut out: String = trimmed.chars().take(max_chars).collect();
    if trimmed.chars().count() > max_chars {
        out.push('…');
    }
    out
}

/// 去掉查询参数和 hash，界面只展示页面路径，不把登录票据带到界面日志里。
fn clean_url(raw: &str) -> String {
    let no_query = raw.split('?').next().unwrap_or(raw);
    let no_hash = no_query.split('#').next().unwrap_or(no_query);
    cap_text(no_hash, 300)
}

fn emit_login(app: &AppHandle, status: &LoginStatus) {
    let _ = app.emit_to(MAIN_LABEL, "login-state", status.clone());
}

fn emit_revive(app: &AppHandle, status: &RevivePayload) {
    let _ = app.emit_to(MAIN_LABEL, "revive-state", status.clone());
}

fn emit_tools(app: &AppHandle, status: &ToolsPayload) {
    let _ = app.emit_to(MAIN_LABEL, "tools-state", status.clone());
}

fn emit_features(app: &AppHandle, status: &FeaturesPayload) {
    let _ = app.emit_to(MAIN_LABEL, "features-state", status.clone());
}

fn emit_gacha(app: &AppHandle, status: &GachaPayload) {
    let _ = app.emit_to(MAIN_LABEL, "gacha-state", status.clone());
}

fn gacha_progress_sig(payload: &GachaPayload) -> String {
    format!(
        "{}|{}|{}|{}|{}|{}|{}",
        payload.running,
        payload.stats.draws,
        payload.stats.abandoned,
        payload.stats.refreshes,
        payload.stats.kept,
        payload.action,
        payload.error
    )
}

fn store_gacha_report(data: &mut AppData, payload: GachaPayload) {
    let sig = gacha_progress_sig(&payload);
    if sig != data.gacha_progress_sig {
        data.gacha_progress_sig = sig;
        if payload.running {
            data.gacha_progress_at = Some(Instant::now());
        }
    }
    data.gacha = payload;
}

fn emit_fastfarm(app: &AppHandle, status: &FastFarmPayload) {
    let _ = app.emit_to(MAIN_LABEL, "fastfarm-state", status.clone());
}

fn emit_training(app: &AppHandle, status: &TrainingPayload) {
    let _ = app.emit_to(MAIN_LABEL, "training-state", status.clone());
}

fn sanitize_training(mut payload: TrainingPayload) -> TrainingPayload {
    payload.action = cap_text(&payload.action, 200);
    payload.error = cap_text(&payload.error, 200);
    payload.build = cap_text(&payload.build, 64);
    payload
}

fn sanitize_fastfarm(mut payload: FastFarmPayload) -> FastFarmPayload {
    payload.action = cap_text(&payload.action, 200);
    payload.error = cap_text(&payload.error, 200);
    payload.stop_reason = cap_text(&payload.stop_reason, 200);
    payload.build = cap_text(&payload.build, 64);
    payload.selected = payload
        .selected
        .into_iter()
        .take(32)
        .map(|name| cap_text(&name, 60))
        .collect();
    payload
}

fn sanitize_gacha(mut payload: GachaPayload) -> GachaPayload {
    payload.state_reason = cap_text(&payload.state_reason, 200);
    payload.action = cap_text(&payload.action, 200);
    payload.error = cap_text(&payload.error, 200);
    payload.stop_reason = cap_text(&payload.stop_reason, 200);
    payload.build = cap_text(&payload.build, 64);
    for hero in &mut payload.candidates {
        hero.name = cap_text(&hero.name, 60);
    }
    for rec in &mut payload.records {
        rec.name = cap_text(&rec.name, 60);
    }
    if let Some(hero) = &mut payload.last_hero {
        hero.name = cap_text(&hero.name, 60);
    }
    payload
}

fn sanitize_features(mut payload: FeaturesPayload) -> FeaturesPayload {
    payload.map.mob.seconds = payload.map.mob.seconds.clamp(1.0, 600.0);
    payload.map.boss.seconds = payload.map.boss.seconds.clamp(1.0, 600.0);
    payload.map.mob.reason = cap_text(&payload.map.mob.reason, 240);
    payload.map.boss.reason = cap_text(&payload.map.boss.reason, 240);
    payload.chest.reason = cap_text(&payload.chest.reason, 240);
    payload.auto_dismantle.max_level = payload.auto_dismantle.max_level.clamp(0.0, 999.0);
    payload.auto_dismantle.max_quality = payload.auto_dismantle.max_quality.clamp(1.0, 9.0);
    payload.auto_dismantle.action = cap_text(&payload.auto_dismantle.action, 240);
    payload.auto_dismantle.error = cap_text(&payload.auto_dismantle.error, 240);
    payload.red.reason = cap_text(&payload.red.reason, 240);
    payload.red.role = cap_text(&payload.red.role, 80);
    if !matches!(payload.red.gap_mode.as_str(), "1-10" | "10-50" | "50-100" | "100-200") {
        payload.red.gap_mode = "100-200".to_string();
    }
    payload
}

fn sanitize_tools(mut payload: ToolsPayload) -> ToolsPayload {
    payload.fog.reason = cap_text(&payload.fog.reason, 200);
    payload.click_tp.reason = cap_text(&payload.click_tp.reason, 200);
    payload.click_tp.error = cap_text(&payload.click_tp.error, 200);
    if let Some(last) = &payload.click_tp.last {
        if !last.x.is_finite() || !last.y.is_finite() {
            payload.click_tp.last = None;
        }
    }
    payload.dodge.reason = cap_text(&payload.dodge.reason, 200);
    payload.dodge.error = cap_text(&payload.dodge.error, 200);
    if let Some(last) = &payload.dodge.last {
        if !last.x.is_finite() || !last.y.is_finite() {
            payload.dodge.last = None;
        }
    }
    payload
}

fn apply_login_report(current: &mut LoginStatus, payload: LoginReport) {
    if let Some(phase) = payload.phase {
        match phase.as_str() {
            "loading" | "login" | "logged_in" => current.phase = phase,
            _ => {}
        }
    }
    if let Some(message) = payload.message {
        current.message = cap_text(&message, 200);
    }
    if let Some(build) = payload.build {
        current.build = cap_text(&build, 64);
    }
    if let Some(account) = payload.account {
        current.account = cap_text(&account, 80);
    }
    if let Some(page_url) = payload.page_url {
        current.page_url = clean_url(&page_url);
    }
    current.game_open = true;
}

fn sanitize_mode(mode: &str) -> String {
    match mode {
        "tp" | "instant" | "item" | "ad" | "free" | "local" => mode.to_string(),
        _ => "tp".to_string(),
    }
}

fn sanitize_revive(mut payload: RevivePayload) -> RevivePayload {
    payload.mode = sanitize_mode(&payload.mode);
    payload.delay_ms = payload.delay_ms.min(10_000);
    payload.scan_ms = payload.scan_ms.clamp(30, 1000);
    payload.memk_ms = payload.memk_ms.min(5000);
    payload.cooldown_ms = payload.cooldown_ms.min(5000);
    payload.reason = cap_text(&payload.reason, 300);
    payload.last_result = cap_text(&payload.last_result, 200);
    payload.phase = cap_text(&payload.phase, 40);
    payload.error = cap_text(&payload.error, 200);
    payload.build = cap_text(&payload.build, 64);
    if let Some(point) = &payload.confirm_at {
        if !point.x.is_finite() || !point.y.is_finite() || point.x <= 0.0 || point.y <= 0.0 {
            payload.confirm_at = None;
        }
    }
    payload
}

fn snapshot_login(state: &State<'_, AppState>) -> LoginStatus {
    state
        .data
        .lock()
        .map(|guard| guard.login.clone())
        .unwrap_or_default()
}

fn snapshot_revive(state: &State<'_, AppState>) -> RevivePayload {
    state
        .data
        .lock()
        .map(|guard| guard.revive.clone())
        .unwrap_or_default()
}

fn current_revive_config(app: &AppHandle) -> ReviveConfig {
    app.state::<AppState>()
        .data
        .lock()
        .map(|guard| guard.revive_config.clone())
        .unwrap_or_default()
}

/// 把当前快速复活配置下发给游戏页运行时（窗口不在或页面未就绪时忽略）。
fn push_revive_config(app: &AppHandle) {
    let config = current_revive_config(app);
    let Ok(json) = serde_json::to_string(&config) else {
        return;
    };
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        let script = format!(
            "try{{window.__bailianRevive&&window.__bailianRevive.configure({json});}}catch(e){{}}"
        );
        let _ = window.eval(script);
    }
}

fn push_tools_config(app: &AppHandle) {
    let config = app
        .state::<AppState>()
        .data
        .lock()
        .map(|guard| guard.tools_config.clone())
        .unwrap_or_default();
    let Ok(json) = serde_json::to_string(&config) else {
        return;
    };
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        let script = format!(
            "try{{window.__bailianTools&&window.__bailianTools.configure({json});}}catch(e){{}}"
        );
        let _ = window.eval(script);
    }
}

fn push_features_config(app: &AppHandle) {
    let config = app
        .state::<AppState>()
        .data
        .lock()
        .map(|guard| guard.features_config.clone())
        .unwrap_or_default();
    let Ok(json) = serde_json::to_string(&config) else {
        return;
    };
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        let script = format!(
            "try{{window.__bailianFeatures&&window.__bailianFeatures.configure({json});}}catch(e){{}}"
        );
        let _ = window.eval(script);
    }
}

fn push_training_config(app: &AppHandle) {
    let config = app
        .state::<AppState>()
        .data
        .lock()
        .map(|guard| guard.training_config.clone())
        .unwrap_or_default();
    let Ok(json) = serde_json::to_string(&config) else {
        return;
    };
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        let script = format!(
            "try{{window.__bailianTraining&&window.__bailianTraining.configure({json});}}catch(e){{}}"
        );
        let _ = window.eval(script);
    }
}

#[tauri::command]
fn get_login_state(state: State<'_, AppState>) -> LoginStatus {
    snapshot_login(&state)
}

#[tauri::command]
fn report_login(app: AppHandle, state: State<'_, AppState>, payload: LoginReport) {
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        apply_login_report(&mut data.login, payload);
        data.login.clone()
    };
    emit_login(&app, &snapshot);
}

#[tauri::command]
fn get_revive_config(state: State<'_, AppState>) -> ReviveConfig {
    state
        .data
        .lock()
        .map(|guard| guard.revive_config.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn get_revive_state(state: State<'_, AppState>) -> RevivePayload {
    snapshot_revive(&state)
}

#[tauri::command]
fn set_revive_config(
    app: AppHandle,
    state: State<'_, AppState>,
    config: ReviveConfig,
) -> RevivePayload {
    let normalized = ReviveConfig {
        enabled: config.enabled,
        mode: sanitize_mode(&config.mode),
        delay_ms: config.delay_ms.min(10_000),
        scan_ms: config.scan_ms.clamp(30, 1000),
        memk_ms: config.memk_ms.min(5000),
        cooldown_ms: config.cooldown_ms.min(5000),
    };
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return RevivePayload::default();
        };
        let prev_enabled = data.revive.enabled;
        data.revive_config = normalized.clone();
        // 先乐观更新界面，运行时随后会上报真实状态
        data.revive.enabled = normalized.enabled;
        data.revive.mode = normalized.mode.clone();
        data.revive.delay_ms = normalized.delay_ms;
        data.revive.scan_ms = normalized.scan_ms;
        data.revive.memk_ms = normalized.memk_ms;
        data.revive.cooldown_ms = normalized.cooldown_ms;
        if normalized.enabled && !prev_enabled {
            data.revive.reason = "正在开启…".to_string();
            data.revive.error.clear();
        } else if !normalized.enabled {
            data.revive.reason = "快速复活尚未开启".to_string();
            data.revive.error.clear();
        }
        data.revive.clone()
    };
    emit_revive(&app, &snapshot);
    push_revive_config(&app);
    snapshot
}

#[tauri::command]
fn revive_now(app: AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window(GAME_LABEL) else {
        return Err("请先打开游戏窗口并进入游戏".to_string());
    };
    window
        .eval("try{window.__bailianRevive&&window.__bailianRevive.reviveNow();}catch(e){}")
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn get_tools_config(state: State<'_, AppState>) -> ToolsConfig {
    state
        .data
        .lock()
        .map(|guard| guard.tools_config.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn get_tools_state(state: State<'_, AppState>) -> ToolsPayload {
    state
        .data
        .lock()
        .map(|guard| guard.tools.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn set_tools_config(
    app: AppHandle,
    state: State<'_, AppState>,
    config: ToolsConfig,
) -> ToolsPayload {
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return ToolsPayload::default();
        };
        let prev_fog = data.tools.fog.enabled;
        let prev_tp = data.tools.click_tp.enabled;
        let prev_dodge = data.tools.dodge.enabled;
        data.tools_config = ToolsConfig {
            fog_enabled: config.fog_enabled,
            click_tp_enabled: config.click_tp_enabled,
            dodge_skill_enabled: config.dodge_skill_enabled,
        };
        data.tools.fog.enabled = data.tools_config.fog_enabled;
        data.tools.click_tp.enabled = data.tools_config.click_tp_enabled;
        data.tools.dodge.enabled = data.tools_config.dodge_skill_enabled;
        if data.tools_config.fog_enabled && !prev_fog {
            data.tools.fog.reason = "正在开启…".to_string();
        } else if !data.tools_config.fog_enabled {
            data.tools.fog.reason = "迷雾尚未解锁".to_string();
        }
        if data.tools_config.click_tp_enabled && !prev_tp {
            data.tools.click_tp.reason = "正在开启…".to_string();
            data.tools.click_tp.error.clear();
        } else if !data.tools_config.click_tp_enabled {
            data.tools.click_tp.reason = "鼠标瞬移已关闭".to_string();
            data.tools.click_tp.error.clear();
        }
        if data.tools_config.dodge_skill_enabled && !prev_dodge {
            data.tools.dodge.reason = "正在开启…".to_string();
            data.tools.dodge.error.clear();
        } else if !data.tools_config.dodge_skill_enabled {
            data.tools.dodge.reason = "瞬移躲技能已关闭".to_string();
            data.tools.dodge.error.clear();
        }
        data.tools.clone()
    };
    emit_tools(&app, &snapshot);
    push_tools_config(&app);
    snapshot
}

#[tauri::command]
fn clear_stuck(app: AppHandle) -> Result<String, String> {
    let Some(window) = app.get_webview_window(GAME_LABEL) else {
        return Err("请先打开游戏窗口并进入游戏".to_string());
    };
    window
        .eval("try{window.__bailianTools&&window.__bailianTools.clearStuck();}catch(e){}")
        .map_err(|error| error.to_string())?;
    Ok("已清除卡图标记".to_string())
}

#[tauri::command]
fn report_tools(app: AppHandle, state: State<'_, AppState>, payload: ToolsPayload) {
    let payload = sanitize_tools(payload);
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        data.tools = payload;
        data.tools.clone()
    };
    emit_tools(&app, &snapshot);
}

#[tauri::command]
fn get_features_config(state: State<'_, AppState>) -> FeaturesConfig {
    state
        .data
        .lock()
        .map(|guard| guard.features_config.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn get_features_state(state: State<'_, AppState>) -> FeaturesPayload {
    state
        .data
        .lock()
        .map(|guard| guard.features.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn set_features_config(
    app: AppHandle,
    state: State<'_, AppState>,
    config: FeaturesConfig,
) -> FeaturesPayload {
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return FeaturesPayload::default();
        };
        let normalized = FeaturesConfig {
            mob_enabled: config.mob_enabled,
            mob_seconds: config.mob_seconds.clamp(1.0, 600.0),
            boss_enabled: config.boss_enabled,
            boss_seconds: config.boss_seconds.clamp(1.0, 600.0),
            chest_enabled: config.chest_enabled,
            auto_dismantle_enabled: config.auto_dismantle_enabled,
            auto_dismantle_max_level: config.auto_dismantle_max_level.clamp(0.0, 999.0),
            auto_dismantle_max_quality: config.auto_dismantle_max_quality.clamp(1.0, 9.0),
            auto_dismantle_interval_ms: config.auto_dismantle_interval_ms.clamp(100.0, 60000.0),
            auto_dismantle_positions: {
                let mut positions: Vec<u32> = config
                    .auto_dismantle_positions
                    .into_iter()
                    .filter(|p| (1..=8).contains(p))
                    .collect();
                positions.sort_unstable();
                positions.dedup();
                positions
            },
            red_enabled: config.red_enabled,
            red_gap: if matches!(config.red_gap.as_str(), "1-10" | "10-50" | "50-100" | "100-200") {
                config.red_gap.clone()
            } else {
                "100-200".to_string()
            },
            red_channels: config.red_channels.clone(),
        };
        let prev_mob = data.features.map.mob.enabled;
        let prev_boss = data.features.map.boss.enabled;
        let prev_chest = data.features.chest.enabled;
        let prev_auto_dismantle = data.features.auto_dismantle.enabled;
        let prev_red = data.features.red.enabled;
        data.features_config = normalized.clone();
        data.features.map.mob.enabled = normalized.mob_enabled;
        data.features.map.mob.seconds = normalized.mob_seconds;
        data.features.map.boss.enabled = normalized.boss_enabled;
        data.features.map.boss.seconds = normalized.boss_seconds;
        data.features.chest.enabled = normalized.chest_enabled;
        data.features.auto_dismantle.enabled = normalized.auto_dismantle_enabled;
        data.features.auto_dismantle.max_level = normalized.auto_dismantle_max_level;
        data.features.auto_dismantle.max_quality = normalized.auto_dismantle_max_quality;
        if normalized.auto_dismantle_enabled && !prev_auto_dismantle {
            data.features.auto_dismantle.busy = true;
            data.features.auto_dismantle.applied = false;
            data.features.auto_dismantle.action = "正在设置…".to_string();
            data.features.auto_dismantle.error.clear();
        } else if !normalized.auto_dismantle_enabled {
            data.features.auto_dismantle.busy = false;
            data.features.auto_dismantle.applied = false;
            data.features.auto_dismantle.action = "已关闭".to_string();
            data.features.auto_dismantle.error.clear();
        }
        data.features.red.enabled = normalized.red_enabled;
        data.features.red.gap_mode = normalized.red_gap.clone();
        data.features.red.channels = normalized.red_channels.clone();
        if normalized.mob_enabled && !prev_mob {
            data.features.map.mob.reason = "正在开启…".to_string();
        } else if !normalized.mob_enabled {
            data.features.map.mob.reason = "已关闭".to_string();
        }
        if normalized.boss_enabled && !prev_boss {
            data.features.map.boss.reason = "正在开启…".to_string();
        } else if !normalized.boss_enabled {
            data.features.map.boss.reason = "已关闭".to_string();
        }
        if normalized.chest_enabled && !prev_chest {
            data.features.chest.reason = "正在开启…".to_string();
        } else if !normalized.chest_enabled {
            data.features.chest.reason = "已关闭".to_string();
        }
        if normalized.red_enabled && !prev_red {
            data.features.red.reason = "正在开启…".to_string();
        } else if !normalized.red_enabled {
            data.features.red.reason = "已关闭".to_string();
        }
        data.features.clone()
    };
    emit_features(&app, &snapshot);
    push_features_config(&app);
    snapshot
}

#[tauri::command]
fn report_features(app: AppHandle, state: State<'_, AppState>, payload: FeaturesPayload) {
    let payload = sanitize_features(payload);
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        data.features = payload;
        data.features.clone()
    };
    emit_features(&app, &snapshot);
}

#[tauri::command]
fn get_gacha_state(state: State<'_, AppState>) -> GachaPayload {
    state
        .data
        .lock()
        .map(|guard| guard.gacha.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn report_gacha(app: AppHandle, state: State<'_, AppState>, payload: GachaPayload) {
    let payload = sanitize_gacha(payload);
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        store_gacha_report(&mut data, payload);
        data.gacha.clone()
    };
    emit_gacha(&app, &snapshot);
}

/// 在页面加载后兜底注入运行时（macOS WKWebView 若初始化脚本未生效时也能工作）。
fn install_runtime_fallback(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        let script = format!(
            "if(!window.__bailianLoginBridge){{ {} }}",
            build_init_script()
        );
        let _ = window.eval(script);
    }
}

/// 宿主主动轮询运行时快照并按需推送配置，不依赖游戏页 IPC 回传（macOS 上更稳）。
fn apply_runtime_snapshot(app: &AppHandle, snap: RuntimeSnapshot) {
    let mut login_now = None;
    let mut revive_now = None;
    let mut tools_now = None;
    let mut features_now = None;
    let mut fastfarm_now = None;
    let mut gacha_now = None;
    let mut training_now = None;
    {
        let state = app.state::<AppState>();
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        if let Some(login) = snap.login {
            let before = serde_json::to_string(&data.login).unwrap_or_default();
            apply_login_report(&mut data.login, login);
            if serde_json::to_string(&data.login).unwrap_or_default() != before {
                login_now = Some(data.login.clone());
            }
        }
        if let Some(revive) = snap.revive {
            let desired = sanitize_revive(revive);
            if serde_json::to_string(&data.revive).unwrap_or_default()
                != serde_json::to_string(&desired).unwrap_or_default()
            {
                data.revive = desired;
                revive_now = Some(data.revive.clone());
            }
        }
        if let Some(tools) = snap.tools {
            let desired = sanitize_tools(tools);
            if serde_json::to_string(&data.tools).unwrap_or_default()
                != serde_json::to_string(&desired).unwrap_or_default()
            {
                data.tools = desired;
                tools_now = Some(data.tools.clone());
            }
        }
        if let Some(features) = snap.features {
            let desired = sanitize_features(features);
            if serde_json::to_string(&data.features).unwrap_or_default()
                != serde_json::to_string(&desired).unwrap_or_default()
            {
                data.features = desired;
                features_now = Some(data.features.clone());
            }
        }
        if let Some(fastfarm) = snap.fastfarm {
            let desired = sanitize_fastfarm(fastfarm);
            if serde_json::to_string(&data.fastfarm).unwrap_or_default()
                != serde_json::to_string(&desired).unwrap_or_default()
            {
                data.fastfarm = desired;
                fastfarm_now = Some(data.fastfarm.clone());
            }
        }
        if let Some(gacha) = snap.gacha {
            let desired = sanitize_gacha(gacha);
            let before = serde_json::to_string(&data.gacha).unwrap_or_default();
            store_gacha_report(&mut data, desired);
            if serde_json::to_string(&data.gacha).unwrap_or_default() != before {
                gacha_now = Some(data.gacha.clone());
            }
        }
        if let Some(training) = snap.training {
            let desired = sanitize_training(training);
            if serde_json::to_string(&data.training).unwrap_or_default()
                != serde_json::to_string(&desired).unwrap_or_default()
            {
                data.training = desired;
                training_now = Some(data.training.clone());
            }
        }
    }
    if let Some(snapshot) = login_now {
        emit_login(app, &snapshot);
    }
    if let Some(snapshot) = revive_now {
        emit_revive(app, &snapshot);
        if let Some(point) = &snapshot.confirm_at {
            maybe_click_confirm(app, point.x, point.y);
        }
    }
    if let Some(snapshot) = tools_now {
        emit_tools(app, &snapshot);
    }
    if let Some(snapshot) = features_now {
        emit_features(app, &snapshot);
    }
    if let Some(snapshot) = fastfarm_now {
        emit_fastfarm(app, &snapshot);
    }
    if let Some(snapshot) = gacha_now {
        emit_gacha(app, &snapshot);
    }
    if let Some(snapshot) = training_now {
        emit_training(app, &snapshot);
    }
}

/// 宿主每 500ms 主动读取游戏页运行时快照（登录/复活/工具/地图/红包/抽卡/极速快乐/训练营），
/// 页面 IPC 或标题回传不可用时界面状态仍然会更新；同时负责兜底注入运行时。
fn spawn_runtime_poller(app: AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    let in_flight = Arc::new(AtomicBool::new(false));
    let injected = Arc::new(AtomicBool::new(false));
    std::thread::spawn(move || {
        let mut last_inject_attempt: Option<Instant> = None;
        let mut configs_pushed = false;
        let mut not_injected_since: Option<Instant> = None;
        let mut auto_reloads: u32 = 0;
        let mut last_auto_reload: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let Some(window) = app.get_webview_window(GAME_LABEL) else {
                break;
            };
            if in_flight.swap(true, Ordering::SeqCst) {
                continue;
            }
            let flag = in_flight.clone();
            let injected_cb = injected.clone();
            let app_cb = app.clone();
            let js = r#"(function(){try{
              if(!window.__bailianFeatures || !window.__bailianRevive || !window.__bailianTools || !window.__zzGacha || !window.__bailianFastFarm || !window.__bailianTraining){
                return JSON.stringify({injected:false});
              }
              function snap(v){ try{ return v && typeof v.snapshot==='function' ? v.snapshot() : null; }catch(e){ return null; } }
              return JSON.stringify({
                injected: true,
                login: window.__bailianLoginSnapshot || null,
                revive: snap(window.__bailianRevive),
                tools: snap(window.__bailianTools),
                features: snap(window.__bailianFeatures),
                fastfarm: snap(window.__bailianFastFarm),
                gacha: snap(window.__zzGacha),
                training: snap(window.__bailianTraining)
              });
            }catch(e){ return ''; }})()"#;
            let result = window.eval_with_callback(js, move |result| {
                flag.store(false, Ordering::SeqCst);
                let raw = match serde_json::from_str::<serde_json::Value>(&result) {
                    Ok(serde_json::Value::String(text)) => text,
                    Ok(other) => other.to_string(),
                    Err(_) => result.clone(),
                };
                let trimmed = raw.trim();
                if trimmed.is_empty() || trimmed == "null" {
                    return;
                }
                let Ok(snapshot) = serde_json::from_str::<RuntimeSnapshot>(trimmed) else {
                    return;
                };
                injected_cb.store(snapshot.injected, Ordering::SeqCst);
                if snapshot.injected {
                    apply_runtime_snapshot(&app_cb, snapshot);
                }
            });
            if result.is_err() {
                in_flight.store(false, Ordering::SeqCst);
            }
            let is_injected = injected.load(Ordering::SeqCst);
            if is_injected {
                not_injected_since = None;
                auto_reloads = 0;
                if !configs_pushed {
                    push_revive_config(&app);
                    push_tools_config(&app);
                    push_features_config(&app);
                    push_training_config(&app);
                    configs_pushed = true;
                }
            } else {
                configs_pushed = false;
                let due = last_inject_attempt
                    .map(|at| at.elapsed() >= Duration::from_millis(1500))
                    .unwrap_or(true);
                if due {
                    last_inject_attempt = Some(Instant::now());
                    install_runtime_fallback(&app);
                }
                // 渲染进程崩溃（STATUS_ACCESS_VIOLATION）时 WebView2 会停在错误页，
                // 运行时一直注入不进去；自动重载页面恢复，最多尝试 3 次避免死循环。
                let since = *not_injected_since.get_or_insert_with(Instant::now);
                let can_reload = auto_reloads < 3
                    && last_auto_reload
                        .map(|at| at.elapsed() >= Duration::from_secs(15))
                        .unwrap_or(true);
                if since.elapsed() >= Duration::from_secs(15) && can_reload {
                    auto_reloads += 1;
                    last_auto_reload = Some(Instant::now());
                    not_injected_since = Some(Instant::now());
                    let _ = window.reload();
                    if auto_reloads >= 3 {
                        let snapshot = {
                            let state = app.state::<AppState>();
                            let Ok(mut data) = state.data.lock() else {
                                continue;
                            };
                            data.login.phase = "error".to_string();
                            data.login.message =
                                "游戏页面渲染崩溃，自动刷新未恢复；请勾选「兼容模式」后关闭并重新打开游戏窗口"
                                    .to_string();
                            data.login.clone()
                        };
                        emit_login(&app, &snapshot);
                    }
                }
            }
        }
    });
}

fn spawn_gacha_watchdog(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        let mut snapshot = None;
        {
            let state = app.state::<AppState>();
            let Ok(mut data) = state.data.lock() else {
                break;
            };
            if !data.gacha.running {
                break;
            }
            let stale = data
                .gacha_progress_at
                .map(|at| at.elapsed() > Duration::from_secs(20))
                .unwrap_or(true);
            if stale {
                data.gacha.running = false;
                data.gacha.error = "抽卡 20 秒没有进展，已自动停止".to_string();
                data.gacha.stop_reason = data.gacha.error.clone();
                data.gacha.action = data.gacha.error.clone();
                data.gacha_progress_sig.clear();
                data.gacha_progress_at = None;
                snapshot = Some(data.gacha.clone());
            }
        }
        if let Some(snap) = snapshot {
            emit_gacha(&app, &snap);
            if let Some(window) = app.get_webview_window(GAME_LABEL) {
                let _ = window.eval(
                    "try{window.__bailianGacha&&window.__bailianGacha.stop('抽卡无进展自动停止');}catch(e){}",
                );
            }
            break;
        }
    });
}

#[tauri::command]
fn gacha_start(app: AppHandle, state: State<'_, AppState>, opts: GachaStartOpts) -> Result<(), String> {
    let Some(window) = app.get_webview_window(GAME_LABEL) else {
        return Err("请先打开游戏窗口并进入酒馆/招募界面".to_string());
    };
    let Ok(json) = serde_json::to_string(&opts) else {
        return Err("抽卡参数无效".to_string());
    };
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return Ok(());
        };
        data.gacha.running = true;
        data.gacha.action = "开始抽卡…".to_string();
        data.gacha.error.clear();
        data.gacha.stop_reason.clear();
        data.gacha_progress_sig.clear();
        data.gacha_progress_at = Some(Instant::now());
        data.gacha.clone()
    };
    emit_gacha(&app, &snapshot);
    let script = format!(
        "try{{window.__bailianGacha&&window.__bailianGacha.start({json});}}catch(e){{}}"
    );
    window.eval(script).map_err(|error| error.to_string())?;
    spawn_gacha_watchdog(app.clone());
    Ok(())
}

#[tauri::command]
fn gacha_stop(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return Ok(());
        };
        data.gacha.running = false;
        data.gacha.action = "已手动停止".to_string();
        data.gacha.stop_reason = "已手动停止".to_string();
        data.gacha.error.clear();
        data.gacha_progress_sig.clear();
        data.gacha_progress_at = None;
        data.gacha.clone()
    };
    emit_gacha(&app, &snapshot);
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        let _ = window.eval(
            "try{window.__bailianGacha&&window.__bailianGacha.stop('已手动停止');}catch(e){}",
        );
    }
    Ok(())
}

#[tauri::command]
fn gacha_clear_stats(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return Ok(());
        };
        if data.gacha.running {
            return Ok(());
        }
        data.gacha.stats = GachaStats::default();
        data.gacha.records.clear();
        data.gacha.counters.clear();
        data.gacha.last_hero = None;
        data.gacha.error.clear();
        data.gacha.stop_reason.clear();
        data.gacha.action = "统计已清空".to_string();
        data.gacha.clone()
    };
    emit_gacha(&app, &snapshot);
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        let _ = window.eval(
            "try{window.__bailianGacha&&window.__bailianGacha.clearStats();}catch(e){}",
        );
    }
    Ok(())
}

#[tauri::command]
fn gacha_reset(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return Ok(());
        };
        data.gacha.running = false;
        data.gacha.action = "已重置抽卡状态".to_string();
        data.gacha.stop_reason = "已重置抽卡状态".to_string();
        data.gacha.error.clear();
        data.gacha_progress_sig.clear();
        data.gacha_progress_at = None;
        data.gacha.clone()
    };
    emit_gacha(&app, &snapshot);
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        let _ = window.eval(
            "try{window.__bailianGacha&&window.__bailianGacha.reset();}catch(e){}",
        );
    }
    Ok(())
}

#[tauri::command]
fn get_fastfarm_state(state: State<'_, AppState>) -> FastFarmPayload {
    state
        .data
        .lock()
        .map(|guard| guard.fastfarm.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn report_fastfarm(app: AppHandle, state: State<'_, AppState>, payload: FastFarmPayload) {
    let payload = sanitize_fastfarm(payload);
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        data.fastfarm = payload;
        data.fastfarm.clone()
    };
    emit_fastfarm(&app, &snapshot);
}

#[tauri::command]
fn fastfarm_start(app: AppHandle, opts: FastFarmStartOpts) -> Result<(), String> {
    let Some(window) = app.get_webview_window(GAME_LABEL) else {
        return Err("请先打开游戏窗口并进入地图".to_string());
    };
    let Ok(json) = serde_json::to_string(&opts) else {
        return Err("参数无效".to_string());
    };
    let script = format!(
        "try{{window.__bailianFastFarm&&window.__bailianFastFarm.start({json});}}catch(e){{}}"
    );
    window.eval(script).map_err(|error| error.to_string())
}

#[tauri::command]
fn fastfarm_stop(app: AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window(GAME_LABEL) else {
        return Ok(());
    };
    window
        .eval("try{window.__bailianFastFarm&&window.__bailianFastFarm.stop('已手动停止');}catch(e){}")
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn get_training_config(state: State<'_, AppState>) -> TrainingConfig {
    state
        .data
        .lock()
        .map(|guard| guard.training_config.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn get_training_state(state: State<'_, AppState>) -> TrainingPayload {
    state
        .data
        .lock()
        .map(|guard| guard.training.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn set_training_config(
    app: AppHandle,
    state: State<'_, AppState>,
    config: TrainingConfig,
) -> TrainingPayload {
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return TrainingPayload::default();
        };
        let prev_enabled = data.training.enabled;
        data.training_config = TrainingConfig {
            enabled: config.enabled,
        };
        data.training.enabled = config.enabled;
        if config.enabled && !prev_enabled {
            data.training.action = "正在开启…".to_string();
            data.training.error.clear();
        } else if !config.enabled {
            data.training.action = "已关闭".to_string();
            data.training.busy = false;
            data.training.error.clear();
        }
        data.training.clone()
    };
    emit_training(&app, &snapshot);
    push_training_config(&app);
    snapshot
}

#[tauri::command]
fn report_training(app: AppHandle, state: State<'_, AppState>, payload: TrainingPayload) {
    let payload = sanitize_training(payload);
    let snapshot = {
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        data.training = payload;
        data.training.clone()
    };
    emit_training(&app, &snapshot);
}

#[tauri::command]
fn report_revive(app: AppHandle, state: State<'_, AppState>, payload: RevivePayload) {
    let payload = sanitize_revive(payload);
    let (snapshot, confirm_point) = {
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        let point = payload.confirm_at.clone();
        data.revive = payload;
        (data.revive.clone(), point)
    };
    emit_revive(&app, &snapshot);
    if let Some(point) = confirm_point {
        maybe_click_confirm(&app, point.x, point.y);
    }
}

/// 全灭面板「放弃」后的确认弹窗：页内假点击游戏不认，由宿主发一次真鼠标点击。
fn maybe_click_confirm(app: &AppHandle, x: f64, y: f64) {
    {
        let state = app.state::<AppState>();
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        if let Some(last) = data.last_confirm_click {
            if last.elapsed() < Duration::from_millis(1500) {
                return;
            }
        }
        data.last_confirm_click = Some(Instant::now());
    }
    let app_click = app.clone();
    let _ = app.run_on_main_thread(move || {
        native_click(&app_click, x, y);
    });
}

fn native_click(app: &AppHandle, x_css: f64, y_css: f64) {
    let Some(window) = app.get_webview_window(GAME_LABEL) else {
        return;
    };
    let _ = window.set_focus();
    std::thread::sleep(Duration::from_millis(40));
    let Ok(pos) = window.inner_position() else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let x = pos.x + (x_css * scale).round() as i32;
    let y = pos.y + (y_css * scale).round() as i32;

    #[cfg(target_os = "windows")]
    unsafe {
        let _ = SetCursorPos(x, y);
        std::thread::sleep(Duration::from_millis(30));
        mouse_event(0x0002, 0, 0, 0, 0); // MOUSEEVENTF_LEFTDOWN
        std::thread::sleep(Duration::from_millis(30));
        mouse_event(0x0004, 0, 0, 0, 0); // MOUSEEVENTF_LEFTUP
    }

    #[cfg(target_os = "macos")]
    mac_click::click(x, y);

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let _ = (x, y);
}

#[cfg(target_os = "windows")]
#[link(name = "user32")]
unsafe extern "system" {
    fn SetCursorPos(x: i32, y: i32) -> i32;
    fn mouse_event(flags: u32, dx: u32, dy: u32, data: u32, extra: usize);
}

/// macOS 原生鼠标点击（CGEvent），用于全灭确认弹窗。
#[cfg(target_os = "macos")]
mod mac_click {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    type CGEventRef = *mut c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceCreate(state_id: i32) -> *mut c_void;
        fn CGEventCreateMouseEvent(
            source: *mut c_void,
            mouse_type: u32,
            position: CGPoint,
            button: u32,
        ) -> CGEventRef;
        fn CGEventPost(tap: u32, event: CGEventRef);
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(cf: *mut c_void);
    }

    pub fn click(x: i32, y: i32) {
        unsafe {
            // kCGEventSourceStateHIDSystemState = 1
            let source = CGEventSourceCreate(1);
            let point = CGPoint {
                x: x as f64,
                y: y as f64,
            };
            // kCGEventMouseMoved=5, kCGEventLeftMouseDown=1, kCGEventLeftMouseUp=2
            // kCGHIDEventTap=0, kCGMouseButtonLeft=0
            for (kind, wait_ms) in [(5u32, 30u64), (1u32, 30u64), (2u32, 0u64)] {
                let event = CGEventCreateMouseEvent(source, kind, point, 0);
                if !event.is_null() {
                    CGEventPost(0, event);
                    CFRelease(event as *mut c_void);
                }
                if wait_ms > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(wait_ms));
                }
            }
            if !source.is_null() {
                CFRelease(source);
            }
        }
    }
}

/// 标题兜底通道：runtime 把登录/复活状态合并写进 document.title。
fn accept_title_state(app: &AppHandle, title: &str) {
    let Some(rest) = title.strip_prefix("BL_STATE:") else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<TitleState>(rest) else {
        return;
    };
    let mut login_snapshot = None;
    let mut revive_snapshot = None;
    let mut tools_snapshot = None;
    let mut features_snapshot = None;
    let mut gacha_snapshot = None;
    let mut fastfarm_snapshot = None;
    let mut training_snapshot = None;
    {
        let state = app.state::<AppState>();
        let Ok(mut data) = state.data.lock() else {
            return;
        };
        if let Some(login) = parsed.login {
            apply_login_report(&mut data.login, login);
            login_snapshot = Some(data.login.clone());
        }
        if let Some(revive) = parsed.revive {
            data.revive = sanitize_revive(revive);
            revive_snapshot = Some(data.revive.clone());
        }
        if let Some(tools) = parsed.tools {
            data.tools = sanitize_tools(tools);
            tools_snapshot = Some(data.tools.clone());
        }
        if let Some(features) = parsed.features {
            data.features = sanitize_features(features);
            features_snapshot = Some(data.features.clone());
        }
        if let Some(gacha) = parsed.gacha {
            store_gacha_report(&mut data, sanitize_gacha(gacha));
            gacha_snapshot = Some(data.gacha.clone());
        }
        if let Some(fastfarm) = parsed.fastfarm {
            data.fastfarm = sanitize_fastfarm(fastfarm);
            fastfarm_snapshot = Some(data.fastfarm.clone());
        }
        if let Some(training) = parsed.training {
            data.training = sanitize_training(training);
            training_snapshot = Some(data.training.clone());
        }
    }
    if let Some(snapshot) = login_snapshot {
        emit_login(app, &snapshot);
    }
    if let Some(snapshot) = revive_snapshot {
        emit_revive(app, &snapshot);
        if let Some(point) = &snapshot.confirm_at {
            maybe_click_confirm(app, point.x, point.y);
        }
    }
    if let Some(snapshot) = tools_snapshot {
        emit_tools(app, &snapshot);
    }
    if let Some(snapshot) = features_snapshot {
        emit_features(app, &snapshot);
    }
    if let Some(snapshot) = gacha_snapshot {
        emit_gacha(app, &snapshot);
    }
    if let Some(snapshot) = fastfarm_snapshot {
        emit_fastfarm(app, &snapshot);
    }
    if let Some(snapshot) = training_snapshot {
        emit_training(app, &snapshot);
    }
}

fn build_init_script() -> String {
    format!(
        "window.__bailianMapping = {mapping};\n{runtime}",
        mapping = MAPPING_JSON,
        runtime = RUNTIME_JS
    )
}

/// 打开（或聚焦）游戏登录窗口。
///
/// 注意：Tauri 文档要求异步命令里创建窗口，避免 Windows WebView2 同步回调死锁。
#[tauri::command]
async fn open_game_window(
    app: AppHandle,
    state: State<'_, AppState>,
    compat: Option<bool>,
) -> Result<LoginStatus, String> {
    if let Some(enabled) = compat {
        GAME_COMPAT_MODE.store(enabled, std::sync::atomic::Ordering::SeqCst);
    }
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(snapshot_login(&state));
    }

    let url = GAME_URL
        .parse::<tauri::Url>()
        .map_err(|error| format!("游戏地址无效：{error}"))?;

    {
        let Ok(mut data) = state.data.lock() else {
            return Err("登录状态不可用".to_string());
        };
        data.login.game_open = true;
        data.login.phase = "loading".to_string();
        data.login.message = "游戏窗口已打开，正在加载…".to_string();
        data.login.build.clear();
        data.login.account.clear();
        data.login.page_url = clean_url(GAME_URL);
        data.revive.available = false;
        data.revive.enabled = false;
        data.revive.reason = "等待游戏加载…".to_string();
        data.tools.fog.enabled = false;
        data.tools.fog.reason = "等待游戏加载…".to_string();
        data.tools.click_tp.enabled = false;
        data.tools.click_tp.reason = "等待游戏加载…".to_string();
        data.tools.click_tp.error.clear();
        data.training.enabled = data.training_config.enabled;
        data.training.busy = false;
        data.training.error.clear();
        data.training.upgrades = 0;
        data.training.normal_level = 0;
        data.training.advanced_level = 0;
        data.training.action = if data.training_config.enabled {
            "等待游戏加载…".to_string()
        } else {
            "已关闭".to_string()
        };
    }

    let page_app = app.clone();
    let title_app = app.clone();
    // 不再在文档创建前注入 200KB+ 的初始化脚本：部分 Win10 的 WebView2 会在
    // AddScriptToExecuteOnDocumentCreated 阶段让渲染进程崩溃（STATUS_ACCESS_VIOLATION）。
    // 改为页面加载完成后由 on_page_load / 轮询兜底注入（和旧脚本一致）。
    let mut builder = WebviewWindowBuilder::new(&app, GAME_LABEL, WebviewUrl::External(url))
        .title(GAME_TITLE)
        .inner_size(390.0, 844.0)
        .min_inner_size(300.0, 480.0)
        .resizable(true)
        .user_agent(MOBILE_UA)
        .on_document_title_changed(move |window, title| {
            if window.label() == GAME_LABEL {
                accept_title_state(&title_app, &title);
            }
        })
        .on_page_load(move |window, payload| {
            if window.label() != GAME_LABEL {
                return;
            }
            match payload.event() {
                PageLoadEvent::Started => {
                    let snapshot = {
                        let state = page_app.state::<AppState>();
                        let Ok(mut data) = state.data.lock() else {
                            return;
                        };
                        data.login.game_open = true;
                        data.login.phase = "loading".to_string();
                        data.login.message = "正在加载游戏页面…".to_string();
                        data.login.page_url = clean_url(payload.url().as_str());
                        data.login.clone()
                    };
                    emit_login(&page_app, &snapshot);
                }
                PageLoadEvent::Finished => {
                    install_runtime_fallback(&page_app);
                    push_revive_config(&page_app);
                    push_tools_config(&page_app);
                    push_features_config(&page_app);
                    push_training_config(&page_app);
                    // 页面脚本异步加载时，稍后再补推一次配置
                    let delayed = page_app.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(1200));
                        push_revive_config(&delayed);
                        push_tools_config(&delayed);
                        push_features_config(&delayed);
                        push_training_config(&delayed);
                    });
                }
            }
        });

    // Windows：给游戏窗口单独的用户数据目录，Cookie/登录态持久化且不和助手界面混用。
    // 同时关闭 WebView2 后台节流/被遮挡降频（和旧版助手一致），避免游戏窗口被工具窗
    // 挡住时定时器、游戏循环被浏览器压慢，导致抽卡/地图等接口回调一直不到。
    #[cfg(target_os = "windows")]
    {
        // 与旧脚本保持一致的浏览器参数，避免额外禁用的 ms* 特性在部分 Win10
        // WebView2 版本上引发渲染进程崩溃；兼容模式再额外关闭显卡加速。
        let mut args = String::from(
            "--disable-background-timer-throttling \
             --disable-backgrounding-occluded-windows \
             --disable-renderer-backgrounding \
             --disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion",
        );
        if GAME_COMPAT_MODE.load(std::sync::atomic::Ordering::SeqCst) {
            args.push_str(" --disable-gpu --disable-gpu-compositing");
        }
        // 仅调试构建：开放 WebView2 调试端口，方便后台诊断游戏页面运行时状态
        #[cfg(debug_assertions)]
        {
            args.push_str(" --remote-debugging-port=9223 --remote-allow-origins=*");
        }
        builder = builder.additional_browser_args(&args);
        if let Some(profile) = game_profile_dir(&app) {
            clear_game_gpu_cache(&profile);
            builder = builder.data_directory(profile);
        }
    }

    match builder.build() {
        Ok(_) => {
            spawn_runtime_poller(app.clone());
            let snapshot = snapshot_login(&state);
            emit_login(&app, &snapshot);
            Ok(snapshot)
        }
        Err(error) => {
            let message = format!("打开游戏窗口失败：{error}");
            let snapshot = {
                let Ok(mut data) = state.data.lock() else {
                    return Err(message);
                };
                data.login.game_open = false;
                data.login.phase = "error".to_string();
                data.login.message = message.clone();
                data.login.clone()
            };
            emit_login(&app, &snapshot);
            Err(message)
        }
    }
}

#[tauri::command]
fn close_game_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(GAME_LABEL) {
        window.close().map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// 刷新游戏页面：WebView2 渲染进程崩溃（STATUS_ACCESS_VIOLATION）或页面卡住时重载。
#[tauri::command]
fn reload_game_window(app: AppHandle, state: State<'_, AppState>) -> Result<LoginStatus, String> {
    let window = app
        .get_webview_window(GAME_LABEL)
        .ok_or_else(|| "游戏窗口还没打开".to_string())?;
    {
        let Ok(mut data) = state.data.lock() else {
            return Err("登录状态不可用".to_string());
        };
        data.login.phase = "loading".to_string();
        data.login.message = "正在刷新游戏页面…".to_string();
    }
    window.reload().map_err(|error| format!("刷新游戏页面失败：{error}"))?;
    let snapshot = snapshot_login(&state);
    emit_login(&app, &snapshot);
    Ok(snapshot)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let slot = claim_instance_slot();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .setup(move |app| {
            let title = if slot > 1 {
                format!("百炼助手 #{}", slot)
            } else {
                "百炼助手".to_string()
            };
            let mut main_builder =
                WebviewWindowBuilder::new(app, MAIN_LABEL, WebviewUrl::App("index.html".into()))
                    .title(title)
                    .inner_size(520.0, 760.0)
                    .min_inner_size(460.0, 620.0)
                    .resizable(true);
            #[cfg(target_os = "windows")]
            if slot > 1 {
                if let Ok(base) = app.path().app_local_data_dir() {
                    let dir = base.join(format!("main-profile-{}", slot));
                    if std::fs::create_dir_all(&dir).is_ok() {
                        main_builder = main_builder.data_directory(dir);
                    }
                }
            }
            main_builder.build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != GAME_LABEL {
                return;
            }
            if matches!(event, WindowEvent::Destroyed) {
                let app = window.app_handle();
                let (login_snapshot, revive_snapshot, tools_snapshot, training_snapshot) = {
                    let state = app.state::<AppState>();
                    let Ok(mut data) = state.data.lock() else {
                        return;
                    };
                    data.login.game_open = false;
                    data.login.phase = "idle".to_string();
                    data.login.message = "游戏窗口已关闭".to_string();
                    data.login.build.clear();
                    data.login.account.clear();
                    data.revive.available = false;
                    data.revive.enabled = false;
                    data.revive.busy = false;
                    data.revive.phase.clear();
                    data.revive.dead_count = 0;
                    data.revive.confirm_at = None;
                    data.revive.reason = "游戏窗口已关闭".to_string();
                    data.tools.fog.enabled = false;
                    data.tools.fog.hidden = 0;
                    data.tools.fog.reason = "游戏窗口已关闭".to_string();
                    data.tools.click_tp.enabled = false;
                    data.tools.click_tp.error.clear();
                    data.tools.click_tp.reason = "游戏窗口已关闭".to_string();
                    data.training.enabled = false;
                    data.training.busy = false;
                    data.training.action = "游戏窗口已关闭".to_string();
                    (
                        data.login.clone(),
                        data.revive.clone(),
                        data.tools.clone(),
                        data.training.clone(),
                    )
                };
                emit_login(app, &login_snapshot);
                emit_revive(app, &revive_snapshot);
                emit_tools(app, &tools_snapshot);
                emit_training(app, &training_snapshot);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_login_state,
            report_login,
            open_game_window,
            close_game_window,
            reload_game_window,
            get_revive_config,
            get_revive_state,
            set_revive_config,
            revive_now,
            report_revive,
            get_tools_config,
            get_tools_state,
            set_tools_config,
            report_tools,
            clear_stuck,
            get_features_config,
            get_features_state,
            set_features_config,
            report_features,
            get_gacha_state,
            report_gacha,
            gacha_start,
            gacha_stop,
            gacha_reset,
            gacha_clear_stats,
            get_fastfarm_state,
            report_fastfarm,
            fastfarm_start,
            fastfarm_stop,
            get_training_config,
            get_training_state,
            set_training_config,
            report_training
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
