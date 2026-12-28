//! The host shell of a Windows host: one long-lived Windows PowerShell per
//! connection that starts programs for the app (host platforms spec
//! 2026-12-12 §3.1). A cmd line cannot carry host data safely, and starting
//! a PowerShell per command costs about half a second. The worker starts
//! once, gets its script as plain text on its standard input and then one
//! line per request, whose values are base64. It starts each program with a
//! command line quoted for `CommandLineToArgvW`, so no shell ever parses a
//! value.
use super::argv;
use crate::transport::russh_transport::{RusshTransport, StreamHandle};
use crate::transport::{ExecResult, OperationControl};
use anyhow::{anyhow, bail, Context};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::time::Instant;

/// The line that starts the worker. It works under cmd and under Windows
/// PowerShell as sshd's `DefaultShell`, and carries no code: PowerShell runs
/// what it reads from standard input, which the host's virus protection can
/// read as well.
const BOOT_LINE: &str = "powershell -NoProfile -NonInteractive -Command -";

const SCRIPT: &str = include_str!("worker.ps1");

/// How much longer than a program's own deadline the app waits for its
/// answer: the worker ends the program at the deadline and then still
/// collects its output for up to two seconds, both streams together.
const ANSWER_GRACE: Duration = Duration::from_secs(3);
/// Kept free before a caller's deadline for the answer's way back.
const MARGIN: Duration = Duration::from_millis(300);
/// Below this, a request is not worth writing.
const MIN_LIMIT: Duration = Duration::from_millis(200);
/// The worker's own operations: a folder list or a new folder.
const OWN_OPERATION: Duration = Duration::from_secs(10);
/// A 4 MiB result fits even after the program output and the JSON envelope
/// have both been encoded as base64. The stream limits queued packets only.
const MAX_ANSWER_LINE: usize = 8 * 1024 * 1024;

pub fn boot_line() -> String {
    BOOT_LINE.to_owned()
}

/// Follows the script as a statement of its own, so it runs even when
/// PowerShell or the virus protection refused the script as a whole. Without
/// it such a shell waits for more input, and the app until its deadline.
pub(crate) const END_UNLESS_READY: &str = "if (-not $ready) { exit 1 }\n";

/// The script as one block for `powershell -Command -`. An empty line ends a
/// block there, so the script's own are left out; the one at the end runs it.
fn script_block() -> String {
    let mut block = String::from(". {\n");
    for line in SCRIPT.lines().filter(|line| !line.trim().is_empty()) {
        block.push_str(line);
        block.push('\n');
    }
    block.push_str("}\n\n");
    block.push_str(END_UNLESS_READY);
    block
}

/// The line that hands the worker one request. Base64 has no character that
/// means anything inside PowerShell's single quotes.
fn request_line(request: &serde_json::Value) -> String {
    format!(
        "Invoke-Request '{}'\n",
        STANDARD.encode(request.to_string())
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

/// One answer can span many packets. Keep the scan position across reads
/// and cancelled calls so each byte is checked for a newline only once.
#[derive(Default)]
struct Lines {
    pending: Vec<u8>,
    scanned: usize,
}

impl Lines {
    fn next_line(&mut self) -> anyhow::Result<Option<String>> {
        let newline = self.pending[self.scanned..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|offset| self.scanned + offset);
        if newline.unwrap_or(self.pending.len()) > MAX_ANSWER_LINE {
            bail!("the host shell's answer exceeds the 8 MiB limit");
        }
        let Some(end) = newline else {
            self.scanned = self.pending.len();
            return Ok(None);
        };
        let rest = self.pending.split_off(end + 1);
        let mut line = std::mem::replace(&mut self.pending, rest);
        self.scanned = 0;
        line.truncate(end);
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        String::from_utf8(line)
            .map(Some)
            .context("the host shell wrote a line that is not text")
    }
}

struct Io {
    stream: StreamHandle,
    lines: Lines,
}

impl Io {
    /// The next line of standard output, without its line ending.
    async fn line(&mut self, deadline: Instant) -> anyhow::Result<String> {
        loop {
            if let Some(line) = self.lines.next_line()? {
                return Ok(line);
            }
            match tokio::time::timeout_at(deadline, self.stream.read()).await {
                Ok(Some(chunk)) => self.lines.pending.extend_from_slice(&chunk),
                Ok(None) => return Err(ShellEnded::of(&self.stream).into()),
                Err(_) => {
                    let stderr = String::from_utf8_lossy(&self.stream.stderr()).into_owned();
                    bail!("the host shell did not answer in time{}", describe(&stderr));
                }
            }
        }
    }
}

/// The shell ended, with the reason it gave. Before `READY` it means that the
/// host refused the script, or that the connection was lost.
#[derive(Debug)]
pub struct ShellEnded(String);

impl ShellEnded {
    fn of(stream: &StreamHandle) -> Self {
        Self(describe(&String::from_utf8_lossy(&stream.stderr())))
    }
}

impl std::fmt::Display for ShellEnded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the host shell ended{}", self.0)
    }
}

