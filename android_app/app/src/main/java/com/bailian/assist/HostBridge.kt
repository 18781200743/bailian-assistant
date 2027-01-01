package com.bailian.assist

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * 安卓壳与网页之间的桥：
 * - 工具页 WebView 通过 __bailianAndroid.invoke 调用命令；
 * - 游戏页注入的运行时通过 __bailianAndroidGame.invoke 上报状态 / 读取配置；
 * - 状态统一保存在这里，并转成事件派发给工具页。
 */
object HostBridge {
    lateinit var appContext: Context
    lateinit var prefs: SharedPreferences
    private val mainHandler = Handler(Looper.getMainLooper())

    var toolWeb: WeakReference<WebView>? = null
    var gameWeb: WeakReference<WebView>? = null

    var login = JSONObject(
        """{"phase":"idle","message":"尚未打开游戏窗口","build":"","account":"","pageUrl":"","gameOpen":false}"""
    )
    var revive = JSONObject(
        """{"available":false,"enabled":false,"mode":"tp","delayMs":0,"scanMs":100,"memkMs":500,"cooldownMs":200,"count":0,"deadCount":0,"busy":false,"phase":"","reason":"快速复活尚未开启","lastResult":"","confirmAt":null,"build":"","error":""}"""
    )
    var tools = JSONObject(
        """{"fog":{"enabled":false,"reason":"迷雾尚未解锁","hidden":0},"clickTp":{"enabled":false,"reason":"鼠标瞬移已关闭","error":"","count":0,"last":null},"dodge":{"enabled":false,"reason":"瞬移躲技能已关闭","error":"","count":0,"last":null}}"""
    )
    var features = JSONObject(
        """{"map":{"mob":{"enabled":false,"seconds":1,"reason":"已关闭"},"boss":{"enabled":false,"seconds":3,"reason":"已关闭"},"entering":false,"kills":{"mob":0,"boss":0}},"chest":{"enabled":false,"count":0,"busy":false,"reason":"已关闭"},"autoDismantle":{"enabled":false,"maxLevel":105,"maxQuality":5,"busy":false,"applied":false,"action":"已关闭","error":""},"red":{"enabled":false,"gapMode":"100-200","channels":{"world":true,"cross":true,"guild":true},"today":0,"green":0,"pending":0,"event":false,"reason":"已关闭","role":""}}"""
    )
    var fastfarm = JSONObject(
        """{"running":false,"action":"尚未开始","error":"","stopReason":"","selected":[],"kills":0,"gold":null,"earned":0,"elapsedSec":0,"goldRate":0,"build":""}"""
    )
    var gacha = JSONObject(
        """{"ready":false,"stateReason":"请先打开酒馆/招募界面","running":false,"action":"","error":"","stopReason":"","lastHero":null,"stats":{"draws":0,"kept":0,"abandoned":0,"refreshes":0,"greenSpent":0,"redAppear":0},"candidates":[],"records":[],"counters":{},"fragments":{},"gold":null,"green":null,"contextId":null,"bet":null,"drawCount":null,"build":""}"""
    )
    var training = JSONObject(
        """{"enabled":false,"busy":false,"action":"已关闭","error":"","upgrades":0,"normalLevel":0,"advancedLevel":0,"build":""}"""
    )
    var lastGachaRaw = ""

    var reviveConfig = JSONObject(
        """{"enabled":false,"mode":"tp","delayMs":0,"scanMs":100,"memkMs":500,"cooldownMs":200}"""
    )
    var toolsConfig = JSONObject("""{"fogEnabled":false,"clickTpEnabled":false,"dodgeSkillEnabled":false}""")
    var featuresConfig = JSONObject(
        """{"mobEnabled":false,"mobSeconds":1,"bossEnabled":false,"bossSeconds":3,"chestEnabled":false,"autoDismantleEnabled":false,"autoDismantleMaxLevel":105,"autoDismantleMaxQuality":5,"autoDismantleIntervalMs":400,"autoDismantlePositions":[1,2,3,4,5,6],"redEnabled":false,"redGap":"100-200","redChannels":{"world":true,"cross":true,"guild":true}}"""
    )
    var trainingConfig = JSONObject("""{"enabled":false}""")

    private var lastConfirmClick = 0L

