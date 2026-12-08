package io.github.itbrain258.aidevbridge

import android.app.Activity
import android.os.Build
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

// Android spec 2026-10-27 §7.3: from Android 17 on, the system blocks every
// connection into the local network for apps with targetSdk 37 until the
// user allows this permission (group "Nearby devices"). The block also
// applies to the sockets of the Rust library.
// `src-tauri/src/local_network.rs` calls the two commands before it connects.
private const val ACCESS_LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"
private const val ALIAS = "localNetwork"

// Android 17 is API 37. Before it the permission does not exist and INTERNET
// is enough; asking there would always report the unknown permission as
// denied.
private const val ANDROID_17 = 37

@TauriPlugin(permissions = [Permission(strings = [ACCESS_LOCAL_NETWORK], alias = ALIAS)])
class LocalNetworkPlugin(activity: Activity) : Plugin(activity) {
  private fun granted(): Boolean =
    Build.VERSION.SDK_INT < ANDROID_17 || getPermissionState(ALIAS) == PermissionState.GRANTED

  private fun answer(invoke: Invoke) {
    val result = JSObject()
    result.put("granted", granted())
    invoke.resolve(result)
  }

  /** Only the current state, without a dialog. */
  @Command
  fun checkLocalNetwork(invoke: Invoke) {
    answer(invoke)
  }

  /** Shows the system dialog while the permission is missing. Once the user
   * has denied it twice, Android answers "denied" without a dialog; then only
   * the app's settings help. */
  @Command
  fun requestLocalNetwork(invoke: Invoke) {
    if (granted()) {
      answer(invoke)
    } else {
      requestPermissionForAlias(ALIAS, invoke, "localNetworkAnswered")
    }
  }

  @PermissionCallback
  private fun localNetworkAnswered(invoke: Invoke) {
    answer(invoke)
  }
}
