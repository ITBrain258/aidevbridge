package io.github.itbrain258.aidevbridge

import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.WebSettings
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Light icons in the status and navigation bars: the app is dark.
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
    )
    super.onCreate(savedInstanceState)
    // Android spec 2026-10-27 §4.6: from targetSdk 35 on, every app draws
    // under the status and navigation bars, and the on-screen keyboard no
    // longer shrinks the window by itself. So the WebView gets exactly the
    // free area: bars, camera cutout and keyboard become the padding of its
    // parent. When the keyboard opens, the WebView gets shorter, the terminal
    // adjusts its rows, and the touch bar sits right above the keyboard.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
      WindowInsetsCompat.CONSUMED
    }
    if (savedInstanceState == null) warnAboutOldWebView()
  }

  // The interface needs Android System WebView 105 or newer (CSS :has() and
  // :focus-visible, the inert attribute). An older one is left only on a
  // device whose web view gets no updates: without the Play Store, with
  // updates turned off or offline for a long time. Then a dialog says what is
  // missing, instead of an interface without focus rings and with dialogs
  // that do not shut off the page behind them; the app keeps running. The
  // version comes from the user agent (`Chrome/NNN`), so it counts as
  // Chromium does, also for vendors whose package has a version number of
  // its own. No readable version, no dialog.
  private fun warnAboutOldWebView() {
    val userAgent = try {
      WebSettings.getDefaultUserAgent(this)
    } catch (ignored: RuntimeException) {
      return
    }
    val version = CHROME_VERSION.find(userAgent)?.groupValues?.get(1) ?: return
    val major = version.substringBefore('.').toIntOrNull() ?: return
    if (major >= MIN_WEBVIEW_MAJOR) return
    val webViewPackage =
      WebViewCompat.getCurrentWebViewPackage(this)?.packageName ?: DEFAULT_WEBVIEW_PACKAGE
    AlertDialog.Builder(this)
      .setTitle(R.string.webview_outdated_title)
      .setMessage(getString(R.string.webview_outdated_message, version, MIN_WEBVIEW_MAJOR))
      .setPositiveButton(R.string.webview_outdated_update) { _, _ -> openStore(webViewPackage) }
      .setNegativeButton(android.R.string.cancel, null)
      .show()
  }

  private fun openStore(packageName: String) {
    for (uri in listOf(
      "market://details?id=$packageName",
      "https://play.google.com/store/apps/details?id=$packageName",
    )) {
      try {
        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(uri)))
        return
      } catch (ignored: ActivityNotFoundException) {
        // No Play Store: then the page in the browser, else nothing.
      }
    }
  }

  private companion object {
    const val MIN_WEBVIEW_MAJOR = 105
    const val DEFAULT_WEBVIEW_PACKAGE = "com.google.android.webview"
    val CHROME_VERSION = Regex("""Chrome/(\d+(?:\.\d+)*)""")
  }
}
