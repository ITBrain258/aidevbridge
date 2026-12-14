use super::*;
use crate::platform::ProcessFacts::{Proc, Ps};
use crate::remote::command::decoded_argv;
use crate::tmux::inventory::{PaneId, ServerIdentity, SessionId, WindowId};
use crate::tmux::session_binding::PaneIdentity;
use crate::transport::ExecResult;

const NONCE: &str = "0123456789abcdef0123456789abcdef";

fn w_line() -> String {
    format!("W|{NONCE}|10|20|1000|3|/dev/pts/3")
}

fn exec(stdout: &str) -> ExecResult {
    ExecResult {
        utf8_valid: true,
        code: 0,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn pane() -> PaneIdentity {
    PaneIdentity {
        server: ServerIdentity {
            pid: 50,
            start_time: 1000,
        },
        session_id: SessionId(0),
        window_id: WindowId(0),
        pane_id: PaneId(0),
        pane_pid: 10,
    }
}

/// The own wrapper's PID in `j_line` and `w_line`.
const OWN_PID: u32 = 10;

fn j_line(flags: &str, uid: &str) -> String {
    format!("J|50|1000|10|20|$0|@0|%0|10|1|1|0|0|0|/dev/pts/3|{uid}|{flags}\n")
}

#[test]
fn wrapper_frame_is_stripped_once_across_chunk_boundaries() {
    let line = format!("{}\n", w_line());
    let bytes = line.as_bytes();
    for split in 1..bytes.len() {
        let mut stream = WrapperStream::new(NONCE.into(), Proc).unwrap();
        assert!(stream.identity().is_none());
        stream.ingest(&bytes[..split], false).unwrap();
        let stripped = stream.ingest(&bytes[split..], false).unwrap();
        assert_eq!(stripped, bytes.len() - split);
        let identity = stream.identity().unwrap();
        assert_eq!(stream.nonce(), NONCE);
        assert_eq!(identity.pid, 10);
        assert_eq!(identity.start_ticks, 20);
        assert_eq!(identity.uid, 1000);
        assert_eq!(identity.tty_nr, 3);
        assert_eq!(identity.tty, "/dev/pts/3");
    }
}

#[test]
fn optional_cr_is_accepted_and_binary_after_frame_is_not_stripped() {
    let mut stream = WrapperStream::new(NONCE.into(), Proc).unwrap();
    let mut data = format!("{}\r\n", w_line()).into_bytes();
    data.extend_from_slice(&[0, 0xff, b'W']);
    let stripped = stream.ingest(&data, false).unwrap();
    assert_eq!(stripped, w_line().len() + 2);
    assert_eq!(&data[stripped..], &[0, 0xff, b'W']);
}

#[test]
fn prefixed_bytes_wrong_nonce_duplicate_and_oversize_are_unverified() {
    let mut prefixed = WrapperStream::new(NONCE.into(), Proc).unwrap();
    let mut data = b"x".to_vec();
    data.extend(format!("{}\n", w_line()).into_bytes());
    assert_eq!(
        prefixed.ingest(&data, false).unwrap_err(),
        Unverified::Frame
    );
    let mut nonce = WrapperStream::new(NONCE.into(), Proc).unwrap();
    let bad = format!("W|{}|10|20|1000|3|/dev/pts/3\n", "f".repeat(32));
    assert_eq!(
        nonce.ingest(bad.as_bytes(), false).unwrap_err(),
        Unverified::Frame
    );
    let mut dup = WrapperStream::new(NONCE.into(), Proc).unwrap();
    let line = format!("{}\n{}\n", w_line(), w_line());
    assert_eq!(
        dup.ingest(line.as_bytes(), false).unwrap_err(),
        Unverified::Frame
    );
    let mut overlong = WrapperStream::new(NONCE.into(), Proc).unwrap();
    let huge = vec![b'a'; 257];
    assert_eq!(
        overlong.ingest(&huge, false).unwrap_err(),
        Unverified::Frame
    );
}

#[test]
fn later_nonmatching_w_line_is_not_another_filter_region() {
    let mut stream = WrapperStream::new(NONCE.into(), Proc).unwrap();
    stream
        .ingest(format!("{}\n", w_line()).as_bytes(), false)
        .unwrap();
    let mut other = format!("W|{}|11|21|1001|4|/dev/pts/4\n", "f".repeat(32)).into_bytes();
    other.extend_from_slice(&[0, 0xff]);
    assert_eq!(stream.ingest(&other, false).unwrap(), 0);
    assert_eq!(stream.identity().unwrap().pid, 10);
}

#[test]
fn extended_data_before_wrapper_is_unverified_and_afterward_is_kept() {
    let mut early = WrapperStream::new(NONCE.into(), Proc).unwrap();
    assert_eq!(early.ingest(b"x", true).unwrap_err(), Unverified::Frame);
    let mut stream = WrapperStream::new(NONCE.into(), Proc).unwrap();
    stream
        .ingest(format!("{}\n", w_line()).as_bytes(), false)
        .unwrap();
    assert_eq!(stream.ingest(&[1, 2, 3], true).unwrap(), 0);
    assert!(stream.identity().is_some());
}

#[test]
fn empty_client_flags_are_unverified_not_legacy_safe() {
    let rows = parse_clients(&exec(&j_line("", "1000")), OWN_PID, Proc).unwrap();
    let w = WrapperIdentity {
        pid: 10,
        start_ticks: 20,
        uid: 1000,
        tty_nr: 3,
        tty: "/dev/pts/3".into(),
    };
    assert_eq!(
        registered_with_process(&rows, &w, pane(), &exec("P|10|20|1000|3|/dev/pts/3|S\n"))
            .unwrap_err(),
        Unverified::FlagsUnavailable
    );
}

#[test]
fn registration_ready_retries_absence_and_empty_flags() {
    assert_eq!(registration_ready(Ok(None)), Ok(false));
    assert_eq!(
        registration_ready(Err(Unverified::FlagsUnavailable)),
        Ok(false)
    );
    assert_eq!(
        registration_ready(Err(Unverified::Changed)),
        Err(Unverified::Changed)
    );
    let rows = parse_clients(
        &exec(&j_line("attached,focused,UTF-8", "1000")),
        OWN_PID,
        Proc,
    )
    .unwrap();
    let w = WrapperIdentity {
        pid: 10,
        start_ticks: 20,
        uid: 1000,
        tty_nr: 3,
        tty: "/dev/pts/3".into(),
    };
    let process = exec("P|10|20|1000|3|/dev/pts/3|S\n");
    assert_eq!(
        registration_ready(registered_with_process(&rows, &w, pane(), &process)),
        Ok(true)
    );
}

#[test]
fn matching_flags_and_uid_register_the_wrapper() {
    let rows = parse_clients(&exec(&j_line("attached,UTF-8", "1000")), OWN_PID, Proc).unwrap();
    let w = WrapperIdentity {
        pid: 10,
        start_ticks: 20,
        uid: 1000,
        tty_nr: 3,
        tty: "/dev/pts/3".into(),
    };
    let row = registered_with_process(&rows, &w, pane(), &exec("P|10|20|1000|3|/dev/pts/3|S\n"))
        .unwrap()
        .unwrap();
    assert_eq!(row.pid, 10);
    assert_eq!(row.tty, "/dev/pts/3");
}

#[test]
fn mismatched_uid_pid_or_mode_is_changed_or_client_mode() {
    let w = WrapperIdentity {
        pid: 10,
        start_ticks: 20,
        uid: 1000,
        tty_nr: 3,
        tty: "/dev/pts/3".into(),
    };
    let process = exec("P|10|20|1000|3|/dev/pts/3|S\n");
    let uid = parse_clients(&exec(&j_line("attached", "7")), OWN_PID, Proc).unwrap();
    assert_eq!(
        registered_with_process(&uid, &w, pane(), &process).unwrap_err(),
        Unverified::Changed
    );
    let control = parse_clients(
        &exec(&j_line("attached,control-mode", "1000")),
        OWN_PID,
        Proc,
    )
    .unwrap();
    assert_eq!(
        registered_with_process(&control, &w, pane(), &process).unwrap_err(),
        Unverified::ClientMode
    );
    let missing = parse_clients(&exec(&j_line("attached", "1000")), OWN_PID, Proc).unwrap();
    // Without `client_uid` in the row, the checked `/proc` answer alone
    // proves the wrapper's UID.
    let no_uid = parse_clients(&exec(&j_line("attached", "")), OWN_PID, Proc).unwrap();
    let row = registered_with_process(&no_uid, &w, pane(), &process)
        .unwrap()
        .unwrap();
    assert_eq!(row.pid, 10);
    assert!(row.uid.is_none());
    let other = WrapperIdentity {
        pid: 11,
        tty: w.tty.clone(),
        ..w
    };
    let other_process = exec("P|11|20|1000|3|/dev/pts/3|S\n");
    assert!(
        registered_with_process(&missing, &other, pane(), &other_process)
            .unwrap()
            .is_none()
    );
}

/// `list-clients` names all clients of the server, foreign ones too. tmux 3.6
/// shows the flag `no-detach-on-destroy` (only on explicit request, such as
/// `attach -f`). A foreign client with it must not overturn the evaluation;
/// the own wrapper never sets the flag, and its registration stays the same.
#[test]
fn a_foreign_client_with_no_detach_on_destroy_does_not_break_the_listing() {
    let w = WrapperIdentity {
        pid: 10,
        start_ticks: 20,
        uid: 1000,
        tty_nr: 3,
        tty: "/dev/pts/3".into(),
    };
    let process = exec("P|10|20|1000|3|/dev/pts/3|S\n");
    let own = j_line("attached,focused,UTF-8", "1000");
    let foreign = "J|50|1000|11|21|$0|@0|%0|10|1|1|0|0|0|/dev/pts/4|1000|attached,focused,UTF-8,no-detach-on-destroy\n";
    for listing in [format!("{own}{foreign}"), format!("{foreign}{own}")] {
        let rows = parse_clients(&exec(&listing), OWN_PID, Proc).unwrap();
        assert_eq!(rows.len(), 1, "only the own row is kept");
        assert_eq!(
            registered_with_process(&rows, &w, pane(), &process)
                .unwrap()
                .map(|row| row.pid),
            Some(10)
        );
    }
    // The measured tmux 3.6 row of the own client is still accepted as it is.
    let rows = parse_clients(
        &exec(&j_line("attached,focused,UTF-8", "1000")),
        OWN_PID,
        Proc,
    )
    .unwrap();
    assert!(registered_with_process(&rows, &w, pane(), &process)
        .unwrap()
        .is_some());
}

/// Standard-socket spec 2026-10-25 §6.2: on the default socket, foreign
/// clients of every kind are attached. None of them makes the confirmation
/// fail; the own row stays strict and may occur only once.
#[test]
fn foreign_clients_of_any_kind_leave_the_own_row_standing() {
    let own = j_line("attached,focused,UTF-8", "1000");
    let mut foreign = String::new();
    for pid in 100..140 {
        foreign.push_str(&format!(
            "J|50|1000|{pid}|21|$0|@0|%0|10|1|1|0|0|0|/dev/pts/9|1000|attached,focused
"
        ));
    }
    foreign.push_str(
        "J|50|1000|11|21|$0|@0|%0|10|1|1|0|0|0||1000|attached,control-mode,pause-after=5
",
    );
    foreign.push_str(
        "J|50|1000|12|21|$0|@0|%0|10|1|1|0|0|0|/dev/tty1|0|attached,some-future-flag
",
    );
    foreign.push_str(
        "J|50|1000|13|21|$0|@0|%0|10|1|1|0|0|0|/dev/pts/5|extra|1000|attached
",
    );
    let rows = parse_clients(&exec(&format!("{foreign}{own}")), OWN_PID, Proc).unwrap();
    assert_eq!(rows.len(), 1);
    let w = WrapperIdentity {
        pid: OWN_PID,
        start_ticks: 20,
        uid: 1000,
        tty_nr: 3,
        tty: "/dev/pts/3".into(),
    };
    let process = exec(&format!("P|{OWN_PID}|20|1000|3|/dev/pts/3|S\n"));
    assert_eq!(
        registered_with_process(&rows, &w, pane(), &process)
            .unwrap()
            .map(|row| row.pid),
        Some(OWN_PID)
    );
    assert!(parse_clients(&exec(&foreign), OWN_PID, Proc)
        .unwrap()
        .is_empty());
    assert_eq!(
        parse_clients(&exec(&format!("{own}{own}")), OWN_PID, Proc).unwrap_err(),
        Unverified::Frame
    );
    assert_eq!(
        parse_clients(
            &exec(&own.replace("/dev/pts/3", "/dev/tty1")),
            OWN_PID,
            Proc
        )
        .unwrap_err(),
        Unverified::Frame
    );
    assert_eq!(
        parse_clients(
            &exec(&format!(
                "{foreign}
{own}"
            )),
            OWN_PID,
            Proc
        )
        .unwrap_err(),
        Unverified::Frame,
        "the whole frame stays printable ASCII"
    );
}

/// The allowlist admits exactly this flag and nothing like it: in the own row,
/// other unknown flags, another spelling and a repeated flag still fail the
/// whole listing.
#[test]
fn other_unknown_or_repeated_client_flags_still_fail_the_listing() {
    for flags in [
        "attached,no-detach-on-destroy-x",
        "attached,bogus-flag",
        "attached,No-Detach-On-Destroy",
        "attached,no-detach-on-destroy,no-detach-on-destroy",
    ] {
        assert_eq!(
            parse_clients(&exec(&j_line(flags, "1000")), OWN_PID, Proc).unwrap_err(),
            Unverified::Frame,
            "{flags}"
        );
    }
}

#[test]
fn conservatively_guarded_socket_probe_is_not_a_version_claim() {
    let selected = pane();
    let named = named_probe("own-socket", selected).unwrap();
    let args = decoded_argv(&named);
    assert_eq!(
        &args[..6],
        ["env", "LC_ALL=C", "tmux", "-u", "-L", "own-socket"]
    );
    assert!(args.contains(&"display-message".into()));
    let response = exec("S|50|1000|$0|/tmp/ab/tmux.sock\n");
    let absolute = absolute_probe(&response, selected).unwrap();
    let abs_args = decoded_argv(&absolute);
    assert_eq!(
        &abs_args[..6],
        ["env", "LC_ALL=C", "tmux", "-u", "-S", "/tmp/ab/tmux.sock"]
    );
}

#[test]
fn socket_binding_requires_matching_named_and_absolute_responses() {
    let selected = pane();
    let named = exec("S|50|1000|$0|/tmp/ab/tmux.sock\n");
    let absolute = exec("S|50|1000|$0|/tmp/ab/tmux.sock\n");
    let binding =
        SocketBinding::from_responses(&named, &absolute, selected, SocketKind::App).unwrap();
    assert_eq!(binding.selected(), selected);
    let _ = binding.query();
    let clients = decoded_argv(&binding.clients_command());
    assert!(clients.contains(&"list-clients".into()));
    assert!(clients.iter().any(|s| s.contains("#{client_flags}")));
    let attach = decoded_argv(
        &binding
            .attach_command(NONCE, ClientFeatures::Plain, Proc)
            .unwrap(),
    );
    assert_eq!(attach[0], "sh");
    assert!(attach.contains(&NONCE.into()));
    let tmux = decoded_argv(attach.last().unwrap());
    assert_eq!(
        &tmux[..6],
        ["env", "LC_ALL=C", "tmux", "-u", "-S", "/tmp/ab/tmux.sock"]
    );
    assert_eq!(&tmux[6..11], crate::tmux::HIDE_STATUS);
    assert_eq!(tmux[11], "if-shell");
    let changed = exec("S|50|1000|$0|/tmp/ab/other.sock\n");
    assert_eq!(
        match SocketBinding::from_responses(&named, &changed, selected, SocketKind::App) {
            Err(error) => error,
            Ok(_) => panic!("mismatched sockets must not bind"),
        },
        Unverified::Changed
    );
}

/// On the default socket the binding attaches with `-E` and leaves the user's
/// status line alone (standard-socket spec 2026-10-25 §6.4).
#[test]
fn a_binding_on_the_default_socket_attaches_with_e_and_keeps_the_status_line() {
    let selected = pane();
    let named = exec("S|50|1000|$0|/tmp/ab/tmux.sock\n");
    let binding =
        SocketBinding::from_responses(&named, &named, selected, SocketKind::Default).unwrap();
    let attach = decoded_argv(
        &binding
            .attach_command(NONCE, ClientFeatures::Plain, Proc)
            .unwrap(),
    );
    let tmux = decoded_argv(attach.last().unwrap());
    assert_eq!(
        &tmux[..6],
        ["env", "LC_ALL=C", "tmux", "-u", "-S", "/tmp/ab/tmux.sock"]
    );
    assert_eq!(tmux[6], "if-shell");
    assert!(!tmux.iter().any(|a| a == "status"));
    // The check after attaching tolerates session groups as well.
    let strict = crate::tmux::inventory::InventoryQuery::conservatively_guarded_absolute(
        "/tmp/ab/tmux.sock",
    )
    .unwrap();
    assert_eq!(
        binding.query().inventory(),
        &strict.clone().tolerating_linked_windows()
    );
    let own = SocketBinding::from_responses(&named, &named, selected, SocketKind::App).unwrap();
    assert_eq!(own.query().inventory(), &strict);
    assert_eq!(
        tmux[tmux.len() - 2],
        format!("attach-session -E -t '${}'", selected.session_id.0)
    );
}

/// With hyperlinks, the tmux client inside the wrapper gets `-T hyperlinks`
/// before its socket flag, on both sockets; the rest stays as without.
#[test]
fn a_binding_with_hyperlinks_adds_only_the_client_flag_on_both_sockets() {
    let named = exec("S|50|1000|$0|/tmp/ab/tmux.sock\n");
    for kind in [SocketKind::App, SocketKind::Default] {
        let binding = SocketBinding::from_responses(&named, &named, pane(), kind).unwrap();
        let wrapper =
            |features| decoded_argv(&binding.attach_command(NONCE, features, Proc).unwrap());
        let (plain, linked) = (
            wrapper(ClientFeatures::Plain),
            wrapper(ClientFeatures::Hyperlinks),
        );
        assert_eq!(linked[..linked.len() - 1], plain[..plain.len() - 1]);
        let plain = decoded_argv(plain.last().unwrap());
        let linked = decoded_argv(linked.last().unwrap());
        assert_eq!(
            &linked[..8],
            [
                "env",
                "LC_ALL=C",
                "tmux",
                "-u",
                "-T",
                "hyperlinks",
                "-S",
                "/tmp/ab/tmux.sock"
            ]
        );
        assert_eq!(&linked[6..], &plain[4..]);
    }
}

#[test]
fn process_probe_rejects_zombie_and_identity_drift() {
    let w = WrapperIdentity {
        pid: 10,
        start_ticks: 20,
        uid: 1000,
        tty_nr: 3,
        tty: "/dev/pts/3".into(),
    };
    let command = decoded_argv(&process_command(&w, Proc));
    assert_eq!(command[4], "10");
    verify_process(&exec("P|10|20|1000|3|/dev/pts/3|S\n"), &w).unwrap();
    assert_eq!(
        verify_process(&exec("P|10|20|1000|3|/dev/pts/3|Z\n"), &w).unwrap_err(),
        Unverified::Process
    );
    assert_eq!(
        verify_process(&exec("P|11|20|1000|3|/dev/pts/3|S\n"), &w).unwrap_err(),
        Unverified::Process
    );
}

/// A macOS wrapper line: its terminal is `/dev/ttys<nnn>`, its start is in
/// seconds since the epoch and its device the macOS `dev_t` of `16/2`
/// (host platforms spec 2026-12-12 §12.2). It parses only with `Ps`, and a
/// Linux line only with `Proc`.
#[test]
fn each_process_source_accepts_only_its_own_terminal_form() {
    let mac = format!("W|{NONCE}|23519|1797193497|501|268435458|/dev/ttys002\n");
    let mut stream = WrapperStream::new(NONCE.into(), Ps).unwrap();
    stream.ingest(mac.as_bytes(), false).unwrap();
    let identity = stream.identity().unwrap();
    assert_eq!(identity.start_ticks, 1797193497);
    assert_eq!(identity.tty_nr, 16 * 16777216 + 2);
    assert_eq!(identity.tty, "/dev/ttys002");
    let mut linux_reads_mac = WrapperStream::new(NONCE.into(), Proc).unwrap();
    assert_eq!(
        linux_reads_mac.ingest(mac.as_bytes(), false).unwrap_err(),
        Unverified::Frame
    );
    let mut mac_reads_linux = WrapperStream::new(NONCE.into(), Ps).unwrap();
    assert_eq!(
        mac_reads_linux
            .ingest(format!("{}\n", w_line()).as_bytes(), false)
            .unwrap_err(),
        Unverified::Frame
    );
}

#[test]
fn a_macos_terminal_has_three_digits_or_more_without_a_leading_zero() {
    for good in [
        "/dev/ttys000",
        "/dev/ttys002",
        "/dev/ttys999",
        "/dev/ttys1000",
    ] {
        assert!(tty(good, Ps).is_ok(), "{good}");
        assert!(tty(good, Proc).is_err(), "{good}");
    }
    for bad in [
        "/dev/ttys",
        "/dev/ttys02",
        "/dev/ttys0100",
        "/dev/ttys00a",
        "/dev/ttys 002",
        "/dev/tty002",
        "/dev/pts/3",
        "/dev/console",
    ] {
        assert!(tty(bad, Ps).is_err(), "{bad}");
    }
    assert!(tty("/dev/pts/3", Proc).is_ok());
    assert!(tty("/dev/pts/03", Proc).is_err());
}

/// The client row tmux 3.8 gave on the test Mac
/// (`messung-2026-12-13-platform-gaps.md`, point 2).
#[test]
fn the_measured_macos_client_row_parses_with_ps_only() {
    let row = "J|22498|1797181836|22520|1797181838|$0|@0|%0|22499|1|1|0|0|0|/dev/ttys001|501|attached,focused\n";
    let rows = parse_clients(&exec(row), 22520, Ps).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].tty, "/dev/ttys001");
    assert_eq!(rows[0].uid, Some(501));
    assert_eq!(
        parse_clients(&exec(row), 22520, Proc).unwrap_err(),
        Unverified::Frame
    );
    // A foreign client is not checked, whatever its terminal.
    assert!(parse_clients(&exec(row), 1, Proc).unwrap().is_empty());
}

