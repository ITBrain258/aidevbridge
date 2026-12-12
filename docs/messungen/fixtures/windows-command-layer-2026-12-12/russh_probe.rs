// Measurement probe of 2026-12-12, kept as a record. It ran as
// src-tauri/tests/zz_local_attach_probe.rs with WCL_RUSSH_HOST, _USER and _KEY
// set, one test at a time, and was not committed there.
// - zz_attach_line is the first version, typed again here from the session;
//   the file it ran from was changed afterwards.
// - zz_exec_leftovers, zz_attach_options and zz_latency_warm ran as they
//   stand here.
// - zz_leftovers_long, zz_concurrent_execs, zz_status_off and
//   zz_control_clamp never ran: the client's memory guard stopped that run
//   during the build. control_hold.py belonged to that run and never ran
//   either.
use aidevbridge_lib::ssh::AuthMethod;
use aidevbridge_lib::transport::{HostSpec, OperationControl, RusshTransport, Transport};
use std::sync::Arc;
use std::time::{Duration, Instant};
mod common;

const NS: &str = "abtest_wcl";

async fn connect() -> Option<RusshTransport> {
    let host = std::env::var("WCL_RUSSH_HOST").ok()?;
    let user = std::env::var("WCL_RUSSH_USER").unwrap();
    let key = std::env::var("WCL_RUSSH_KEY").unwrap();
    let spec = HostSpec {
        hostname: host,
        port: 22,
        user,
    };
    Some(
        RusshTransport::connect(
            &spec,
            Arc::new(common::AcceptAll),
            &AuthMethod::Key {
                path: key.into(),
                passphrase: None,
            },
        )
        .await
        .unwrap(),
    )
}

async fn drain(h: &mut aidevbridge_lib::transport::PtyHandle, quiet_ms: u64, max_ms: u64) -> Vec<u8> {
    let end = Instant::now() + Duration::from_millis(max_ms);
    let mut out = Vec::new();
    while Instant::now() < end {
        match tokio::time::timeout(Duration::from_millis(quiet_ms), h.data.recv()).await {
            Ok(Some(chunk)) => out.extend_from_slice(&chunk),
            _ => break,
        }
    }
    out
}

fn show(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    let s: String = s.chars().take(600).collect();
    format!("{s:?}")
}

async fn run(t: &RusshTransport, line: &str) -> String {
    let r = t.exec(line).await.unwrap();
    format!("code={} out={:?} err={:?}", r.code, r.stdout.trim(), r.stderr.trim())
}

