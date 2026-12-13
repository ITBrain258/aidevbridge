//! psmux, the tmux of a Windows host (host platforms spec 2026-12-12 §3.3):
//! the argument lists the app sends through the worker, and the parsing of
//! their answers.
//!
//! psmux runs one server per session. Its `list-sessions` asks every server
//! of the namespace, and its format variables name each session's own server
//! and active pane, so one call gives what the poll needs. Window and pane
//! IDs restart in each session, so the app addresses a session by its name
//! (`=name`) and never by a bare pane ID.
use crate::transport::ExecResult;

/// One row per session: the session, its own server and its active pane.
/// The title comes last because it is the one field a program sets.
pub const LIST_FORMAT: &str = "#{session_id}|#{session_name}|#{pid}|#{start_time}|\
    #{session_attached}|#{pane_pid}|#{pane_dead}|#{pane_current_command}|#{pane_title}";

/// The history a terminal shows first, as on tmux (`tmux::history`).
const HISTORY_LINES: &str = "-5000";

/// The psmux version the app was measured with. Others are refused until
/// measured, as `MeasuredVersion` does for tmux.
pub const MEASURED_VERSIONS: &[&str] = &["3.4.0"];

/// One session of a namespace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub id: u32,
    pub name: String,
    pub server_pid: u32,
    pub server_start_time: u64,
    pub attached: u32,
    pub pane_pid: Option<u32>,
    pub pane_dead: bool,
    pub current_command: String,
    pub title: String,
}

/// A session name psmux and every `DefaultShell` take literally: the
/// characters the app allows for tmux (`tmux::session_name_is_acceptable`),
/// and no leading `-`, which psmux would read as an option.
pub fn name_is_acceptable(name: &str) -> bool {
    crate::tmux::session_name_is_acceptable(name) && !name.starts_with('-')
}

fn ns(namespace: &str) -> [&str; 2] {
    ["-L", namespace]
}

pub fn version_args() -> Vec<&'static str> {
    vec!["-V"]
}

/// The psmux version from `psmux -V`, which prints a tmux line first and
/// then its own: `tmux 3.4.0` and `psmux 3.4.0 (<commit> <date>)`.
pub fn parse_version(result: &ExecResult) -> Option<String> {
    if result.code != 0 {
        return None;
    }
    result.stdout.lines().find_map(|line| {
        let rest = line.trim().strip_prefix("psmux ")?;
        let version = rest.split_whitespace().next()?;
        Some(version.to_owned())
    })
}

pub fn list_args(namespace: &str) -> Vec<&str> {
    let mut args = ns(namespace).to_vec();
    args.extend(["list-sessions", "-F", LIST_FORMAT]);
    args
}

/// Whether a failed list only says that no server runs in the namespace:
/// then there are no sessions.
pub fn no_server(result: &ExecResult) -> bool {
    result.code != 0 && result.stderr.contains("no server running")
}

fn numeric(text: &str, sigil: char) -> Option<u32> {
    text.strip_prefix(sigil)?.parse().ok()
}

/// The sessions of a `list_args` answer. A row that does not fit fails the
/// whole list: a list with silent gaps would end sessions in the interface.
pub fn parse_sessions(stdout: &str) -> Result<Vec<Session>, String> {
    let mut sessions = Vec::new();
    for line in stdout.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.splitn(9, '|').collect();
        let [id, name, pid, start, attached, pane_pid, dead, command, title] = fields[..] else {
            return Err(format!(
                "psmux listed a row the app does not know: {line:?}"
            ));
        };
        let bad = || format!("psmux listed a row the app does not know: {line:?}");
        sessions.push(Session {
            id: numeric(id, '$').ok_or_else(bad)?,
            name: name.to_owned(),
            server_pid: pid.parse().map_err(|_| bad())?,
            server_start_time: start.parse().map_err(|_| bad())?,
            attached: attached.parse().map_err(|_| bad())?,
            pane_pid: pane_pid.parse().ok(),
            pane_dead: dead == "1",
            current_command: command.to_owned(),
            title: title.to_owned(),
        });
    }
    Ok(sessions)
}

