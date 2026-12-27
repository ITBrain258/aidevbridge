//! One level of subdirectories on the remote machine: the remote script and
//! the parsing of its output. Both without SSH, Tauri or state, which is why
//! they live here and not in `commands.rs`.

/// Why a level could not be read.
///
/// Three separate cases instead of one: "no read permission" is normal on a
/// foreign VM and must not break the tree, while "does not exist" makes the
/// saved path worthless.
///
/// [`ListError::Failed`] is on purpose NOT a fourth reason but the admission
/// of knowing none. Without it, every future answer of the script that is
/// unknown here would end up as `PermissionDenied`: the most harmless of the
/// three diagnoses, and so the most misleading one.
#[derive(Debug)]
pub enum ListError {
    NotFound,
    NotADirectory,
    PermissionDenied,
    Failed,
}

/// The message is a MACHINE-READABLE code, not prose: the
/// `#[tauri::command]` hands it to the WebView as `Err(String)`, and the tree
/// there has to tell the cases apart to label the affected node without
/// breaking the rest. Exactly these four codes are the values `DirNode.error`
/// takes in the frontend; the translated text comes from `en.json` there.
///
/// Why the split MUST be sharp: the same `Err(String)` also carries prose,
/// `"host not connected"` from `list_directories_impl` and any transport
/// error. Only while the known codes come from this `impl` alone can the
/// frontend tell the two channels apart.
impl std::fmt::Display for ListError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            ListError::NotFound => "notfound",
            ListError::NotADirectory => "notdir",
            ListError::PermissionDenied => "denied",
            ListError::Failed => "failed",
        })
    }
}

/// A level that was read: the path as actually resolved, and the names (not
/// paths) of the entries below it.
#[derive(Debug)]
pub struct Listing {
    pub path: String,
    pub entries: Vec<String>,
}

/// The remote script. The path arrives as `$1`, a positional argument, and is
/// never put into the command line. `remote::build` also encodes it in
/// base64, so a directory name can neither break out of its quotes nor be
/// read as an option.
///
/// An empty `$1` means the home directory: the app resolves no tilde in a
/// remote path, and every other path has to be absolute (spec 2026-07-25
/// §8.2, checked at the command boundary by `is_acceptable_remote_path`).
/// Without this, the tree would have to start at `/`.
///
/// POSIX on purpose instead of `find -printf` (GNU): the preflight does not
/// check for GNU find, and a script that silently returns nothing on a lean VM
/// would be worse than one that needs a loop.
///
/// The path appears ONLY in braces (`${d}`), never as a bare `$d`.
/// `the_script_never_puts_the_path_into_the_command_line` insists on it
/// (`!contains("$d")`): whoever "simplifies" here turns that test red. The
/// braces mean the same in POSIX; they are a WRITING RULE, and its use is
/// that the test's assertion sees every use of the path.
///
/// Known limit: a directory name WITH A LINE BREAK breaks the line protocol.
/// Not caught: no real case is known, and a length-prefixed protocol would
/// be far more machinery than it is worth here.
pub fn script() -> &'static str {
    r#"d=$1
