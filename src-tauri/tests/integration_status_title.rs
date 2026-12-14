// The title source against a real host with dummy agents: a copy of the
// shell under the name `codex`, the title set with OSC 2. Checks the read
// script itself (tmux, /proc/<pid>/exe or on a Mac lsof, the awk filter of
// the Codex settings), not only its parser. A socket of its own; nothing is written
// outside a temporary folder of its own.
use aidevbridge_lib::platform::ProcessFacts;
use aidevbridge_lib::remote;
use aidevbridge_lib::status::title::{details_command, pane_status, parse_details, CodexTitle};
use aidevbridge_lib::status::StatusKind;
use aidevbridge_lib::tmux::inventory::PaneId;
use aidevbridge_lib::tmux::{OwnSocket, TmuxSocket};
use aidevbridge_lib::transport::Transport;
mod common;

/// Starts `sh -c <body>` in a new session; `$1` is a temporary folder of its
/// own, removed again when the pane ends.
async fn start(t: &dyn Transport, socket: &str, name: &str, dir: &str, body: &str) {
    let script = format!("trap 'rm -rf \"$1\"' EXIT HUP TERM\n{body}\nwait");
    let r = t
        .exec(&remote::build(&[
            "tmux",
            "-L",
            socket,
            "new-session",
            "-d",
            "-s",
            name,
            "-x",
            "80",
            "-y",
            "24",
            "sh",
            "-c",
            &script,
            "sh",
            dir,
        ]))
        .await
        .unwrap();
    assert_eq!(r.code, 0, "new-session {name}: {}", r.stderr);
}

async fn sh(t: &dyn Transport, script: &str) -> String {
    let r = t.exec(&remote::build(&["sh", "-c", script])).await.unwrap();
    assert_eq!(r.code, 0, "{script}: {}", r.stderr);
    r.stdout
}

