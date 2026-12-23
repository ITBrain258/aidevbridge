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

#[track_caller]
fn assert_no_nul(arg: &str) {
    assert!(
        !arg.contains('\0'),
        "Argument enthaelt ein eingebettetes NUL-Byte: Shell-Variablenwerte \
         sind intern NUL-terminierte C-Strings, der Wert wuerde beim \
         Dekodieren still an der NUL-Stelle abgeschnitten (Spec §8.2)"
    );
}

/// Builds the prelude: assignments `A<n>=...` that write each argument,
/// base64-decoded, into a shell variable. `offset` shifts the numbering, so
/// that `build_in_dir` can use `A0` for the directory.
fn encode_prelude(argv: &[&str], offset: usize) -> String {
    let mut prelude = String::new();
    for (i, arg) in argv.iter().enumerate() {
        assert_no_nul(arg);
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

/// Ends every argument inside the payload of [`build`] (US, "unit
/// separator").
const SEPARATOR: char = '\u{1f}';

/// The constant script of a [`build`] line: unpacks the payload `$1` and
/// runs it. `-f`: the unquoted `$a` is split at the separator and must not
/// expand file names as well. The assignment is a command of its own because
/// only so `-e` ends the script when `base64` is missing; inside `set --` the
/// failure would be lost, and `exec` without arguments would report success.
const UNPACK: &str = "set -efu; IFS=$(printf \"\\037\"); a=$(printf %s \"$1\" | base64 -d); \
                      set -- $a; unset IFS; exec \"$@\"";

/// Builds a shell line in which every argument travels base64-encoded.
///
/// The base64 alphabet (A–Z a–z 0–9 + / =) holds no shell metacharacter, so
/// by construction an encoded value cannot leave the single quotes it stands
/// in (spec 2026-07-25 §8.2).
///
/// All arguments share one payload. Decoding each on its own starts three
/// processes per argument on the host: measured there, a tmux query with 22
/// arguments took 235 ms, 220 of them for the decoding
/// (`docs/messungen/messung-2026-12-23-open-and-poll.md`). Only an argument
/// that contains the separator itself needs the old form.
pub fn build(argv: &[&str]) -> String {
    assert_argv_not_empty(argv);
    if !argv.iter().any(|arg| arg.contains(SEPARATOR)) {
        let mut payload = String::new();
        for arg in argv {
            assert_no_nul(arg);
            payload.push_str(arg);
            payload.push(SEPARATOR);
        }
        return format!(
            "set -eu; exec sh -c '{UNPACK}' sh '{}'",
            STANDARD.encode(payload)
        );
    }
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
    let packed = format!("set -eu; exec sh -c '{UNPACK}' sh '");
    if let Some(at) = line.find(&packed) {
        let payload = line[at + packed.len()..].split('\'').next().unwrap();
        let payload = String::from_utf8(STANDARD.decode(payload).unwrap()).unwrap();
        let mut argv: Vec<String> = payload.split(SEPARATOR).map(str::to_owned).collect();
        // What follows the last separator is no argument.
        assert_eq!(argv.pop().as_deref(), Some(""));
        return argv;
    }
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
        assert_eq!(decoded_argv(&line), ["git", "checkout", evil]);
    }

    #[test]
    fn base64_alphabet_only_for_payloads() {
        let base64_only = |text: &str| {
            !text.is_empty()
                && text
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='))
        };
        // Whatever the arguments are, the line is the constant script and one
        // quoted payload.
        let line = build(&["tmux", "new-session", "-s", "feat|x$(id)'\n;"]);
        let payload = line
            .strip_prefix(&format!("set -eu; exec sh -c '{UNPACK}' sh '"))
            .and_then(|rest| rest.strip_suffix('\''))
            .unwrap();
        assert!(base64_only(payload), "{payload}");
        // The script itself must not end its quotes either.
        assert!(!UNPACK.contains('\''));
        // The old form, for an argument with the separator in it.
        let old = payloads(&build(&["printf", "a\u{1f}b';x"]));
        assert_eq!(old.len(), 2);
        assert!(old.iter().all(|payload| base64_only(payload)), "{old:?}");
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

    /// Runs a line as sshd does: `<shell> -c <line>`.
    #[cfg(unix)]
    fn run(shell: &str, line: &str, path: Option<&std::path::Path>) -> std::process::Output {
        let mut command = std::process::Command::new(shell);
        command.args(["-c", line]);
        if let Some(path) = path {
            command.env("PATH", path);
        }
        command.output().unwrap()
    }

    /// The login shells the app meets: `sh` (dash on Debian, bash 3.2 on
    /// macOS), bash, and zsh, which splits no unquoted variable by itself.
    #[cfg(unix)]
    fn shells() -> Vec<&'static str> {
        ["/bin/sh", "/bin/bash", "/bin/zsh"]
            .into_iter()
            .filter(|shell| std::path::Path::new(shell).exists())
            .collect()
    }

    #[cfg(unix)]
    #[test]
    fn every_argument_arrives_unchanged_in_a_real_shell() {
        let arguments = [
            "x$(id)",
            "it's; a * \\ \"b\" `c`",
            "",
            "  spaces  and\ttabs ",
            "two\nlines\n",
            "ü ~ {a,b} #{pid}|%1",
            "-n",
            "/*",
            "\u{1}\u{7f}",
            "",
        ];
        let mut argv = vec!["printf", "<%s>"];
        argv.extend(arguments);
        let expected: String = arguments.iter().map(|arg| format!("<{arg}>")).collect();
        for shell in shells() {
            let output = run(shell, &build(&argv), None);
            assert_eq!(
                String::from_utf8(output.stdout).unwrap(),
                expected,
                "{shell}"
            );
            assert!(output.status.success(), "{shell}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_separator_inside_an_argument_arrives_too() {
        for shell in shells() {
            let output = run(shell, &build(&["printf", "<%s>", "a\u{1f}b", "c"]), None);
            assert_eq!(output.stdout, b"<a\x1fb><c>", "{shell}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_exit_code_is_the_one_of_the_command() {
        for shell in shells() {
            let code = |argv: &[&str]| run(shell, &build(argv), None).status.code();
            assert_eq!(code(&["sh", "-c", "exit 7"]), Some(7), "{shell}");
            assert_eq!(code(&["aidevbridge-no-such-command"]), Some(127), "{shell}");
        }
    }

    /// The host check relies on it: without `base64` nothing runs, and the
    /// line must not report success.
    #[cfg(unix)]
    #[test]
    fn without_base64_the_line_fails_and_runs_nothing() {
        let dir = std::env::temp_dir().join(format!("aidevbridge-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = std::os::unix::fs::symlink("/bin/sh", dir.join("sh"));
        for shell in shells() {
            let output = run(shell, &build(&["printf", "ran"]), Some(&dir));
            assert!(!output.status.success(), "{shell}");
            assert_eq!(output.stdout, b"", "{shell}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
