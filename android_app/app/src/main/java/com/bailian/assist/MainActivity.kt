package com.bailian.assist

import android.app.Activity
import android.os.Bundle
import android.view.KeyEvent
import android.view.ViewGroup
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import java.lang.ref.WeakReference

class MainActivity : Activity() {
    private var web: WebView? = null

    inner class ToolJs {
        @JavascriptInterface
        fun invoke(request: String): String = HostBridge.invokeTool(request)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        HostBridge.init(applicationContext)
        WebView.setWebContentsDebuggingEnabled(true)
        val view = WebView(this)
        view.layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        val settings = view.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = true
        settings.allowContentAccess = true
        settings.textZoom = 100
        view.setBackgroundColor(0xFFEEF2F7.toInt())
        view.addJavascriptInterface(ToolJs(), "__bailianAndroid")
        view.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage?): Boolean {
                if (message != null) Log.d("BailianWeb", "${message.message()} @${message.lineNumber()}")
                return true
            }
        }
        view.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                HostBridge.onToolPageReady()
            }
            override fun onReceivedError(
                view: WebView?,
                request: android.webkit.WebResourceRequest?,
                error: android.webkit.WebResourceError?
            ) {
                Log.e("BailianWeb", "load error: ${request?.url} ${error?.description}")
            }
        }
        HostBridge.toolWeb = WeakReference(view)
        web = view
        setContentView(view)
        view.loadUrl("file:///android_asset/web/index.html")
    }

    override fun onResume() {
        super.onResume()
        val view = web ?: return
        HostBridge.toolWeb = WeakReference(view)
        // 从游戏页切回来 / 首次显示时同步一次最新状态
        HostBridge.onToolPageReady()
        view.postDelayed({ HostBridge.onToolPageReady() }, 250)
    }

    override fun onDestroy() {
        if (HostBridge.toolWeb?.get() === web) HostBridge.toolWeb = null
        super.onDestroy()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            // 游戏窗口开着时，返回键先回到游戏，避免误退出工具页
            if (GameActivity.instance != null) {
                HostBridge.bringGameToFront()
                return true
            }
            if (web?.canGoBack() == true) {
                web?.goBack()
                return true
            }
        }
        return super.onKeyDown(keyCode, event)
    }
}
