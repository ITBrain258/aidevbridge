// Crate name `aidevbridge_lib`, not `aidevbridge` (see common/mod.rs).
// The `Transport` import is needed: `exec` is a trait method, and without
// the trait in scope `t.exec(...)` does not compile (E0599).
use aidevbridge_lib::remote;
use aidevbridge_lib::tmux::{CreateOutcome, OwnSocket, OwnTmuxClient};
use aidevbridge_lib::transport::Transport;
mod common; // provides `connect_test_host()`

#[tokio::test]
async fn create_list_and_kill_session() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("tmux");
    let c = OwnTmuxClient::new(&OwnSocket::new(socket.clone()).unwrap());
    c.prepare_server(&t, 10000).await.unwrap();

    let name = "ab_aa11bb";
    assert!(matches!(
        c.create_session(&t, name, "/tmp").await.unwrap(),
        CreateOutcome::Created
    ));
    assert!(c
        .list_session_names(&t)
        .await
        .unwrap()
        .contains(&name.to_string()));

    // A second attempt with the same name is a collision, not an attach (spec
    // 2026-07-25 §5.1).
    assert!(matches!(
        c.create_session(&t, name, "/tmp").await.unwrap(),
        CreateOutcome::DuplicateName
    ));

    c.kill_session(&t, name).await.unwrap();
    assert!(!c
        .list_session_names(&t)
        .await
        .unwrap()
        .contains(&name.to_string()));
}

/// `kill_session` must not hit a prefix sibling.
///
/// **The harmful state is "target absent, prefix sibling present".** A test
/// that creates both names cannot see the fault: tmux would then find the
/// exact match and end the right session. So `zz_b0kill` NEVER exists here,
/// on purpose.
///
/// Without `=`, the call exits 0 and `zz_b0kill2` is gone (measured with
/// tmux 3.4).
///
/// Own socket and own `zz_` prefix: this test must never touch the app's
/// `ab_*` sessions on the production socket.
#[tokio::test]
async fn kill_session_does_not_hit_a_prefix_sibling() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("b0kill");
    let c = OwnTmuxClient::new(&OwnSocket::new(socket.clone()).unwrap());
    c.prepare_server(&t, 10000).await.unwrap();

    let sibling = "zz_b0kill2".to_string();
    c.create_session(&t, &sibling, "/tmp").await.unwrap();

    // Positive control. Without it, a run in which no session came into being
    // at all could not be told from a passing test: the final assertion only
    // checks that something is STILL THERE.
    assert!(
        c.list_session_names(&t).await.unwrap().contains(&sibling),
        "Vorbedingung: das Praefixgeschwister muss vor dem Kill existieren"
    );

    c.kill_session(&t, "zz_b0kill").await.unwrap();

    let after = c.list_session_names(&t).await.unwrap();
    assert!(
        after.contains(&sibling),
        "kill-session auf das NICHT existierende `zz_b0kill` hat das \
         Praefixgeschwister `zz_b0kill2` erwischt -- das `=` im Ziel fehlt. \
         Uebrige Sessions: {after:?}"
    );

    c.kill_session(&t, &sibling).await.unwrap();
}

#[tokio::test]
async fn history_limit_is_set_before_sessions_exist() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("tmux2");
    let c = OwnTmuxClient::new(&OwnSocket::new(socket.clone()).unwrap());
    c.prepare_server(&t, 12345).await.unwrap();
    c.create_session(&t, "ab_cc22dd", "/tmp").await.unwrap();
    let r = t
        .exec(&remote::build(&[
            "tmux",
            "-L",
            &socket,
            "display",
            "-p",
            "-t",
            "ab_cc22dd",
            "#{history_limit}",
        ]))
        .await
        .unwrap();
    assert_eq!(
        r.stdout.trim(),
        "12345",
        "history-limit muss VOR new-session wirken (Spec V10)"
    );
    c.kill_session(&t, "ab_cc22dd").await.unwrap();
}

