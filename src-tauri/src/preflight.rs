use crate::platform::HostPlatform;
use crate::remote;
use crate::transport::Transport;

#[derive(Debug, Clone)]
pub struct PreflightReport {
    pub tmux_version: Option<String>,
    pub has_base64: bool,
    pub socket_dir_writable: bool,
    /// The first line the host's shell writes to standard output before an
    /// SSH command, cut as by `shell_line`. `None` when it prints nothing
    /// there.
    pub shell_output: Option<String>,
}

/// How many characters of a foreign line a message quotes at most.
const SHELL_LINE_MAX: usize = 80;

/// The first non-empty line of `text`, as a message may quote it: without
/// control characters and cut to `SHELL_LINE_MAX` characters. The text comes
/// from a shell startup file on the host; it must neither break the message
/// nor grow without limit. The cut counts characters, not bytes: a cut in the
/// middle of a character would panic, and that would leave the `invoke`
/// hanging.
pub(crate) fn shell_line(text: &str) -> Option<String> {
    let clean = text
        .lines()
        .map(|line| {
            let kept: String = line.chars().filter(|c| !c.is_control()).collect();
            kept.trim().to_string()
        })
        .find(|line| !line.is_empty())?;
    Some(match clean.chars().count() > SHELL_LINE_MAX {
        true => clean.chars().take(SHELL_LINE_MAX).chain(['…']).collect(),
        false => clean,
    })
}

/// What to do about output of the shell; the same sentence in the host check
/// and in the session list (`commands/inventory.rs`).
pub(crate) const SHELL_OUTPUT_REMEDY: &str =
    "Remove that output from the shell startup file, for example ~/.bashrc or ~/.zshenv, \
     or print it only in interactive shells.";

