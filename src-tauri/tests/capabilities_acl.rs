//! The command list exists five times, and the first three cannot be
//! avoided: `generate_handler!` needs identifiers, `build.rs` needs strings,
//! `capabilities/default.json` needs kebab-case permission names. The fourth
//! is the window label in `tauri.conf.json`, the fifth the `COMMANDS` list in
//! `acl_runtime.rs`. This test keeps them together.
//!
//! It is the machine form of a "checklist that must not go stale": as a
//! comment, such a list goes stale silently.
//!
//! Needs NO VM and no environment variable.

use std::collections::{BTreeMap, BTreeSet};

const LIB_RS: &str = include_str!("../src/lib.rs");
const BUILD_RS: &str = include_str!("../build.rs");
const CAPABILITY_JSON: &str = include_str!("../capabilities/default.json");
/// The FIFTH list: `acl_runtime.rs` holds the commands once more, to send
/// each of them through the real IPC path.
///
/// Why it is pulled in here instead of trusting its own test: that test
/// iterates over exactly this list. A command FORGOTTEN there is never
/// checked, and the test stays green. The gap is invisible because it
/// consists of an absence. Only this comparison makes the forgetting fail.
const ACL_RUNTIME_RS: &str = include_str!("acl_runtime.rs");
/// The fourth list that belongs to the ACL without looking like it: the
/// window label. See `every_configured_window_is_covered_by_the_capability`.
/// The same file carries the content security policy, see
/// `both_content_security_policies_allow_only_what_the_frontend_loads`.
const TAURI_CONF_JSON: &str = include_str!("../tauri.conf.json");

/// A number in the test, not derived: a new command turns this test red on
/// purpose. That is the point: it should force someone to touch all five
/// lists, not adapt itself silently.
const EXPECTED_COMMAND_COUNT: usize = 30;

/// Extracts the commands from `generate_handler![...]`.
///
/// LIMITED to the block, not the whole file: `lib.rs` has
/// `commands::AppState::from_env()` in the `.manage(..)` line. A naive
/// `commands::(\w+)` scan would extract `AppState` as a command and demand
/// `allow-app-state`, so the test would fail for a command that does not
/// exist (see `extraction_is_limited_to_the_handler_block` below).
fn handler_commands() -> BTreeSet<String> {
    let start = LIB_RS
        .find("generate_handler![")
        .expect("generate_handler! nicht in lib.rs gefunden -- Extraktion kaputt");
    let block = &LIB_RS[start..];
    let end = block
        .find("])")
        .expect("Ende des generate_handler!-Blocks nicht gefunden");
    block[..end]
        .lines()
        // Drop comment lines: the block holds a comment that itself mentions
        // "capabilities/default.json" and "allow-".
        .filter(|line| !line.trim_start().starts_with("//"))
        .filter_map(|line| line.trim().strip_prefix("commands::"))
        .map(|rest| rest.trim_end_matches(',').trim().to_string())
        .filter(|name| !name.is_empty())
        .collect()
}

/// Extracts the strings from `.commands(&[ ... ])` in `build.rs`.
fn build_rs_commands() -> BTreeSet<String> {
    let start = BUILD_RS
        .find(".commands(&[")
        .expect(".commands(&[ nicht in build.rs gefunden -- Extraktion kaputt");
    let block = &BUILD_RS[start..];
    let end = block
        .find("])")
        .expect("Ende der .commands-Liste nicht gefunden");
    block[..end]
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .flat_map(|line| {
            line.split('"')
                .enumerate()
                .filter(|(index, _)| index % 2 == 1)
                .map(|(_, value)| value.to_string())
                .collect::<Vec<_>>()
        })
        .collect()
}

