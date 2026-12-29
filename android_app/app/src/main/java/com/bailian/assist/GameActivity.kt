package com.bailian.assist

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.MotionEvent
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONTokener
import java.lang.ref.WeakReference

class GameActivity : Activity() {
    companion object {
        const val GAME_URL = "https://mprogram.boomegg.cn/box/game/wx77200645d1c7f35f/h5?appid=wx77200645d1c7f35f&game_platform=h5"
        const val MOBILE_UA = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
        @Volatile
        var instance: GameActivity? = null
    }

    private var web: WebView? = null
    private val handler = Handler(Looper.getMainLooper())
    private var pollRunnable: Runnable? = null
    private var mappingJson = "{}"
    private var runtimeJs = ""

    inner class GameJs {
        @JavascriptInterface
        fun invoke(request: String): String = HostBridge.invokeGame(request)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        HostBridge.init(applicationContext)
        WebView.setWebContentsDebuggingEnabled(true)
        instance = this
        mappingJson = runCatching { assets.open("mapping.json").bufferedReader().use { it.readText() } }
            .getOrDefault("{}")
        runtimeJs = runCatching { assets.open("runtime.js").bufferedReader().use { it.readText() } }
            .getOrDefault("")

        val view = WebView(this)
        view.layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        val settings = view.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.userAgentString = MOBILE_UA
        settings.loadWithOverviewMode = true
        settings.useWideViewPort = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)
        view.setBackgroundColor(0xFF000000.toInt())
        view.addJavascriptInterface(GameJs(), "__bailianAndroidGame")
        view.webChromeClient = WebChromeClient()
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = false
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (url == null || !url.startsWith("http")) return
                val target = view ?: return
                HostBridge.gameWeb = WeakReference(target)
                val initScript = buildInitScript()
                target.evaluateJavascript(initScript, null)
            }
        }
        HostBridge.gameWeb = WeakReference(view)
        web = view
        setContentView(view)
        view.loadUrl(GAME_URL)
        startGachaPoll()
    }

    private fun buildInitScript(): String {
        val shim = """
            (function(){
              if (window.__bailianAndroidShimInstalled) return;
              window.__bailianAndroidShimInstalled = true;
              window.__bailianMapping = $mappingJson;
              window.__TAURI_INTERNALS__ = {
                invoke: function(cmd, args) {
                  return new Promise(function(resolve, reject) {
                    try {
                      var raw = window.__bailianAndroidGame.invoke(JSON.stringify({cmd: cmd, args: args || {}}));
                      var data = JSON.parse(raw || '{}');
                      if (data && data.error) reject(new Error(String(data.error)));
                      else resolve(data && Object.prototype.hasOwnProperty.call(data, 'data') ? data.data : data);
                    } catch (e) { reject(e); }
                  });
                }
              };
              window.__TAURI__ = { core: { invoke: window.__TAURI_INTERNALS__.invoke } };
            })();
        """.trimIndent()
        return shim + "\n" + runtimeJs
    }

    private fun startGachaPoll() {
        val run = object : Runnable {
            override fun run() {
                val view = web
                if (view != null && !isFinishing) {
                    val js = "(function(){try{var g=window.__zzGacha;if(!g||typeof g.snapshot!=='function')return '';return JSON.stringify(g.snapshot());}catch(e){return '';}})()"
                    view.evaluateJavascript(js) { result ->
                        try {
                            if (!result.isNullOrBlank() && result != "null") {
                                val value = JSONTokener(result).nextValue()
                                if (value is String && value.isNotBlank()) {
                                    HostBridge.updateGachaSnapshot(value)
                                }
                            }
                        } catch (_: Exception) {
                            /* ignore */
                        }
                    }
                }
                handler.postDelayed(this, 600)
            }
        }
        pollRunnable = run
        handler.postDelayed(run, 800)
    }

    fun clickAtCss(xCss: Float, yCss: Float) {
        val view = web ?: return
        val density = resources.displayMetrics.density
        val x = xCss * density
        val y = yCss * density
        try {
            view.requestFocus()
            val downTime = SystemClock.uptimeMillis()
            val down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, x, y, 0)
            view.dispatchTouchEvent(down)
            down.recycle()
            val up = MotionEvent.obtain(downTime, downTime + 40, MotionEvent.ACTION_UP, x, y, 0)
            view.dispatchTouchEvent(up)
            up.recycle()
        } catch (_: Exception) {
            /* ignore */
        }
    }

    override fun onResume() {
        super.onResume()
        web?.onResume()
        web?.resumeTimers()
    }

    override fun onPause() {
        web?.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        pollRunnable?.let { handler.removeCallbacks(it) }
        if (HostBridge.gameWeb?.get() === web) HostBridge.gameWeb = null
        if (instance === this) instance = null
        if (!isChangingConfigurations) {
            HostBridge.onGameClosed()
        }
        web?.destroy()
        web = null
        super.onDestroy()
    }
}