/// A new detached session in `cwd`, printing its ID.
pub fn new_session_args<'a>(namespace: &'a str, name: &'a str, cwd: &'a str) -> Vec<&'a str> {
    let mut args = ns(namespace).to_vec();
    args.extend([
        "new-session",
        "-d",
        "-s",
        name,
        "-c",
        cwd,
        "-x",
        "120",
        "-y",
        "30",
        "-P",
        "-F",
        "#{session_id}",
    ]);
    args
}

/// The ID of a session `new_session_args` created.
pub fn parse_created(result: &ExecResult) -> Option<u32> {
    if result.code != 0 {
        return None;
    }
    numeric(result.stdout.trim(), '$')
}

/// The options of a session the app opens: no status line, the program's
/// title, the history size, and no alternate screen, so the terminal keeps
/// its own scrollback, as on tmux. psmux keeps options per session's server,
/// so they are set on the session.
pub fn session_options<'a>(
    namespace: &'a str,
    target: &'a str,
    history: &'a str,
) -> Vec<Vec<&'a str>> {
    let set = |option: &'a str, value: &'a str| {
        let mut args = ns(namespace).to_vec();
        args.extend(["set-option", "-t", target, option, value]);
        args
    };
    let mut overrides = ns(namespace).to_vec();
    overrides.extend([
        "set-option",
        "-t",
        target,
        "-ga",
        "terminal-overrides",
        ",*:smcup@:rmcup@",
    ]);
    vec![
        set("status", "off"),
        set("allow-set-title", "on"),
        set("history-limit", history),
        overrides,
    ]
}

/// The exact target of a session: `=name` matches no other session whose
/// name starts the same way.
pub fn target(name: &str) -> String {
    format!("={name}")
}

pub fn kill_args<'a>(namespace: &'a str, target: &'a str) -> Vec<&'a str> {
    let mut args = ns(namespace).to_vec();
    args.extend(["kill-session", "-t", target]);
    args
}

/// Whether a failed kill only says that the session is gone already.
pub fn session_absent(result: &ExecResult) -> bool {
    result.code != 0
        && (result.stderr.contains("can't find session")
            || result.stderr.contains("no server running")
            || result.stderr.contains("no session"))
}

pub fn has_session_args<'a>(namespace: &'a str, target: &'a str) -> Vec<&'a str> {
    let mut args = ns(namespace).to_vec();
    args.extend(["has-session", "-t", target]);
    args
}

/// The history of a session's active pane with its colours, as on tmux.
pub fn capture_args<'a>(namespace: &'a str, target: &'a str) -> Vec<&'a str> {
    let mut args = ns(namespace).to_vec();
    args.extend([
        "capture-pane",
        "-p",
        "-e",
        "-J",
        "-S",
        HISTORY_LINES,
        "-E",
        "-1",
        "-t",
        target,
    ]);
    args
}

