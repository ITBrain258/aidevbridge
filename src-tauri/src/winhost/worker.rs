//! The host shell of a Windows host: one long-lived Windows PowerShell per
//! connection that starts programs for the app (host platforms spec
//! 2026-12-12 §3.1). A cmd line cannot carry host data safely, and starting
//! a PowerShell per command costs about half a second. The worker starts
//! once, reads requests as base64 lines from its standard input and starts
//! each program with a command line quoted for `CommandLineToArgvW`, so no
//! shell ever parses a value.
use super::argv;
use crate::transport::russh_transport::{RusshTransport, StreamHandle};
use crate::transport::{ExecResult, OperationControl};
use anyhow::{anyhow, bail, Context};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::time::Instant;

/// Reads the script from the first stdin line and runs it with the rest of
/// standard input. Short enough for any `DefaultShell`'s line.
const BOOT: &str = "$e=$input;[void]$e.MoveNext();\
    & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString(\
    [Convert]::FromBase64String($e.Current)))) $e";

const SCRIPT: &str = include_str!("worker.ps1");

/// How much longer than a program's own deadline the app waits for its
/// answer: the worker ends the program at the deadline and then still
/// collects its output for up to two seconds.
const ANSWER_GRACE: Duration = Duration::from_secs(3);
/// Kept free before a caller's deadline for the answer's way back.
const MARGIN: Duration = Duration::from_millis(300);
/// Below this, a request is not worth writing.
const MIN_LIMIT: Duration = Duration::from_millis(200);
/// The worker's own operations: a folder list or a new folder.
const OWN_OPERATION: Duration = Duration::from_secs(10);

/// The line that starts the worker. It works under cmd and under Windows
/// PowerShell as sshd's `DefaultShell`.
pub fn boot_line() -> String {
    let utf16: Vec<u8> = BOOT.encode_utf16().flat_map(u16::to_le_bytes).collect();
    format!(
        "powershell -NoProfile -NonInteractive -EncodedCommand {}",
        STANDARD.encode(utf16)
    )
}

/// One answer of the worker.
#[derive(serde::Deserialize)]
struct Answer {
    id: u64,
    code: i64,
    out: String,
    err: String,
    fault: Option<String>,
}

struct Io {
    stream: StreamHandle,
    pending: Vec<u8>,
}

impl Io {
    /// The next line of standard output, without its line ending.
    async fn line(&mut self, deadline: Instant) -> anyhow::Result<String> {
        loop {
            if let Some(end) = self.pending.iter().position(|&b| b == b'\n') {
                let rest = self.pending.split_off(end + 1);
                let mut line = std::mem::replace(&mut self.pending, rest);
                line.truncate(end);
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                return String::from_utf8(line)
                    .context("the host shell wrote a line that is not text");
            }
            match tokio::time::timeout_at(deadline, self.stream.read()).await {
                Ok(Some(chunk)) => self.pending.extend_from_slice(&chunk),
                Ok(None) => {
                    let stderr = String::from_utf8_lossy(&self.stream.stderr()).into_owned();
                    bail!("the host shell ended{}", describe(&stderr));
                }
                Err(_) => bail!("the host shell did not answer in time"),
            }
        }
    }
}

/// The program is not on the host's PATH.
#[derive(Debug)]
pub struct MissingProgram(pub String);

impl std::fmt::Display for MissingProgram {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} was not found on the host's PATH", self.0)
    }
}

impl std::error::Error for MissingProgram {}

pub fn is_missing_program(error: &anyhow::Error) -> bool {
    error.downcast_ref::<MissingProgram>().is_some()
}

/// The request went out, but its answer did not come back: the program may
/// have run.
#[derive(Debug)]
pub struct NoAnswer(pub anyhow::Error);

impl std::fmt::Display for NoAnswer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the host shell did not answer: {:#}", self.0)
    }
}

impl std::error::Error for NoAnswer {}

pub fn is_no_answer(error: &anyhow::Error) -> bool {
    error.downcast_ref::<NoAnswer>().is_some()
}

