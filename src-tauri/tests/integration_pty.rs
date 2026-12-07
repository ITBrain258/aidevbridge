// Crate name `aidevbridge_lib`, not `aidevbridge` (see common/mod.rs and
// `[lib] name = "aidevbridge_lib"` in Cargo.toml).
use aidevbridge_lib::remote;
use aidevbridge_lib::tmux::{OwnSocket, OwnTmuxClient};
use aidevbridge_lib::transport::Transport;
mod common;

#[tokio::test]
async fn attach_yields_a_working_terminal() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("pty");
    let own = OwnSocket::new(socket.clone()).unwrap();
    let c = OwnTmuxClient::new(&own);
    c.prepare_server(&t, 10000).await.unwrap();
    c.create_session(&t, "ab_dd33ee", "/tmp").await.unwrap();

    let mut h = t.open_attach(&own, "ab_dd33ee", 120, 30).await.unwrap();

    // The attach stream starts with an absolute repaint (spec 2026-07-25 §2,
    // V7). Collect the first few chunks instead of checking only the very
    // first: the check that ESC[?1049h is absent must not be blind to a
    // sequence that arrives only in the second or third chunk.
    let mut collected = Vec::new();
    for _ in 0..5 {
        match tokio::time::timeout(std::time::Duration::from_millis(800), h.data.recv()).await {
            Ok(Some(chunk)) => collected.extend_from_slice(&chunk),
            _ => break,
        }
    }
    let s = String::from_utf8_lossy(&collected);
    // V7: the attach stream is a complete ABSOLUTE repaint, "ESC[?1h ESC=
    // ESC[H ESC[2J ...", WITHOUT ESC[3J. A check for any CSI sequence
    // (`s.contains("\x1b[")`) would be met by any escape sequence, a single
    // colour code say, and would not prove V7. So the test checks the two
    // repaint markers V7 names (on a test host the first chunk started
    // exactly with "\x1b[?1h\x1b=\x1b[H\x1b[2J...") and the sequence V7
    // rules out.
    assert!(
        s.contains("\x1b[H"),
        "erwartet Cursor-Home (ESC[H) als Teil des absoluten Repaints (Spec V7), bekam: {s:?}"
    );
    assert!(
        s.contains("\x1b[2J"),
        "erwartet Bildschirm-Loeschen (ESC[2J) als Teil des absoluten Repaints (Spec V7), bekam: {s:?}"
    );
    assert!(
        !s.contains("\x1b[3J"),
        "ESC[3J (Scrollback-Loeschen) widerspricht V7 (\"absoluter Repaint ... ohne ESC[3J\"), bekam: {s:?}"
    );

    // Without terminal-overrides, ESC[?1049h would be here (spec 2026-07-25
    // §2, V5 and V18). `prepare_server` sets `terminal-overrides
    // ',*:smcup@:rmcup@'`; this test proves that the option takes effect.
    assert!(
        !s.contains("\x1b[?1049h"),
        "Alternate Screen darf nicht aktiviert werden, bekam: {s:?}"
    );

    // Input arrives.
    h.write(b"echo MARKER_XYZ\n").await.unwrap();
    let mut seen = String::new();
    for _ in 0..40 {
        if let Ok(Some(chunk)) =
            tokio::time::timeout(std::time::Duration::from_millis(500), h.data.recv()).await
        {
            seen.push_str(&String::from_utf8_lossy(&chunk));
            if seen.contains("MARKER_XYZ") {
                break;
            }
        }
    }
    assert!(seen.contains("MARKER_XYZ"), "Eingabe kam nicht im Pane an");

    h.close().await;
    c.kill_session(&t, "ab_dd33ee").await.unwrap();
}

#[tokio::test]
async fn resize_reaches_the_remote_pane() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("pty2");
    let own = OwnSocket::new(socket.clone()).unwrap();
    let c = OwnTmuxClient::new(&own);
    c.prepare_server(&t, 10000).await.unwrap();
    c.create_session(&t, "ab_ff44aa", "/tmp").await.unwrap();
    let h = t.open_attach(&own, "ab_ff44aa", 80, 24).await.unwrap();
    h.resize(200, 50).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    // Through `remote::build`, not a raw string literal: every command line
    // for the remote shell must be built there and nowhere else (spec
    // 2026-07-25 §8.2).
    let r = t
        .exec(&remote::build(&[
            "tmux",
            "-L",
            &socket,
            "display",
            "-p",
            "-t",
            "ab_ff44aa",
            "#{window_width}",
        ]))
        .await
        .unwrap();
    assert_eq!(r.stdout.trim(), "200");
    h.close().await;
    c.kill_session(&t, "ab_ff44aa").await.unwrap();
}

