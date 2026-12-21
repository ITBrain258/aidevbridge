//! The log file (spec `docs/specs/2026-12-19-log-file-design.md`).
//!
//! One event per line in `aidevbridge.log` next to `settings.toml`, rotated
//! to `aidevbridge.log.1` before it would pass 1 MiB. A line holds the time,
//! the event name and fields whose values are text from the source
//! (`&'static str`), a host ID in its exact form or a crash's place in the
//! source; nothing else can reach the file, so no host name, user name,
//! message or path on a device does (§3.2).
//!
//! Logging never fails the caller. Until [`start`] runs, and in unit tests,
//! which never call it, every event is dropped.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, TryLockError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The current log file, next to `settings.toml`.
pub const FILE_NAME: &str = "aidevbridge.log";
/// The previous log file, replaced at each rotation.
pub const PREVIOUS_FILE_NAME: &str = "aidevbridge.log.1";
/// The most a log file may hold (§3.1).
const MAX_BYTES: u64 = 1024 * 1024;
/// The same line is written at most once in this time (§3.4).
const REPEAT_WINDOW: Duration = Duration::from_secs(60);
/// The events a poll repeats while a host is away, the only ones held back
/// by [`REPEAT_WINDOW`]. The others say what changed, and a dropped one
/// would leave an old state as the last line.
const REPEATING: [&str; 4] = [
    "command_failed",
    "socket_failed",
    "sessions_unverified",
    "preflight_blocked",
];
/// How often the panic hook tries the lock, 2 ms apart, before it gives
/// up: a panic inside the writer holds the lock itself.
const PANIC_LOCK_TRIES: u32 = 50;
/// Above this many remembered lines, those older than the window are
/// forgotten, and if that is not enough, all of them.
const MAX_REMEMBERED: usize = 256;

static WRITER: OnceLock<Mutex<Writer>> = OnceLock::new();

/// Starts the log in `dir`, the folder of `settings.toml`, writes the
/// `start` line and logs panics from then on. A second call changes
/// nothing.
pub fn start(dir: &Path) {
    if WRITER.set(Mutex::new(Writer::new(dir))).is_err() {
        return;
    }
    event(
        "start",
        None,
        &[
            ("version", env!("CARGO_PKG_VERSION")),
            ("os", std::env::consts::OS),
            ("arch", std::env::consts::ARCH),
        ],
    );
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(location) = info.location() {
            panic_at(location.file(), location.line());
        }
        previous(info);
    }));
}

/// Writes one event. `host`, when given, is written only in the exact form
/// of a host ID ([`host_id_or_unknown`]).
pub fn event(name: &'static str, host: Option<&str>, fields: &[(&'static str, &'static str)]) {
    let Some(writer) = WRITER.get() else {
        return;
    };
    let mut writer = writer
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let line = Line {
        name,
        host: host.map(host_id_or_unknown),
        fields,
        at: None,
    };
    writer.write(&line, Instant::now(), SystemTime::now());
}

/// The `panic` line: the place in the source, not the message.
/// It tries the lock for up to 100 ms instead of waiting for it, so that a
/// panic inside the writer itself does not wait for its own lock.
fn panic_at(file: &str, line: u32) {
    let Some(writer) = WRITER.get() else {
        return;
    };
    let mut tries = 0;
    let mut writer = loop {
        match writer.try_lock() {
            Ok(writer) => break writer,
            Err(TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
            Err(TryLockError::WouldBlock) if tries < PANIC_LOCK_TRIES => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(TryLockError::WouldBlock) => return,
        }
    };
    let at = source_location(file, line);
    let line = Line {
        name: "panic",
        host: None,
        fields: &[],
        at: Some(&at),
    };
    writer.write(&line, Instant::now(), SystemTime::now());
}

/// `src-tauri/src/lib.rs:42` from a panic's location. Cargo gives the files of
/// this repository relative to its root; that path tells files with the same
/// name apart. An absolute path (a crate from the registry, the standard
/// library) can name a folder of the machine that built the app, so only the
/// file's name is left of it. `?` if anything but `A-Z a-z 0-9 _ . - /` is in
/// the result.
fn source_location(file: &str, line: u32) -> String {
    let path = file.replace('\\', "/");
    let absolute = path.starts_with('/') || path.contains(':');
    let place = match path.rsplit_once('/') {
        Some((_, name)) if absolute => name,
        _ => &path,
    };
    let plain = !place.is_empty()
        && place
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-' | b'/'));
    format!("{}:{line}", if plain { place } else { "?" })
}

/// `id` if it has the exact form of a host ID, otherwise `?`: `h` and up to
/// 20 digits for a connection (`commands::next_host_id`), or `host_` and 16
/// lower-case hex digits for a saved host (`commands::hosts::new_host_id`).
pub fn host_id_or_unknown(id: &str) -> &str {
    let connection = id
        .strip_prefix('h')
        .is_some_and(|n| (1..=20).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()));
    let saved = id.strip_prefix("host_").is_some_and(|n| {
        n.len() == 16 && n.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    });
    if connection || saved {
        id
    } else {
        "?"
    }
}

