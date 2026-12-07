use base64::{engine::general_purpose::STANDARD, Engine as _};

/// Panics when `argv` is empty.
///
/// `exec` without arguments is a no-op in the POSIX shell: the line would be
/// valid syntax and run through with exit 0 without running anything. A
/// caller's mistake (an empty command vector, say) would stay invisible. Hence
/// `assert!` instead of `debug_assert!`: the check has to stay in the release
/// profile too.
///
/// This and the other `assert!`s in this file are programming invariants for
/// the hard-wired literals of their callers (`"git"`, `"tmux"`, ...), not
/// input validation. Host data that a user or a foreign tmux can supply
/// (`cwd`, `path`, session names) is checked at the command boundary in the
/// `commands` module (`commands.rs`, `commands/inventory.rs`) BEFORE it gets
/// here: a panic here would leave the Tauri `invoke` hanging instead of giving
/// the WebView an `Err(...)`.
#[track_caller]
fn assert_argv_not_empty(argv: &[&str]) {
    assert!(
        !argv.is_empty(),
        "argv darf nicht leer sein: `exec` ohne Argumente ist ein No-Op und \
         liefert Exit 0, ein Aufruferfehler bliebe damit unsichtbar (Spec §8.2)"
    );
}

/// Builds the prelude: assignments `A<n>=...` that write each argument,
/// base64-decoded, into a shell variable. `offset` shifts the numbering, so
/// that `build_in_dir` can use `A0` for the directory.
fn encode_prelude(argv: &[&str], offset: usize) -> String {
    let mut prelude = String::new();
    for (i, arg) in argv.iter().enumerate() {
        assert!(
            !arg.contains('\0'),
            "Argument enthaelt ein eingebettetes NUL-Byte: Shell-Variablenwerte \
             sind intern NUL-terminierte C-Strings, der Wert wuerde bei \
             `A<n>=$(... | base64 -d)` still an der NUL-Stelle abgeschnitten \
             (Spec §8.2)"
        );
        let var = format!("A{}", i + offset);
        prelude.push_str(&format!(
            " {var}=$(printf %s '{}' | base64 -d);",
            STANDARD.encode(arg)
        ));
    }
    prelude
}

/// Builds the call part `"$A<offset>" "$A<offset+1>" ...` for `count`
/// arguments.
fn call_args(count: usize, offset: usize) -> String {
    let mut call = String::new();
    for i in 0..count {
        call.push_str(&format!(" \"$A{}\"", i + offset));
    }
    call
}

/// Builds a shell line in which every argument travels base64-encoded.
///
/// The base64 alphabet (A–Z a–z 0–9 + / =) holds no shell metacharacter, so
/// by construction an encoded value cannot leave the single quotes it stands
/// in (spec 2026-07-25 §8.2).
pub fn build(argv: &[&str]) -> String {
    assert_argv_not_empty(argv);
    let prelude = encode_prelude(argv, 0);
    let call = call_args(argv.len(), 0);
    format!("set -eu;{prelude} exec{call}")
}

/// Like [`build`], but first changes into an absolute directory. The
/// directory is in `A0`, the arguments start at `A1`.
///
/// Meant for `cd -- "$REPO" && git worktree add` (spec 2026-07-25 §8.2,
/// requirement A5); the product does not call it yet. A session's working
/// directory does NOT go through here but through [`build`], as the argument
/// of `tmux new-session -c`; its "absolute path" rule is checked at the
/// command boundary in `commands.rs`.
pub fn build_in_dir(cwd: &str, argv: &[&str]) -> String {
    assert!(
        cwd.starts_with('/'),
        "Pfade muessen absolut sein (Spec §8.2)"
    );
    assert_argv_not_empty(argv);
    let dir_prelude = encode_prelude(&[cwd], 0);
    let prelude = encode_prelude(argv, 1);
    let call = call_args(argv.len(), 1);
    format!("set -eu;{dir_prelude} cd -- \"$A0\";{prelude} exec{call}")
}

