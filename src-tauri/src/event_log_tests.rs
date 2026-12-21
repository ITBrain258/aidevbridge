use super::*;

fn tmpdir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("ab_event_log_{}_{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    d
}

fn line<'a>(
    name: &'static str,
    host: Option<&'a str>,
    fields: &'a [(&'static str, &'static str)],
) -> Line<'a> {
    Line {
        name,
        host: host.map(host_id_or_unknown),
        fields,
        at: None,
    }
}

fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

/// A fixed clock: 2026-12-19T14:03:22.123Z.
fn clock() -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(1_797_689_002_123)
}

#[test]
fn the_time_is_utc_with_milliseconds() {
    assert_eq!(utc_timestamp(clock()), "2026-12-19T14:03:22.123Z");
    assert_eq!(utc_timestamp(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
    // A leap day and the last second of a year.
    assert_eq!(
        utc_timestamp(UNIX_EPOCH + Duration::from_secs(1_709_164_800)),
        "2024-02-29T00:00:00.000Z"
    );
    assert_eq!(
        utc_timestamp(UNIX_EPOCH + Duration::from_secs(1_798_761_599)),
        "2026-12-31T23:59:59.000Z"
    );
    // A clock before 1970 gives the start of 1970 instead of failing.
    assert_eq!(
        utc_timestamp(UNIX_EPOCH - Duration::from_secs(5)),
        "1970-01-01T00:00:00.000Z"
    );
}

/// §3.2: a host is written only in the exact form of a host ID, so a host
/// name, an address, a path or a user name reads `?`.
#[test]
fn only_the_exact_forms_of_a_host_id_are_written() {
    for id in [
        "h0",
        "h17",
        "h18446744073709551615",
        "host_0123456789abcdef",
    ] {
        assert_eq!(host_id_or_unknown(id), id);
    }
    for id in [
        "",
        "h",
        "h1a",
        "h-1",
        "h123456789012345678901",
        "host_0123456789ABCDEF",
        "host_0123456789abcde",
        "host_0123456789abcdef0",
        "build-box.example.com",
        "192.0.2.10",
        "home",
        "user@build-box",
        "C:\\Users\\name",
        "/home/name",
        "h1 code=forged",
        "h1\nforged",
    ] {
        assert_eq!(host_id_or_unknown(id), "?", "{id:?}");
    }
}

#[test]
fn a_panic_location_keeps_the_path_in_the_repository_and_of_others_the_name() {
    assert_eq!(
        source_location("src-tauri/src/commands/inventory.rs", 42),
        "src-tauri/src/commands/inventory.rs:42"
    );
    assert_eq!(
        source_location("src-tauri\\src\\tmux\\inventory.rs", 42),
        "src-tauri/src/tmux/inventory.rs:42"
    );
    assert_eq!(
        source_location("C:\\Users\\name\\.cargo\\registry\\src\\x\\lib.rs", 7),
        "lib.rs:7"
    );
    assert_eq!(source_location("\\\\server\\name\\lib.rs", 7), "lib.rs:7");
    assert_eq!(source_location("/home/name/src/lib.rs", 7), "lib.rs:7");
    assert_eq!(source_location("/home/name/odd file.rs", 3), "?:3");
    assert_eq!(source_location("", 1), "?:1");
}

#[test]
fn a_line_is_the_time_the_event_and_its_fields() {
    let dir = tmpdir("line");
    let mut writer = Writer::new(&dir);
    let fields = [("command", "connect_host"), ("code", "host_unreachable")];
    writer.write(
        &line("command_failed", Some("h3"), &fields),
        Instant::now(),
        clock(),
    );
    writer.write(
        &line("command_failed", Some("build-box"), &fields),
        Instant::now(),
        clock(),
    );
    assert_eq!(
        read(&dir.join(FILE_NAME)),
        "2026-12-19T14:03:22.123Z command_failed host=h3 command=connect_host code=host_unreachable\n\
         2026-12-19T14:03:22.123Z command_failed host=? command=connect_host code=host_unreachable\n"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// §3.4: the same line at most once a minute; the next one written carries
/// the number left out. Another host or code is another line.
#[test]
fn a_repeated_line_is_written_once_a_minute_with_the_count_left_out() {
    let dir = tmpdir("repeat");
    let mut writer = Writer::new(&dir);
    let fields = [("command", "poll_status"), ("code", "control_unavailable")];
    let start = Instant::now();
    for second in 0..30 {
        writer.write(
            &line("command_failed", Some("h1"), &fields),
            start + Duration::from_secs(second),
            clock(),
        );
    }
    writer.write(&line("command_failed", Some("h2"), &fields), start, clock());
    writer.write(
        &line("command_failed", Some("h1"), &fields),
        start + REPEAT_WINDOW,
        clock(),
    );
    writer.write(
        &line("command_failed", Some("h1"), &fields),
        start + REPEAT_WINDOW * 2,
        clock(),
    );
    let text = read(&dir.join(FILE_NAME));
    let bodies: Vec<&str> = text.lines().map(|l| l.split_once(' ').unwrap().1).collect();
    assert_eq!(
        bodies,
        [
            "command_failed host=h1 command=poll_status code=control_unavailable",
            "command_failed host=h2 command=poll_status code=control_unavailable",
            "command_failed host=h1 command=poll_status code=control_unavailable repeated=29",
            "command_failed host=h1 command=poll_status code=control_unavailable",
        ]
    );
    let _ = fs::remove_dir_all(&dir);
}

const FAILED: [(&str, &str); 2] = [("command", "poll_status"), ("code", "control_unavailable")];

fn failed(host: &str) -> Line<'_> {
    line("command_failed", Some(host), &FAILED)
}

fn bodies(path: &Path) -> Vec<String> {
    read(path)
        .lines()
        .map(|l| l.split_once(' ').unwrap().1.to_string())
        .collect()
}

/// Past 256 remembered lines, those older than a minute are forgotten, and
/// if all are younger, all.
#[test]
fn the_remembered_lines_stay_bounded() {
    let dir = tmpdir("bounded");
    let mut writer = Writer::new(&dir);
    let start = Instant::now();
    let ids: Vec<String> = (0..MAX_REMEMBERED).map(|n| format!("h{n}")).collect();
    for id in &ids[..MAX_REMEMBERED - 1] {
        writer.write(&failed(id), start, clock());
    }
    writer.write(
        &failed(&ids[MAX_REMEMBERED - 1]),
        start + Duration::from_secs(30),
        clock(),
    );
    assert_eq!(writer.seen.len(), MAX_REMEMBERED);
    // The old ones go, the one from 31 s before stays.
    writer.write(&failed("h9000"), start + Duration::from_secs(61), clock());
    assert_eq!(writer.seen.len(), 2);
    // All younger than a minute: all go.
    let later = start + Duration::from_secs(200);
    for n in 0..MAX_REMEMBERED + 1 {
        writer.write(&failed(&format!("h{}", 10_000 + n)), later, clock());
    }
    assert!(writer.seen.len() <= MAX_REMEMBERED);
    assert_eq!(
        read(&dir.join(FILE_NAME)).lines().count(),
        2 * MAX_REMEMBERED + 2
    );
    let _ = fs::remove_dir_all(&dir);
}

/// §3.4: only the failures a poll repeats are held back. A change of state
/// is written every time, so the last line is the last state.
#[test]
fn a_change_of_state_is_never_held_back() {
    let dir = tmpdir("states");
    let mut writer = Writer::new(&dir);
    let start = Instant::now();
    for (second, state) in [(0, "degraded"), (5, "ready"), (10, "degraded")] {
        let fields = [("state", state)];
        writer.write(
            &line("control_state", Some("h1"), &fields),
            start + Duration::from_secs(second),
            clock(),
        );
    }
    writer.write(&line("transport_lost", Some("h1"), &[]), start, clock());
    writer.write(&line("transport_lost", Some("h1"), &[]), start, clock());
    assert_eq!(
        bodies(&dir.join(FILE_NAME)),
        [
            "control_state host=h1 state=degraded",
            "control_state host=h1 state=ready",
            "control_state host=h1 state=degraded",
            "transport_lost host=h1",
            "transport_lost host=h1",
        ]
    );
    assert!(writer.seen.is_empty());
    let _ = fs::remove_dir_all(&dir);
}

/// §3.5: a line that did not reach the file does not hold back the next
/// one, and the next one counts it.
#[test]
fn a_line_that_failed_to_write_is_retried_and_counted() {
    let dir = tmpdir("retry");
    let current = dir.join(FILE_NAME);
    let mut writer = Writer::new(&dir);
    let start = Instant::now();
    // A folder where the file should be: it cannot be opened.
    fs::create_dir_all(&current).unwrap();
    writer.write(&failed("h1"), start, clock());
    fs::remove_dir(&current).unwrap();
    writer.write(&failed("h1"), start + Duration::from_secs(1), clock());
    assert_eq!(
        bodies(&current),
        ["command_failed host=h1 command=poll_status code=control_unavailable repeated=1"]
    );
    // Once written, a minute later a failed write is counted in the next.
    fs::rename(&current, dir.join("aside")).unwrap();
    fs::create_dir_all(&current).unwrap();
    writer.write(&failed("h1"), start + Duration::from_secs(62), clock());
    fs::remove_dir(&current).unwrap();
    writer.write(&failed("h1"), start + Duration::from_secs(63), clock());
    assert_eq!(
        bodies(&current),
        ["command_failed host=h1 command=poll_status code=control_unavailable repeated=1"]
    );
    let _ = fs::remove_dir_all(&dir);
}

/// §3.5: when the full file cannot become the previous one, the line is
/// lost and both files keep what they hold; the size limit holds.
#[test]
fn a_full_file_that_cannot_be_rotated_keeps_both_files() {
    let dir = tmpdir("rotate_blocked");
    let current = dir.join(FILE_NAME);
    let previous = dir.join(PREVIOUS_FILE_NAME);
    // A folder with a file in it where the previous file should be: it can
    // be neither replaced nor removed.
    fs::create_dir_all(&previous).unwrap();
    fs::write(previous.join("keep"), "x").unwrap();
    fs::write(&current, vec![b'x'; MAX_BYTES as usize - 10]).unwrap();
    let mut writer = Writer::new(&dir);
    writer.write(&line("connected", Some("h1"), &[]), Instant::now(), clock());
    assert_eq!(fs::metadata(&current).unwrap().len(), MAX_BYTES - 10);
    assert!(previous.join("keep").is_file());
    // Once the way is free, the next line rotates.
    fs::remove_dir_all(&previous).unwrap();
    writer.write(&line("connected", Some("h2"), &[]), Instant::now(), clock());
    assert_eq!(fs::metadata(&previous).unwrap().len(), MAX_BYTES - 10);
    assert_eq!(
        read(&current),
        "2026-12-19T14:03:22.123Z connected host=h2\n"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// §3.1: before a line would make the file pass 1 MiB it becomes the
/// previous file, replacing an older one, so both together stay within
/// 2 MiB.
#[test]
fn the_file_rotates_before_it_passes_one_mebibyte() {
    let dir = tmpdir("rotate");
    fs::create_dir_all(&dir).unwrap();
    let current = dir.join(FILE_NAME);
    let previous = dir.join(PREVIOUS_FILE_NAME);
    fs::write(&previous, "older\n").unwrap();
    fs::write(&current, vec![b'x'; MAX_BYTES as usize - 10]).unwrap();
    let mut writer = Writer::new(&dir);
    writer.write(&line("connected", Some("h1"), &[]), Instant::now(), clock());
    assert_eq!(fs::metadata(&previous).unwrap().len(), MAX_BYTES - 10);
    assert_eq!(
        read(&current),
        "2026-12-19T14:03:22.123Z connected host=h1\n"
    );
    // A line that still fits goes to the same file.
    writer.write(
        &line("disconnected", Some("h1"), &[]),
        Instant::now(),
        clock(),
    );
    assert_eq!(read(&current).lines().count(), 2);
    assert_eq!(fs::metadata(&previous).unwrap().len(), MAX_BYTES - 10);
    let _ = fs::remove_dir_all(&dir);
}

/// §3.5: on Unix the file is for its owner only, also one that was there
/// before with other rights.
#[cfg(unix)]
#[test]
fn an_existing_file_becomes_private_with_the_next_line() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tmpdir("mode");
    fs::create_dir_all(&dir).unwrap();
    let current = dir.join(FILE_NAME);
    fs::write(&current, "older\n").unwrap();
    fs::set_permissions(&current, fs::Permissions::from_mode(0o644)).unwrap();
    let mut writer = Writer::new(&dir);
    writer.write(&line("connected", Some("h1"), &[]), Instant::now(), clock());
    assert_eq!(read(&current).lines().count(), 2);
    let mode = fs::metadata(&current).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    let _ = fs::remove_dir_all(&dir);
}

/// §3.5: a folder that cannot be written loses the line without an error.
#[test]
fn a_failed_write_is_dropped_without_an_error() {
    let dir = tmpdir("blocked");
    fs::create_dir_all(dir.parent().unwrap()).unwrap();
    // A file where the folder should be: no folder can be made there.
    fs::write(&dir, "not a folder").unwrap();
    let mut writer = Writer::new(&dir);
    writer.write(&line("connected", Some("h1"), &[]), Instant::now(), clock());
    assert!(dir.is_file());
    let _ = fs::remove_file(&dir);
}

/// The panic line names where, never what.
#[test]
fn a_panic_line_holds_its_location_only() {
    let dir = tmpdir("panic");
    let mut writer = Writer::new(&dir);
    let at = source_location("src-tauri/src/commands.rs", 42);
    let panic = Line {
        name: "panic",
        host: None,
        fields: &[],
        at: Some(&at),
    };
    writer.write(&panic, Instant::now(), clock());
    assert_eq!(
        read(&dir.join(FILE_NAME)),
        "2026-12-19T14:03:22.123Z panic at=src-tauri/src/commands.rs:42\n"
    );
    let _ = fs::remove_dir_all(&dir);
}