/// If the server ends between the separate calls of `prepare_server` (the
/// `exit-empty` gap, see there), every later call finds no server and
/// `new-session` starts a fresh one with tmux's defaults: in a test run none of
/// the `prepare_server` commands had any effect, not only `history-limit`. Only
/// `history-limit` has a probe of its own above. Without this test a missing
/// `remain-on-exit` (spec 2026-07-25 §2, V21) would go unnoticed:
/// `#{pane_dead}` could never become 1.
#[tokio::test]
async fn remain_on_exit_and_terminal_overrides_are_applied() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("tmux3");
    let c = OwnTmuxClient::new(&OwnSocket::new(socket.clone()).unwrap());
    c.prepare_server(&t, 5000).await.unwrap();
    c.create_session(&t, "ab_ee33ff", "/tmp").await.unwrap();

    let remain = t
        .exec(&remote::build(&[
            "tmux",
            "-L",
            &socket,
            "show",
            "-wg",
            "remain-on-exit",
        ]))
        .await
        .unwrap();
    assert_eq!(
        remain.stdout.trim(),
        "remain-on-exit on",
        "remain-on-exit muss ueber setw -g gesetzt sein (Spec V21)"
    );

    let overrides = t
        .exec(&remote::build(&[
            "tmux",
            "-L",
            &socket,
            "show",
            "-g",
            "terminal-overrides",
        ]))
        .await
        .unwrap();
    assert!(
        overrides.stdout.contains("smcup@") && overrides.stdout.contains("rmcup@"),
        "terminal-overrides fehlt oder unvollstaendig: {}",
        overrides.stdout
    );

    c.kill_session(&t, "ab_ee33ff").await.unwrap();
}