/// Extracts the `allow-` permissions from `default.json` and turns them back
/// into snake_case command names.
///
/// `strip_prefix` rather than `contains`: `core:event:allow-listen` CONTAINS
/// "allow-" but does not start with it, and a `contains` would wrongly read
/// this core entry as a command of the app.
fn capability_allowed_commands() -> BTreeSet<String> {
    let value: serde_json::Value =
        serde_json::from_str(CAPABILITY_JSON).expect("default.json ist kein gueltiges JSON");
    value["permissions"]
        .as_array()
        .expect("permissions-Array fehlt in default.json")
        .iter()
        .filter_map(|entry| entry.as_str())
        .filter_map(|entry| entry.strip_prefix("allow-"))
        .map(|kebab| kebab.replace('-', "_"))
        .collect()
}

/// The `permissions` entries of `default.json` RAW, without filter or
/// rewriting.
///
/// Next to `capability_allowed_commands()` rather than inside it, on purpose:
/// that function answers "which commands are allowed?" and has to drop
/// everything that is not `allow-<command>` for it. That dropping is exactly
/// what makes it blind for the two assertions below (a `deny-` entry, a
/// missing core entry), so they read the list themselves.
fn capability_permission_entries() -> Vec<String> {
    let value: serde_json::Value =
        serde_json::from_str(CAPABILITY_JSON).expect("default.json ist kein gueltiges JSON");
    value["permissions"]
        .as_array()
        .expect("permissions-Array fehlt in default.json")
        .iter()
        .filter_map(|entry| entry.as_str())
        .map(|entry| entry.to_string())
        .collect()
}

/// Whether `entry` is a denial: `deny-connect-host` as well as
/// `core:event:deny-listen`. The prefix sits on the LAST `:` segment; a plain
/// `starts_with("deny-")` would miss the core form.
fn is_deny_entry(entry: &str) -> bool {
    entry
        .rsplit(':')
        .next()
        .is_some_and(|last| last.starts_with("deny-"))
}

/// Extracts the strings from `const COMMANDS: &[&str] = &[ ... ]` in
/// `acl_runtime.rs`, the fifth list.
fn acl_runtime_commands() -> BTreeSet<String> {
    let start = ACL_RUNTIME_RS
        .find("const COMMANDS: &[&str] = &[")
        .expect("COMMANDS-Liste nicht in acl_runtime.rs gefunden -- Extraktion kaputt");
    let block = &ACL_RUNTIME_RS[start..];
    let end = block
        .find("];")
        .expect("Ende der COMMANDS-Liste nicht gefunden");
    block[..end]
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .flat_map(|line| {
            line.split('"')
                .enumerate()
                .filter(|(index, _)| index % 2 == 1)
                .map(|(_, value)| value.to_string())
                .collect::<Vec<_>>()
        })
        .collect()
}

#[test]
fn all_five_command_lists_agree() {
    let handler = handler_commands();
    let build = build_rs_commands();
    let capability = capability_allowed_commands();
    let acl_runtime = acl_runtime_commands();

    // Empty sets are equal: without these four assertions the test would be
    // green as soon as an extraction finds nothing (a renamed Tauri API,
    // changed formatting).
    assert!(
        !handler.is_empty(),
        "Extraktion aus lib.rs lieferte nichts -- Blockgrenze oder Praefix kaputt"
    );
    assert!(
        !build.is_empty(),
        "Extraktion aus build.rs lieferte nichts -- Blockgrenze kaputt"
    );
    assert!(
        !capability.is_empty(),
        "Extraktion aus default.json lieferte nichts -- fehlen die allow-Eintraege?"
    );
    assert!(
        !acl_runtime.is_empty(),
        "Extraktion aus acl_runtime.rs lieferte nichts -- COMMANDS-Liste umbenannt?"
    );

    assert_eq!(
        handler.len(),
        EXPECTED_COMMAND_COUNT,
        "generate_handler! listet {} Commands, erwartet {EXPECTED_COMMAND_COUNT}. Kommt ein \
         Command hinzu, sind ALLE FUENF Listen zu ergaenzen -- und diese Zahl.",
        handler.len()
    );
    assert_eq!(
        handler, build,
        "generate_handler! (lib.rs) und .commands(&[..]) (build.rs) laufen auseinander. \
         build.rs bestimmt, was ins ACL-Manifest kommt -- eine Abweichung hier heisst, dass \
         ein registrierter Command zur Laufzeit abgelehnt wird."
    );
    assert_eq!(
        handler, capability,
        "generate_handler! (lib.rs) und die allow-Eintraege (default.json) laufen auseinander. \
         Ein fehlender Eintrag ist die EINE Richtung, die der Build nicht selbst faengt."
    );
    assert_eq!(
        handler, acl_runtime,
        "generate_handler! (lib.rs) und die COMMANDS-Liste in acl_runtime.rs laufen \
         auseinander. Das ist die stillste der fuenf Abweichungen: acl_runtime.rs iteriert \
         ueber SEINE Liste -- ein dort vergessener Command wird nie durch den echten \
         IPC-Pfad geschickt, und sein Test bleibt trotzdem gruen. Die Luecke besteht aus \
         einer Abwesenheit; nur dieser Vergleich macht sie sichtbar."
    );
}