/// Decodes a line made by [`build`] back into its `argv`.
///
/// Only for tests, and here on purpose rather than once more in every test
/// module: the whole point of [`build`] is that the finished line no longer
/// shows WHICH argument is sent. Yet many test modules have to check exactly
/// that, for example that a target argument keeps the `=` a typo could
/// silently drop.
///
/// For [`build_in_dir`] the directory is included as the first element.
#[cfg(test)]
pub fn decoded_argv(line: &str) -> Vec<String> {
    line.split("printf %s '")
        .skip(1)
        .map(|s| s.split('\'').next().unwrap())
        .map(|b64| String::from_utf8(STANDARD.decode(b64).unwrap()).unwrap())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;

    /// Pulls the base64 payloads out of a built command line.
    fn payloads(line: &str) -> Vec<String> {
        line.split("printf %s '")
            .skip(1)
            .map(|s| s.split('\'').next().unwrap().to_string())
            .collect()
    }

    #[test]
    fn plain_argument_is_base64_transported() {
        let line = build(&["echo", "hallo"]);
        assert!(line.starts_with("set -eu;"));
        assert!(line.contains("base64 -d"));
        assert!(
            !line.contains("hallo"),
            "Rohwert darf nicht im Klartext stehen"
        );
    }

    #[test]
    fn shell_metacharacters_cannot_escape() {
        let evil = "a';touch /tmp/pwned;'";
        let line = build(&["git", "checkout", evil]);

        // 1. The raw value appears nowhere in the command line.
        assert!(
            !line.contains(evil),
            "Rohwert steht unmaskiert in der Zeile"
        );
        assert!(
            !line.contains("touch"),
            "Nutzlast erscheint als Kommandotext"
        );

        // 2. Decoding still gives it back unchanged.
        let p = payloads(&line);
        assert_eq!(p.len(), 3, "drei Argumente, drei Nutzlasten");
        let decoded = String::from_utf8(STANDARD.decode(&p[2]).unwrap()).unwrap();
        assert_eq!(decoded, evil, "Wert muss verlustfrei ankommen");
    }

    #[test]
    fn base64_alphabet_only_for_payloads() {
        let line = build(&["tmux", "new-session", "-s", "feat|x$(id)"]);
        for b64 in payloads(&line) {
            assert!(
                b64.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/' || c == '='),
                "Payload enthaelt Nicht-Base64-Zeichen: {b64}"
            );
        }
    }

    #[test]
    fn build_in_dir_prepends_absolute_cd_and_shifts_arg_indices() {
        let line = build_in_dir("/home/u/repo", &["git", "status"]);
        assert!(line.contains("cd -- \"$A0\""), "Verzeichnis liegt in A0");
        assert!(
            line.contains("\"$A1\" \"$A2\""),
            "Argumente beginnen bei A1"
        );
        let p = payloads(&line);
        assert_eq!(
            String::from_utf8(STANDARD.decode(&p[0]).unwrap()).unwrap(),
            "/home/u/repo"
        );
    }

    #[test]
    #[should_panic(expected = "absolut")]
    fn relative_path_is_rejected() {
        let _ = build_in_dir("relativ/pfad", &["ls"]);
    }

    #[test]
    #[should_panic(expected = "argv darf nicht leer sein")]
    fn build_with_empty_argv_panics() {
        let _ = build(&[]);
    }

    #[test]
    #[should_panic(expected = "argv darf nicht leer sein")]
    fn build_in_dir_with_empty_argv_panics() {
        let _ = build_in_dir("/home/u/repo", &[]);
    }

    #[test]
    #[should_panic(expected = "NUL-Byte")]
    fn argument_with_embedded_nul_is_rejected() {
        let _ = build(&["git", "checkout", "ok\0evil"]);
    }

    #[test]
    #[should_panic(expected = "NUL-Byte")]
    fn cwd_with_embedded_nul_is_rejected_in_build_in_dir() {
        let _ = build_in_dir("/ho\0me", &["ls"]);
    }
}