/// Checks the way back from `create_session` (`; set -g exit-empty on`)
/// directly, not through `list_session_names`.
///
/// After `kill_session`, `list_session_names` returns an empty list in TWO
/// different states: when no server runs any more (the wanted state) and
/// when a server with zero sessions keeps running (exactly the fault that
/// `exit-empty on` prevents). A test that checks only
/// `!list_session_names(..).contains(name)` (like
/// `create_list_and_kill_session` above) sees both alike. It would stay green
/// if someone removed `; set -g exit-empty on` from `create_session`, and the
/// server would keep running on the host as an orphan without any test
/// noticing.
///
/// So this test checks the server state directly with `list-sessions` on the
/// same socket, once BEFORE `kill_session` and once AFTER. The check before
/// is the positive control: it shows that the probe reaches the right socket
/// and sees a running server as exit 0. Without it, a later exit other than
/// 0 could also mean a wrongly addressed socket instead of a dead server.
/// Exit code and message tell the two states apart (measured on a test host
/// with tmux 3.3a): with no server the exit is not 0 and stderr says
/// "no server running on ..."; a server with zero sessions gives exit 0 and
/// empty stdout. `list_session_names` gives `Ok(vec![])` in both cases, so
/// the test does not go through it.
///
/// Rejected alternative: read `show -g exit-empty` right after
/// `create_session` and expect "on". Simpler, but it checks a setting, not
/// the actual server state: a refactoring that makes the server go away after
/// its last session by another means than `exit-empty` would turn this test
/// red for no reason. Above all, that variant never observes both states
/// ("no server" and "server with zero sessions") in the same run; it only
/// infers the server state from a setting, which is what this test avoids.
#[tokio::test]
async fn kill_session_leaves_no_server_running_behind() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("tmux4");
    let c = OwnTmuxClient::new(&OwnSocket::new(socket.clone()).unwrap());
    c.prepare_server(&t, 7000).await.unwrap();

    let name = "ab_44dd55";
    assert!(matches!(
        c.create_session(&t, name, "/tmp").await.unwrap(),
        CreateOutcome::Created
    ));

    // Positive control: while the session exists, the same probe must see a
    // running server with exit 0.
    let before = t
        .exec(&remote::build(&["tmux", "-L", &socket, "list-sessions"]))
        .await
        .unwrap();
    assert_eq!(
        before.code, 0,
        "Server muss vor kill_session erreichbar sein: {}",
        before.stderr
    );
    assert!(
        before.stdout.contains(name),
        "list-sessions muss die gerade angelegte Session zeigen: {}",
        before.stdout
    );

    c.kill_session(&t, name).await.unwrap();

    // If the probe reaches the server while it shuts down, tmux reports
    // "server exited unexpectedly" instead of "no server running". That is no
    // running server either; the probe then asks again until tmux finds no
    // server.
    let mut after = None;
    for _ in 0..20 {
        let probe = t
            .exec(&remote::build(&["tmux", "-L", &socket, "list-sessions"]))
            .await
            .unwrap();
        assert_ne!(
            probe.code, 0,
            "nach kill_session darf ueberhaupt kein Server mehr antworten -- \
             Exit 0 hier heisst: der Server laeuft noch mit null Sessions weiter, \
             weil `exit-empty` nicht wieder auf \"on\" gesetzt wurde"
        );
        if !probe.stderr.contains("server exited unexpectedly") {
            after = Some(probe);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let after = after.expect("tmux meldete zwei Sekunden lang einen sich beendenden Server");
    assert!(
        after.stderr.contains("no server running"),
        "erwartete Fehlermeldung eines toten Servers, bekam: {}",
        after.stderr
    );
}

/// A `#` in the start directory stays literal: tmux expands the argument of
/// `new-session -c` as a format. Without doubling, `C#Project` silently
/// started in the home directory, and a directory `#(...)` ran its command on
/// the host (measured, docs/messungen/messung-2026-10-26-tmux-cwd-format.md).
///
/// The command in the directory name uses `cd` to create the marker in the
/// home directory, whatever directory tmux starts the format job in. Format
/// jobs run asynchronously; the pause before the check gives a job started
/// by mistake time to run.
///
/// The cases with `[` check the exception to the rule on the real function
/// (`escape_cwd_format`): a run of `#` directly before `[` stays as it is.
/// tmux 3.0 does not know the style marker `##[` and halves such a run of at
/// least two `#`; the test skips these cases there. A `;` in the middle of the
/// name is no separator
/// (docs/messungen/messung-2026-11-16-tmux-cwd-semikolon.md).
#[tokio::test]
async fn a_hash_in_the_start_directory_stays_literal() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("cwdhash");
    let c = OwnTmuxClient::new(&OwnSocket::new(socket.clone()).unwrap());
    let base = t
        .exec(&remote::build(&["mktemp", "-d", "/tmp/zz_cwdhash.XXXXXX"]))
        .await
        .unwrap();
    assert_eq!(base.code, 0, "mktemp: {}", base.stderr);
    // The physical path: on macOS `/tmp` leads to `/private/tmp`, and tmux
    // names the folder without the link. On Linux both are the same.
    let base = t
        .exec(&remote::build(&[
            "sh",
            "-c",
            "cd \"$1\" && pwd -P",
            "sh",
            base.stdout.trim(),
        ]))
        .await
        .unwrap();
    assert_eq!(base.code, 0, "pwd -P: {}", base.stderr);
    let base = base.stdout.trim().to_string();
    let marker = format!("zz_cwdhash_marker_{}", std::process::id());
    // Session name, directory, and whether the directory has a style marker
    // (`##[`).
    let cases = [
        ("zz_cwdhash_c", format!("{base}/C#Project"), false),
        (
            "zz_cwdhash_job",
            format!("{base}/#(cd;touch {marker})"),
            false,
        ),
        ("zz_cwdhash_one", format!("{base}/E#[x]"), false),
        ("zz_cwdhash_two", format!("{base}/F##[x]"), true),
        ("zz_cwdhash_three", format!("{base}/G###[x]"), true),
        ("zz_cwdhash_semi", format!("{base}/a;b"), false),
    ];
    for (_, dir, _) in &cases {
        let made = t.exec(&remote::build(&["mkdir", dir])).await.unwrap();
        assert_eq!(made.code, 0, "mkdir {dir:?}: {}", made.stderr);
    }

    c.prepare_server(&t, 2000).await.unwrap();
    for (name, dir, _) in &cases {
        assert!(matches!(
            c.create_session(&t, name, dir).await.unwrap(),
            CreateOutcome::Created
        ));
    }
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;

    // tmux 3.0 does not know `#{session_path}` and prints an empty line for
    // it; there only the pane's directory can be checked.
    let version = t
        .exec(&remote::build(&[
            "tmux",
            "-L",
            &socket,
            "display",
            "-p",
            "-t",
            cases[0].0,
            "#{version}",
        ]))
        .await
        .unwrap();
    assert_eq!(version.code, 0, "version: {}", version.stderr);
    let is_3_0 = version.stdout.trim().starts_with("3.0");
    let formats: &[&str] = if is_3_0 {
        &["#{pane_current_path}"]
    } else {
        &["#{pane_current_path}", "#{session_path}"]
    };

    for (name, dir, style_mark) in &cases {
        if is_3_0 && *style_mark {
            continue;
        }
        for &format in formats {
            let r = t
                .exec(&remote::build(&[
                    "tmux", "-L", &socket, "display", "-p", "-t", name, format,
                ]))
                .await
                .unwrap();
            assert_eq!(
                (r.code, r.stdout.trim_end_matches('\n')),
                (0, dir.as_str()),
                "{format} von {name}: {}",
                r.stderr
            );
        }
    }
    let probe = t
        .exec(&remote::build(&[
            "sh",
            "-c",
            "if test -e \"$HOME/$1\"; then echo present; else echo absent; fi",
            "sh",
            &marker,
        ]))
        .await
        .unwrap();
    assert_eq!(
        probe.stdout.trim(),
        "absent",
        "der Befehl im Ordnernamen lief auf dem Host: {}",
        probe.stderr
    );

    for (name, _, _) in &cases {
        c.kill_session(&t, name).await.unwrap();
    }
    t.exec(&remote::build(&["rm", "-rf", &base])).await.unwrap();
}