/// The time a program may run so that its answer arrives before
/// `deadline`, at most `max`; `None` when too little is left.
fn limit(deadline: Instant, max: Duration) -> Option<Duration> {
    let left = deadline
        .saturating_duration_since(Instant::now())
        .checked_sub(MARGIN)?;
    (left >= MIN_LIMIT).then(|| left.min(max))
}

fn describe(stderr: &str) -> String {
    let first = stderr.lines().map(str::trim).find(|l| !l.is_empty());
    match first {
        Some(line) => format!(": {line}"),
        None => String::new(),
    }
}

/// A program name the worker may look up: no path and no shell syntax.
fn is_program_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
        && !name.starts_with('.')
}

pub struct Worker {
    io: tokio::sync::Mutex<Io>,
    next_id: AtomicU64,
    broken: AtomicBool,
    ended: tokio::sync::watch::Receiver<bool>,
    /// The integrity level of the login, once read (`remember_rights`). A
    /// new login starts a new worker, so it is read again.
    rights: std::sync::OnceLock<crate::winhost::account::Integrity>,
}

impl Worker {
    /// Starts the worker on `transport` and waits until it is ready, by
    /// `deadline` at the latest.
    pub async fn start(transport: &RusshTransport, deadline: Instant) -> anyhow::Result<Self> {
        let stream = transport
            .open_stream(&boot_line(), OperationControl::with_deadline(deadline))
            .await?;
        let mut io = Io {
            stream,
            pending: Vec::new(),
        };
        // A shell that ended at once has its reason on standard error.
        if io
            .stream
            .write(format!("{}\n", STANDARD.encode(SCRIPT)).into_bytes())
            .await
            .is_err()
        {
            let stderr = String::from_utf8_lossy(&io.stream.stderr()).into_owned();
            bail!("the host shell ended{}", describe(&stderr));
        }
        let ready = io.line(deadline).await?;
        if ready != "READY" {
            bail!("the host shell did not start: {ready:?}");
        }
        Ok(Self {
            ended: io.stream.ended_signal(),
            io: tokio::sync::Mutex::new(io),
            next_id: AtomicU64::new(0),
            broken: AtomicBool::new(false),
            rights: std::sync::OnceLock::new(),
        })
    }

    /// The login's integrity level, if `remember_rights` kept one.
    pub fn rights(&self) -> Option<crate::winhost::account::Integrity> {
        self.rights.get().copied()
    }

    /// Keeps the login's integrity level for this worker's lifetime. The
    /// first value stays.
    pub fn remember_rights(&self, rights: crate::winhost::account::Integrity) {
        let _ = self.rights.set(rights);
    }

    /// Whether the worker can still take requests. After a missing answer
    /// or the end of its channel it cannot, and a new one has to start.
    pub fn is_usable(&self) -> bool {
        !self.broken.load(Ordering::SeqCst) && !*self.ended.borrow()
    }