#[tokio::test]
async fn zz_attach_line() {
    let Some(t) = connect().await else { return };
    println!("new: {}", run(&t, &format!("psmux -L {NS} new-session -d -s att1 -x 120 -y 30")).await);

    let started = Instant::now();
    let pending = t
        .open_attach_pending(
            format!("psmux -L {NS} attach -t =att1"),
            120,
            30,
            OperationControl::new(Duration::from_secs(15)),
            None,
        )
        .await
        .unwrap();
    let mut h = pending.confirm();
    let first = tokio::time::timeout(Duration::from_secs(10), h.data.recv())
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    println!("first_chunk_ms={}", started.elapsed().as_millis());
    let mut paint = first.clone();
    paint.extend(drain(&mut h, 600, 4000).await);
    let s = String::from_utf8_lossy(&paint);
    println!("paint_bytes={} first_chunk={}", paint.len(), show(&first));
    for (name, seq) in [
        ("home ESC[H", "\x1b[H"),
        ("clear ESC[2J", "\x1b[2J"),
        ("scrollback ESC[3J", "\x1b[3J"),
        ("alt screen ESC[?1049h", "\x1b[?1049h"),
        ("mouse 1000h", "\x1b[?1000h"),
        ("mouse 1002h", "\x1b[?1002h"),
        ("mouse 1003h", "\x1b[?1003h"),
        ("mouse sgr 1006h", "\x1b[?1006h"),
        ("bracketed paste 2004h", "\x1b[?2004h"),
        ("focus 1004h", "\x1b[?1004h"),
        ("title OSC 0/2", "\x1b]"),
    ] {
        println!("paint contains {name}: {}", s.contains(seq));
    }
    let before_escape: String = s.split('\x1b').next().unwrap_or("").to_string();
    println!("text before first escape: {before_escape:?}");
    println!("clients: {}", run(&t, &format!("psmux -L {NS} list-clients -F \"#{{client_width}}x#{{client_height}} #{{client_termname}}\"")).await);
    println!("window: {}", run(&t, &format!("psmux -L {NS} display-message -p -t =att1 \"#{{window_width}}x#{{window_height}} mouse=#{{mouse}}\"")).await);

    let started = Instant::now();
    h.resize(100, 40).await.unwrap();
    let after = drain(&mut h, 600, 4000).await;
    println!("resize_repaint_bytes={} ms={} has_home={}", after.len(), started.elapsed().as_millis(), String::from_utf8_lossy(&after).contains("\x1b[H"));
    println!("window after resize: {}", run(&t, &format!("psmux -L {NS} display-message -p -t =att1 \"#{{window_width}}x#{{window_height}}\"")).await);

    h.write(b"echo MARKER_WCL\r").await.unwrap();
    let echoed = drain(&mut h, 800, 5000).await;
    println!("input echoed: {}", String::from_utf8_lossy(&echoed).contains("MARKER_WCL"));

    // A wheel-up in SGR encoding, then the pane's mode.
    h.write(b"\x1b[<64;10;5M").await.unwrap();
    let _ = drain(&mut h, 600, 2000).await;
    println!("after wheel: {}", run(&t, &format!("psmux -L {NS} display-message -p -t =att1 \"in_mode=#{{pane_in_mode}} mode=#{{pane_mode}}\"")).await);
    h.write(b"q").await.unwrap();
    let _ = drain(&mut h, 400, 1500).await;

    let started = Instant::now();
    println!("detach: {}", run(&t, &format!("psmux -L {NS} detach-client -s =att1")).await);
    let tail = drain(&mut h, 800, 3000).await;
    let closed = tokio::time::timeout(Duration::from_secs(5), h.closed()).await.is_ok();
    println!("closed_after_detach={closed} ms={} tail={}", started.elapsed().as_millis(), show(&tail));
    println!("clients after detach: {}", run(&t, &format!("psmux -L {NS} list-clients")).await);

    // Attach again, then drop the whole connection while attached.
    let pending = t
        .open_attach_pending(format!("psmux -L {NS} attach -t =att1"), 120, 30, OperationControl::new(Duration::from_secs(15)), None)
        .await
        .unwrap();
    let mut h2 = pending.confirm();
    let _ = drain(&mut h2, 600, 3000).await;
    t.abort();
    drop(h2);
    tokio::time::sleep(Duration::from_secs(3)).await;
    let t2 = connect().await.unwrap();
    println!("clients after drop: {}", run(&t2, &format!("psmux -L {NS} list-clients")).await);
    println!("attach processes after drop: {}", run(&t2, "powershell -NoProfile -Command \"@(Get-CimInstance Win32_Process -Filter \\\"Name='psmux.exe'\\\" | Where-Object { $_.CommandLine -like '*attach -t =att1*' }).Count\"").await);
    println!("kill: {}", run(&t2, &format!("psmux -L {NS} kill-session -t =att1")).await);
}

async fn count(pattern: &str) -> String {
    let t = connect().await.unwrap();
    run(&t, &format!("powershell -NoProfile -Command \"@(Get-CimInstance Win32_Process -Filter \\\"Name='PING.EXE'\\\" | Where-Object {{ $_.CommandLine -like '*{pattern}*' }}).Count\"")).await
}

#[tokio::test]
async fn zz_exec_leftovers() {
    let t = connect().await.unwrap();
    let started = Instant::now();
    let r = t
        .exec_controlled("ping -n 61 127.0.0.1", OperationControl::new(Duration::from_secs(2)))
        .await;
    println!("deadline exec: {:?} after {} ms", r.map(|r| r.code), started.elapsed().as_millis());
    println!("usable after timeout: {}", t.is_usable());
    tokio::time::sleep(Duration::from_secs(3)).await;
    println!("ping left after deadline, connection still open: {}", count("-n 61").await);
    drop(t);
    tokio::time::sleep(Duration::from_secs(2)).await;
    println!("ping left after that connection closed: {}", count("-n 61").await);

    let t = connect().await.unwrap();
    let r = t
        .exec_controlled(
            "powershell -NoProfile -NonInteractive -Command \"& ping -n 62 127.0.0.1\"",
            OperationControl::new(Duration::from_secs(3)),
        )
        .await;
    println!("deadline exec under powershell: {:?}", r.map(|r| r.code));
    tokio::time::sleep(Duration::from_secs(3)).await;
    println!("ping left under powershell, connection open: {}", count("-n 62").await);
    drop(t);
    tokio::time::sleep(Duration::from_secs(2)).await;
    println!("ping left under powershell, connection closed: {}", count("-n 62").await);

    let t2 = Arc::new(connect().await.unwrap());
    let t2c = t2.clone();
    let pending = tokio::spawn(async move {
        let _ = t2c
            .exec_controlled("ping -n 63 127.0.0.1", OperationControl::new(Duration::from_secs(30)))
            .await;
    });
    tokio::time::sleep(Duration::from_secs(2)).await;
    println!("ping 63 running before drop: {}", count("-n 63").await);
    t2.abort();
    pending.abort();
    drop(t2);
    tokio::time::sleep(Duration::from_secs(3)).await;
    println!("ping left after connection drop: {}", count("-n 63").await);
}

