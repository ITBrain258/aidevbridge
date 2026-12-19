//! Which operating system a host runs (host platforms spec 2026-12-12 §4).
//!
//! The app learns it from two probe lines, before any other command: every
//! other command line comes from `remote::build`, which needs a POSIX shell
//! with `base64`, and a Windows host has neither.

use crate::transport::{ExecResult, Transport};

/// The first probe. On a POSIX shell it answers with the system and its
/// release, as in `Linux 6.8.0-49-generic` or `Darwin 25.6.0`. Under `cmd.exe`
/// and PowerShell it fails, unless Git's Unix tools are on the `PATH`; then it
/// answers `MINGW64_NT-…` (measured 2026-12-12).
///
/// Not made by `remote::build`: that prelude needs a POSIX shell, and which
/// shell answers is what this line finds out. The line carries no data.
pub(crate) const UNIX_PROBE: &str = "uname -sr";

/// The second probe, only after the first failed. `cmd.exe` and not `cmd`:
/// over Win32-OpenSSH with cmd as the default shell, `cmd /c ver` fails with
/// "'ver\"' is not recognized", while `cmd.exe /c ver` answers (measured
/// 2026-12-12). It also answers when PowerShell is the default shell.
pub(crate) const WINDOWS_PROBE: &str = "cmd.exe /c ver";

/// Goes in front of every command line to a macOS host. An SSH command there
/// gets only the system folders on its `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`,
/// measured on macOS 26.7 over its OpenSSH), so tmux from Homebrew
/// (`/opt/homebrew/bin` on Apple silicon, `/usr/local/bin` on Intel) or
/// MacPorts (`/opt/local/bin`) would not be found. The folders come after
/// the `PATH` the command has, so the system's own programs keep their place.
pub const MACOS_PATH: &str = r#"PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin"; export PATH; "#;

/// The system a host runs, as far as the app tells them apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HostPlatform {
    Linux,
    /// Linux in the Windows Subsystem for Linux. The app treats it as Linux.
    Wsl,
    #[serde(rename = "macos")]
    MacOs,
    /// Windows, under any default shell of its SSH server.
    Windows,
    /// A Unix other than Linux and macOS, such as FreeBSD. The app treats it
    /// as Linux, as it did before it told systems apart.
    OtherUnix,
    /// Neither probe gave a known answer. The app treats it as Linux too.
    Unknown,
}

impl HostPlatform {
    /// The name the frontend gets, for the log file.
    pub fn name(self) -> &'static str {
        match self {
            Self::Linux => "linux",
            Self::Wsl => "wsl",
            Self::MacOs => "macos",
            Self::Windows => "windows",
            Self::OtherUnix => "other_unix",
            Self::Unknown => "unknown",
        }
    }
}

/// Where the scripts of a bound session read the facts of a process: the
/// attach confirmation (`tmux/attach_confirmation.rs`), the agent of a pane
/// (`status/title.rs`) and the parent of a Claude row (`status.rs`). Host
/// platforms spec 2026-12-12 §12.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessFacts {
    /// `/proc`, as on Linux.
    Proc,
    /// `ps` and `lsof`, as on macOS, which has no `/proc`.
    Ps,
}

impl HostPlatform {
    /// Where the scripts of a bound session read process facts on a host of
    /// this system: `ps` and `lsof` on macOS, `/proc` everywhere else. A
    /// Windows host never runs these scripts (`commands/windows.rs`).
    pub fn process_facts(self) -> ProcessFacts {
        match self {
            Self::MacOs => ProcessFacts::Ps,
            Self::Linux | Self::Wsl | Self::Windows | Self::OtherUnix | Self::Unknown => {
                ProcessFacts::Proc
            }
        }
    }

    /// What goes in front of every command line to a host of this system:
    /// `MACOS_PATH` on macOS, nothing elsewhere.
    pub fn command_prefix(self) -> &'static str {
        match self {
            Self::MacOs => MACOS_PATH,
            Self::Linux | Self::Wsl | Self::Windows | Self::OtherUnix | Self::Unknown => "",
        }
    }

    /// Whether the tool probes of `preflight::run` are worth sending: they
    /// need a POSIX shell with `base64`. On Windows they would fail and name
    /// a missing `base64` (measured 2026-12-12), which says nothing useful.
    pub fn runs_posix_probes(self) -> bool {
        !matches!(self, Self::Windows)
    }
}

/// Finds out the host's system with `UNIX_PROBE` and, if that gives no
/// answer, `WINDOWS_PROBE`. One exec on Linux and macOS, two on Windows.
pub async fn detect(t: &dyn Transport) -> anyhow::Result<HostPlatform> {
    let unix = t.exec(UNIX_PROBE).await?;
    if let Some(platform) = from_uname(&unix) {
        return Ok(platform);
    }
    let windows = t.exec(WINDOWS_PROBE).await?;
    Ok(from_ver(&windows))
}