/// Extracts the major version from `tmux -V` text.
///
/// A naive `v.split('.').next().parse()` (the obvious approach) fails on
/// formats that really occur: Debian and Ubuntu append a letter (`3.3a`,
/// which works by chance because "3" comes before the letter), Git `master`
/// builds report themselves as `next-3.5` (the digit is NOT at the start, and
/// "next-3" does not parse), and an empty or broken output has no digit at
/// all. This function looks for the first run of digits anywhere in the
/// string, whatever the prefix. It returns `None` when the string has no
/// digit at all: that is a different case from "version too old", and
/// `tmux_problem` reports it differently (see there).
fn parse_major_version(v: &str) -> Option<u32> {
    let start = v.find(|c: char| c.is_ascii_digit())?;
    let digits: String = v[start..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

impl PreflightReport {
    pub fn blocking_problem(&self) -> Option<String> {
        // base64 first, not tmux: EVERY command line from `remote::build`
        // (the tmux and socket folder probes too) needs `base64 -d` in its
        // own prelude to decode its arguments (see `remote::command::build`).
        // If `base64` is really missing, ALL THREE probes fail, not only the
        // base64 probe, and `tmux_version: None` is then no evidence that
        // tmux is missing, only a symptom of the broken transport mechanism.
        // Only once `has_base64` confirms that the prelude works is a `None`
        // in `tmux_version` a reliable signal; see
        // `run_reports_base64_not_tmux_as_the_problem_on_a_base64_less_host`.
        if !self.has_base64 {
            return Some("base64 is not available on this host".into());
        }
        // Before tmux and the socket folder: if the shell prints text before
        // every command, the app cannot read any answer exactly. The version
        // below would then come out right only by chance, and the session
        // list would refuse the same host anyway (`VersionAnswer` in
        // `commands/inventory.rs`).
        if let Some(line) = &self.shell_output {
            return Some(format!(
                "this host's shell prints text before every SSH command (it starts with \
                 \"{line}\"), so the app cannot read the answers. {SHELL_OUTPUT_REMEDY}"
            ));
        }
        if let Some(problem) = self.tmux_problem() {
            return Some(problem);
        }
        if !self.socket_dir_writable {
            return Some("the tmux socket directory is not writable".into());
        }
        None
    }

    /// Whether the tmux check passes: a version was read and it is 3.0 or
    /// newer. The same rule as the tmux part of `blocking_problem`; the host
    /// check shows it as the tick of its tmux row.
    pub fn tmux_ok(&self) -> bool {
        self.tmux_problem().is_none()
    }

    /// The tmux part of `blocking_problem`: no version, a version without a
    /// digit, or a major version below 3.
    fn tmux_problem(&self) -> Option<String> {
        match &self.tmux_version {
            None => Some(TMUX_MISSING.into()),
            Some(v) => match parse_major_version(v) {
                // "Refuse when in doubt" on purpose: it is unknown whether
                // >= 3.0 holds, and the preflight should name concrete
                // causes, not a vague guess. But the message does NOT claim
                // "too old": for a future format such as `next-3.5` that
                // would simply be wrong and send the user to a pointless
                // upgrade.
                None => Some(format!(
                    "could not determine the tmux version from \"{v}\" (need >= 3.0)"
                )),
                Some(major) if major < 3 => Some(format!(
                    "tmux {v} is too old (need >= 3.0). Update it with the host's \
                     package manager."
                )),
                Some(_) => None,
            },
        }
    }
}

/// The whole host check: the host's system first, then the tool probes of
/// `run`, if the system allows them (host platforms spec 2026-12-12 §4).
#[derive(Debug, Clone)]
pub struct HostCheck {
    pub platform: HostPlatform,
    /// `None` when the system ruled the probes out (`runs_posix_probes`).
    pub tools: Option<PreflightReport>,
}

impl HostCheck {
    /// The tools' reason. A Windows host has no tool probes; its psmux check
    /// is `commands::windows::preflight`. On macOS a missing tmux names the
    /// package managers there.
    pub fn blocking_problem(&self) -> Option<String> {
        let problem = self.tools.as_ref()?.blocking_problem()?;
        if self.platform == HostPlatform::MacOs && problem == TMUX_MISSING {
            return Some(TMUX_MISSING_MACOS.into());
        }
        Some(problem)
    }
}

const TMUX_MISSING: &str = "tmux is not installed on this host (need >= 3.0). Install it with \
     the host's package manager, for example: sudo apt install tmux";

/// The same on macOS, which has no tmux of its own. Homebrew supports only
/// Apple silicon (its installer stops on an Intel Mac, measured 2026-12-13);
/// MacPorts has tmux for both.
const TMUX_MISSING_MACOS: &str = "tmux is not installed on this Mac (need >= 3.0). Install it \
     with Homebrew (brew install tmux) or MacPorts (sudo port install tmux)";

/// Detects the system (`platform::detect`), then runs the tool probes of
/// `run` where they make sense.
pub async fn check(t: &dyn Transport) -> anyhow::Result<HostCheck> {
    check_for(crate::platform::detect(t).await?, t).await
}

/// `check` for a system that is already known, such as the one a connection
/// keeps (`HostConnection::platform`).
pub async fn check_for(platform: HostPlatform, t: &dyn Transport) -> anyhow::Result<HostCheck> {
    let tools = match platform.runs_posix_probes() {
        true => Some(run(t).await?),
        false => None,
    };
    Ok(HostCheck { platform, tools })
}

/// Checks the three blocking requirements of spec 2026-07-25 §6.9 (`tmux`,
/// `base64`, a writable socket folder). The other two rows of the table
/// (`#{@x}` resolution, `git --version`) are on purpose NOT part of this
/// report: they are warnings for features the app does not have; it must not
/// fail on requirements it does not even use.
///
/// Every command line is made by `remote::build`; no `format!` on an SSH
/// command (see `run_builds_every_command_via_remote_build` below).
pub async fn run(t: &dyn Transport) -> anyhow::Result<PreflightReport> {
    let tmux = t.exec(&remote::build(&["tmux", "-V"])).await?;
    // The last line: text the shell prints before the command comes first.
    // From "Server 1 ready\ntmux 3.4" the check would otherwise read the 1
    // and call tmux too old.
    let tmux_version = (tmux.code == 0).then(|| {
        let line = tmux
            .stdout
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty());
        line.unwrap_or("")
            .trim()
            .trim_start_matches("tmux ")
            .to_string()
    });
    let b64 = t
        .exec(&remote::build(&["sh", "-c", "command -v base64"]))
        .await?;
    // `TMUX_TMPDIR` before `TMPDIR`: tmux itself puts its socket under
    // `TMUX_TMPDIR` if set, and only then falls back to `TMPDIR` and `/tmp`
    // (see `tmux(1)`, section "FILES"). A probe that checks only `TMPDIR`
    // could report a writable `TMPDIR` while the `TMUX_TMPDIR` tmux really
    // uses is not writable, and the preflight would wrongly report that all
    // is well.
    let dir = t
        .exec(&remote::build(&[
            "sh",
            "-c",
            "test -w \"${TMUX_TMPDIR:-${TMPDIR:-/tmp}}\"",
        ]))
        .await?;
    Ok(PreflightReport {
        tmux_version,
        has_base64: b64.code == 0,
        socket_dir_writable: dir.code == 0,
        // The socket folder probe itself writes nothing to standard output,
        // whatever its exit code; a host without base64 too speaks only on
        // standard error. Whatever is here comes from a shell startup file.
        shell_output: shell_line(&dir.stdout),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_tmux_blocks() {
        let r = PreflightReport {
            tmux_version: None,
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        assert!(r.blocking_problem().unwrap().contains("tmux"));
    }

    #[test]
    fn old_tmux_blocks() {
        let r = PreflightReport {
            tmux_version: Some("2.8".into()),
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        assert!(r.blocking_problem().is_some());
    }

    /// Users of a downloaded build may never read the README; the message
    /// itself has to name the next step. The app installs nothing.
    #[test]
    fn missing_tmux_names_how_to_install_it() {
        let r = PreflightReport {
            tmux_version: None,
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        let msg = r.blocking_problem().unwrap();
        assert!(msg.contains("package manager"), "{msg}");
        assert!(msg.contains("sudo apt install tmux"), "{msg}");
    }

    #[test]
    fn old_tmux_names_how_to_update_it() {
        let r = PreflightReport {
            tmux_version: Some("2.8".into()),
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        let msg = r.blocking_problem().unwrap();
        assert!(msg.contains("too old"), "{msg}");
        assert!(msg.contains("package manager"), "{msg}");
    }

    #[test]
    fn tmux_3_3a_is_accepted() {
        let r = PreflightReport {
            tmux_version: Some("3.3a".into()),
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        assert!(r.blocking_problem().is_none());
    }

    #[test]
    fn missing_base64_blocks() {
        let r = PreflightReport {
            tmux_version: Some("3.4".into()),
            has_base64: false,
            socket_dir_writable: true,
            shell_output: None,
        };
        assert!(r.blocking_problem().unwrap().contains("base64"));
    }

    #[test]
    fn socket_dir_not_writable_blocks() {
        let r = PreflightReport {
            tmux_version: Some("3.4".into()),
            has_base64: true,
            socket_dir_writable: false,
            shell_output: None,
        };
        let msg = r.blocking_problem().unwrap();
        assert!(
            msg.contains("socket"),
            "Meldung soll auf das Socket-Verzeichnis hinweisen: {msg}"
        );
    }

    /// tmux builds straight from the Git `master` branch report themselves as
    /// `next-<future version>` instead of a regular version number (a format
    /// really seen, not made up). Such a build is NEWER than every released
    /// version, not an "old" installation, and must not be refused as too
    /// old.
    #[test]
    fn tmux_git_master_build_is_accepted() {
        let r = PreflightReport {
            tmux_version: Some("next-3.5".into()),
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        assert!(
            r.blocking_problem().is_none(),
            "next-3.5 ist ein Git-Master-Build, keine alte Version"
        );
    }

    #[test]
    fn tmux_release_candidate_suffix_is_accepted() {
        let r = PreflightReport {
            tmux_version: Some("3.2-rc".into()),
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        assert!(r.blocking_problem().is_none());
    }

    /// A version from which no digit can be extracted at all (empty output, a
    /// broken installation and the like) is not the same problem as a version
    /// that is too old: the remedy differs ("reinstall or check tmux" instead
    /// of "update tmux"). It still blocks when in doubt (conservative), but
    /// with an honest message instead of a false "too old" claim.
    #[test]
    fn unparsable_empty_version_blocks_with_honest_message_not_too_old() {
        let r = PreflightReport {
            tmux_version: Some("".into()),
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        let msg = r.blocking_problem().unwrap();
        assert!(
            !msg.contains("too old"),
            "leere Version ist nicht bewiesenermassen 'zu alt': {msg}"
        );
        assert!(
            msg.contains("determine") || msg.contains("could not"),
            "Meldung soll die Unklarheit benennen: {msg}"
        );
    }

    #[test]
    fn unparsable_garbage_version_blocks_with_honest_message_not_too_old() {
        let r = PreflightReport {
            tmux_version: Some("banana".into()),
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        let msg = r.blocking_problem().unwrap();
        assert!(
            !msg.contains("too old"),
            "unlesbare Version ist nicht bewiesenermassen 'zu alt': {msg}"
        );
    }

    /// Shows the order among the three blocking checks: when several problems
    /// occur at once, the first one is reported, and the user gets ONE
    /// concrete cause instead of a list. base64 comes first, not tmux:
    /// `remote::build` needs `base64` for EVERY probe (the tmux and socket
    /// folder probes too), and a missing `base64` makes their results
    /// unreliable (see
    /// `run_reports_base64_not_tmux_as_the_problem_on_a_base64_less_host` for
    /// the end-to-end evidence through `run()`).
    #[test]
    fn base64_problem_is_reported_before_tmux_problem() {
        let r = PreflightReport {
            tmux_version: None,
            has_base64: false,
            socket_dir_writable: false,
            shell_output: None,
        };
        let msg = r.blocking_problem().unwrap();
        assert!(
            msg.contains("base64"),
            "base64-Problem muss zuerst kommen, weil ein fehlendes base64 auch \
             die tmux- und Socket-Verzeichnis-Sonde unzuverlaessig macht: {msg}"
        );
    }

    /// Counterpart: when base64 is shown to work, a missing tmux is still
    /// reported as a tmux problem.
    #[test]
    fn tmux_problem_is_still_reported_when_base64_works() {
        let r = PreflightReport {
            tmux_version: None,
            has_base64: true,
            socket_dir_writable: true,
            shell_output: None,
        };
        let msg = r.blocking_problem().unwrap();
        assert!(msg.contains("tmux"), "tmux-Problem erwartet: {msg}");
    }
}

/// Tests for `run()`: how the `ExecResult`s of three `exec` calls (tmux,
/// base64, socket folder) turn into a `PreflightReport`, without a real host,
/// through a scripted `Transport`.
#[cfg(test)]
mod run_tests {
    use super::*;
    use crate::transport::ExecResult;
    use async_trait::async_trait;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    /// Returns prepared `ExecResult`s in call order and records every command
    /// line it runs. The call order of `run()` is fixed (tmux, then base64,
    /// then the socket folder); the tests below rely on it.
    struct ScriptedTransport {
        responses: Mutex<VecDeque<ExecResult>>,
        calls: Mutex<Vec<String>>,
    }

    impl ScriptedTransport {
        fn new(responses: Vec<ExecResult>) -> Self {
            Self {
                responses: Mutex::new(responses.into_iter().collect()),
                calls: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl Transport for ScriptedTransport {
        async fn exec_with_deadline(
            &self,
            line: &str,
            _timeout: std::time::Duration,
        ) -> anyhow::Result<ExecResult> {
            self.calls.lock().unwrap().push(line.to_string());
            Ok(self
                .responses
                .lock()
                .unwrap()
                .pop_front()
                .expect("kein Skript-Eintrag mehr -- exec() oefter aufgerufen als erwartet"))
        }
        async fn dispose(&self) {}
    }

    fn ok(stdout: &str) -> ExecResult {
        ExecResult {
            utf8_valid: true,
            stdout: stdout.into(),
            stderr: String::new(),
            code: 0,
        }
    }

    fn failed() -> ExecResult {
        ExecResult {
            utf8_valid: true,
            stdout: String::new(),
            stderr: "command not found".into(),
            code: 127,
        }
    }

    #[tokio::test]
    async fn run_reports_everything_present_when_all_three_checks_succeed() {
        let t = ScriptedTransport::new(vec![ok("tmux 3.3a\n"), ok(""), ok("")]);
        let report = run(&t).await.unwrap();
        assert_eq!(report.tmux_version.as_deref(), Some("3.3a"));
        assert!(report.has_base64);
        assert!(report.socket_dir_writable);
        assert!(report.blocking_problem().is_none());
    }

    /// Every line `run()` runs must come from `remote::build`, not from a raw
    /// `format!` on an SSH command (spec 2026-07-25 §8.2). `remote::build`
    /// always puts `set -eu;` in front of its output (see
    /// `remote::command::build`): a structural marker that shows up only when
    /// `remote::build` is really used.
    #[tokio::test]
    async fn run_builds_every_command_via_remote_build() {
        let t = ScriptedTransport::new(vec![ok("tmux 3.3a\n"), ok(""), ok("")]);
        let _ = run(&t).await.unwrap();
        let calls = t.calls.lock().unwrap();
        assert_eq!(
            calls.len(),
            3,
            "tmux, base64, Socket-Verzeichnis -- drei Aufrufe"
        );
        for line in calls.iter() {
            assert!(
                line.starts_with("set -eu;"),
                "Zeile stammt nicht aus remote::build: {line}"
            );
        }
    }

    #[tokio::test]
    async fn run_marks_tmux_missing_when_the_command_fails() {
        let t = ScriptedTransport::new(vec![failed(), ok(""), ok("")]);
        let report = run(&t).await.unwrap();
        assert!(
            report.tmux_version.is_none(),
            "ein fehlgeschlagenes `tmux -V` darf keine Version liefern"
        );
    }

    #[tokio::test]
    async fn run_marks_base64_missing_when_the_command_fails() {
        let t = ScriptedTransport::new(vec![ok("tmux 3.3a\n"), failed(), ok("")]);
        let report = run(&t).await.unwrap();
        assert!(!report.has_base64);
    }

    #[tokio::test]
    async fn run_marks_socket_dir_not_writable_when_the_command_fails() {
        let t = ScriptedTransport::new(vec![ok("tmux 3.3a\n"), ok(""), failed()]);
        let report = run(&t).await.unwrap();
        assert!(!report.socket_dir_writable);
    }

    /// tmux takes `TMUX_TMPDIR` before `TMPDIR` (see `tmux(1)`, section
    /// "FILES"), so the socket folder probe has to check in exactly this
    /// order, or the preflight reports a writable `TMPDIR` while the
    /// `TMUX_TMPDIR` tmux really uses is not writable.
    ///
    /// Every line made by `remote::build` carries its arguments base64
    /// encoded (see `remote::command::build`), so a plain `str::contains` on
    /// the raw line would never find "TMUX_TMPDIR", even when the probe does
    /// check it. Only `decoded_argv` (the same test helper as in
    /// `tmux::client` and `transport::russh_transport`) makes the actual
    /// command readable again.
    #[tokio::test]
    async fn socket_dir_probe_checks_tmux_tmpdir_before_tmpdir() {
        let t = ScriptedTransport::new(vec![ok("tmux 3.3a\n"), ok(""), ok("")]);
        let _ = run(&t).await.unwrap();
        let calls = t.calls.lock().unwrap();
        let argv = crate::remote::command::decoded_argv(&calls[2]);
        let script = argv.last().expect("sh -c erwartet ein Skript-Argument");
        assert!(
            script.contains("TMUX_TMPDIR"),
            "die Socket-Verzeichnis-Sonde muss TMUX_TMPDIR pruefen, bevor sie auf TMPDIR \
             zurueckfaellt: {script}"
        );
    }

    /// EVERY line made by `remote::build` needs `base64 -d` in its own prelude
    /// to decode its arguments at all (see `remote::command::build`). If
    /// `base64` is really missing on the host, NOT only the base64 probe but
    /// all three probes fail (the prelude itself aborts under `set -eu`
    /// before the actual payload ever runs): exactly the picture the three
    /// `failed()` answers below simulate. `blocking_problem()` must NOT
    /// report "tmux is not installed" in that case: `tmux_version: None` is a
    /// reliable signal for a missing tmux only when `base64` has been shown to
    /// work. Otherwise the user would be told to install tmux, although the
    /// actual (and only certain) problem is coreutils/base64.
    #[tokio::test]
    async fn run_reports_base64_not_tmux_as_the_problem_on_a_base64_less_host() {
        let t = ScriptedTransport::new(vec![failed(), failed(), failed()]);
        let report = run(&t).await.unwrap();
        let msg = report
            .blocking_problem()
            .expect("ein Host ohne base64 muss blockieren");
        assert!(
            msg.contains("base64"),
            "auf einem base64-losen Host ist tmux_version:None kein verlaessliches \
             Signal fuer 'tmux fehlt' -- die Sonde selbst konnte nicht laufen. \
             Gemeldet wurde stattdessen: {msg}"
        );
    }

    fn noisy(stdout: &str, stderr: &str, code: u32) -> ExecResult {
        ExecResult {
            utf8_valid: true,
            stdout: stdout.into(),
            stderr: stderr.into(),
            code,
        }
    }

    /// A shell startup file that prints text before every SSH command (an
    /// echo at the top of ~/.bashrc). Read naively, "Server 1 ready" before
    /// "tmux 3.4" gives the 1 and calls tmux too old; other text goes
    /// unnoticed until the session list is wrong.
    #[tokio::test]
    async fn shell_output_on_stdout_blocks_and_is_named_with_its_first_line() {
        for (noise, quoted) in [
            ("Server 1 ready\n", "Server 1 ready"),
            (
                "Welcome to build-box!\nLast login: today\n",
                "Welcome to build-box!",
            ),
        ] {
            let t = ScriptedTransport::new(vec![
                ok(&format!("{noise}tmux 3.4\n")),
                ok(&format!("{noise}/usr/bin/base64\n")),
                ok(noise),
            ]);
            let report = run(&t).await.unwrap();
            assert_eq!(report.tmux_version.as_deref(), Some("3.4"), "{noise:?}");
            assert_eq!(report.shell_output.as_deref(), Some(quoted));
            let problem = report.blocking_problem().expect("shell output must block");
            assert_eq!(
                problem,
                format!(
                    "this host's shell prints text before every SSH command (it starts with \
                     \"{quoted}\"), so the app cannot read the answers. Remove that output from \
                     the shell startup file, for example ~/.bashrc or ~/.zshenv, or print it \
                     only in interactive shells."
                )
            );
        }
    }

    /// Messages on standard error alone (stty without a terminal, say) leave
    /// the three answers exact: no obstacle for the host check. What they
    /// mean for status and history, the session list says.
    #[tokio::test]
    async fn shell_messages_on_stderr_alone_do_not_block() {
        let stty = "stty: 'standard input': Inappropriate ioctl for device\n";
        let t = ScriptedTransport::new(vec![
            noisy("tmux 3.4\n", stty, 0),
            noisy("/usr/bin/base64\n", stty, 0),
            noisy("", stty, 0),
        ]);
        let report = run(&t).await.unwrap();
        assert_eq!(report.shell_output, None);
        assert_eq!(report.blocking_problem(), None);
    }

    /// Without base64 the prelude of every line already fails; the shell's
    /// output is there all the same. base64 is what gets reported: without
    /// it, no command would run even after the startup file is cleaned up.
    #[tokio::test]
    async fn missing_base64_is_reported_before_shell_output() {
        let noise = "Welcome to build-box!\n";
        let missing = "sh: 1: base64: not found\n";
        let t = ScriptedTransport::new(vec![
            noisy(noise, missing, 127),
            noisy(noise, missing, 127),
            noisy(noise, missing, 127),
        ]);
        let report = run(&t).await.unwrap();
        assert_eq!(
            report.shell_output.as_deref(),
            Some("Welcome to build-box!")
        );
        assert_eq!(
            report.blocking_problem().as_deref(),
            Some("base64 is not available on this host")
        );
    }

    /// The quoted line comes from the host: no control characters, at most 80
    /// characters, and the cut falls between characters, not between bytes.
    #[test]
    fn shell_line_drops_control_characters_and_cuts_between_characters() {
        assert_eq!(shell_line(""), None);
        assert_eq!(shell_line("\n  \n\t\n"), None);
        assert_eq!(shell_line("\u{7}\u{1b}\n"), None);
        assert_eq!(
            shell_line("\n\u{7}\nsecond\r\nthird\n").as_deref(),
            Some("second")
        );
        assert_eq!(
            shell_line("\u{1b}[1mWelcome\u{1b}[0m \u{7}back\n").as_deref(),
            Some("[1mWelcome[0m back")
        );
        let long = "ä".repeat(81);
        let cut = shell_line(&long).unwrap();
        assert_eq!(cut.chars().count(), 81);
        assert_eq!(cut, format!("{}…", "ä".repeat(80)));
        let exact = "界".repeat(80);
        assert_eq!(shell_line(&exact).as_deref(), Some(exact.as_str()));
    }

    /// Host platforms spec 2026-12-12 §4: the system probe comes first, and
    /// the three tool probes after it are the lines of `run`, unchanged.
    #[tokio::test]
    async fn check_detects_linux_then_runs_the_same_tool_probes() {
        let t = ScriptedTransport::new(vec![
            ok("Linux 6.8.0-49-generic\n"),
            ok("tmux 3.4\n"),
            ok(""),
            ok(""),
        ]);
        let check = check(&t).await.unwrap();
        assert_eq!(check.platform, HostPlatform::Linux);
        assert!(check.blocking_problem().is_none());
        let calls = t.calls.lock().unwrap().clone();
        assert_eq!(calls[0], crate::platform::UNIX_PROBE);
        let untouched = ScriptedTransport::new(vec![ok("tmux 3.4\n"), ok(""), ok("")]);
        let _ = run(&untouched).await.unwrap();
        assert_eq!(calls[1..], untouched.calls.lock().unwrap()[..]);
    }

    /// On Windows no `remote::build` line is sent: every one would fail on
    /// the missing `base64`. The system does not block; the commands' host
    /// check asks for psmux instead (`commands::windows::preflight`).
    #[tokio::test]
    async fn check_sends_no_posix_probe_to_a_windows_host() {
        let t = ScriptedTransport::new(vec![
            failed(),
            ok("\r\nMicrosoft Windows [Version 10.0.26300.10251]\r\n"),
        ]);
        let check = check(&t).await.unwrap();
        assert_eq!(check.platform, HostPlatform::Windows);
        assert!(check.tools.is_none());
        assert_eq!(check.blocking_problem(), None);
        assert_eq!(
            *t.calls.lock().unwrap(),
            [crate::platform::UNIX_PROBE, crate::platform::WINDOWS_PROBE]
        );
    }

    /// On macOS the tool probes run and decide, as on Linux.
    #[tokio::test]
    async fn check_passes_a_macos_host_with_passing_tools() {
        let t = ScriptedTransport::new(vec![
            ok("Darwin 25.6.0\n"),
            ok("tmux 3.6a\n"),
            ok(""),
            ok(""),
        ]);
        let check = check(&t).await.unwrap();
        assert_eq!(check.platform, HostPlatform::MacOs);
        assert!(check.tools.as_ref().unwrap().blocking_problem().is_none());
        assert_eq!(check.blocking_problem(), None);
    }

    /// Without tmux, a Mac is told about its own package managers instead of
    /// `apt`; a Linux host keeps its message.
    #[tokio::test]
    async fn a_mac_without_tmux_names_homebrew_and_macports() {
        for (probe, expected) in [
            ("Darwin 25.6.0\n", TMUX_MISSING_MACOS),
            ("Linux 6.8.0-49-generic\n", TMUX_MISSING),
        ] {
            let t = ScriptedTransport::new(vec![ok(probe), failed(), ok(""), ok("")]);
            let check = check(&t).await.unwrap();
            assert_eq!(
                check.blocking_problem().as_deref(),
                Some(expected),
                "{probe}"
            );
        }
    }
}