#[tokio::test]
async fn zz_attach_options() {
    let t = connect().await.unwrap();
    println!("new: {}", run(&t, &format!("psmux -L {NS} new-session -d -s att2 -x 120 -y 30")).await);
    println!("set overrides: {}", run(&t, &format!("psmux -L {NS} set -t att2 -ga terminal-overrides \",*:smcup@:rmcup@\"")).await);
    println!("set status: {}", run(&t, &format!("psmux -L {NS} set -t att2 -g status off")).await);
    println!("show: {}", run(&t, &format!("psmux -L {NS} show -t att2 -g terminal-overrides")).await);
    let pending = t
        .open_attach_pending(format!("psmux -L {NS} attach -t =att2"), 120, 30, OperationControl::new(Duration::from_secs(15)), None)
        .await
        .unwrap();
    let mut h = pending.confirm();
    let paint = drain(&mut h, 600, 4000).await;
    let s = String::from_utf8_lossy(&paint);
    println!("with overrides: alt screen {} / 9001h {} / mouse 1000h {}", s.contains("\x1b[?1049h"), s.contains("\x1b[?9001h"), s.contains("\x1b[?1000h"));
    println!("window: {}", run(&t, &format!("psmux -L {NS} display-message -p -t =att2 \"#{{window_width}}x#{{window_height}}\"")).await);
    println!("clients: {}", run(&t, &format!("psmux -L {NS} list-clients -F \"#{{client_name}}|#{{client_tty}}|#{{client_pid}}|#{{session_name}}\"")).await);
    let started = Instant::now();
    println!("detach -s att2: {}", run(&t, &format!("psmux -L {NS} detach-client -s att2")).await);
    let tail = drain(&mut h, 800, 3000).await;
    let closed = tokio::time::timeout(Duration::from_secs(5), h.closed()).await.is_ok();
    println!("closed={closed} ms={} tail={}", started.elapsed().as_millis(), show(&tail));
    println!("clients after: {}", run(&t, &format!("psmux -L {NS} list-clients")).await);
    println!("kill: {}", run(&t, &format!("psmux -L {NS} kill-session -t =att2")).await);
}

fn ps(script: &str) -> String {
    use base64::Engine;
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    format!(
        "powershell -NoProfile -NonInteractive -EncodedCommand {}",
        base64::engine::general_purpose::STANDARD.encode(utf16)
    )
}

async fn timed(t: &RusshTransport, label: &str, line: &str, reps: usize) {
    let mut ms = Vec::new();
    let mut last = String::new();
    for _ in 0..reps {
        let started = Instant::now();
        let r = t.exec(line).await.unwrap();
        ms.push(started.elapsed().as_secs_f64() * 1000.0);
        last = format!("code={} out_len={} out_head={:?} err={:?}", r.code, r.stdout.len(), r.stdout.chars().take(40).collect::<String>(), r.stderr.chars().take(120).collect::<String>());
    }
    let first = ms[0];
    let mut rest = ms[1..].to_vec();
    rest.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let median = rest[rest.len() / 2];
    println!("{label}: first={first:.0} ms, median of rest={median:.0} ms, min={:.0}, max={:.0} ({last})", rest[0], rest[rest.len() - 1]);
}

const PANES: &str = "P|#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_active}|#{pane_dead}|#{pane_current_command}|#{pane_title}";
const LIST: &str = "L|#{pid}|#{start_time}|#{session_id}|#{session_name}";