[ -n "${d}" ] || d=$HOME
if [ ! -e "${d}" ]; then printf 'ERR notfound\n'; exit 0; fi
if [ ! -d "${d}" ]; then printf 'ERR notdir\n'; exit 0; fi
if [ ! -r "${d}" ] || [ ! -x "${d}" ]; then printf 'ERR denied\n'; exit 0; fi
cd -- "${d}" || { printf 'ERR denied\n'; exit 0; }
printf 'OK %s\n' "$(pwd)"
for e in ./* ./.*; do
  [ -d "$e" ] || continue
  b=${e#./}
  case "$b" in .|..) continue;; esac
  printf '%s\n' "$b"
done
"#
}

/// Parses the output of [`script`].
///
/// Only the three KNOWN codes are mapped to a reason. Everything else, a
/// future kind of `ERR` as well as output without a usable head line (an
/// empty stream: the script did not run at all), falls to
/// [`ListError::Failed`]. Claiming one of the three reasons for it would not
/// be more honest, only more reassuring.
///
/// Blank lines before the head are skipped: a shell that prints empty lines
/// on every SSH command puts them there, and they cannot be taken for an
/// answer. Text before the head still leaves no readable answer.
pub fn parse(stdout: &str) -> Result<Listing, ListError> {
    let mut lines = stdout.lines().skip_while(|line| line.trim().is_empty());
    let head = lines.next().unwrap_or_default();
    if let Some(kind) = head.strip_prefix("ERR ") {
        return Err(match kind.trim() {
            "notfound" => ListError::NotFound,
            "notdir" => ListError::NotADirectory,
            "denied" => ListError::PermissionDenied,
            _ => ListError::Failed,
        });
    }
    let path = head
        .strip_prefix("OK ")
        .ok_or(ListError::Failed)?
        .to_string();
    Ok(Listing {
        path,
        // In this line protocol, a line with a control character (NUL, ESC,
        // ...) can only come from a manipulated or broken remote call or from
        // a hostile directory name. It is dropped instead of being passed raw
        // to the frontend (and from there possibly on into a `remote::build`
        // line, see `commands::list_directories_impl`). The other lines stay:
        // one broken entry must not throw away the whole listing.
        entries: lines
            .filter(|l| !l.is_empty() && !l.chars().any(|c| c.is_control()))
            .map(str::to_string)
            .collect(),
    })
}

// ---------------------------------------------------------------------
// Creating a folder (spec 2026-12-06 §2): the name rule, the remote script
// and the parsing of its one answer line.
// ---------------------------------------------------------------------

/// Why a folder was not created.
///
/// As with [`ListError`], the message is a code, not prose: the dialog gives
/// each one its own sentence and so tells them apart from the prose of a
/// transport error, which travels through the same `Err(String)`.
///
/// [`CreateError::OutcomeUnknown`] stands for every answer that is neither
/// `OK` nor a known `ERR`. Unlike when reading, "failed" would be a claim
/// here: a shell that prints text before the script makes the answer
/// unreadable, even when `mkdir` succeeded.
#[derive(Debug, PartialEq, Eq)]
pub enum CreateError {
    Exists,
    PermissionDenied,
    NotFound,
    NotADirectory,
    Failed,
    OutcomeUnknown,
}

impl std::fmt::Display for CreateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            CreateError::Exists => "exists",
            CreateError::PermissionDenied => "denied",
            CreateError::NotFound => "notfound",
            CreateError::NotADirectory => "notdir",
            CreateError::Failed => "failed",
            CreateError::OutcomeUnknown => "outcome_unknown",
        })
    }
}

/// The longest folder name in bytes. The limit of the common file systems
/// (`NAME_MAX`); a longer name would only fail on the host and come back as
/// "failed" without a reason.
pub const FOLDER_NAME_MAX_BYTES: usize = 255;

/// Why `name` is not a folder name for [`create_script`], or `None`.
///
/// Expects the name already trimmed. The rule exists a second time for the
/// dialog (`folderNameProblem` in `src/state/dir-tree.ts`), so that the
/// message stands at the field before anything goes to the host; it is here
/// because the frontend is no anchor of trust. Both sides check the same
/// table of cases.
///
/// Only what is not a single path segment or is known to fail is refused.
/// Everything else stays allowed and is not replaced: spaces, umlauts, a
/// leading dash or dot, `#`, `$`.
///
/// A `;` at the end would work as a folder name. But tmux reads an argument
/// that ends like this as a separator (`start_directory_ends_in_separator`):
/// the dialog would create a folder it could then not start a session in.
pub fn folder_name_problem(name: &str) -> Option<&'static str> {
    if name.is_empty() {
        return Some("folder name must not be empty");
    }
    if name.contains('/') {
        return Some("folder name must be a single path segment without a slash");
    }
    if name == "." || name == ".." {
        return Some("folder name must not be '.' or '..'");
    }
    if name.chars().any(|c| c.is_control()) {
        return Some("folder name must not contain control characters");
    }
    if name.len() > FOLDER_NAME_MAX_BYTES {
        return Some("folder name must be at most 255 bytes long");
    }
    if crate::tmux::start_directory_ends_in_separator(name) {
        return Some("folder name must not end with a semicolon");
    }
    None
}

/// The path of the new folder. The same computation as `joinPath` in the
/// frontend: the tree keys its nodes by exactly this, and a path resolved by
/// the host (`pwd` behind a symbolic link) could differ and find no node in
/// the tree.
pub fn child_path(parent: &str, name: &str) -> String {
    if parent.ends_with('/') {
        format!("{parent}{name}")
    } else {
        format!("{parent}/{name}")
    }
}

/// The remote script for creating: `$1` is the parent folder, `$2` the name.
/// Both arrive as positional arguments and, as in [`script`], appear only in
/// braces (`${p}`, `${n}`).
///
/// Exactly ONE level, `mkdir` without `-p`: "already exists" gets its own
/// answer that way, and a typo does not create a chain of folders. The `./`
/// before the name and `--` keep a leading dash from being read as an
/// option. The permissions follow the account's `umask`, as with a `mkdir` in
/// the terminal; the script sets none.
///
/// `-L` next to `-e`: a dangling symbolic link fails `-e` but still takes the
/// name. The check for write permission comes after the one for "already
/// exists", so that an existing folder in a write-protected parent is not
/// reported as "no permission". If `mkdir` itself fails, a second look
/// decides: if the name is taken now, someone else came first.
///
/// Every branch ends with status 0, as in [`script`]: the answer is in the
/// line, not in the status.
pub fn create_script() -> &'static str {
    r#"p=$1
n=$2
if [ ! -e "${p}" ]; then printf 'ERR notfound\n'; exit 0; fi
if [ ! -d "${p}" ]; then printf 'ERR notdir\n'; exit 0; fi
cd -- "${p}" 2>/dev/null || { printf 'ERR denied\n'; exit 0; }
if [ -e "./${n}" ] || [ -L "./${n}" ]; then printf 'ERR exists\n'; exit 0; fi
if [ ! -w . ]; then printf 'ERR denied\n'; exit 0; fi
if mkdir -- "./${n}" 2>/dev/null; then printf 'OK\n'; exit 0; fi
if [ -e "./${n}" ]; then printf 'ERR exists\n'; else printf 'ERR failed\n'; fi
"#
}

/// Parses the answer of [`create_script`]: the first line is `OK`, or `ERR`
/// with one of the five codes. Everything else, an empty output or text
/// before the answer included, is [`CreateError::OutcomeUnknown`]. Blank
/// lines of the shell before the answer are skipped, as in [`parse`].
pub fn parse_create(stdout: &str) -> Result<(), CreateError> {
    let head = stdout
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or_default();
    if head == "OK" {
        return Ok(());
    }
    Err(match head.strip_prefix("ERR ") {
        Some("exists") => CreateError::Exists,
        Some("denied") => CreateError::PermissionDenied,
        Some("notfound") => CreateError::NotFound,
        Some("notdir") => CreateError::NotADirectory,
        Some("failed") => CreateError::Failed,
        _ => CreateError::OutcomeUnknown,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_reads_the_path_and_the_entries() {
        let out = "OK /home/u\nrepo\ndotfiles\n.cache\n";
        let l = parse(out).expect("gueltige Ausgabe");
        assert_eq!(l.path, "/home/u");
        assert_eq!(l.entries, vec!["repo", "dotfiles", ".cache"]);
    }

    #[test]
    fn parse_tells_the_three_error_kinds_apart() {
        // Why they are told apart: "no read permission" is normal on a
        // foreign VM and must not break the tree, while "does not exist"
        // makes the saved path worthless.
        assert!(matches!(parse("ERR notfound\n"), Err(ListError::NotFound)));
        assert!(matches!(
            parse("ERR notdir\n"),
            Err(ListError::NotADirectory)
        ));
        assert!(matches!(
            parse("ERR denied\n"),
            Err(ListError::PermissionDenied)
        ));
    }

    #[test]
    fn blank_lines_of_the_shell_before_the_answer_are_skipped() {
        // A shell with `echo` in its startup file, as measured on a real
        // host: the listing failed with a bare "failed".
        let l = parse("\n\n  \nOK /home/u\nrepo\n").expect("valid output");
        assert_eq!(l.path, "/home/u");
        assert_eq!(l.entries, vec!["repo"]);
        assert!(matches!(
            parse("\n\nERR denied\n"),
            Err(ListError::PermissionDenied)
        ));
        assert!(matches!(parse("\n\n"), Err(ListError::Failed)));
        assert_eq!(parse_create("\n\nOK\n"), Ok(()));
        assert_eq!(parse_create("\n\nERR exists\n"), Err(CreateError::Exists));
        assert_eq!(parse_create("\n\n"), Err(CreateError::OutcomeUnknown));
        // Text is no blank line: the answer stays unreadable.
        assert!(matches!(
            parse("\nWelcome\nOK /home/u\n"),
            Err(ListError::Failed)
        ));
        assert_eq!(
            parse_create("\nWelcome\nOK\n"),
            Err(CreateError::OutcomeUnknown)
        );
    }

    #[test]
    fn parse_accepts_an_empty_directory() {
        let l = parse("OK /tmp/leer\n").expect("gueltige Ausgabe");
        assert_eq!(l.path, "/tmp/leer");
        assert!(l.entries.is_empty());
    }

    #[test]
    fn the_script_never_puts_the_path_into_the_command_line() {
        // The path arrives as a POSITIONAL ARGUMENT ($1), never interpolated.
        // That, together with `remote::build` encoding every argument in
        // base64, is what makes a directory name with `;` or `$(...)`
        // harmless.
        assert!(script().contains("$1"), "der Pfad muss ueber $1 ankommen");
        assert!(
            !script().contains("$d"), // only in braces: ${d}
            "Platzhalter deuten auf Interpolation hin"
        );
    }

    #[test]
    fn parse_claims_no_reason_for_an_unknown_answer() {
        // A future kind of `ERR` must NOT pass as "no read permission": that
        // is the most harmless of the three diagnoses and so the most
        // misleading one.
        assert!(matches!(parse("ERR irgendwas\n"), Err(ListError::Failed)));
        // The same for output without a usable head line. Empty means "the
        // script did not run at all", not "the path does not exist": the
        // latter would make the tree fall back to the home directory and keep
        // quiet about the reason.
        assert!(matches!(parse(""), Err(ListError::Failed)));
        assert!(matches!(parse("voellig anderes\n"), Err(ListError::Failed)));
    }

    /// A line with a control character (here NUL and ESC) can only come from
    /// a directory name that a foreign host or a manipulated script supplied:
    /// it is dropped instead of being passed on raw. The other, harmless
    /// lines stay: one broken line must not take the rest of the listing
    /// with it.
    #[test]
    fn a_line_with_control_characters_is_dropped_and_the_others_stay() {
        let out = "OK /home/u\nrepo\nbo\0se\nprojekt\nesc\x1bape\ndotfiles\n";
        let l = parse(out).expect("gueltige Ausgabe");
        assert_eq!(l.entries, vec!["repo", "projekt", "dotfiles"]);
    }

    #[test]
    fn the_messages_are_exactly_the_codes_the_tree_relies_on() {
        // `DirNode.error` in `src/state/dir-tree.ts` is exactly this union.
        // A prose sentence could not be told apart in the frontend from a
        // transport error or from "host not connected": all of them travel
        // through the same `Err(String)`.
        assert_eq!(ListError::NotFound.to_string(), "notfound");
        assert_eq!(ListError::NotADirectory.to_string(), "notdir");
        assert_eq!(ListError::PermissionDenied.to_string(), "denied");
        assert_eq!(ListError::Failed.to_string(), "failed");
    }

    // -----------------------------------------------------------------
    // Running the script FOR REAL.
    //
    // The tests above cover the parsing and that the path arrives through
    // `$1`. They say NOTHING about whether the script does what it should:
    // there it is only a `&'static str`. A mistake IN it would stay
    // invisible while all the other tests are green.
    // -----------------------------------------------------------------

    /// Each run owns a newly created folder. A collision fails creation and
    /// leaves the other folder alone, including concurrent test processes.
    struct TempDir(std::path::PathBuf);

    impl std::ops::Deref for TempDir {
        type Target = std::path::Path;

        fn deref(&self) -> &Self::Target {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn tmpdir(name: &str) -> TempDir {
        let path = std::env::temp_dir().join(format!(
            "aidevbridge_dirs_{name}_{:032x}",
            rand::random::<u128>()
        ));
        std::fs::create_dir(&path).unwrap();
        TempDir(path)
    }

    #[cfg(windows)]
    const SH_CANDIDATES: &[&str] = &[
        r"C:\Program Files\Git\usr\bin\sh.exe",
        r"C:\Program Files\Git\bin\sh.exe",
        "sh",
    ];

    #[cfg(not(windows))]
    const SH_CANDIDATES: &[&str] = &["sh"];

    /// Runs `script()` through a real `sh` against `path`: the same call form
    /// as on the VM (`sh -c <script> sh <path>`), only without SSH in
    /// between.
    ///
    /// `None` means no `sh` was found. The caller then skips with a visible
    /// reason instead of turning red: a missing Git Bash is no product
    /// failure. Every OTHER start error panics: silently skipping an `sh`
    /// that exists but cannot start would be exactly the pattern this block
    /// stands against.
    fn run_sh(path: &str) -> Option<String> {
        run_sh_with(script(), &[path])
    }

    /// The same for any script of this module and its positional arguments.
    fn run_sh_with(script: &str, args: &[&str]) -> Option<String> {
        let home = tmpdir("home");
        std::fs::create_dir(home.join("home-marker")).unwrap();
        for prog in SH_CANDIDATES {
            let mut command = std::process::Command::new(prog);
            // PowerShell typically has Git\cmd on PATH. The external mkdir
            // used by this script lives beside Git's POSIX utilities.
            #[cfg(windows)]
            if std::path::Path::new(prog).is_absolute() {
                command.env("PATH", r"C:\Program Files\Git\usr\bin");
            }
            match command
                .env("HOME", &*home)
                .arg("-c")
                .arg(script)
                .arg("sh")
                .args(args)
                .output()
            {
                Ok(out) => return Some(String::from_utf8_lossy(&out.stdout).into_owned()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => panic!("{prog} liess sich nicht starten: {e}"),
            }
        }
        eprintln!(
            "UEBERSPRUNGEN: keine POSIX-sh gefunden (gesucht: {SH_CANDIDATES:?}) -- das \
             Fernskript wurde NICHT ausgefuehrt, nur seine Zeichenkette geprueft"
        );
        None
    }

    fn run_script(dir: &std::path::Path) -> Option<String> {
        run_sh(dir.to_str().expect("Testpfad ist kein gueltiges UTF-8"))
    }

    #[test]
    fn the_script_lists_directories_and_no_files() {
        let d = tmpdir("inhalt");
        std::fs::create_dir(d.join("src")).unwrap();
        std::fs::create_dir(d.join(".git")).unwrap();
        std::fs::write(d.join("README.md"), b"x").unwrap();

        let Some(out) = run_script(&d) else { return };
        let l = parse(&out).expect("gueltige Ausgabe");
        let mut got = l.entries.clone();
        got.sort();
        assert_eq!(got, vec![".git", "src"], "Dateien duerfen nicht erscheinen");
    }

    #[test]
    fn the_script_reports_a_missing_directory_as_notfound() {
        let parent = tmpdir("fehlt");
        let d = parent.join("gibtesnicht");
        let Some(out) = run_script(&d) else { return };
        assert!(matches!(parse(&out), Err(ListError::NotFound)));
    }

    #[test]
    fn the_script_reports_a_file_as_notdir() {
        let d = tmpdir("keindir");
        let f = d.join("datei");
        std::fs::write(&f, b"x").unwrap();
        let Some(out) = run_script(&f) else { return };
        assert!(matches!(parse(&out), Err(ListError::NotADirectory)));
    }

    #[test]
    fn the_script_resolves_the_empty_path_to_the_home_directory() {
        let Some(out) = run_sh("") else { return };
        let l = parse(&out).expect("gueltige Ausgabe");
        assert!(
            l.path.starts_with('/'),
            "aufgeloester Pfad muss absolut sein: {}",
            l.path
        );
        assert_eq!(l.entries, ["home-marker"]);
    }

    // -----------------------------------------------------------------
    // Creating a folder (spec 2026-12-06 §2).
    // -----------------------------------------------------------------

    #[test]
    fn parse_create_reads_the_one_answer_line() {
        assert_eq!(parse_create("OK\n"), Ok(()));
        assert_eq!(parse_create("ERR exists\n"), Err(CreateError::Exists));
        assert_eq!(
            parse_create("ERR denied\n"),
            Err(CreateError::PermissionDenied)
        );
        assert_eq!(parse_create("ERR notfound\n"), Err(CreateError::NotFound));
        assert_eq!(
            parse_create("ERR notdir\n"),
            Err(CreateError::NotADirectory)
        );
        assert_eq!(parse_create("ERR failed\n"), Err(CreateError::Failed));
    }

    #[test]
    fn parse_create_claims_neither_success_nor_failure_for_an_unreadable_answer() {
        // Empty: the script did not run, or its answer did not arrive.
        assert_eq!(parse_create(""), Err(CreateError::OutcomeUnknown));
        // Text of the shell BEFORE the answer: `mkdir` may have succeeded.
        assert_eq!(
            parse_create("Welcome back\nOK\n"),
            Err(CreateError::OutcomeUnknown)
        );
        // A future kind of error and an `OK` with something appended are no
        // answer of this script.
        assert_eq!(
            parse_create("ERR irgendwas\n"),
            Err(CreateError::OutcomeUnknown)
        );
        assert_eq!(
            parse_create("OK /home/u\n"),
            Err(CreateError::OutcomeUnknown)
        );
        assert_eq!(parse_create("OKAY\n"), Err(CreateError::OutcomeUnknown));
    }

    #[test]
    fn the_create_answers_are_exactly_the_codes_of_the_dialog() {
        // `createErrorKind` in `src/state/dir-tree.ts` knows exactly these
        // six; everything else counts there as the prose of a transport
        // error.
        assert_eq!(CreateError::Exists.to_string(), "exists");
        assert_eq!(CreateError::PermissionDenied.to_string(), "denied");
        assert_eq!(CreateError::NotFound.to_string(), "notfound");
        assert_eq!(CreateError::NotADirectory.to_string(), "notdir");
        assert_eq!(CreateError::Failed.to_string(), "failed");
        assert_eq!(CreateError::OutcomeUnknown.to_string(), "outcome_unknown");
    }

    #[test]
    fn the_create_script_puts_neither_path_nor_name_into_the_command_line() {
        let s = create_script();
        assert!(
            s.contains("p=$1"),
            "der Elternordner muss ueber $1 ankommen"
        );
        assert!(s.contains("n=$2"), "der Name muss ueber $2 ankommen");
        // Only in braces: ${p}, ${n}.
        assert!(!s.contains("$p"), "blankes $p deutet auf Interpolation hin");
        assert!(!s.contains("$n"), "blankes $n deutet auf Interpolation hin");
        // One level: no `-p`, which would create a chain of folders.
        assert!(!s.contains("mkdir -p"));
    }

    /// The same table as in `src/state/dir-tree.test.ts`
    /// (`folderNameProblem`): what one side refuses, the other refuses too.
    #[test]
    fn the_name_rule_refuses_what_is_not_one_component_or_fails() {
        for name in [
            "", "a/b", "/a", "a/", ".", "..", "a\nb", "a\tb", "a\u{0}b", "a\u{1b}b", "a\u{7f}b",
            // C1: `char::is_control` counts U+0080 to U+009F as well.
            "a\u{85}b", "a\u{9f}b", "x;", ";",
        ] {
            assert!(
                folder_name_problem(name).is_some(),
                "{name:?} muss abgelehnt werden"
            );
        }
        // 255 bytes pass, 256 do not; bytes are counted, not characters.
        assert_eq!(folder_name_problem(&"x".repeat(255)), None);
        assert!(folder_name_problem(&"x".repeat(256)).is_some());
        assert_eq!(folder_name_problem(&"\u{e4}".repeat(127)), None);
        assert!(folder_name_problem(&"\u{e4}".repeat(128)).is_some());

        for name in [
            "neu",
            "mit leer",
            "-rf",
            "--",
            ".venv",
            "...",
            "a;b",
            "a.b",
            "#1",
            "a$(id)",
            "~",
            "*",
            "Gr\u{fc}n",
        ] {
            assert_eq!(folder_name_problem(name), None, "{name:?} ist erlaubt");
        }
    }

    #[test]
    fn child_path_computes_like_the_tree() {
        assert_eq!(child_path("/", "srv"), "/srv");
        assert_eq!(child_path("/home/u", "neu"), "/home/u/neu");
        assert_eq!(child_path("/home/u", "mit leer"), "/home/u/mit leer");
    }

    fn run_create(parent: &std::path::Path, name: &str) -> Option<String> {
        let parent = parent.to_str().expect("Testpfad ist kein gueltiges UTF-8");
        run_sh_with(create_script(), &[parent, name])
    }

    #[test]
    fn the_create_script_makes_exactly_one_folder_and_reports_a_second_try_as_exists() {
        let d = tmpdir("anlegen");
        let Some(out) = run_create(&d, "neu") else {
            return;
        };
        assert_eq!(parse_create(&out), Ok(()), "Antwort: {out:?}");
        assert!(d.join("neu").is_dir());
        assert_eq!(
            std::fs::read_dir(&*d).unwrap().count(),
            1,
            "es darf nichts ausser dem einen Ordner entstehen"
        );

        let out = run_create(&d, "neu").expect("sh war eben noch da");
        assert_eq!(parse_create(&out), Err(CreateError::Exists));
    }

    #[test]
    fn the_create_script_reports_a_file_of_the_same_name_as_exists() {
        let d = tmpdir("anlegen_datei");
        std::fs::write(d.join("belegt"), b"x").unwrap();
        let Some(out) = run_create(&d, "belegt") else {
            return;
        };
        assert_eq!(parse_create(&out), Err(CreateError::Exists));
        assert!(d.join("belegt").is_file(), "die Datei bleibt, was sie war");
    }

    #[test]
    fn the_create_script_takes_every_name_literally() {
        // A leading dash is no option, a space separates nothing, and
        // `$(...)` is not run: every name becomes exactly this one folder.
        //
        // `~` is not in the list: started from a Windows process, the Git
        // Bash runtime itself resolves an argument `~` to the home directory
        // before `sh` sees it (measured; spec 2026-12-06 §10.1). That is a
        // quirk of this test path, not of the script; over SSH the name
        // arrives base64-encoded, and `tests/integration_commands.rs` creates
        // a folder `~` there.
        let d = tmpdir("anlegen_namen");
        let names = ["-rf", "--", "mit leer", "a;b$(id)", ".hidden", "#1"];
        for name in names {
            let Some(out) = run_create(&d, name) else {
                return;
            };
            assert_eq!(parse_create(&out), Ok(()), "{name:?}: {out:?}");
            assert!(d.join(name).is_dir(), "{name:?} fehlt");
        }
        assert_eq!(
            std::fs::read_dir(&*d).unwrap().count(),
            names.len(),
            "kein Name darf etwas Zweites angelegt haben"
        );
    }

    #[test]
    fn the_create_script_tells_a_missing_parent_a_file_and_a_nested_name_apart() {
        let d = tmpdir("anlegen_fehler");

        let Some(out) = run_create(&d.join("gibtesnicht"), "neu") else {
            return;
        };
        assert_eq!(parse_create(&out), Err(CreateError::NotFound));
        assert!(
            !d.join("gibtesnicht").exists(),
            "ohne `-p` entsteht kein Elternordner"
        );

        let file = d.join("datei");
        std::fs::write(&file, b"x").unwrap();
        let out = run_create(&file, "neu").expect("sh war eben noch da");
        assert_eq!(parse_create(&out), Err(CreateError::NotADirectory));

        // The name rule refuses `a/b` before this. Should it arrive anyway,
        // the script does not create two levels.
        let out = run_create(&d, "a/b").expect("sh war eben noch da");
        assert_eq!(parse_create(&out), Err(CreateError::Failed));
        assert!(!d.join("a").exists());
    }

    /// A dangling symbolic link fails `-e` but takes the name. Unix only:
    /// Windows does not create symbolic links without a special privilege.
    #[cfg(unix)]
    #[test]
    fn the_create_script_reports_a_dangling_link_as_exists() {
        let d = tmpdir("anlegen_verweis");
        std::os::unix::fs::symlink(d.join("ziel_fehlt"), d.join("verweis")).unwrap();
        let Some(out) = run_create(&d, "verweis") else {
            return;
        };
        assert_eq!(parse_create(&out), Err(CreateError::Exists));
    }

    /// "No write permission" can only be set up on Unix: on Windows, the Git
    /// Bash `chmod` does not stop the create (measured: the run there gave
    /// `OK`). There the test says visibly that it does not check the branch;
    /// the Linux run in CI and the live test cover it.
    #[test]
    fn the_create_script_reports_a_missing_write_permission_as_denied() {
        #[cfg(not(unix))]
        eprintln!(
            "UEBERSPRUNGEN: fehlendes Schreibrecht laesst sich unter Windows nicht herstellen -- \
             der Zweig `denied` des Anlegeskripts wurde NICHT ausgefuehrt"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // Root may write anywhere; `-w` would be true there.
            let Some(uid) = run_sh_with("id -u", &[]) else {
                return;
            };
            if uid.trim() == "0" {
                eprintln!(
                    "UEBERSPRUNGEN: der Test laeuft als root -- der Zweig `denied` des \
                     Anlegeskripts wurde NICHT ausgefuehrt"
                );
                return;
            }
            let d = tmpdir("anlegen_recht");
            let locked = d.join("zu");
            std::fs::create_dir(&locked).unwrap();
            std::fs::create_dir(locked.join("vorhanden")).unwrap();
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).unwrap();

            let out = run_create(&locked, "neu").expect("sh war eben noch da");
            let existing = run_create(&locked, "vorhanden").expect("sh war eben noch da");

            // Restore permissions so the temporary folder can be cleaned up.
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();

            assert_eq!(parse_create(&out), Err(CreateError::PermissionDenied));
            assert!(!locked.join("neu").exists());
            // "Already exists" comes before "no permission".
            assert_eq!(parse_create(&existing), Err(CreateError::Exists));
        }
    }
}
