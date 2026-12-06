package fr.julienchh.updatelitter

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.view.WindowInsets
import android.webkit.JavascriptInterface
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout

class MainActivity : Activity() {

    private lateinit var webView: WebView
    private val prefs by lazy { getSharedPreferences("update_prefs", MODE_PRIVATE) }

    private var serverUrl: String
        get() = prefs.getString("server_url", "") ?: ""
        set(value) = prefs.edit().putString("server_url", value).apply()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val dark = isDarkTheme()
        val bgColor = if (dark) Color.parseColor("#111110") else Color.parseColor("#F6F5F1")
        applySystemBars(bgColor, dark)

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

        webView = WebView(this).apply {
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

        root.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )
        setContentView(root)

        if (serverUrl.isBlank()) {
            promptServerUrl(initial = true)
        } else {
            webView.loadUrl(serverUrl)
        }
    }

    private fun isDarkTheme(): Boolean =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    @Suppress("DEPRECATION")
    private fun applySystemBars(bgColor: Int, dark: Boolean) {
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

    private fun promptServerUrl(initial: Boolean = false) {
        val input = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            hint = "http://192.168.1.10:3080"
            setText(serverUrl.ifBlank { "http://192.168.1." })
            setSelection(text.length)
        }
        val pad = (20 * resources.displayMetrics.density).toInt()
        val container = LinearLayout(this).apply {
            setPadding(pad, pad / 2, pad, 0)
            addView(
                input,
                LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
            )
        }

        val builder = AlertDialog.Builder(this)
            .setTitle("Adresse du serveur NAS")
            .setMessage("Indique l'URL locale de ton conteneur update-litter (ex. http://192.168.1.10:3080).")
            .setView(container)
            .setCancelable(!initial)
            .setPositiveButton("Enregistrer") { _, _ ->
                val clean = normalizeUrl(input.text.toString())
                if (clean != null) {
                    serverUrl = clean
                    webView.loadUrl(clean)
                } else {
                    promptServerUrl(initial)
                }
            }

        if (!initial) {
            builder.setNegativeButton("Annuler", null)
        }
        builder.show()
    }

    private fun showOfflinePage(reason: String) {
        val dark = isDarkTheme()
        val bg = if (dark) "#111110" else "#F6F5F1"
        val fg = if (dark) "#F2F1EC" else "#161614"
        val muted = if (dark) "#939088" else "#706D66"
        val btnBg = if (dark) "#F2F1EC" else "#161614"
        val btnFg = if (dark) "#111110" else "#FFFFFF"
        val safeUrl = serverUrl.replace("<", "&lt;").replace(">", "&gt;")
        val safeReason = reason.replace("<", "&lt;").replace(">", "&gt;")

        val html = """
            <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
            <style>
              body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
              font-family:system-ui,sans-serif;background:$bg;color:$fg;padding:24px;box-sizing:border-box}
              .box{max-width:320px;width:100%;text-align:center}
              h2{margin:0 0 8px;font-size:1.15rem}
              p{margin:0 0 20px;color:$muted;font-size:.86rem;line-height:1.45;word-break:break-all}
              button{width:100%;min-height:46px;border-radius:12px;font:600 .9rem system-ui;cursor:pointer;margin-bottom:8px}
              .p{background:$btnBg;color:$btnFg;border:none}
              .s{background:transparent;color:$fg;border:1px solid $muted}
            </style></head><body><div class="box">
              <h2>Serveur injoignable</h2>
              <p>$safeUrl<br>$safeReason</p>
              <button class="p" onclick="UpdateAndroid.reload()">Réessayer</button>
              <button class="s" onclick="UpdateAndroid.openSettings()">Changer l'adresse du NAS</button>
            </div></body></html>
        """.trimIndent()
        webView.loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    private inner class AndroidBridge {
        @JavascriptInterface
        fun openSettings() {
            runOnUiThread { promptServerUrl(initial = false) }
        }

        @JavascriptInterface
        fun reload() {
            runOnUiThread {
                if (serverUrl.isNotBlank()) webView.loadUrl(serverUrl) else promptServerUrl(true)
            }
        }
    }
}