/// No `deny-` entry in `default.json`.
///
/// `all_five_command_lists_agree` CANNOT see one: it reads the permissions
/// through `strip_prefix("allow-")`, and a `deny-connect-host` slips through
/// there. All five lists would still match, the build would stay green, and
/// `connect_host` would be denied at run time: the very silent run-time
/// denial this file exists against, reproduced inside its own net.
///
/// `deny-<command>` is no typo but a VALID identifier:
/// `autogenerate_command_permissions` makes both halves for every command.
/// See the node `__app-acl__.permissions` in the generated
/// `gen/schemas/acl-manifests.json`: next to `allow-connect-host` it holds
/// `deny-connect-host` with `commands.deny = ["connect_host"]`. So
/// `validate_capabilities` accepts it: with `deny-connect-host` in
/// `default.json` the build passes and `all_five_command_lists_agree` stays
/// green. This test names the cause
/// (`the_core_permissions_the_webview_needs_are_present` also fails, on an
/// extra entry). At run time a deny entry wins over every allow entry
/// (`resolve_access` in `tauri-2.12.7/src/ipc/authority.rs`), so
/// `tests/acl_runtime.rs` reports the denial too.
///
/// A test of its own rather than one more assertion in
/// `all_five_command_lists_agree`: "an entry DENIES a command" is a
/// different diagnosis from "the five lists differ", and reported under that
/// name it would send the reader the wrong way.
#[test]
fn no_deny_entry_shadows_a_command() {
    let entries = capability_permission_entries();
    // Without this assertion the test would be green as soon as the
    // extraction returns nothing (a renamed field, a broken JSON layout): the
    // search below would then run over an empty list.
    assert!(
        !entries.is_empty(),
        "Extraktion der permissions aus default.json lieferte nichts -- Feldname geaendert?"
    );
    let denies: Vec<&String> = entries
        .iter()
        .filter(|entry| is_deny_entry(entry))
        .collect();
    assert!(
        denies.is_empty(),
        "deny-Eintraege in capabilities/default.json: {denies:?}. Ein deny sperrt den Command \
         zur Laufzeit, ohne dass eine der fuenf Listen abweicht -- der Build bleibt gruen, der \
         WebView bekommt nur eine abgelehnte Promise."
    );
}