/// The terminal's command line, which the host's `DefaultShell` parses.
/// The namespace is a plain socket name and the session name passed
/// `name_is_acceptable`, so the line holds only letters, digits, `_`, `-`,
/// spaces and the quotes around the target; neither cmd nor PowerShell
/// reads anything in it as code.
pub fn attach_line(namespace: &str, name: &str) -> Option<String> {
    if !crate::tmux::socket::is_plain_socket_name(namespace) || !name_is_acceptable(name) {
        return None;
    }
    Some(format!("psmux -L {namespace} attach -t \"={name}\""))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(stdout: &str) -> ExecResult {
        ExecResult {
            utf8_valid: true,
            stdout: stdout.into(),
            stderr: String::new(),
            code: 0,
        }
    }

    fn failed(stderr: &str) -> ExecResult {
        ExecResult {
            utf8_valid: true,
            stdout: String::new(),
            stderr: stderr.into(),
            code: 1,
        }
    }

    #[test]
    fn the_version_is_psmux_own_line_not_the_tmux_one() {
        assert_eq!(
            parse_version(&ok("tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-13)\n")),
            Some("3.4.0".into())
        );
        assert_eq!(parse_version(&ok("tmux 3.4\n")), None);
        assert_eq!(parse_version(&failed("not found")), None);
    }

    #[test]
    fn the_list_reads_each_session_with_its_own_server_and_pane() {
        // Measured: two sessions of one namespace, each with its own server.
        let rows = parse_sessions(
            "$26|p1|2736|1797158119|0|4668|0|cmd|HOST\r\n$27|p 2|7284|1797158120|1|6308|0|claude|a|b\n",
        )
        .unwrap();
        assert_eq!(
            rows,
            vec![
                Session {
                    id: 26,
                    name: "p1".into(),
                    server_pid: 2736,
                    server_start_time: 1797158119,
                    attached: 0,
                    pane_pid: Some(4668),
                    pane_dead: false,
                    current_command: "cmd".into(),
                    title: "HOST".into(),
                },
                Session {
                    id: 27,
                    name: "p 2".into(),
                    server_pid: 7284,
                    server_start_time: 1797158120,
                    attached: 1,
                    pane_pid: Some(6308),
                    pane_dead: false,
                    current_command: "claude".into(),
                    title: "a|b".into(),
                },
            ]
        );
        assert_eq!(parse_sessions("").unwrap(), vec![]);
        assert!(parse_sessions("$1|x|notanumber|1|0|1|0|cmd|t").is_err());
        assert!(parse_sessions("garbage").is_err());
    }

    #[test]
    fn a_namespace_without_a_server_has_no_sessions() {
        assert!(no_server(&failed(
            "psmux: no server running on C:\\Users\\u\\.psmux (-L x)\n"
        )));
        assert!(!no_server(&failed("unknown command")));
        assert!(!no_server(&ok("")));
    }

    #[test]
    fn arguments_carry_values_as_single_arguments() {
        assert_eq!(
            new_session_args("agentbridge", "my work", "C:\\Users\\u\\src dir"),
            vec![
                "-L",
                "agentbridge",
                "new-session",
                "-d",
                "-s",
                "my work",
                "-c",
                "C:\\Users\\u\\src dir",
                "-x",
                "120",
                "-y",
                "30",
                "-P",
                "-F",
                "#{session_id}"
            ]
        );
        assert_eq!(
            kill_args("agentbridge", "=ab_00ff00"),
            vec!["-L", "agentbridge", "kill-session", "-t", "=ab_00ff00"]
        );
        assert_eq!(parse_created(&ok("$31\r\n")), Some(31));
        assert_eq!(parse_created(&ok("31")), None);
    }

    #[test]
    fn names_with_a_leading_dash_are_refused() {
        assert!(name_is_acceptable("ab_00ff00"));
        assert!(name_is_acceptable("my work-1"));
        assert!(!name_is_acceptable("-x"));
        assert!(!name_is_acceptable("a;b"));
        assert!(!name_is_acceptable("%PATH%"));
        assert!(!name_is_acceptable(""));
    }

    #[test]
    fn the_attach_line_holds_only_safe_characters() {
        assert_eq!(
            attach_line("agentbridge", "my work").as_deref(),
            Some("psmux -L agentbridge attach -t \"=my work\"")
        );
        assert_eq!(attach_line("agentbridge", "-x"), None);
        assert_eq!(attach_line("agentbridge", "a&b"), None);
        assert_eq!(attach_line("a b", "x"), None);
    }

    #[test]
    fn a_kill_of_a_missing_session_counts_as_done() {
        assert!(session_absent(&failed("can't find session: =x\n")));
        assert!(session_absent(&failed("psmux: no server running on ...\n")));
        assert!(!session_absent(&failed("access denied")));
    }
}
