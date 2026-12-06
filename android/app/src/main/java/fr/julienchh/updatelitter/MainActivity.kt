package fr.julienchh.updatelitter

import android.annotation.SuppressLint
import android.app.Activity
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import android.webkit.JavascriptInterface
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ScrollView
import android.widget.TextView

class MainActivity : Activity() {

    private var webView: WebView? = null
    private val prefs by lazy { getSharedPreferences("update_prefs", MODE_PRIVATE) }

    private var serverUrl: String
        get() = prefs.getString("server_url", "") ?: ""
        set(value) = prefs.edit().putString("server_url", value).apply()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        try {
            val dark = isDarkTheme()
            val bgColor = if (dark) Color.parseColor("#111110") else Color.parseColor("#F6F5F1")

            val root = FrameLayout(this).apply {
                setBackgroundColor(bgColor)
                setOnApplyWindowInsetsListener { v, insets ->
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        val bars = insets.getInsets(WindowInsets.Type.systemBars())
                        v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                    } else {
                        @Suppress("DEPRECATION")
                        v.setPadding(
                            insets.systemWindowInsetLeft,
                            insets.systemWindowInsetTop,
                            insets.systemWindowInsetRight,
                            insets.systemWindowInsetBottom
                        )
                    }
                    insets
                }
            }

            val wv = WebView(this).apply {
                setBackgroundColor(bgColor)
                settings.apply {
                    javaScriptEnabled = true
                    domStorageEnabled = true
                    cacheMode = WebSettings.LOAD_DEFAULT
                    useWideViewPort = true
                    loadWithOverviewMode = true
                }
                addJavascriptInterface(AndroidBridge(), "UpdateAndroid")
                webViewClient = object : WebViewClient() {
                    override fun onReceivedError(
                        view: WebView,
                        request: WebResourceRequest,
                        error: WebResourceError
                    ) {
                        if (request.isForMainFrame) {
                            showOfflinePage(error.description?.toString() ?: "Serveur injoignable")
                        }
                    }
                }
            }
            webView = wv