/// The entries that are not app commands are EXACTLY the core and plugin
/// permissions the frontend calls: no more and no fewer.
///
/// `all_five_command_lists_agree` does not see these entries: its
/// `strip_prefix("allow-")` drops everything that does not start with
/// `allow-`.
///
/// Fewer would break silently: without `core:event:allow-listen`,
/// `terminal://output` and `terminal://connection-lost` never reach the
/// frontend (`src/terminal.ts`), and the terminal renders nothing, with no
/// build or test failure. The same holds for `unlisten`, the window title,
/// the taskbar hint, the file picker and the Android back gesture
/// (`src/main.ts`, `src/views/announcements.ts`, `src/views/host-form.ts`,
/// `src/views/compact-shell.ts`).
///
/// More would silently allow too much: a permission set such as `core:default`
/// or `dialog:default` gives the WebView commands it never calls (`emit`, menu,
/// tray, path resolution, message and save dialogs). So the set is compared
/// word for word; every extension turns this test red and so is a decision
/// rather than a side effect. `tests/acl_runtime.rs` shows that at run time
/// Tauri lets exactly these permissions through and denies a sample of the rest
/// of `core:default`.
///
/// `core:webview:allow-internal-toggle-devtools` belongs here because in a
/// debug build Tauri injects a script that calls
/// `plugin:webview|internal_toggle_devtools` on Ctrl+Shift+I. Tauri registers
/// the command only on the desktop and only under
/// `cfg(any(debug_assertions, feature = "devtools"))`
/// (`tauri-2.12.7/src/webview/plugin.rs`), and `Cargo.toml` does not turn on
/// `devtools`: in a release build the entry allows a command that does not
/// exist there.
///
/// An entry as an object (`{"identifier": ..., "allow": [...]}`) is an
/// extension too, even with a scope of its own.
/// `capability_permission_entries()` skips such entries, so this test checks
/// them itself.
#[test]
fn the_core_permissions_the_webview_needs_are_present() {
    let value: serde_json::Value =
        serde_json::from_str(CAPABILITY_JSON).expect("default.json ist kein gueltiges JSON");
    let not_plain: Vec<&serde_json::Value> = value["permissions"]
        .as_array()
        .expect("permissions-Array fehlt in default.json")
        .iter()
        .filter(|entry| !entry.is_string())
        .collect();
    assert!(
        not_plain.is_empty(),
        "Eintraege als Objekt in capabilities/default.json: {not_plain:?}. Sie erweitern die \
         Rechte des WebViews (mit Scope) an dieser Liste vorbei."
    );

    let entries = capability_permission_entries();
    assert!(
        !entries.is_empty(),
        "Extraktion der permissions aus default.json lieferte nichts -- Feldname geaendert?"
    );
    let actual: BTreeSet<&str> = entries
        .iter()
        .map(String::as_str)
        .filter(|entry| !entry.starts_with("allow-"))
        .collect();
    let expected: BTreeSet<&str> = [
        "core:event:allow-listen",
        "core:event:allow-unlisten",
        "core:window:allow-set-title",
        "core:window:allow-request-user-attention",
        "core:webview:allow-internal-toggle-devtools",
        "core:app:allow-register-listener",
        "core:app:allow-remove-listener",
        "dialog:allow-open",
    ]
    .into_iter()
    .collect();

    let missing: Vec<&&str> = expected.difference(&actual).collect();
    let extra: Vec<&&str> = actual.difference(&expected).collect();
    assert!(
        missing.is_empty() && extra.is_empty(),
        "Die Core- und Plugin-Rechte in capabilities/default.json weichen ab.\n\
         Fehlt (das Frontend ruft es auf, im Fenster waere es eine abgelehnte Promise): \
         {missing:?}\n\
         Zu viel (das Frontend ruft es nie auf): {extra:?}"
    );
}

/// The window labels from `tauri.conf.json`, with Tauri's default for a
/// missing key.
///
/// `"main"` is not a guess: `WindowConfig::label` carries
/// `#[serde(default = "default_window_label")]`, and `default_window_label()`
/// returns `"main"` (`tauri-utils-2.10.4/src/config.rs:1960` and
/// `2477-2479`). A window without a `label` key is called `main` at run
/// time.
fn configured_window_labels() -> Vec<String> {
    let value: serde_json::Value =
        serde_json::from_str(TAURI_CONF_JSON).expect("tauri.conf.json ist kein gueltiges JSON");
    value["app"]["windows"]
        .as_array()
        .expect("app.windows fehlt in tauri.conf.json")
        .iter()
        .map(|window| window["label"].as_str().unwrap_or("main").to_string())
        .collect()
}