/// Reads the answer of `UNIX_PROBE`. `None` when it failed or printed
/// nothing, so that the second probe runs.
fn from_uname(result: &ExecResult) -> Option<HostPlatform> {
    if result.code != 0 {
        return None;
    }
    // The last line: a shell startup file may print before the command, as
    // `preflight::run` handles for `tmux -V`.
    let line = result
        .stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let (system, release) = line.split_once(' ').unwrap_or((line, ""));
    Some(match system {
        // WSL 1 ends its release in "-Microsoft", WSL 2 in
        // "-microsoft-standard-WSL2".
        "Linux" if release.to_ascii_lowercase().contains("microsoft") => HostPlatform::Wsl,
        "Linux" => HostPlatform::Linux,
        "Darwin" => HostPlatform::MacOs,
        // Git for Windows, MSYS2 and Cygwin: a POSIX shell on Windows. The
        // processes are Windows processes; tmux there is not what the app
        // needs.
        system
            if ["MINGW", "MSYS", "CYGWIN"]
                .iter()
                .any(|prefix| system.starts_with(prefix)) =>
        {
            HostPlatform::Windows
        }
        _ => HostPlatform::OtherUnix,
    })
}

/// Reads the answer of `WINDOWS_PROBE`, as in
/// `Microsoft Windows [Version 10.0.26300.10251]` after an empty line. The
/// exit code is not read: a cmd `AutoRun` entry could change it, not the line.
fn from_ver(result: &ExecResult) -> HostPlatform {
    match result.stdout.contains("Microsoft Windows [") {
        true => HostPlatform::Windows,
        false => HostPlatform::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    /// Returns prepared answers in call order and records each line it runs.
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

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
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
                .expect("more execs than scripted answers"))
        }
        async fn dispose(&self) {}
    }

    fn answer(stdout: &str, stderr: &str, code: u32) -> ExecResult {
        ExecResult {
            utf8_valid: true,
            stdout: stdout.into(),
            stderr: stderr.into(),
            code,
        }
    }

    fn ok(stdout: &str) -> ExecResult {
        answer(stdout, "", 0)
    }

    /// cmd.exe's answer to `uname -sr` on a host without Git's Unix tools on
    /// the `PATH` (measured 2026-12-12).
    fn cmd_not_found() -> ExecResult {
        answer(
            "",
            "'uname' is not recognized as an internal or external command,\r\noperable program \
             or batch file.\r\n",
            1,
        )
    }

    async fn detected(responses: Vec<ExecResult>) -> (HostPlatform, Vec<String>) {
        let t = ScriptedTransport::new(responses);
        let platform = detect(&t).await.unwrap();
        (platform, t.calls())
    }

    #[tokio::test]
    async fn linux_is_found_with_one_probe() {
        let (platform, calls) = detected(vec![ok("Linux 6.8.0-49-generic\n")]).await;
        assert_eq!(platform, HostPlatform::Linux);
        assert_eq!(calls, [UNIX_PROBE]);
    }

    #[tokio::test]
    async fn wsl_1_and_wsl_2_are_found_by_their_release() {
        for release in [
            "Linux 5.15.167.4-microsoft-standard-WSL2\n",
            "Linux 4.4.0-19041-Microsoft\n",
        ] {
            let (platform, _) = detected(vec![ok(release)]).await;
            assert_eq!(platform, HostPlatform::Wsl, "{release}");
        }
    }

    #[tokio::test]
    async fn macos_is_found_with_one_probe() {
        let (platform, calls) = detected(vec![ok("Darwin 25.6.0\n")]).await;
        assert_eq!(platform, HostPlatform::MacOs);
        assert_eq!(calls, [UNIX_PROBE]);
    }

    /// The answer under cmd.exe and PowerShell when Git's `usr\bin` is on the
    /// `PATH` (measured 2026-12-12), and under MSYS2 and Cygwin shells.
    #[tokio::test]
    async fn a_posix_shell_on_windows_counts_as_windows() {
        for line in [
            "MINGW64_NT-10.0-26300 3.6.10-710e5275.x86_64\r\n",
            "MSYS_NT-10.0-26300 3.6.10-710e5275.x86_64\n",
            "CYGWIN_NT-10.0-26300 3.6.1-1.x86_64\n",
        ] {
            let (platform, calls) = detected(vec![ok(line)]).await;
            assert_eq!(platform, HostPlatform::Windows, "{line}");
            assert_eq!(calls, [UNIX_PROBE], "{line}");
        }
    }

    #[tokio::test]
    async fn other_unix_systems_keep_the_linux_behaviour() {
        let (platform, _) = detected(vec![ok("FreeBSD 14.1-RELEASE\n")]).await;
        assert_eq!(platform, HostPlatform::OtherUnix);
        assert_eq!(platform.command_prefix(), "");
        assert!(platform.runs_posix_probes());
    }

    /// A shell startup file that prints before every command: the system is
    /// in the last line.
    #[tokio::test]
    async fn shell_output_before_the_uname_line_is_skipped() {
        let (platform, _) = detected(vec![ok("Welcome to build-01\n\nDarwin 25.6.0\n\n")]).await;
        assert_eq!(platform, HostPlatform::MacOs);
    }

    /// The answers over Win32-OpenSSH with cmd as the default shell, measured
    /// on 2026-12-12: `ver` prints an empty line before the version.
    #[tokio::test]
    async fn windows_is_found_with_the_second_probe() {
        let (platform, calls) = detected(vec![
            cmd_not_found(),
            ok("\r\nMicrosoft Windows [Version 10.0.26300.10251]\r\n"),
        ])
        .await;
        assert_eq!(platform, HostPlatform::Windows);
        assert_eq!(calls, [UNIX_PROBE, WINDOWS_PROBE]);
    }

    /// PowerShell as the default shell fails the first probe with its own
    /// message; the second probe runs cmd.exe all the same.
    #[tokio::test]
    async fn windows_with_powershell_as_the_default_shell() {
        let (platform, _) = detected(vec![
            answer(
                "",
                "uname : The term 'uname' is not recognized as the name of a cmdlet\r\n",
                1,
            ),
            ok("\r\nMicrosoft Windows [Version 10.0.26300.10251]\r\n"),
        ])
        .await;
        assert_eq!(platform, HostPlatform::Windows);
    }

    #[tokio::test]
    async fn an_empty_uname_answer_falls_through_to_the_second_probe() {
        let (platform, calls) = detected(vec![ok("\n"), answer("", "", 127)]).await;
        assert_eq!(platform, HostPlatform::Unknown);
        assert_eq!(calls.len(), 2);
    }

    #[tokio::test]
    async fn both_probes_failing_leaves_the_system_unknown() {
        let (platform, _) = detected(vec![
            answer("", "sh: uname: not found\n", 127),
            answer("", "sh: cmd.exe: not found\n", 127),
        ])
        .await;
        assert_eq!(platform, HostPlatform::Unknown);
        assert_eq!(platform.command_prefix(), "");
        assert!(platform.runs_posix_probes());
    }

    /// Only macOS gets a line in front; the others keep their lines as they
    /// were before the app told systems apart.
    #[test]
    fn only_macos_puts_its_path_in_front() {
        assert_eq!(HostPlatform::MacOs.command_prefix(), MACOS_PATH);
        assert!(MACOS_PATH.contains("/opt/local/bin"));
        assert!(MACOS_PATH.ends_with("export PATH; "));
        for platform in [
            HostPlatform::Windows,
            HostPlatform::Linux,
            HostPlatform::Wsl,
            HostPlatform::OtherUnix,
            HostPlatform::Unknown,
        ] {
            assert_eq!(platform.command_prefix(), "", "{platform:?}");
        }
    }

    #[test]
    fn only_macos_reads_process_facts_from_ps() {
        assert_eq!(HostPlatform::MacOs.process_facts(), ProcessFacts::Ps);
        for platform in [
            HostPlatform::Windows,
            HostPlatform::Linux,
            HostPlatform::Wsl,
            HostPlatform::OtherUnix,
            HostPlatform::Unknown,
        ] {
            assert_eq!(platform.process_facts(), ProcessFacts::Proc, "{platform:?}");
        }
    }

    #[test]
    fn only_windows_skips_the_posix_probes() {
        assert!(!HostPlatform::Windows.runs_posix_probes());
        assert!(HostPlatform::MacOs.runs_posix_probes());
        assert!(HostPlatform::Linux.runs_posix_probes());
    }

    /// The interface maps these codes to names (`first-run.ts`).
    #[test]
    fn the_codes_the_interface_reads() {
        for (platform, code) in [
            (HostPlatform::Linux, "linux"),
            (HostPlatform::Wsl, "wsl"),
            (HostPlatform::MacOs, "macos"),
            (HostPlatform::Windows, "windows"),
            (HostPlatform::OtherUnix, "other_unix"),
            (HostPlatform::Unknown, "unknown"),
        ] {
            assert_eq!(
                serde_json::to_value(platform).unwrap(),
                serde_json::json!(code)
            );
        }
    }

    /// The two lines are fixed text. A change here changes what every host
    /// runs before anything else; both were measured on 2026-12-12.
    #[test]
    fn the_probe_lines_are_fixed() {
        assert_eq!(UNIX_PROBE, "uname -sr");
        assert_eq!(WINDOWS_PROBE, "cmd.exe /c ver");
    }

    /// The log file's name is the frontend's.
    #[test]
    fn the_logged_name_is_the_serialized_one() {
        for platform in [
            HostPlatform::Linux,
            HostPlatform::Wsl,
            HostPlatform::MacOs,
            HostPlatform::Windows,
            HostPlatform::OtherUnix,
            HostPlatform::Unknown,
        ] {
            assert_eq!(
                serde_json::to_string(&platform).unwrap(),
                format!("\"{}\"", platform.name())
            );
        }
    }
}
