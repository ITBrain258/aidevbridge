// `clippy::significant_drop_in_scrutinee` is a nursery lint (off by default).
// It catches a `MutexGuard` from an `if let` scrutinee that lives until the
// end of the block, across an `.await`. On for good, so that this class of
// bug does not go unnoticed.
#![warn(clippy::significant_drop_in_scrutinee)]

pub mod commands;
pub mod connection;
pub mod event_log;
pub mod local_network;
#[cfg(windows)]
pub mod notification;
pub mod paths;
pub mod platform;
pub mod preflight;
pub mod remote;
pub mod settings;
pub mod ssh;
pub mod status;
pub mod tmux;
pub mod transport;
pub mod winhost;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Moves `settings.toml` out of the folder older versions used, before
    // anything else, so that the first load already sees the moved file.
    // Android has no old folder, and the app's folders are known only in
    // `setup`.
    #[cfg(desktop)]
    {
        let migration = settings::migrate_legacy_settings();
        start_event_log();
        if let Some(result) = migration {
            event_log::event("settings_migration", None, &[("result", result)]);
        }
    }
    // Leftovers of aborted writes beside `settings.toml`; a failure here does
    // not hold up the start. On Android this runs in `setup`.
    #[cfg(desktop)]
    settings::remove_stale_temp_files();
    let builder = tauri::Builder::default()
        // The window `main` is built here instead of automatically from
        // tauri.conf.json (`"create": false` there, UX spec §8.5): only the
        // builder knows `enable_clipboard_access`. Without it, wry does not
        // grant WebView2 the clipboard read permission, and
        // `navigator.clipboard.readText()` brings up a prompt at the first
        // paste. `from_config(..).build()` is the same call Tauri otherwise
        // builds the window with (tauri-2.12.7/src/app.rs:2692); window-state
        // still restores position and size, because its `on_window_ready`
        // hooks into every built window and the plugin is already set up in
        // `Builder::build`, before `setup`.
        //
        // Debug build only: open the developer tools at once, after
        // `build()`. `index.html` carries NO static child elements; `main.ts`
        // builds every pixel. If the start fails, an empty window is all that
        // is left, and the cause shows only in a console someone first has
        // to open.
        .setup(|app| {
            // On Android (spec 2026-10-27 §4.2), `~/.ssh` and `settings.toml`
            // live in the app's private data folder, which only the path
            // resolver knows. Before the window, because its first commands
            // already read the hosts.
            #[cfg(mobile)]
            {
                use tauri::Manager;
                paths::init_mobile(app.path().app_data_dir()?);
                start_event_log();
                settings::remove_stale_temp_files();
            }
            let config = &app.config().app.windows[0];
            let window = tauri::WebviewWindowBuilder::from_config(app, config)?
                .enable_clipboard_access()
                .build()?;
            // `build()` has already restored the saved position (window-state's
            // `on_window_ready`, see above); only then can the size be checked.
            // A maximized window fills the screen anyway, a mobile one always.
            #[cfg(desktop)]
            if !window.is_maximized()? {
                let size = window
                    .inner_size()?
                    .to_logical::<f64>(window.scale_factor()?);
                if let Some(raised) = raised_to_minimum(size, config.min_width, config.min_height) {
                    window.set_size(raised)?;
                }
            }
            #[cfg(debug_assertions)]
            window.open_devtools();
            let _ = window;
            Ok(())
        })
        // No reason for this registration is known: `commands::open_link`
        // calls the free function `tauri_plugin_opener::open_url`, which does
        // not go through the plugin. The WebView gets no `opener:`
        // permission; links go only through `open_link` and its check in
        // `commands::validate_link` (UX spec §6.5).
        .plugin(tauri_plugin_opener::init())
        // The native "Choose file..." in the sign-in menu
        // (`src/views/host-form.ts`) needs the file dialog. Its permission
        // (`dialog:allow-open`, see capabilities/default.json) does NOT count
        // as a command (`EXPECTED_COMMAND_COUNT` in
        // tests/capabilities_acl.rs): it is no `#[tauri::command]` of this
        // app but a plugin permission.
        .plugin(tauri_plugin_dialog::init());
    // Window position, size and the maximized state survive a restart, on the
    // desktop only. The plugin hooks into the window events and writes on
    // exit to `app_config_dir()/.window-state.json`: on Windows
    // `%APPDATA%\io.github.itbrain258.aidevbridge\.window-state.json`, named
    // after the identifier in tauri.conf.json. So the values in
    // `tauri.conf.json` apply only at the VERY FIRST start. `settings.toml`
    // lives in the same folder (`settings::SETTINGS_DIR_NAME`), which the
    // uninstaller knows too. Rust side only: the WebView calls none of it, so
    // the ACL needs no entry (see capabilities/default.json). Plugins start in
    // `Builder::build`, before `setup`, wherever they stand in the chain.
    #[cfg(desktop)]
    let builder = if paths::isolated_window_run() {
        builder
    } else {
        builder.plugin(tauri_plugin_window_state::Builder::default().build())
    };
    // Android: reads the `content://` URI from the file picker when a key is
    // imported (`import_ssh_key` in `commands/hosts.rs`). Rust side only; the
    // ACL gives the WebView no `fs:` permission.
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_fs::init());
    // Android 17: asks for access to the local network before connecting
    // (`local_network`). Rust side only, like the fs plugin; the WebView does
    // not call the commands of the Kotlin class.
    #[cfg(target_os = "android")]
    let builder = builder.plugin(local_network::init());
    // The notification for waiting sessions goes with the window.
    #[cfg(windows)]
    let builder = builder.on_window_event(|window, event| {
        use tauri::Manager;
        if matches!(event, tauri::WindowEvent::Destroyed) {
            notification::toast::clear_on_exit(&window.config().identifier);
        }
    });
    builder
        .manage(std::sync::Arc::new(commands::AppState::from_env()))
        .invoke_handler(tauri::generate_handler![
            commands::begin_connect,
            commands::connect_host,
            commands::begin_control_repair,
            commands::repair_control,
            commands::cancel_control_repair,
            commands::create_session,
            commands::open_terminal,
            commands::send_input,
            commands::resize_terminal,
            commands::ack_output,
            commands::close_terminal,
            commands::kill_session,
            commands::disconnect_host,
            // The ACL is enforced: `build.rs` makes an app ACL manifest with
            // `tauri_build::try_build`, so EVERY command in this list also
            // needs an `allow-<kebab-case>` entry in
            // `capabilities/default.json`, or Tauri refuses it at run time.
            // `tests/capabilities_acl.rs` keeps all FIVE lists together
            // (this one, `build.rs`, `capabilities/default.json`, the window
            // label and `tests/acl_runtime.rs`).
            commands::suggest_hosts,
            commands::list_hosts,
            commands::add_host,
            commands::update_host,
            commands::remove_host,
            commands::forget_host_key,
            commands::run_preflight,
            commands::respond_host_key,
            commands::list_ssh_keys,
            commands::list_sessions,
            commands::poll_status,
            commands::list_directories,
            commands::create_directory,
            commands::ui_settings,
            commands::open_link,
            commands::waiting_notification,
            // Android: keys on the device (spec 2026-10-27 §5.3).
            commands::generate_ssh_key,
            commands::import_ssh_key,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// Starts the log file in the folder of `settings.toml` (log file spec
/// 2026-12-19 §3.1): on the desktop at once, on Android once the data
/// folder is known. Without a folder there is no log.
fn start_event_log() {
    if let Some(dir) = settings::settings_path()
        .ok()
        .and_then(|path| path.parent().map(std::path::Path::to_path_buf))
    {
        event_log::start(&dir);
    }
}

/// window-state restores the saved size in physical pixels and does not check
/// the minimum size from tauri.conf.json, which Windows enforces only while
/// dragging. Saved at 100 % and restored at 150 %, the window would end up
/// below it. Returns the raised logical size, or `None` when it is big
/// enough. Called on the desktop only.
#[cfg_attr(mobile, allow(dead_code))]
fn raised_to_minimum(
    size: tauri::LogicalSize<f64>,
    min_width: Option<f64>,
    min_height: Option<f64>,
) -> Option<tauri::LogicalSize<f64>> {
    let width = min_width.map_or(size.width, |min| size.width.max(min));
    let height = min_height.map_or(size.height, |min| size.height.max(min));
    (width != size.width || height != size.height).then_some(tauri::LogicalSize { width, height })
}

#[cfg(test)]
mod tests {
    use super::raised_to_minimum;
    use tauri::LogicalSize;

    #[test]
    fn a_restored_window_below_the_minimum_is_raised_only_where_it_falls_short() {
        let small = LogicalSize::new(1280.0, 400.0);
        assert_eq!(
            raised_to_minimum(small, Some(1100.0), Some(600.0)),
            Some(LogicalSize::new(1280.0, 600.0))
        );
        let narrow = LogicalSize::new(853.3, 533.3);
        assert_eq!(
            raised_to_minimum(narrow, Some(1100.0), Some(600.0)),
            Some(LogicalSize::new(1100.0, 600.0))
        );
    }

    #[test]
    fn a_window_at_or_above_the_minimum_or_without_one_stays() {
        assert_eq!(
            raised_to_minimum(LogicalSize::new(1100.0, 600.0), Some(1100.0), Some(600.0)),
            None
        );
        assert_eq!(
            raised_to_minimum(LogicalSize::new(1920.0, 1009.0), Some(1100.0), Some(600.0)),
            None
        );
        assert_eq!(
            raised_to_minimum(LogicalSize::new(300.0, 200.0), None, None),
            None
        );
    }
}