/// On macOS the wrapper and the process probe are the `ps` scripts; the rest
/// of the attach line is the same as on Linux.
#[test]
fn a_macos_host_gets_the_ps_scripts_and_the_same_guard() {
    let named = exec("S|50|1000|$0|/private/tmp/tmux-501/sock\n");
    let binding = SocketBinding::from_responses(&named, &named, pane(), SocketKind::App).unwrap();
    let linux = decoded_argv(
        &binding
            .attach_command(NONCE, ClientFeatures::Plain, Proc)
            .unwrap(),
    );
    let mac = decoded_argv(
        &binding
            .attach_command(NONCE, ClientFeatures::Plain, Ps)
            .unwrap(),
    );
    assert_eq!(linux[2], WRAPPER);
    assert_eq!(mac[2], WRAPPER_PS);
    assert_eq!(linux.len(), mac.len());
    for (index, (l, m)) in linux.iter().zip(&mac).enumerate() {
        if index != 2 {
            assert_eq!(l, m, "argument {index}");
        }
    }
    assert!(!WRAPPER_PS.contains("/proc"));
    assert!(WRAPPER_PS.contains("exec \"$@\""));
    let w = WrapperIdentity {
        pid: 23519,
        start_ticks: 1797193497,
        uid: 501,
        tty_nr: 268435458,
        tty: "/dev/ttys002".into(),
    };
    let linux = decoded_argv(&process_command(&w, Proc));
    let mac = decoded_argv(&process_command(&w, Ps));
    assert_eq!(linux[2], PROCESS);
    assert_eq!(mac[2], PROCESS_PS);
    assert_eq!(mac[3..], linux[3..]);
    assert!(!PROCESS_PS.contains("/proc"));
    verify_process(
        &exec("P|23519|1797193497|501|268435458|/dev/ttys002|S\n"),
        &w,
    )
    .unwrap();
}

/// `ps`, `date` and `lsof` are named by their paths in both macOS scripts:
/// with another `date` earlier on the account's PATH, one that does not
/// know `-j`, the wrapper would end before its line and the open would fail.
#[test]
fn the_macos_scripts_name_ps_date_and_lsof_by_path() {
    assert_eq!(WRAPPER_PS.matches("/bin/ps -o ").count(), 2);
    assert_eq!(WRAPPER_PS.matches("/bin/date -j ").count(), 1);
    assert_eq!(PROCESS_PS.matches("/bin/ps -o ").count(), 1);
    assert_eq!(PROCESS_PS.matches("/bin/date -j ").count(), 1);
    assert_eq!(PROCESS_PS.matches("/usr/sbin/lsof -a ").count(), 1);
    for script in [WRAPPER_PS, PROCESS_PS] {
        for bare in [" ps -", "(ps -", " date -", "(date -", " lsof -", "(lsof -"] {
            assert!(!script.contains(bare), "{bare}");
        }
    }
}