impl std::error::Error for ShellEnded {}

pub fn is_shell_ended(error: &anyhow::Error) -> bool {
    error.downcast_ref::<ShellEnded>().is_some()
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

/// Once the worker has started the program, a timeout or a failure
/// collecting the result says nothing about changes already made.
#[derive(Debug, thiserror::Error)]
enum UnconfirmedProgram {
    #[error("{program} did not finish within {millis} ms")]
    Deadline { program: String, millis: u128 },
    #[error("the host shell could not read the result of {program}{detail}")]
    Output { program: String, detail: String },
}

pub(crate) fn mutation_unconfirmed(error: &anyhow::Error) -> bool {
    is_no_answer(error) || error.is::<UnconfirmedProgram>()
}

/// The time a program may run so that its answer arrives before
/// `deadline`, at most `max`; `None` when too little is left.
fn limit(deadline: Instant, max: Duration) -> Option<Duration> {
    let left = deadline
        .saturating_duration_since(Instant::now())
        .checked_sub(MARGIN)?;
    (left >= MIN_LIMIT).then(|| left.min(max))
}

/// The first line of `stderr` that says something. For a script it cannot
/// read, PowerShell puts the place before the message: a line with the
/// position, in the language of the host, then lines that begin with `+`. The
/// details after a message are indented.
fn describe(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.lines().filter(|l| !l.trim().is_empty()).collect();
    let is_place = |at: usize| lines.get(at).is_some_and(|l| l.starts_with('+'));
    let message = (0..lines.len()).find(|&at| !is_place(at) && !is_place(at + 1));
    match message.map(|at| lines[at]).or(lines.first().copied()) {
        Some(line) => format!(": {}", line.trim()),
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
            lines: Lines::default(),
        };
        // A shell that ended at once has its reason on standard error.
        if io.stream.write(script_block().into_bytes()).await.is_err() {
            return Err(ShellEnded::of(&io.stream).into());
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
        })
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
        if let Err(error) = io.stream.write(request_line(&request).into_bytes()).await {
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
                    let stdout = STANDARD
                        .decode(&answer.out)
                        .context("the host shell's output is not base64")?;
                    let stderr = STANDARD
                        .decode(&answer.err)
                        .context("the host shell's output is not base64")?;
                    return Ok::<_, anyhow::Error>((answer, limit, stdout, stderr));
                }
            }
        }
        .await;
        answer.map_err(|error| {
            self.broken.store(true, Ordering::SeqCst);
            NoAnswer(error).into()
        })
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
            Some("deadline") => {
                return Err(UnconfirmedProgram::Deadline {
                    program: program.to_owned(),
                    millis: limit.as_millis(),
                }
                .into())
            }
            Some("start") => bail!(
                "{program} could not be started{}",
                describe(&String::from_utf8_lossy(&stderr))
            ),
            Some(_) => {
                return Err(UnconfirmedProgram::Output {
                    program: program.to_owned(),
                    detail: describe(&String::from_utf8_lossy(&stderr)),
                }
                .into())
            }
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

    /// Lets the programs the worker starts from now on hear Ctrl+C. sshd
    /// starts it with Ctrl+C ignored, and psmux 3.4.0 hands that on to every
    /// program of a session it creates. The first call of this or of
    /// `processes` compiles the type.
    pub async fn hear_interrupts(&self, deadline: Instant) -> anyhow::Result<()> {
        let done = self
            .text(serde_json::json!({ "op": "interrupts" }), deadline)
            .await?;
        if done != "True" {
            bail!("the host shell still ignores Ctrl+C");
        }
        Ok(())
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
    fn split_and_joined_lines_scan_only_new_bytes() {
        let mut lines = Lines::default();
        for part in ["fi", "rst", "\r"] {
            lines.pending.extend_from_slice(part.as_bytes());
            assert_eq!(lines.next_line().unwrap(), None);
            assert_eq!(lines.scanned, lines.pending.len());
        }
        lines.pending.extend_from_slice(b"\nsecond\nthird");
        assert_eq!(lines.next_line().unwrap().as_deref(), Some("first"));
        assert_eq!(lines.next_line().unwrap().as_deref(), Some("second"));
        assert_eq!(lines.next_line().unwrap(), None);
        lines.pending.push(b'\n');
        assert_eq!(lines.next_line().unwrap().as_deref(), Some("third"));
    }

    #[test]
    fn answer_limit_applies_per_line_even_without_a_newline() {
        let mut lines = Lines::default();
        lines.pending.resize(MAX_ANSWER_LINE, b'a');
        assert_eq!(lines.next_line().unwrap(), None);
        lines.pending.extend_from_slice(b"\nnext\n");
        assert_eq!(lines.next_line().unwrap().unwrap().len(), MAX_ANSWER_LINE);
        assert_eq!(lines.next_line().unwrap().as_deref(), Some("next"));
        lines.pending.resize(MAX_ANSWER_LINE + 1, b'b');
        assert!(lines.next_line().is_err());
        lines.pending.push(b'\n');
        assert!(lines.next_line().is_err());
    }

    #[test]
    fn the_script_goes_out_as_one_readable_block() {
        assert!(!boot_line().contains("Encoded"));
        // The console's code page reads standard input.
        assert!(SCRIPT.is_ascii());
        let block = script_block();
        let body = block
            .strip_prefix(". {\n")
            .and_then(|rest| rest.strip_suffix(END_UNLESS_READY))
            .and_then(|rest| rest.strip_suffix("}\n\n"))
            .expect("one block, the empty line that runs it and the check");
        assert!(body.lines().all(|line| !line.trim().is_empty()));
        assert!(!body.contains('\r'));
        let kept = SCRIPT.lines().filter(|line| !line.trim().is_empty());
        assert!(body.lines().eq(kept));
        assert!(body.ends_with("$writer.WriteLine('READY')\n$ready = $?\n"));
    }

    #[test]
    fn the_reason_is_the_message_and_not_the_place_of_the_error() {
        let refused = "In Zeile:1 Zeichen:1\r\n+ . {\r\n+ ~~~\r\nThis script contains malicious content.\r\n    + CategoryInfo          : ParserError: (:) []\r\n";
        assert_eq!(
            describe(refused),
            ": This script contains malicious content."
        );
        let failed = "\r\nCannot invoke method.\r\nAt line:36 char:1\r\n+ $writer.AutoFlush = $true\r\n+ ~~~~\r\n";
        assert_eq!(describe(failed), ": Cannot invoke method.");
        assert_eq!(describe("\nAccess is denied.\n"), ": Access is denied.");
        assert_eq!(describe("+ odd"), ": + odd");
        assert_eq!(describe(" \n"), "");
    }

    #[test]
    fn a_request_is_one_line_whose_value_stays_inside_the_quotes() {
        let request = serde_json::json!({ "file": "psmux", "args": "'; exit \u{2019} $(x)\r\n" });
        let line = request_line(&request);
        let value = line
            .strip_prefix("Invoke-Request '")
            .and_then(|rest| rest.strip_suffix("'\n"))
            .expect("the request's form");
        assert!(value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)));
        let json = STANDARD.decode(value).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&json).unwrap(),
            request
        );
    }

    #[test]
    fn the_script_reads_input_and_starts_only_exe_files() {
        assert!(SCRIPT.contains("function Invoke-Request([string]$request)"));
        assert!(SCRIPT.contains("\"$name.exe\""));
        assert!(!SCRIPT.contains("Get-Command"));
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

    /// The script itself, run by this machine's Windows PowerShell through
    /// the boot line and standard input, as sshd starts it on a host. Only on Windows, where a
    /// developer's PC and the CI runner have Windows PowerShell.
    #[cfg(windows)]
    mod on_this_machine {
        use super::*;
        use serde_json::{json, Value};
        use std::io::{BufRead, BufReader, Write};
        use std::path::PathBuf;
        use std::process::{Child, ChildStdin, Command, Stdio};
        use std::sync::atomic::AtomicU32;
        use std::sync::mpsc;

        const ANSWER: Duration = Duration::from_secs(60);

        struct Local {
            child: Child,
            stdin: Option<ChildStdin>,
            lines: mpsc::Receiver<String>,
            next_id: u64,
            /// An empty folder of the test's own, on the worker's `PATH`.
            folder: PathBuf,
            system32: PathBuf,
        }

        struct Reply {
            code: i64,
            fault: Option<String>,
            out: String,
        }

        impl Local {
            /// Starts the worker with a `PATH` of `System32` and the test's
            /// folder only. The registry's `PATH` names more folders, such
            /// as the one of Windows PowerShell.
            fn start() -> Self {
                static NEXT: AtomicU32 = AtomicU32::new(0);
                let root = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
                let system32 = root.join("System32");
                let folder = std::env::temp_dir().join(format!(
                    "aidevbridge-worker-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::SeqCst)
                ));
                std::fs::create_dir(&folder).expect("the test's folder");
                let line = boot_line();
                let mut words = line.split(' ');
                assert_eq!(words.next(), Some("powershell"));
                let mut path = system32.clone().into_os_string();
                path.push(";");
                path.push(&folder);
                let mut child =
                    Command::new(system32.join("WindowsPowerShell\\v1.0\\powershell.exe"))
                        .args(words)
                        .env("PATH", path)
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::inherit())
                        .spawn()
                        .expect("Windows PowerShell starts");
                let stdout = child.stdout.take().expect("stdout");
                let (tx, lines) = mpsc::channel();
                std::thread::spawn(move || {
                    for line in BufReader::new(stdout).lines() {
                        let Ok(line) = line else { return };
                        if tx.send(line).is_err() {
                            return;
                        }
                    }
                });
                let mut worker = Self {
                    stdin: child.stdin.take(),
                    child,
                    lines,
                    next_id: 0,
                    folder,
                    system32,
                };
                worker.write(&script_block());
                assert_eq!(worker.line(), "READY");
                worker
            }

            fn write(&mut self, text: &str) {
                let stdin = self.stdin.as_mut().expect("stdin");
                stdin.write_all(text.as_bytes()).expect("the worker reads");
                stdin.flush().expect("the worker reads");
            }

            fn line(&mut self) -> String {
                self.lines.recv_timeout(ANSWER).expect("the worker answers")
            }

            fn call(&mut self, mut request: Value) -> Reply {
                self.next_id += 1;
                request["id"] = self.next_id.into();
                self.write(&request_line(&request));
                let line = self.line();
                let answer: Answer =
                    serde_json::from_slice(&STANDARD.decode(line.trim()).expect("base64"))
                        .expect("the answer's JSON");
                assert_eq!(answer.id, self.next_id);
                assert!(STANDARD.decode(&answer.err).is_ok());
                Reply {
                    code: answer.code,
                    fault: answer.fault,
                    out: String::from_utf8(STANDARD.decode(&answer.out).expect("base64"))
                        .expect("UTF-8"),
                }
            }

            fn run(&mut self, program: &str, args: &[&str], ms: u64) -> Reply {
                self.call(json!({ "file": program, "args": argv::command_line(args), "ms": ms }))
            }
        }

        impl Drop for Local {
            fn drop(&mut self) {
                // The end of its input ends the worker.
                drop(self.stdin.take());
                let _ = self.child.wait();
                let _ = std::fs::remove_dir_all(&self.folder);
            }
        }

        /// Constrained Language Mode, as a policy of the host sets it, and a
        /// script that is refused as a whole, as by the virus protection; here
        /// it does not parse. The input stays open, as the app's does.
        #[test]
        fn a_shell_that_refuses_the_script_ends_at_once_with_the_reason() {
            let root = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
            let shell = root.join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
            let constrained = format!(
                "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n{}",
                script_block()
            );
            let unreadable = script_block().replacen("}\n\n", ")\n}\n\n", 1);
            assert_ne!(unreadable, script_block());
            for script in [constrained, unreadable] {
                let mut child = Command::new(&shell)
                    .args(boot_line().split(' ').skip(1))
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .expect("Windows PowerShell starts");
                let mut stdin = child.stdin.take().expect("stdin");
                stdin.write_all(script.as_bytes()).expect("the shell reads");
                stdin.flush().expect("the shell reads");
                let started = std::time::Instant::now();
                let status = loop {
                    if let Some(status) = child.try_wait().expect("the shell's state") {
                        break status;
                    }
                    if started.elapsed() > ANSWER {
                        let _ = child.kill();
                        panic!("the shell waits for more input");
                    }
                    std::thread::sleep(Duration::from_millis(50));
                };
                drop(stdin);
                let rest = child.wait_with_output().expect("the shell's output");
                assert_eq!(status.code(), Some(1));
                assert_eq!(String::from_utf8_lossy(&rest.stdout).trim(), "");
                let stderr = String::from_utf8_lossy(&rest.stderr);
                let reason = describe(&stderr);
                assert!(reason.len() > 2, "{stderr}");
                assert!(!reason.contains(":1 "), "a place, not a reason: {stderr}");
            }
        }

        #[test]
        fn a_program_installed_after_the_start_is_found_on_the_next_request() {
            let mut worker = Local::start();
            assert_eq!(worker.run("whoami", &[], 20_000).fault, None);
            for _ in 0..2 {
                let missing = worker.run("abprobe", &[], 20_000);
                assert_eq!(missing.fault.as_deref(), Some("missing"));
            }
            let installed = worker.folder.join("abprobe.exe");
            std::fs::copy(worker.system32.join("whoami.exe"), &installed).expect("copy");
            let found = worker.run("abprobe", &[], 20_000);
            assert_eq!(found.fault, None);
            assert_eq!(found.code, 0);
            assert!(!found.out.trim().is_empty());
            // Gone again: the path the worker remembers is checked too.
            std::fs::remove_file(&installed).expect("remove");
            let gone = worker.run("abprobe", &[], 20_000);
            assert_eq!(gone.fault.as_deref(), Some("missing"));
        }

        /// A folder that only the registry's `PATH` names, as after an
        /// installation that happened while the worker ran: here the folder
        /// of Windows PowerShell, which the worker's own `PATH` lacks.
        #[test]
        fn a_program_on_the_registry_path_only_is_found_and_started() {
            let mut worker = Local::start();
            let exit = ["-NoProfile", "-NonInteractive", "-Command", "exit 7"];
            let ran = worker.run("powershell", &exit, 60_000);
            assert_eq!(ran.fault, None);
            assert_eq!(ran.code, 7);
            // Its folder is on the worker's `PATH` from then on, so a program
            // the worker starts finds it too.
            let shown = worker.run("where.exe", &["powershell.exe"], 20_000);
            assert_eq!(shown.code, 0, "{}", shown.out);
            assert!(
                shown.out.to_lowercase().contains("windowspowershell"),
                "{}",
                shown.out
            );
        }

        #[test]
        fn a_failure_after_starting_is_not_a_start_error() {
            let mut worker = Local::start();
            // The conversion to the signed WaitForExit argument fails
            // after Process.Start. The program itself is harmless.
            let failed = worker.run("whoami", &[], u64::from(u32::MAX));
            assert_eq!(failed.fault.as_deref(), Some("output"));
            assert_eq!(worker.run("whoami", &[], 20_000).fault, None);
        }

        #[test]
        fn a_program_past_its_deadline_is_ended_and_the_worker_goes_on() {
            let mut worker = Local::start();
            let hung = worker.run("ping", &["-n", "30", "127.0.0.1"], 700);
            assert_eq!(hung.fault.as_deref(), Some("deadline"));
            let after = worker.run("whoami", &[], 20_000);
            assert_eq!(after.fault, None);
            assert_eq!(after.code, 0);
        }

        /// A program ended at its deadline whose own child lives on and keeps
        /// both outputs open: `cmd` starts `ping`, which runs for about seven
        /// seconds. The worker waits for the two outputs together, two
        /// seconds, so its answer comes within the grace the app gives it;
        /// one wait after the other came to four seconds, and the app took
        /// the worker for lost.
        #[test]
        fn a_child_that_keeps_the_outputs_open_delays_the_answer_within_the_grace() {
            let mut worker = Local::start();
            // The first request also pays for what PowerShell loads once.
            assert_eq!(worker.run("whoami", &[], 20_000).fault, None);
            let limit = Duration::from_millis(700);
            let started = std::time::Instant::now();
            let hung = worker.run("cmd", &["/c", "ping -n 8 127.0.0.1"], 700);
            let took = started.elapsed();
            assert_eq!(hung.fault.as_deref(), Some("deadline"));
            // The child did hold the outputs: the wait ran its full time.
            assert!(took >= limit + Duration::from_millis(1900), "{took:?}");
            assert!(took < limit + ANSWER_GRACE, "{took:?}");
            let after = worker.run("whoami", &[], 20_000);
            assert_eq!(after.fault, None);
            assert_eq!(after.code, 0);
        }

        #[test]
        fn the_own_operations_answer_in_their_line_formats() {
            let mut worker = Local::start();
            let folder = worker.folder.to_str().expect("a UTF-8 path").to_owned();
            let made = worker.call(json!({ "op": "mkdir", "parent": folder, "name": "new one" }));
            assert_eq!(made.out, "OK\n");
            let again = worker.call(json!({ "op": "mkdir", "parent": folder, "name": "new one" }));
            assert_eq!(again.out, "ERR exists\n");
            let listed = worker.call(json!({ "op": "folders", "path": folder, "hidden": false }));
            let listing = crate::remote::dirs::parse(&listed.out).expect("a listing");
            assert_eq!(listing.entries, ["new one"]);
            let missing = format!("{folder}\\nope");
            let none = worker.call(json!({ "op": "folders", "path": missing, "hidden": false }));
            assert_eq!(none.out, "ERR notfound\n");
            let drives = worker.call(json!({ "op": "drives" }));
            let drives = crate::remote::dirs::parse(&drives.out).expect("the drives");
            assert_eq!(drives.path, "/");
            assert!(drives
                .entries
                .iter()
                .all(|d| d.len() == 3 && d.ends_with(":/")));
            assert!(!drives.entries.is_empty());
            assert_eq!(worker.call(json!({ "op": "interrupts" })).out, "True");
            let table = worker.call(json!({ "op": "processes" }));
            assert_eq!(table.fault, None);
            let own = worker.child.id();
            let row = parse_processes(&table.out)
                .into_iter()
                .find(|process| process.pid == own)
                .expect("the worker's own row");
            assert_eq!(row.parent, std::process::id());
            assert_eq!(row.program.to_lowercase(), "powershell.exe");
        }
    }
}