/// The most important channel test (spec 2026-07-25 §2, V1 and V2): opens and
/// closes many channels; one more must still open afterwards.
///
/// `CYCLES = 20`, not ten: sshd's default `MaxSessions` is 10 (V1), so ten
/// cycles fail only if practically EVERY channel leaks. A bug that leaks
/// only every second channel would leave five slots free after ten cycles,
/// and the test would stay green. With 20 cycles even a leak on every second
/// channel (10 leaked of 20) fills the whole `MaxSessions` limit. This holds
/// only against a host with that default; the CI runner's sshd allows 100
/// sessions (`.github/workflows/ci.yml`).
///
/// Do not create a NEW session in each cycle and kill it right after: that
/// also kills the `tmux attach` process that carries the SSH channel on the
/// server. The server then cleans up the channel BECAUSE the process dies,
/// not because our client sent `close()`. A `close()` replaced by an
/// ineffective `eof()` or a no-op could then not be told from a real
/// `close()`; the test would be green either way. So ONE session stays alive
/// through all cycles; only the SSH channel is opened and closed in each
/// cycle. The session is ended after that.
#[tokio::test]
async fn closing_frees_the_channel_slot() {
    const CYCLES: u32 = 20;

    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("pty3");
    let own = OwnSocket::new(socket.clone()).unwrap();
    let c = OwnTmuxClient::new(&own);
    c.prepare_server(&t, 10000).await.unwrap();
    let name = "ab_leaktest01";
    c.create_session(&t, name, "/tmp").await.unwrap();

    for _ in 0..CYCLES {
        let h = t.open_attach(&own, name, 80, 24).await.unwrap();
        h.close().await;
    }

    // One more channel must still open, both an exec channel and another PTY
    // channel (both are SSH "session" channels and share sshd's
    // `MaxSessions` count).
    //
    // NO `.unwrap()` on the `exec` result, on purpose: with a leak this call
    // already fails, and an `.unwrap()` would end the test there with a
    // generic panic message, BEFORE the second check (`open_attach`) runs and
    // BEFORE the telling "Spec V2" message below is reached. Instead both
    // results are collected first (so both requests run in any case), then
    // asserted with the telling message.
    let exec_outcome = t.exec(&remote::build(&["echo", "still_alive"])).await;
    let reattach_outcome = t.open_attach(&own, name, 80, 24).await;

    match &exec_outcome {
        Ok(r) => assert_eq!(
            r.stdout.trim(),
            "still_alive",
            "Kanal-Slots wurden nicht freigegeben (Spec V2)"
        ),
        Err(e) => {
            panic!("Kanal-Slots wurden nicht freigegeben (Spec V2): exec fehlgeschlagen: {e:?}")
        }
    }

    match reattach_outcome {
        Ok(h) => h.close().await,
        Err(e) => panic!(
            "Kanal-Slots wurden nicht freigegeben (Spec V2): open_attach fehlgeschlagen: {e:?}"
        ),
    }

    c.kill_session(&t, name).await.unwrap();
}

/// The counterpart of `kill_session_does_not_hit_a_prefix_sibling` (in
/// `tests/integration_tmux.rs`): `open_attach` must not attach to a prefix
/// sibling.
///
/// The check is the sibling's `#{session_attached}`, NOT missing output or an
/// error from `open_attach`: the function only starts the command, and tmux
/// reports the missing match on the channel later. A test on `is_err()` would
/// be green here without knowing anything about the target.
///
/// The positive control at the end is required: without it the test would
/// also be green if the probe always gave 0 (wrong format string, wrong
/// socket), which is exactly when it measures nothing.
#[tokio::test]
async fn open_attach_does_not_hit_a_prefix_sibling() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("b0attach");
    let own = OwnSocket::new(socket.clone()).unwrap();
    let c = OwnTmuxClient::new(&own);
    c.prepare_server(&t, 10000).await.unwrap();

    // `zz_b0attach` (without the 2) is NEVER created, on purpose: the harm
    // happens only with "target absent, sibling present".
    let sibling = "zz_b0attach2".to_string();
    c.create_session(&t, &sibling, "/tmp").await.unwrap();
    assert!(
        c.list_session_names(&t).await.unwrap().contains(&sibling),
        "Vorbedingung: das Praefixgeschwister muss existieren"
    );

    // WITHOUT `=`, on purpose. Measured with tmux 3.4: `display -t` takes a
    // target PANE, for which the `=` is not evaluated; the call then exits 0
    // and prints an EMPTY line instead of failing. Prefix matching is
    // harmless here: no other name on this socket starts with
    // `zz_b0attach2`.
    async fn attached_count(t: &impl Transport, socket: &str, session: &str) -> u32 {
        let out = t
            .exec(&remote::build(&[
                "tmux",
                "-L",
                socket,
                "display",
                "-p",
                "-t",
                session,
                "#{session_attached}",
            ]))
            .await
            .unwrap();
        out.stdout
            .trim()
            .parse()
            .unwrap_or_else(|_| panic!("Sonde lieferte keine Zahl: {:?}", out.stdout))
    }

    let stray = t.open_attach(&own, "zz_b0attach", 80, 24).await;
    let mut attached = 0;
    for _ in 0..6 {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        attached = attached_count(&t, &socket, &sibling).await;
        if attached != 0 {
            break;
        }
    }
    assert_eq!(
        attached, 0,
        "attach auf das NICHT existierende `zz_b0attach` hat sich an \
         `zz_b0attach2` gehaengt -- das `=` im Ziel fehlt. Der Nutzer tippte \
         dann in die Sitzung eines fremden Projekts."
    );
    if let Ok(h) = stray {
        h.close().await;
    }

    // Positive control: the same probe MUST be able to see 1.
    let real = t
        .open_attach(&own, &sibling, 80, 24)
        .await
        .expect("attach auf den exakten Namen muss gehen");
    let mut seen = 0;
    for _ in 0..10 {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        seen = attached_count(&t, &socket, &sibling).await;
        if seen == 1 {
            break;
        }
    }
    assert_eq!(
        seen, 1,
        "die Sonde hat einen echten Attach nicht gesehen -- sie misst nichts, \
         und die Assertion oben ist wertlos"
    );
    real.close().await;

    c.kill_session(&t, &sibling).await.unwrap();
}