            root.addView(
                wv,
                FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT
                )
            )
            setContentView(root)

            // Apply system bar appearance strictly after setContentView (required on Android 15 / API 35).
            root.post { applySystemBars(bgColor, dark) }

            if (serverUrl.isBlank()) {
                showSetupPage(canCancel = false)
            } else {
                wv.loadUrl(serverUrl)
            }
        } catch (t: Throwable) {
            showCrashFallback(t)
        }
    }

    private fun showCrashFallback(t: Throwable) {
        val tv = TextView(this).apply {
            setPadding(40, 80, 40, 40)
            text = "Erreur au démarrage :\n\n${t.stackTraceToString()}"
        }
        setContentView(ScrollView(this).apply { addView(tv) })
    }

    private fun isDarkTheme(): Boolean =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    @Suppress("DEPRECATION")
    private fun applySystemBars(bgColor: Int, dark: Boolean) {
        runCatching {
            window.statusBarColor = bgColor
            window.navigationBarColor = bgColor
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                window.insetsController?.setSystemBarsAppearance(
                    if (dark) 0 else android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS,
                    android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                )
            } else if (!dark) {
                window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
            }
        }
    }

    private fun normalizeUrl(raw: String): String? {
        var s = raw.trim()
        if (s.isEmpty()) return null
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = "http://$s"
        }
        val uri = Uri.parse(s)
        if ((uri.scheme != "http" && uri.scheme != "https") || uri.host.isNullOrBlank()) return null
        return s.trimEnd('/')
    }

    private fun themeColors(): Map<String, String> {
        val dark = isDarkTheme()
        return mapOf(
            "bg" to if (dark) "#111110" else "#F6F5F1",
            "surface" to if (dark) "#1A1A18" else "#FFFFFF",
            "border" to if (dark) "#2B2B27" else "#E5E2DA",
            "fg" to if (dark) "#F2F1EC" else "#161614",
            "muted" to if (dark) "#939088" else "#706D66",
            "btnBg" to if (dark) "#F2F1EC" else "#161614",
            "btnFg" to if (dark) "#111110" else "#FFFFFF"
        )
    }

    private fun escHtml(s: String): String =
        s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")

    private fun showSetupPage(canCancel: Boolean, errorMsg: String = "") {
        val c = themeColors()
        val current = escHtml(serverUrl.ifBlank { "http://192.168.1." })
        val errHtml = if (errorMsg.isNotBlank()) "<p class='err'>${escHtml(errorMsg)}</p>" else ""
        val cancelBtn = if (canCancel) "<button type='button' class='s' onclick='UpdateAndroid.reload()'>Annuler</button>" else ""

        val html = """
            <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
            <style>
              *{box-sizing:border-box}
              body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
              font-family:system-ui,-apple-system,sans-serif;background:${c["bg"]};color:${c["fg"]};padding:24px}
              .card{max-width:340px;width:100%;background:${c["surface"]};border:1px solid ${c["border"]};
              border-radius:18px;padding:24px}
              h2{margin:0 0 6px;font-size:1.15rem}
              p{margin:0 0 16px;color:${c["muted"]};font-size:.86rem;line-height:1.45}
              .err{color:#ef4444;margin:-6px 0 12px}
              input{width:100%;padding:12px 14px;border-radius:12px;border:1px solid ${c["border"]};
              background:${c["bg"]};color:${c["fg"]};font:500 .95rem system-ui;margin-bottom:12px;outline:none}
              button{width:100%;min-height:48px;border-radius:12px;font:600 .92rem system-ui;cursor:pointer;margin-bottom:8px}
              .p{background:${c["btnBg"]};color:${c["btnFg"]};border:none}
              .s{background:transparent;color:${c["fg"]};border:1px solid ${c["border"]}}
            </style></head><body><form class="card" onsubmit="event.preventDefault();UpdateAndroid.saveUrl(document.getElementById('u').value)">
              <h2>Serveur NAS Update</h2>
              <p>Indique l'adresse locale de ton conteneur Docker (ex. http://192.168.1.10:3080).</p>
              <input id="u" type="url" inputmode="url" autocomplete="off" autocorrect="off" autocapitalize="off" value="$current" placeholder="http://192.168.1.10:3080" />
              $errHtml
              <button type="submit" class="p">Connecter</button>
              $cancelBtn
            </form></body></html>
        """.trimIndent()
        webView?.loadDataWithBaseURL("http://localhost/", html, "text/html", "utf-8", null)
    }

    private fun showOfflinePage(reason: String) {
        val c = themeColors()
        val safeUrl = escHtml(serverUrl)
        val safeReason = escHtml(reason)

        val html = """
            <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
            <style>
              body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
              font-family:system-ui,-apple-system,sans-serif;background:${c["bg"]};color:${c["fg"]};padding:24px;box-sizing:border-box}
              .box{max-width:320px;width:100%;text-align:center}
              h2{margin:0 0 8px;font-size:1.15rem}
              p{margin:0 0 20px;color:${c["muted"]};font-size:.86rem;line-height:1.45;word-break:break-all}
              button{width:100%;min-height:46px;border-radius:12px;font:600 .9rem system-ui;cursor:pointer;margin-bottom:8px}
              .p{background:${c["btnBg"]};color:${c["btnFg"]};border:none}
              .s{background:transparent;color:${c["fg"]};border:1px solid ${c["border"]}}
            </style></head><body><div class="box">
              <h2>Serveur injoignable</h2>
              <p>$safeUrl<br>$safeReason</p>
              <button class="p" onclick="UpdateAndroid.reload()">Réessayer</button>
              <button class="s" onclick="UpdateAndroid.openSettings()">Changer l'adresse du NAS</button>
            </div></body></html>
        """.trimIndent()
        webView?.loadDataWithBaseURL("http://localhost/", html, "text/html", "utf-8", null)
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        val wv = webView
        if (wv != null && wv.canGoBack()) wv.goBack() else super.onBackPressed()
    }

    private inner class AndroidBridge {
        @JavascriptInterface
        fun saveUrl(raw: String) {
            runOnUiThread {
                val clean = normalizeUrl(raw)
                if (clean != null) {
                    serverUrl = clean
                    webView?.loadUrl(clean)
                } else {
                    showSetupPage(canCancel = serverUrl.isNotBlank(), errorMsg = "Adresse invalide (ex. http://192.168.1.10:3080)")
                }
            }
        }

        @JavascriptInterface
        fun openSettings() {
            runOnUiThread { showSetupPage(canCancel = serverUrl.isNotBlank()) }
        }

        @JavascriptInterface
        fun reload() {
            runOnUiThread {
                if (serverUrl.isNotBlank()) webView?.loadUrl(serverUrl) else showSetupPage(canCancel = false)
            }
        }
    }
}