struct Line<'a> {
    name: &'static str,
    host: Option<&'a str>,
    fields: &'a [(&'static str, &'static str)],
    /// The location of a panic ([`source_location`]).
    at: Option<&'a str>,
}

impl Line<'_> {
    /// What makes two lines the same for §3.4: all but the time.
    fn key(&self) -> String {
        self.format_body(None)
    }

    fn format_body(&self, repeated: Option<u64>) -> String {
        let mut body = String::from(self.name);
        if let Some(at) = self.at {
            body.push_str(" at=");
            body.push_str(at);
        }
        if let Some(host) = self.host {
            body.push_str(" host=");
            body.push_str(host);
        }
        for (key, value) in self.fields {
            body.push(' ');
            body.push_str(key);
            body.push('=');
            body.push_str(value);
        }
        if let Some(n) = repeated {
            body.push_str(&format!(" repeated={n}"));
        }
        body
    }
}

struct Seen {
    /// `None` while no line of this kind has reached the file yet.
    written: Option<Instant>,
    left_out: u64,
}

struct Writer {
    path: PathBuf,
    previous: PathBuf,
    seen: HashMap<String, Seen>,
}

impl Writer {
    fn new(dir: &Path) -> Self {
        Self {
            path: dir.join(FILE_NAME),
            previous: dir.join(PREVIOUS_FILE_NAME),
            seen: HashMap::new(),
        }
    }

    /// Writes `line`. A [`REPEATING`] line written less than a minute ago
    /// is held back; the next one written then carries how many were.
    fn write(&mut self, line: &Line<'_>, now: Instant, clock: SystemTime) {
        if !REPEATING.contains(&line.name) {
            let _ = self.append(&Self::text(line, None, clock));
            return;
        }
        let key = line.key();
        let recent = |seen: &Seen| {
            seen.written
                .is_some_and(|written| now.duration_since(written) < REPEAT_WINDOW)
        };
        let repeated = match self.seen.get_mut(&key) {
            Some(seen) if recent(seen) => {
                seen.left_out += 1;
                return;
            }
            Some(seen) => (seen.left_out > 0).then_some(seen.left_out),
            None => None,
        };
        if self.seen.len() >= MAX_REMEMBERED && !self.seen.contains_key(&key) {
            self.seen.retain(|_, seen| recent(seen));
            if self.seen.len() >= MAX_REMEMBERED {
                self.seen.clear();
            }
        }
        let written = self.append(&Self::text(line, repeated, clock)).is_ok();
        let seen = self.seen.entry(key).or_insert(Seen {
            written: None,
            left_out: 0,
        });
        if written {
            *seen = Seen {
                written: Some(now),
                left_out: 0,
            };
        } else {
            // A line that did not reach the file does not count as written:
            // the next one tries again, and carries this one in its count.
            seen.left_out += 1;
        }
    }

    fn text(line: &Line<'_>, repeated: Option<u64>, clock: SystemTime) -> Vec<u8> {
        format!("{} {}\n", utc_timestamp(clock), line.format_body(repeated)).into_bytes()
    }

    /// Opens, appends and closes, so that a deleted file or a second
    /// instance does not leave a stale handle. Before a line would make the
    /// file pass [`MAX_BYTES`], it becomes the previous file. If it cannot
    /// (another program holds one of them open, say), the line is lost and
    /// the next one tries again: neither file loses what it holds. If the
    /// file is gone meanwhile (another instance rotated it), a new one
    /// starts.
    fn append(&self, bytes: &[u8]) -> std::io::Result<()> {
        let size = fs::metadata(&self.path).map_or(0, |meta| meta.len());
        if size > 0 && size + bytes.len() as u64 > MAX_BYTES {
            match fs::rename(&self.path, &self.previous) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
        }
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        if let Some(dir) = self.path.parent() {
            crate::settings::create_private_dir_all(dir)?;
        }
        let mut file = options.open(&self.path)?;
        // `mode` counts only for a new file; an existing one may have other
        // rights. If they cannot be changed, the line is written all the same.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }
        file.write_all(bytes)
    }
}

/// `2026-12-19T14:03:22.123Z`, the UTC time of `clock`; a clock before
/// 1970 gives the start of 1970.
fn utc_timestamp(clock: SystemTime) -> String {
    let since = clock.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = since.as_secs();
    let (year, month, day) = civil_from_days((secs / 86_400) as i64);
    let rest = secs % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60,
        since.subsec_millis()
    )
}

/// The date of a day count since 1970-01-01, after Howard Hinnant's
/// `civil_from_days` (proleptic Gregorian calendar).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
#[path = "event_log_tests.rs"]
mod tests;