fn start(file: &str, args: &str) -> String {
    format!(
        "$psi=New-Object Diagnostics.ProcessStartInfo;$psi.FileName='{file}';$psi.Arguments='{}';\
         $psi.UseShellExecute=$false;$psi.RedirectStandardOutput=$true;\
         $p=[Diagnostics.Process]::Start($psi);$o=$p.StandardOutput.ReadToEnd();$p.WaitForExit();\
         [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($o)));[Console]::Out.Write(\"`n\")",
        args.replace('\'', "''")
    )
}

#[tokio::test]
async fn zz_latency_warm() {
    let t = connect().await.unwrap();
    let reps = 11;
    timed(&t, "empty exec (cmd: rem)", "rem", reps).await;
    timed(&t, "cmd.exe /c ver", "cmd.exe /c ver", reps).await;
    timed(&t, "uname -sr (Git usr/bin)", "uname -sr", reps).await;
    timed(&t, "psmux -V", "psmux -V", reps).await;
    let panes = format!("psmux -L {NS} list-panes -s -t =s1 -F \"{PANES}\"");
    timed(&t, "B: list-panes via cmd", &panes, reps).await;
    let list = format!("psmux -L {NS} list-sessions -F \"{LIST}\"");
    timed(&t, "B: list-sessions via cmd", &list, reps).await;
    timed(&t, "A: powershell, empty", &ps("exit 0"), reps).await;
    let one = start("psmux", &format!("-L {NS} list-panes -s -t =s1 -F \"{PANES}\""));
    timed(&t, "A2: powershell, one psmux via ProcessStartInfo", &ps(&one), reps).await;
    for n in [1usize, 4, 8] {
        let mut script = start("psmux", &format!("-L {NS} list-sessions -F \"{LIST}\""));
        for i in 1..=n {
            script.push(';');
            script.push_str(&start("psmux", &format!("-L {NS} list-panes -s -t =s{i} -F \"{PANES}\"")));
        }
        timed(&t, &format!("C: one powershell per round, {n} sessions ({} psmux calls)", n + 1), &ps(&script), 5).await;
        let started = Instant::now();
        for _ in 0..3 {
            t.exec(&list).await.unwrap();
            for i in 1..=n {
                t.exec(&format!("psmux -L {NS} list-panes -s -t =s{i} -F \"{PANES}\"")).await.unwrap();
            }
        }
        println!("B: round via cmd execs, {n} sessions: {:.0} ms", started.elapsed().as_secs_f64() * 1000.0 / 3.0);
    }
    timed(&t, "claude agents --json via cmd", "claude agents --json", 5).await;
    timed(&t, "process table via CIM", &ps("Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" } | Out-Null"), 5).await;
    timed(&t, "process table via CIM, warm inside one powershell (3rd of 3)", &ps("1..2 | % { Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | Out-Null }; (Measure-Command { Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | Out-Null }).TotalMilliseconds"), 3).await;
}


async fn count_n(n: u32) -> String {
    let t = connect().await.unwrap();
    let r = t.exec(&format!("powershell -NoProfile -Command \"@(Get-CimInstance Win32_Process -Filter \\\"Name='PING.EXE'\\\" | Where-Object {{ $_.CommandLine -like '*-n {n} *' }}).Count\"")).await.unwrap();
    r.stdout.trim().to_string()
}

#[tokio::test]
async fn zz_leftovers_long() {
    // (a) The exec ends normally and leaves a background child.
    let t = connect().await.unwrap();
    let r = t.exec("start \"\" /b ping -n 601 127.0.0.1").await;
    println!("(a) exec with background child: {:?}", r.map(|r| r.code));
    drop(t);
    // (b) Deadline, the connection stays open.
    let tb = connect().await.unwrap();
    let r = tb.exec_controlled("ping -n 602 127.0.0.1", OperationControl::new(Duration::from_secs(2))).await;
    println!("(b) deadline exec: {:?}", r.map(|r| r.code));
    // (c) The connection drops while the child runs.
    let tc = Arc::new(connect().await.unwrap());
    let tcc = tc.clone();
    let pending = tokio::spawn(async move {
        let _ = tcc.exec_controlled("ping -n 603 127.0.0.1", OperationControl::new(Duration::from_secs(300))).await;
    });
    tokio::time::sleep(Duration::from_secs(2)).await;
    tc.abort();
    pending.abort();
    drop(tc);
    let started = Instant::now();
    for wait in [5u64, 30, 90, 150] {
        let target = Duration::from_secs(wait);
        if let Some(rest) = target.checked_sub(started.elapsed()) {
            tokio::time::sleep(rest).await;
        }
        println!("+{wait}s: (a) {} (b) {} (c) {}  [b's connection still open: {}]", count_n(601).await, count_n(602).await, count_n(603).await, tb.is_usable());
    }
    let t = connect().await.unwrap();
    let r = t.exec("powershell -NoProfile -Command \"Get-CimInstance Win32_Process -Filter \\\"Name='PING.EXE'\\\" | Where-Object { $_.CommandLine -match '-n 60[123] ' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }\"").await.unwrap();
    println!("stopped: {:?}", r.stdout.trim());
    drop(tb);
}

#[tokio::test]
async fn zz_concurrent_execs() {
    let t = Arc::new(connect().await.unwrap());
    for n in [1usize, 4, 8] {
        let mut lines = vec![format!("psmux -L {NS} list-sessions -F \"{LIST}\"")];
        for i in 1..=n {
            lines.push(format!("psmux -L {NS} list-panes -s -t =s{i} -F \"{PANES}\""));
        }
        let mut times = Vec::new();
        let mut failures = 0;
        for _ in 0..3 {
            let started = Instant::now();
            let mut set = tokio::task::JoinSet::new();
            for line in lines.clone() {
                let t = t.clone();
                set.spawn(async move { t.exec(&line).await.map(|r| r.code) });
            }
            while let Some(r) = set.join_next().await {
                if !matches!(r, Ok(Ok(0))) {
                    failures += 1;
                }
            }
            times.push(started.elapsed().as_millis());
        }
        println!("{} psmux execs at once on one connection: {:?} ms, failures {failures}", n + 1, times);
    }
}

#[tokio::test]
async fn zz_status_off() {
    let t = connect().await.unwrap();
    println!("new: {}", run(&t, &format!("psmux -L {NS} new-session -d -s att3 -x 120 -y 30")).await);
    println!("set status off: {}", run(&t, &format!("psmux -L {NS} set -t att3 -g status off")).await);
    println!("show status: {}", run(&t, &format!("psmux -L {NS} show -t att3 -g status")).await);
    println!("show status (session): {}", run(&t, &format!("psmux -L {NS} show -t att3 status")).await);
    println!("display status: {}", run(&t, &format!("psmux -L {NS} display-message -p -t =att3 \"status=#{{status}} #{{window_width}}x#{{window_height}}\"")).await);
    let mut h = t
        .open_attach_pending(format!("psmux -L {NS} attach -t =att3"), 120, 30, OperationControl::new(Duration::from_secs(15)), None)
        .await
        .unwrap()
        .confirm();
    let paint = drain(&mut h, 600, 4000).await;
    let s = String::from_utf8_lossy(&paint);
    println!("paint has [att3]: {} / has row 30 cursor ESC[30;1H: {}", s.contains("[att3]"), s.contains("\x1b[30;1H"));
    println!("window attached: {}", run(&t, &format!("psmux -L {NS} display-message -p -t =att3 \"status=#{{status}} #{{window_width}}x#{{window_height}}\"")).await);
    println!("detach: {}", run(&t, &format!("psmux -L {NS} detach-client -s att3")).await);
    let _ = tokio::time::timeout(Duration::from_secs(5), h.closed()).await;
    // The same with -g on before attach, for comparison.
    println!("kill: {}", run(&t, &format!("psmux -L {NS} kill-session -t =att3")).await);
}

#[tokio::test]
async fn zz_control_clamp() {
    let t = connect().await.unwrap();
    println!("clients of s5 before: {}", run(&t, &format!("psmux -L {NS} list-clients -t =s5 -F \"#{{client_width}}x#{{client_height}} control=#{{client_control_mode}}\"")).await);
    let mut h = t
        .open_attach_pending(format!("psmux -L {NS} attach -t =s5"), 160, 50, OperationControl::new(Duration::from_secs(15)), None)
        .await
        .unwrap()
        .confirm();
    let _ = drain(&mut h, 600, 3000).await;
    println!("clients of s5 attached: {}", run(&t, &format!("psmux -L {NS} list-clients -t =s5 -F \"#{{client_width}}x#{{client_height}} control=#{{client_control_mode}}\"")).await);
    println!("window of s5 with a 160x50 pty: {}", run(&t, &format!("psmux -L {NS} display-message -p -t =s5 \"#{{window_width}}x#{{window_height}} window-size=#{{window-size}}\"")).await);
    println!("detach: {}", run(&t, &format!("psmux -L {NS} detach-client -s s5")).await);
    let _ = tokio::time::timeout(Duration::from_secs(5), h.closed()).await;
}
