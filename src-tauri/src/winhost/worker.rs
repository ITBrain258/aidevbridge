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
        io.stream
            .write(format!("{}\n", STANDARD.encode(SCRIPT)).into_bytes())
            .await?;
        let ready = io.line(deadline).await?;
        if ready != "READY" {
            bail!("the host shell did not start: {ready:?}");
        }
        Ok(Self {
            io: tokio::sync::Mutex::new(io),
            next_id: AtomicU64::new(0),
            broken: AtomicBool::new(false),
        })
    }

    /// Whether the worker can still take requests. After a missing answer
    /// or the end of its channel it cannot, and a new one has to start.
    pub fn is_usable(&self) -> bool {
        !self.broken.load(Ordering::SeqCst)
    }

    /// Starts `program` with `args` on the host and returns its exit code
    /// and output. The worker ends the program after `limit`.
    pub async fn run(
        &self,
        program: &str,
        args: &[&str],
        limit: Duration,
    ) -> anyhow::Result<ExecResult> {
        if !is_program_name(program) {
            bail!("not a program name: {program:?}");
        }
        let mut io = self.io.lock().await;
        if !self.is_usable() {
            bail!("the host shell has ended");
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let request = serde_json::json!({
            "id": id,
            "file": program,
            "args": argv::command_line(args),
            "ms": u64::try_from(limit.as_millis()).unwrap_or(u64::MAX),
        });
        let deadline = Instant::now() + limit + ANSWER_GRACE;
        let answer = async {
            io.stream
                .write(format!("{}\n", STANDARD.encode(request.to_string())).into_bytes())
                .await?;
            loop {
                let line = io.line(deadline).await?;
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
                return Err(error);
            }
        };
        drop(io);
        let stdout = STANDARD
            .decode(&answer.out)
            .map_err(|_| anyhow!("the host shell's output is not base64"))?;
        let stderr = STANDARD
            .decode(&answer.err)
            .map_err(|_| anyhow!("the host shell's output is not base64"))?;
        match answer.fault.as_deref() {
            None => {}
            Some("missing") => bail!("{program} was not found on the host's PATH"),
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
}