    fun init(context: Context) {
        if (this::prefs.isInitialized) return
        appContext = context.applicationContext
        prefs = appContext.getSharedPreferences("bailian_bridge", Context.MODE_PRIVATE)
        prefs.getString("reviveConfig", null)?.let { runCatching { mergeInto(reviveConfig, JSONObject(it)) } }
        prefs.getString("toolsConfig", null)?.let { runCatching { mergeInto(toolsConfig, JSONObject(it)) } }
        prefs.getString("featuresConfig", null)?.let { runCatching { mergeInto(featuresConfig, JSONObject(it)) } }
        prefs.getString("trainingConfig", null)?.let { runCatching { mergeInto(trainingConfig, JSONObject(it)) } }
    }

    private fun saveConfig(name: String, value: JSONObject) {
        prefs.edit().putString(name, value.toString()).apply()
    }

    private fun ok(data: Any?): String {
        val obj = JSONObject()
        obj.put("data", data ?: JSONObject.NULL)
        return obj.toString()
    }

    private fun err(message: String): String {
        val obj = JSONObject()
        obj.put("error", message)
        return obj.toString()
    }

    private fun mergeInto(target: JSONObject, source: JSONObject) {
        val keys = source.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            target.put(key, source.get(key))
        }
    }

    fun emit(event: String, payload: Any) {
        val json = when (payload) {
            is JSONObject -> payload.toString()
            is String -> payload
            else -> payload.toString()
        }
        mainHandler.post {
            val web = toolWeb?.get() ?: return@post
            val script = "window.__bailianDispatch&&window.__bailianDispatch(" +
                JSONObject.quote(event) + "," + json + ");"
            web.evaluateJavascript(script, null)
        }
    }

    private fun evalGame(script: String) {
        mainHandler.post {
            val web = gameWeb?.get() ?: return@post
            web.evaluateJavascript(script, null)
        }
    }

    private fun dispatchAllToTool() {
        mainHandler.post {
            val web = toolWeb?.get() ?: return@post
            val events = mapOf(
                "login-state" to login,
                "revive-state" to revive,
                "tools-state" to tools,
                "features-state" to features,
                "gacha-state" to gacha,
                "fastfarm-state" to fastfarm,
                "training-state" to training,
            )
            for ((event, payload) in events) {
                web.evaluateJavascript(
                    "window.__bailianDispatch&&window.__bailianDispatch(" +
                        JSONObject.quote(event) + "," + payload.toString() + ");",
                    null
                )
            }
        }
    }

    fun onToolPageReady() {
        dispatchAllToTool()
    }

    // ==================== 工具页命令 ====================

    fun invokeTool(request: String): String {
        return try {
            val req = JSONObject(request)
            val cmd = req.optString("cmd")
            val args = req.optJSONObject("args") ?: JSONObject()
            when (cmd) {
                "get_login_state" -> ok(login)
                "open_game_window" -> openGame()
                "close_game_window" -> closeGame()
                "get_revive_config" -> ok(reviveConfig)
                "get_revive_state" -> ok(revive)
                "set_revive_config" -> setReviveConfig(args.optJSONObject("config"))
                "revive_now" -> {
                    evalGame("try{window.__bailianRevive&&window.__bailianRevive.reviveNow();}catch(e){}")
                    ok(JSONObject.NULL)
                }
                "clear_stuck" -> {
                    evalGame("try{window.__bailianTools&&window.__bailianTools.clearStuck();}catch(e){}")
                    ok("已清除卡图标记")
                }
                "get_tools_config" -> ok(toolsConfig)
                "get_tools_state" -> ok(tools)
                "set_tools_config" -> setToolsConfig(args.optJSONObject("config"))
                "get_features_config" -> ok(featuresConfig)
                "get_features_state" -> ok(features)
                "set_features_config" -> setFeaturesConfig(args.optJSONObject("config"))
                "get_gacha_state" -> ok(gacha)
                "gacha_start" -> gachaStart(args.optJSONObject("opts"))
                "gacha_stop" -> gachaStop()
                "gacha_reset" -> gachaReset()
                "gacha_clear_stats" -> gachaClearStats()
                "get_fastfarm_state" -> ok(fastfarm)
                "fastfarm_start" -> fastfarmStart(args.optJSONObject("opts"))
                "fastfarm_stop" -> fastfarmStop()
                "get_training_config" -> ok(trainingConfig)
                "get_training_state" -> ok(training)
                "set_training_config" -> setTrainingConfig(args.optJSONObject("config"))
                else -> err("未知命令：$cmd")
            }
        } catch (e: Exception) {
            err(e.message ?: e.toString())
        }
    }

    private fun openGame(): String {
        val existing = GameActivity.instance
        if (existing != null && !existing.isFinishing) {
            bringGameToFront()
            return ok(login)
        }
        login.put("gameOpen", true)
        login.put("phase", "loading")
        login.put("message", "正在打开游戏窗口…")
        emit("login-state", login)
        bringGameToFront()
        return ok(login)
    }

    fun bringGameToFront() {
        mainHandler.post {
            try {
                val intent = Intent(appContext, GameActivity::class.java)
                intent.addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK
                        or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                        or Intent.FLAG_ACTIVITY_SINGLE_TOP
                )
                appContext.startActivity(intent)
            } catch (_: Exception) {
                /* ignore */
            }
        }
    }

    fun bringToolToFront() {
        mainHandler.post {
            try {
                val intent = Intent(appContext, MainActivity::class.java)
                intent.addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK
                        or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                        or Intent.FLAG_ACTIVITY_SINGLE_TOP
                )
                appContext.startActivity(intent)
            } catch (_: Exception) {
                /* ignore */
            }
        }
    }

    private fun closeGame(): String {
        GameActivity.instance?.let { activity ->
            mainHandler.post { activity.finish() }
        }
        onGameClosed()
        return ok(JSONObject.NULL)
    }

    fun onGameClosed() {
        login.put("gameOpen", false)
        login.put("phase", "idle")
        login.put("message", "游戏窗口已关闭")
        login.put("build", "")
        login.put("account", "")
        revive.put("enabled", false)
        revive.put("available", false)
        revive.put("busy", false)
        revive.put("reason", "游戏窗口已关闭")
        tools.optJSONObject("fog")?.put("enabled", false)
        tools.optJSONObject("clickTp")?.put("enabled", false)
        tools.optJSONObject("dodge")?.put("enabled", false)
        features.optJSONObject("map")?.optJSONObject("mob")?.put("enabled", false)
        features.optJSONObject("map")?.optJSONObject("boss")?.put("enabled", false)
        features.optJSONObject("chest")?.put("enabled", false)
        features.optJSONObject("autoDismantle")?.put("enabled", false)
        features.optJSONObject("autoDismantle")?.put("busy", false)
        features.optJSONObject("red")?.put("enabled", false)
        fastfarm.put("running", false)
        fastfarm.put("action", "游戏窗口已关闭")
        gacha.put("running", false)
        gacha.put("action", "游戏窗口已关闭")
        training.put("enabled", false)
        training.put("busy", false)
        training.put("action", "游戏窗口已关闭")
        lastGachaRaw = ""
        emit("login-state", login)
        emit("revive-state", revive)
        emit("tools-state", tools)
        emit("features-state", features)
        emit("fastfarm-state", fastfarm)
        emit("gacha-state", gacha)
        emit("training-state", training)
    }

    private fun setReviveConfig(config: JSONObject?): String {
        if (config != null) {
            mergeInto(reviveConfig, config)
            saveConfig("reviveConfig", reviveConfig)
        }
        revive.put("enabled", reviveConfig.optBoolean("enabled", false))
        revive.put("mode", reviveConfig.optString("mode", "tp"))
        revive.put("delayMs", reviveConfig.optInt("delayMs", 0))
        revive.put("scanMs", reviveConfig.optInt("scanMs", 100))
        revive.put("memkMs", reviveConfig.optInt("memkMs", 500))
        revive.put("cooldownMs", reviveConfig.optInt("cooldownMs", 200))
        emit("revive-state", revive)
        evalGame("try{window.__bailianRevive&&window.__bailianRevive.configure(${reviveConfig});}catch(e){}")
        return ok(revive)
    }

    private fun setToolsConfig(config: JSONObject?): String {
        if (config != null) {
            mergeInto(toolsConfig, config)
            saveConfig("toolsConfig", toolsConfig)
        }
        tools.optJSONObject("fog")?.put("enabled", toolsConfig.optBoolean("fogEnabled", false))
        tools.optJSONObject("clickTp")?.put("enabled", toolsConfig.optBoolean("clickTpEnabled", false))
        tools.optJSONObject("dodge")?.put("enabled", toolsConfig.optBoolean("dodgeSkillEnabled", false))
        emit("tools-state", tools)
        evalGame("try{window.__bailianTools&&window.__bailianTools.configure(${toolsConfig});}catch(e){}")
        return ok(tools)
    }

    private fun setFeaturesConfig(config: JSONObject?): String {
        if (config != null) {
            mergeInto(featuresConfig, config)
            saveConfig("featuresConfig", featuresConfig)
        }
        val map = features.optJSONObject("map")
        map?.optJSONObject("mob")?.put("enabled", featuresConfig.optBoolean("mobEnabled", false))
        map?.optJSONObject("mob")?.put("seconds", featuresConfig.optDouble("mobSeconds", 1.0))
        map?.optJSONObject("boss")?.put("enabled", featuresConfig.optBoolean("bossEnabled", false))
        map?.optJSONObject("boss")?.put("seconds", featuresConfig.optDouble("bossSeconds", 3.0))
        features.optJSONObject("chest")?.put("enabled", featuresConfig.optBoolean("chestEnabled", false))
        features.optJSONObject("autoDismantle")?.put("enabled", featuresConfig.optBoolean("autoDismantleEnabled", false))
        val red = features.optJSONObject("red")
        red?.put("enabled", featuresConfig.optBoolean("redEnabled", false))
        red?.put("gapMode", featuresConfig.optString("redGap", "100-200"))
        featuresConfig.optJSONObject("redChannels")?.let { red?.put("channels", it) }
        emit("features-state", features)
        evalGame("try{window.__bailianFeatures&&window.__bailianFeatures.configure(${featuresConfig});}catch(e){}")
        return ok(features)
    }

    private fun gachaStart(opts: JSONObject?): String {
        if (opts == null) return err("抽卡参数无效")
        gacha.put("running", true)
        gacha.put("action", "开始抽卡…")
        gacha.put("error", "")
        gacha.put("stopReason", "")
        emit("gacha-state", gacha)
        evalGame("try{window.__bailianGacha&&window.__bailianGacha.start(${opts});}catch(e){}")
        return ok(gacha)
    }

    private fun gachaStop(): String {
        gacha.put("running", false)
        gacha.put("action", "已手动停止")
        gacha.put("stopReason", "已手动停止")
        gacha.put("error", "")
        emit("gacha-state", gacha)
        evalGame("try{window.__bailianGacha&&window.__bailianGacha.stop('已手动停止');}catch(e){}")
        return ok(gacha)
    }

    private fun gachaReset(): String {
        gacha.put("running", false)
        gacha.put("action", "已重置抽卡状态")
        gacha.put("stopReason", "已重置抽卡状态")
        gacha.put("error", "")
        emit("gacha-state", gacha)
        evalGame("try{window.__bailianGacha&&window.__bailianGacha.reset();}catch(e){}")
        return ok(gacha)
    }

    private fun gachaClearStats(): String {
        if (gacha.optBoolean("running", false)) return ok(gacha)
        gacha.put("stats", JSONObject("""{"draws":0,"kept":0,"abandoned":0,"refreshes":0,"greenSpent":0,"redAppear":0}"""))
        gacha.put("records", JSONArray())
        gacha.put("counters", JSONObject())
        gacha.put("lastHero", JSONObject.NULL)
        gacha.put("error", "")
        gacha.put("stopReason", "")
        gacha.put("action", "统计已清空")
        emit("gacha-state", gacha)
        evalGame("try{window.__bailianGacha&&window.__bailianGacha.clearStats();}catch(e){}")
        return ok(gacha)
    }

    private fun fastfarmStart(opts: JSONObject?): String {
        if (opts == null) return err("参数无效")
        fastfarm.put("running", true)
        fastfarm.put("action", "开始极速快乐刷金币…")
        fastfarm.put("error", "")
        fastfarm.put("stopReason", "")
        emit("fastfarm-state", fastfarm)
        evalGame("try{window.__bailianFastFarm&&window.__bailianFastFarm.start(${opts});}catch(e){}")
        return ok(fastfarm)
    }

    private fun fastfarmStop(): String {
        fastfarm.put("running", false)
        fastfarm.put("action", "已手动停止")
        fastfarm.put("stopReason", "已手动停止")
        emit("fastfarm-state", fastfarm)
        evalGame("try{window.__bailianFastFarm&&window.__bailianFastFarm.stop('已手动停止');}catch(e){}")
        return ok(fastfarm)
    }

    private fun setTrainingConfig(config: JSONObject?): String {
        if (config != null) {
            mergeInto(trainingConfig, config)
            saveConfig("trainingConfig", trainingConfig)
        }
        val prev = training.optBoolean("enabled", false)
        val enabled = trainingConfig.optBoolean("enabled", false)
        training.put("enabled", enabled)
        if (enabled && !prev) {
            training.put("action", "正在开启…")
            training.put("error", "")
        } else if (!enabled) {
            training.put("action", "已关闭")
            training.put("busy", false)
            training.put("error", "")
        }
        emit("training-state", training)
        evalGame("try{window.__bailianTraining&&window.__bailianTraining.configure(${trainingConfig});}catch(e){}")
        return ok(training)
    }

    // ==================== 游戏页上报命令 ====================

    fun invokeGame(request: String): String {
        return try {
            val req = JSONObject(request)
            val cmd = req.optString("cmd")
            val args = req.optJSONObject("args") ?: JSONObject()
            val payload = args.optJSONObject("payload")
            when (cmd) {
                "report_login" -> {
                    if (payload != null) {
                        mergeInto(login, payload)
                        login.put("gameOpen", true)
                        emit("login-state", login)
                    }
                    ok(JSONObject.NULL)
                }
                "report_revive" -> {
                    if (payload != null) {
                        val merged = JSONObject(revive.toString())
                        mergeInto(merged, payload)
                        revive = merged
                        emit("revive-state", revive)
                        val point = revive.optJSONObject("confirmAt")
                        if (point != null) maybeClickConfirm(point)
                    }
                    ok(JSONObject.NULL)
                }
                "report_tools" -> {
                    if (payload != null) {
                        val merged = JSONObject(tools.toString())
                        mergeInto(merged, payload)
                        tools = merged
                        emit("tools-state", tools)
                    }
                    ok(JSONObject.NULL)
                }
                "report_features" -> {
                    if (payload != null) {
                        features = JSONObject(payload.toString())
                        emit("features-state", features)
                    }
                    ok(JSONObject.NULL)
                }
                "report_fastfarm" -> {
                    if (payload != null) {
                        fastfarm = JSONObject(payload.toString())
                        emit("fastfarm-state", fastfarm)
                    }
                    ok(JSONObject.NULL)
                }
                "report_training" -> {
                    if (payload != null) {
                        val merged = JSONObject(training.toString())
                        mergeInto(merged, payload)
                        training = merged
                        emit("training-state", training)
                    }
                    ok(JSONObject.NULL)
                }
                "get_revive_config" -> ok(reviveConfig)
                "get_tools_config" -> ok(toolsConfig)
                "get_features_config" -> ok(featuresConfig)
                "get_training_config" -> ok(trainingConfig)
                "get_gacha_state" -> ok(gacha)
                else -> ok(JSONObject.NULL)
            }
        } catch (e: Exception) {
            err(e.message ?: e.toString())
        }
    }

    private fun maybeClickConfirm(point: JSONObject) {
        val now = System.currentTimeMillis()
        if (now - lastConfirmClick < 1500) return
        val x = point.optDouble("x", -1.0)
        val y = point.optDouble("y", -1.0)
        if (x <= 0 || y <= 0) return
        lastConfirmClick = now
        val activity = GameActivity.instance ?: return
        mainHandler.post { activity.clickAtCss(x.toFloat(), y.toFloat()) }
    }

    fun updateGachaSnapshot(raw: String) {
        if (raw.isBlank() || raw == "null") return
        if (raw == lastGachaRaw) return
        try {
            val obj = JSONObject(raw)
            gacha = obj
            lastGachaRaw = raw
            emit("gacha-state", gacha)
        } catch (_: Exception) {
            /* ignore */
        }
    }
}
