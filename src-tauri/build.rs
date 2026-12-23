// The ACL is enforced: `try_build` with `AppManifest::commands(..)` makes the
// app ACL manifest, and ONLY THEN does Tauri check the app's own
// `#[tauri::command]` functions against `capabilities/default.json` at all
// (verified in the Tauri source, `tauri-2.12.7/src/webview/mod.rs`,
// `has_app_acl_manifest`: without a manifest it is false, and the check is
// skipped for the app's own commands from the local origin). Spec 2026-07-25
// §8.3 asks for exactly that.
//
// THE LIST BELOW EXISTS THREE TIMES IN THE PRODUCTION CODE and has to be kept
// three times: here (strings), in the `generate_handler!` of `src/lib.rs`
// (identifiers) and in `capabilities/default.json` (`allow-<kebab-case>`).
// That cannot be avoided: `generate_handler!` needs identifiers, the ACL
// needs names. A new command also belongs in the `COMMANDS` list of
// `tests/acl_runtime.rs`. `tests/capabilities_acl.rs` keeps these four and
// the window label in `tauri.conf.json` together (five lists) and fails as
// soon as one differs. Do NOT use this comment as a checklist: the test is
// what holds, a comment goes stale.
//
// The spelling in `default.json` is KEBAB-CASE (`allow-connect-host`):
// `autogenerate_command_permissions` slugifies with
// `command.replace('_', "-")`. Tauri's own doc comment on
// `AppManifest::commands` says "snake_case"; the generator is what counts.
//
// A WRONG or SURPLUS entry in `default.json` breaks the build
// (`validate_capabilities`). Only the other direction is silent: a command
// that is here and in `lib.rs` but not in `default.json`.
fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "begin_connect",
            "connect_host",
            "begin_control_repair",
            "repair_control",
            "cancel_control_repair",
            "create_session",
            "open_terminal",
            "send_input",
            "resize_terminal",
            "ack_output",
            "close_terminal",
            "kill_session",
            "disconnect_host",
            "suggest_hosts",
            "list_hosts",
            "add_host",
            "update_host",
            "remove_host",
            "forget_host_key",
            "run_preflight",
            "respond_host_key",
            "list_ssh_keys",
            "list_sessions",
            "poll_status",
            "list_directories",
            "create_directory",
            "ui_settings",
            "open_link",
            "waiting_notification",
            "generate_ssh_key",
            "import_ssh_key",
        ]),
    ))
    .expect("tauri_build::try_build ist fehlgeschlagen");

    // `tests/acl_runtime.rs` builds a real `tauri::App`. As soon as one is
    // instantiated, the linker pulls in tao/wry, and with them imports of
    // comctl32 version 6 exports (`TaskDialogIndirect`, `SetWindowSubclass`,
    // `DefSubclassProc`, `RemoveWindowSubclass`). Version 6 comes only through
    // a side-by-side manifest: `tauri_build` embeds one, but only in BINARY
    // TARGETS. Test binaries do not get it, load comctl32 v5 and die at
    // process start with STATUS_ENTRYPOINT_NOT_FOUND (0xC0000139), before a
    // single test line runs. Confirmed with `dumpbin /imports` on exactly
    // these four names.
    //
    // `-tests` instead of `-bins`: the binary target already has its manifest,
    // and the release build stays untouched.
    #[cfg(target_os = "windows")]
    println!(
        "cargo::rustc-link-arg-tests=/MANIFESTDEPENDENCY:type='win32' \
         name='Microsoft.Windows.Common-Controls' version='6.0.0.0' \
         processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
    );
}