    /// Sends one request and waits for its answer. The worker answers one
    /// request at a time; the time the request may take is reckoned once it
    /// is its turn, from what is left until `deadline`, at most `max`. The
    /// worker ends a program at that limit, so only a host that stops
    /// answering altogether holds the caller past `deadline`, by up to
    /// `ANSWER_GRACE`. A caller whose time runs out before its turn gives
    /// up without writing anything; a missing or unreadable answer leaves
    /// the worker unusable.
    async fn call(
        &self,
        mut request: serde_json::Value,
        deadline: Instant,
        max: Duration,
    ) -> anyhow::Result<(Answer, Duration, Vec<u8>, Vec<u8>)> {
        let mut io = tokio::time::timeout_at(deadline, self.io.lock())
            .await
            .map_err(|_| anyhow!("the host shell is busy with an earlier command"))?;
        if !self.is_usable() {
            bail!("the host shell has ended");
        }
        let limit = limit(deadline, max).ok_or_else(|| anyhow!("the command ran out of time"))?;
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        request["id"] = id.into();
        request["ms"] = u64::try_from(limit.as_millis()).unwrap_or(u64::MAX).into();
        let answer_deadline = Instant::now() + limit + ANSWER_GRACE;
        if let Err(error) = io
            .stream
            .write(format!("{}\n", STANDARD.encode(request.to_string())).into_bytes())
            .await
        {
            self.broken.store(true, Ordering::SeqCst);
            return Err(error);
        }
        let answer = async {
            loop {
                let line = io.line(answer_deadline).await?;
                let json = STANDARD
                    .decode(line.trim())
                    .context("the host shell's answer is not base64")?;
                let answer: Answer = serde_json::from_slice(&json)
                    .context("the host shell's answer is not the expected JSON")?;
                // An answer to an earlier request whose caller gave up.
                if answer.id == id {
                    return Ok::<_, anyhow::Error>(answer);
                }
            }
        }
        .await;
        let answer = match answer {
            Ok(answer) => answer,
            Err(error) => {
                self.broken.store(true, Ordering::SeqCst);
                return Err(NoAnswer(error).into());
            }
        };
        drop(io);
        let stdout = STANDARD
            .decode(&answer.out)
            .map_err(|_| anyhow!("the host shell's output is not base64"))?;
        let stderr = STANDARD
            .decode(&answer.err)
            .map_err(|_| anyhow!("the host shell's output is not base64"))?;
        Ok((answer, limit, stdout, stderr))
    }

    /// Starts `program` with `args` on the host and returns its exit code
    /// and output, within `deadline` and at most `max` (see `call`).
    pub async fn run(
        &self,
        program: &str,
        args: &[&str],
        deadline: Instant,
        max: Duration,
    ) -> anyhow::Result<ExecResult> {
        if !is_program_name(program) {
            bail!("not a program name: {program:?}");
        }
        let request = serde_json::json!({
            "file": program,
            "args": argv::command_line(args),
        });
        let (answer, limit, stdout, stderr) = self.call(request, deadline, max).await?;
        match answer.fault.as_deref() {
            None => {}
            Some("missing") => return Err(MissingProgram(program.to_owned()).into()),
            Some("deadline") => bail!("{program} did not finish within {} ms", limit.as_millis()),
            Some(_) => bail!(
                "{program} could not be started{}",
                describe(&String::from_utf8_lossy(&stderr))
            ),
        }
        let utf8_valid =
            std::str::from_utf8(&stdout).is_ok() && std::str::from_utf8(&stderr).is_ok();
        Ok(ExecResult {
            utf8_valid,
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            // Windows exit codes are 32-bit; .NET reports them signed.
            code: answer.code as i32 as u32,
        })
    }

    /// Every process on the host with its parent and program name, from a
    /// Toolhelp snapshot. The first call compiles the type, which takes about
    /// a second.
    pub async fn processes(
        &self,
        deadline: Instant,
        max: Duration,
    ) -> anyhow::Result<Vec<Process>> {
        let (answer, _, stdout, stderr) = self
            .call(serde_json::json!({ "op": "processes" }), deadline, max)
            .await?;
        if answer.fault.is_some() {
            bail!(
                "the host's process table could not be read{}",
                describe(&String::from_utf8_lossy(&stderr))
            );
        }
        Ok(parse_processes(&String::from_utf8_lossy(&stdout)))
    }

    /// The text answer of one of the worker's own operations, in the line
    /// protocol of `remote::dirs`.
    async fn text(&self, request: serde_json::Value, deadline: Instant) -> anyhow::Result<String> {
        let (answer, _, stdout, stderr) = self.call(request, deadline, OWN_OPERATION).await?;
        if answer.fault.is_some() {
            bail!(
                "the host shell could not do it{}",
                describe(&String::from_utf8_lossy(&stderr))
            );
        }
        String::from_utf8(stdout).map_err(|_| anyhow!("the host shell's answer is not UTF-8"))
    }