/// Every configured window is in the capability's `windows` field.
///
/// The label is the FOURTH list that belongs to the ACL, and the only one
/// that does not look like a list. Today they match: the one window in
/// `tauri.conf.json` has the label `main`, and the capability names
/// `["main"]`.
///
/// A mismatch would carry weight: the capability applies only to windows
/// whose label matches one of its patterns
/// (`tauri-2.12.7/src/ipc/authority.rs:478`). If the window gets another
/// label, ALL commands are denied there, visible only as unexplained promise
/// rejections in the WebView. A second window needs its label in the
/// capability as well.
///
/// The comparison is word for word, although the capability allows glob
/// patterns (`windows: Vec<String>`, "Can be a glob pattern",
/// `tauri-utils-2.10.4/src/acl/capability.rs:150-163`). A deliberately set
/// `"main-*"` therefore turns this test red although it would match at run
/// time. That is intended: then there is a decision to make here (allow the
/// pattern explicitly), instead of the coverage silently growing vaguer.
#[test]
fn every_configured_window_is_covered_by_the_capability() {
    let labels = configured_window_labels();
    let capability: serde_json::Value =
        serde_json::from_str(CAPABILITY_JSON).expect("default.json ist kein gueltiges JSON");
    let covered: Vec<String> = capability["windows"]
        .as_array()
        .expect("windows-Array fehlt in default.json -- ohne es gilt die Capability fuer KEIN Fenster mit Label-Filter")
        .iter()
        .filter_map(|entry| entry.as_str())
        .map(|entry| entry.to_string())
        .collect();

    // Both lists explicitly not empty: "every window is covered" would
    // otherwise be true as soon as one of the two extractions finds nothing.
    assert!(
        !labels.is_empty(),
        "keine Fenster in tauri.conf.json gefunden -- app.windows leer oder Layout geaendert"
    );
    assert!(
        !covered.is_empty(),
        "windows-Liste der Capability ist leer -- dann deckt sie kein Fenster ausdruecklich ab"
    );

    for label in &labels {
        assert!(
            covered.contains(label),
            "Fenster {label:?} aus tauri.conf.json fehlt in der windows-Liste von \
             capabilities/default.json ({covered:?}). Dort sind alle registrierten Commands \
             abgelehnt -- im WebView nur als abgelehnte Promise sichtbar, ohne Build- und \
             ohne Testfehler."
        );
    }
}

/// The extraction trap, checked as a test rather than told in a comment: the
/// `.manage(..)` line with `commands::AppState::from_env()` must not be read
/// as a command.
#[test]
fn extraction_is_limited_to_the_handler_block() {
    assert!(
        LIB_RS.contains("commands::AppState::from_env()"),
        "Voraussetzung dieses Tests ist entfallen -- lib.rs enthaelt die manage-Zeile nicht \
         mehr. Dann ist die Blockbegrenzung in handler_commands() ggf. nicht mehr noetig, \
         aber pruefe das bewusst, statt diesen Test zu loeschen."
    );
    assert!(
        !handler_commands()
            .iter()
            .any(|name| name.contains("AppState")),
        "AppState ist kein Command -- die Extraktion greift ausserhalb des \
         generate_handler!-Blocks"
    );
}

