//! The log file through its public entry, in a process of its own: `start`
//! sets a process-wide writer and panic hook, which the unit tests never
//! touch (log file spec 2026-12-19).

use aidevbridge_lib::event_log;

#[test]
fn the_started_log_writes_its_start_line_events_and_panics() {
    let dir = std::env::temp_dir().join(format!("ab_event_log_it_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    event_log::start(&dir);
    // A second start changes nothing: no second `start` line.
    event_log::start(&dir);
    event_log::event(
        "command_failed",
        Some("h4"),
        &[("command", "connect_host"), ("code", "host_unreachable")],
    );
    event_log::event("connected", Some("build-box.example.com"), &[]);
    let panicked = std::thread::spawn(|| panic!("secret detail build-box.example.com")).join();
    assert!(panicked.is_err());

    let text = std::fs::read_to_string(dir.join(event_log::FILE_NAME)).unwrap();
    let bodies: Vec<&str> = text
        .lines()
        .map(|line| line.split_once(' ').unwrap().1)
        .collect();
    assert_eq!(bodies.len(), 4, "{text}");
    assert_eq!(
        bodies[0],
        format!(
            "start version={} os={} arch={}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH
        )
    );
    assert_eq!(
        bodies[1],
        "command_failed host=h4 command=connect_host code=host_unreachable"
    );
    assert_eq!(bodies[2], "connected host=?");
    assert!(
        bodies[3].starts_with("panic at=src-tauri/tests/event_log.rs:"),
        "{}",
        bodies[3]
    );
    assert!(!text.contains("secret") && !text.contains("example.com"));
    let _ = std::fs::remove_dir_all(&dir);
}