/// The session's pane and start process, once `want` processes run below its
/// shell (children and grandchildren together).
async fn pane_of(t: &dyn Transport, socket: &str, name: &str, want: usize) -> (PaneId, u32) {
    // The children of a process, from `/proc` or, on a Mac, from `ps`.
    let kids = match common::live_test_process_facts() {
        ProcessFacts::Proc => "kids() { cat /proc/$1/task/*/children 2>/dev/null; }",
        ProcessFacts::Ps => {
            "kids() { ps -A -o pid=,ppid= | awk -v p=\"$1\" '$2 == p { print $1 }'; }"
        }
    };
    for _ in 0..50 {
        let out = sh(
            t,
            &format!(
                // `=name` alone matches no pane; `=name:` does (3.3a, 3.6).
                "{kids}\n\
                 set -- $(tmux -L '{socket}' display-message -p -t '={name}:' '#{{pane_id}} #{{pane_pid}}')\n\
                 n=0\n\
                 for c in $(kids $2); do\n\
                   n=$((n+1)); for g in $(kids $c); do n=$((n+1)); done\n\
                 done\n\
                 echo $1 $2 $n"
            ),
        )
        .await;
        let mut parts = out.split_whitespace();
        let pane = parts
            .next()
            .and_then(|p| p.strip_prefix('%'))
            .unwrap()
            .parse()
            .unwrap();
        let pid = parts.next().unwrap().parse().unwrap();
        let count: usize = parts.next().unwrap().parse().unwrap();
        if count >= want {
            return (PaneId(pane), pid);
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    panic!("{name}: Attrappe startete nicht");
}

#[tokio::test]
async fn the_title_counts_only_below_an_agent_executable_and_within_codex_settings() {
    let Some(t) = common::connect_test_host().await else {
        return;
    };
    let socket = common::test_socket_for("title");
    // Leftovers of an aborted run on the own socket.
    sh(
        &t,
        &format!("tmux -L '{socket}' kill-server 2>/dev/null; true"),
    )
    .await;
    let base = sh(&t, "mktemp -d /tmp/abtitle.XXXXXX").await;
    let base = base.trim();
    let dirs: Vec<String> = (1..=5).map(|i| format!("{base}/s{i}")).collect();
    sh(&t, &format!("mkdir {}", dirs.join(" "))).await;
    let title = |text: &str| format!("printf '\\033]2;%s\\033\\\\' '{text}'");
    // The dummy is a copy of the shell. `sleep` does not work: on Ubuntu
    // 26.04 it is a name of the multicall program `coreutils`, which aborts
    // when called as `codex`. `; :` keeps the shell itself alive while
    // `sleep` runs, so the process named `codex` stays.
    // On macOS `/bin/sh` only starts bash or zsh, so its copy would run as
    // `/bin/bash`; there the dummy is a copy of bash itself. macOS kills a
    // copy of its own programs outside their folder (exit 137, measured on
    // macOS 26.7), unless the copy is signed again ad hoc.
    let agent = |name: &str| match common::live_test_process_facts() {
        ProcessFacts::Proc => format!("cp \"$(command -v sh)\" \"$1/{name}\""),
        ProcessFacts::Ps => {
            format!("cp /bin/bash \"$1/{name}\" && codesign -f -s - \"$1/{name}\" 2>/dev/null")
        }
    };
    let run_codex = "\"$1/codex\" -c 'sleep 120; :' &";

    // 1: Codex right below the shell, working.
    start(
        &t,
        &socket,
        "ab_t1",
        &dirs[0],
        &format!(
            "{}\n{}\n{run_codex}",
            agent("codex"),
            title("⠸ m1-thread | m1-project")
        ),
    )
    .await;
    // 2: Codex as npm installs it: `node` with `codex` below it, waiting for
    // an approval.
    start(
        &t,
        &socket,
        "ab_t2",
        &dirs[1],
        &format!(
            "{}; {}\n{}\n\"$1/node\" -c '\"$0/codex\" -c \"sleep 120; :\" & wait' \"$1\" &",
            agent("node"),
            agent("codex"),
            title("[ ! ] Action Required | m1-thread | m1-project")
        ),
    )
    .await;
    // 3: the same title without an agent below it does not count.
    start(
        &t,
        &socket,
        "ab_t3",
        &dirs[2],
        &format!("{}\nsleep 120 &", title("⠸ m1-thread | m1-project")),
    )
    .await;
    // 4: Codex with a title longer than the app reads.
    let long = format!("{} | m1-project", "x".repeat(1100));
    start(
        &t,
        &socket,
        "ab_t4",
        &dirs[3],
        &format!("{}\n{}\n{run_codex}", agent("codex"), title(&long)),
    )
    .await;
    // 5: a shell script named `codex`. Its comm is `codex`, its exe the
    // shell: not Codex, even with a Codex title.
    start(
        &t,
        &socket,
        "ab_t5",
        &dirs[4],
        &format!(
            "printf '#!/bin/sh\\nsleep 120\\n' > \"$1/codex\"; chmod +x \"$1/codex\"\n{}\n\"$1/codex\" &",
            title("⠸ m1-thread | m1-project")
        ),
    )
    .await;

    let panes = [
        pane_of(&t, &socket, "ab_t1", 2).await,
        pane_of(&t, &socket, "ab_t2", 2).await,
        pane_of(&t, &socket, "ab_t3", 1).await,
        pane_of(&t, &socket, "ab_t4", 2).await,
        pane_of(&t, &socket, "ab_t5", 2).await,
    ];
    let read = |prefix: String| {
        let command = details_command(
            &TmuxSocket::own(&OwnSocket::new(socket.clone()).unwrap()),
            &panes,
            common::live_test_process_facts(),
        )
        .unwrap();
        let t = &t;
        async move {
            let r = t.exec(&format!("{prefix}{command}")).await.unwrap();
            assert_eq!(r.code, 0, "{}", r.stderr);
            r.stdout
        }
    };

    // Without settings of its own (`CODEX_HOME` is an empty folder, so
    // `~/.codex/config.toml` is not read): the default, as long as the host
    // has no /etc/codex/config.toml with `tui` keys for the title (true on
    // the test VMs).
    let codex_home = format!("{base}/codex-home");
    sh(&t, &format!("mkdir {codex_home}")).await;
    let stdout = read(format!("export CODEX_HOME={codex_home}; ")).await;
    let details = parse_details(&stdout);
    let status = |i: usize| pane_status(&details[&panes[i].0]).map(|(kind, _)| kind);
    assert_eq!(details[&panes[0].0].codex, CodexTitle::Full);
    assert_eq!(status(0), Some(StatusKind::Busy));
    assert_eq!(status(1), Some(StatusKind::Waiting));
    assert_eq!(
        status(2),
        None,
        "Titel ohne Agent: {:?}",
        details[&panes[2].0]
    );
    assert_eq!(details[&panes[3].0].title, None);
    assert_eq!(status(3), Some(StatusKind::Unknown));
    assert_eq!(status(4), None, "{:?}", details[&panes[4].0]);
    assert!(!details[&panes[4].0].children[0].ends_with("/codex"));
    assert!(details[&panes[0].0].children[0].ends_with("/s1/codex"));

    // With settings: the awk filter lets only the `tui` keys through, nothing
    // from other tables.
    sh(
        &t,
        &format!(
            "printf '%s\\n' 'model = \"m\"' '[mcp_servers.x.env]' 'TOKEN = \"m1-geheim\"' \
             '[tui]' 'animations = false' '[notice]' 'x = 1' > {codex_home}/config.toml"
        ),
    )
    .await;
    let stdout = read(format!("export CODEX_HOME={codex_home}; ")).await;
    let k_lines: Vec<&str> = stdout.lines().filter(|l| l.starts_with("K ")).collect();
    assert_eq!(k_lines.len(), 1, "{stdout}");
    let filtered = String::from_utf8(
        (2..k_lines[0].len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&k_lines[0][i..i + 2], 16).unwrap())
            .collect(),
    )
    .unwrap();
    assert_eq!(filtered, "[tui]\nanimations = false\n");
    let details = parse_details(&stdout);
    let status = |i: usize| pane_status(&details[&panes[i].0]).map(|(kind, _)| kind);
    assert_eq!(details[&panes[0].0].codex, CodexTitle::NoProgress);
    assert_eq!(status(0), Some(StatusKind::Unknown));
    assert_eq!(status(1), Some(StatusKind::Waiting));

    sh(
        &t,
        &format!("tmux -L '{socket}' kill-server; rm -rf {base}"),
    )
    .await;
}