/// Splits a content security policy into directive -> sources.
///
/// A duplicate directive is an error, not a detail: the browser applies only
/// the FIRST, a map would keep the last, and the test would check another
/// policy than the one in force.
fn csp_directives(policy: &str) -> BTreeMap<String, Vec<String>> {
    let mut directives = BTreeMap::new();
    for directive in policy.split(';').map(str::trim).filter(|d| !d.is_empty()) {
        let mut parts = directive.split_whitespace();
        let name = parts
            .next()
            .expect("nicht leere Direktive ohne Namen")
            .to_string();
        let sources: Vec<String> = parts.map(str::to_string).collect();
        assert!(
            directives.insert(name.clone(), sources).is_none(),
            "Direktive {name} steht doppelt in der CSP {policy:?}; der Browser wertet nur die \
             erste aus."
        );
    }
    directives
}

/// `csp` and `devCsp` allow only what the frontend really loads and close
/// the targets it never needs.
///
/// - `base-uri 'none'`: no `<base>` can redirect relative URLs (scripts,
///   stylesheets) to a foreign origin. `default-src` does NOT cover
///   `base-uri`.
/// - `form-action 'none'`: both forms (`src/views/host-form.ts`,
///   `src/views/session-dialog.ts`) call `preventDefault()` on submit, and
///   neither ever sends anything. `form-action` does not fall back to
///   `default-src` either.
/// - `object-src 'none'`: no `<object>`/`<embed>` in the frontend.
/// - no `blob:`: neither the frontend nor the xterm add-ons start a worker or
///   make object URLs; without `worker-src`, workers fall under
///   `script-src 'self'`.
/// - `font-src` without `data:`: no `@font-face` in the frontend or in xterm.
/// - `img-src` KEEPS `data:`: `src/styles.css` draws a warning sign as
///   `mask: url("data:image/svg+xml,...")`; without `data:` it vanishes
///   silently.
/// - `connect-src` stays exactly what the IPC channel (and in dev mode the
///   Vite server with its HMR websocket) needs: without `ipc:` and
///   `http://ipc.localhost` every `invoke` fails.
///
/// `style-src 'unsafe-inline'` stays on purpose, as xterm sets styles inline;
/// this test says nothing about it.
#[test]
fn both_content_security_policies_allow_only_what_the_frontend_loads() {
    let config: serde_json::Value =
        serde_json::from_str(TAURI_CONF_JSON).expect("tauri.conf.json ist kein gueltiges JSON");
    let security = &config["app"]["security"];
    for (key, expected_connect_src) in [
        ("csp", "ipc: http://ipc.localhost"),
        (
            "devCsp",
            "ipc: http://ipc.localhost http://localhost:1420 ws://localhost:1420 \
             ws://localhost:1421",
        ),
    ] {
        let policy = security[key]
            .as_str()
            .unwrap_or_else(|| panic!("app.security.{key} fehlt in tauri.conf.json"));
        let directives = csp_directives(policy);
        let sources = |name: &str| -> Vec<&str> {
            directives
                .get(name)
                .unwrap_or_else(|| panic!("{key}: Direktive {name} fehlt in {policy:?}"))
                .iter()
                .map(String::as_str)
                .collect()
        };

        for closed in ["base-uri", "form-action", "object-src"] {
            assert_eq!(
                sources(closed),
                ["'none'"],
                "{key}: {closed} muss 'none' sein -- default-src deckt base-uri und \
                 form-action nicht ab."
            );
        }
        assert!(
            !policy.contains("blob:"),
            "{key}: blob: erlaubt Worker und Objekt-URLs, die das Frontend nicht braucht: \
             {policy:?}"
        );
        assert!(
            !sources("font-src").contains(&"data:"),
            "{key}: font-src erlaubt data:, obwohl das Frontend keine eingebetteten Schriften \
             laedt: {policy:?}"
        );
        assert!(
            sources("img-src").contains(&"data:"),
            "{key}: img-src braucht data: fuer die Maske in src/styles.css: {policy:?}"
        );
        assert_eq!(
            sources("connect-src").join(" "),
            expected_connect_src,
            "{key}: connect-src weicht ab -- ohne ipc: und http://ipc.localhost scheitert jeder \
             invoke."
        );
    }
}