    /// The folders in `path`, or in the profile folder for an empty path,
    /// as `remote::dirs::parse` reads them. Without `hidden`, folders with
    /// the Hidden or System attribute are left out.
    pub async fn folders(
        &self,
        path: &str,
        hidden: bool,
        deadline: Instant,
    ) -> anyhow::Result<String> {
        self.text(
            serde_json::json!({ "op": "folders", "path": path, "hidden": hidden }),
            deadline,
        )
        .await
    }

    /// The ready drives as entries of the path `/`, each as `C:/`.
    pub async fn drives(&self, deadline: Instant) -> anyhow::Result<String> {
        self.text(serde_json::json!({ "op": "drives" }), deadline)
            .await
    }

    /// Creates the folder `name` in `parent`; the answer is the one
    /// `remote::dirs::parse_create` reads.
    pub async fn make_folder(
        &self,
        parent: &str,
        name: &str,
        deadline: Instant,
    ) -> anyhow::Result<String> {
        self.text(
            serde_json::json!({ "op": "mkdir", "parent": parent, "name": name }),
            deadline,
        )
        .await
    }
}

/// One process of the host's process table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Process {
    pub pid: u32,
    pub parent: u32,
    pub program: String,
}

/// Parses "pid|parent pid|program" lines. A line that does not fit is left
/// out: one odd entry must not hide the others.
pub fn parse_processes(text: &str) -> Vec<Process> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.trim_end_matches('\r').splitn(3, '|');
            let pid = fields.next()?.parse().ok()?;
            let parent = fields.next()?.parse().ok()?;
            let program = fields.next()?.to_owned();
            Some(Process {
                pid,
                parent,
                program,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_boot_line_is_short_and_carries_the_boot_script() {
        let line = boot_line();
        assert!(line.starts_with("powershell -NoProfile -NonInteractive -EncodedCommand "));
        // cmd's limit is 8191 characters; the script itself goes over stdin.
        assert!(line.len() < 1024, "{}", line.len());
        let encoded = line.rsplit(' ').next().unwrap();
        let bytes = STANDARD.decode(encoded).unwrap();
        let units: Vec<u16> = bytes
            .chunks(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), BOOT);
    }

    #[test]
    fn the_script_reads_input_and_starts_only_exe_files() {
        assert!(SCRIPT.contains("$reader.MoveNext()"));
        assert!(SCRIPT.contains("$_.Extension -eq '.exe'"));
        assert!(SCRIPT.contains("UseShellExecute = $false"));
        let code: Vec<&str> = SCRIPT
            .lines()
            .filter(|l| !l.trim_start().starts_with('#'))
            .collect();
        assert!(!code.iter().any(|l| l.contains("OpenStandardInput")));
    }

    #[test]
    fn program_names_carry_no_path_or_shell_syntax() {
        for good in ["psmux", "claude", "tmux", "where.exe", "psmux_3-4"] {
            assert!(is_program_name(good), "{good}");
        }
        for bad in [
            "",
            "..\\x",
            "C:\\x.exe",
            "a b",
            "a&b",
            "a|b",
            ".hidden",
            "%COMSPEC%",
            "a\"b",
        ] {
            assert!(!is_program_name(bad), "{bad}");
        }
    }

    #[test]
    fn the_process_table_keeps_every_well_formed_line() {
        let rows = parse_processes("0|0|[System Process]\r\n4|0|System\n8212|6280|cmd.exe\nodd\n9|x|y\n2560|8212|claude.exe\n");
        assert_eq!(
            rows,
            vec![
                Process {
                    pid: 0,
                    parent: 0,
                    program: "[System Process]".into()
                },
                Process {
                    pid: 4,
                    parent: 0,
                    program: "System".into()
                },
                Process {
                    pid: 8212,
                    parent: 6280,
                    program: "cmd.exe".into()
                },
                Process {
                    pid: 2560,
                    parent: 8212,
                    program: "claude.exe".into()
                },
            ]
        );
    }
}
