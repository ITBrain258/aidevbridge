pub mod abortable_io;
pub mod connect_control;
pub mod operation_control;
pub mod russh_transport;

pub use connect_control::{ConnectControl, ConnectError, ConnectLimits};
pub use operation_control::{
    ExecError, ExecPhase, ExecReason, OperationControl, OperationError, PtyError, PtyPhase,
    PtyReason, Submission,
};

use async_trait::async_trait;

#[derive(Debug, Clone)]
pub struct ExecResult {
    /// Whether both complete byte streams were valid UTF-8 before display
    /// conversion. Identity parsers must reject false; the actual exit status
    /// and existing display strings remain available to other callers.
    pub utf8_valid: bool,
    pub stdout: String,
    pub stderr: String,
    pub code: u32,
}

/// Describes only the "where" (host, port, login name). The "how" (key,
/// agent, password) is separate, in `crate::ssh::auth::AuthMethod`: a fixed
/// `key_path` here would not cover three ways to sign in.
#[derive(Debug, Clone)]
pub struct HostSpec {
    pub hostname: String,
    pub port: u16,
    pub user: String,
}

/// Decides on a host key. A trait of its own on purpose, so that a
/// `RusshTransport` cannot be built without one (spec 2026-07-25 §4.3).
#[async_trait]
pub trait HostKeyPolicy: Send + Sync {
    async fn decide(&self, host: &str, port: u16, key_type: &str, key_b64: &str) -> bool;

    /// The key types (as in `known_hosts`: `ssh-ed25519`, `ssh-rsa`,
    /// `ecdsa-sha2-nistp256` ...) under which this policy already knows the
    /// host. The connection puts their algorithms first in the negotiation,
    /// as OpenSSH does: if a host is in `known_hosts` with ECDSA only, the
    /// server offers its ECDSA key instead of a new ed25519 one, and nobody
    /// has to be asked. The second leg of a pair and the repair name the type
    /// of their pin, so that they negotiate the same key. Without types,
    /// russh's order stays.
    fn known_key_types(&self, _host: &str, _port: u16) -> Vec<String> {
        Vec::new()
    }
}

/// The deadline of a single exec call (spec 2026-07-25 §4.2; MVP spec §4.1,
/// paragraph "Deadline"): opening the channel, exec, EOF and reading the
/// result. A series of calls may take longer in total
/// (`connection::SESSION_WALK_TIMEOUT`), a single one never.
pub const DEFAULT_EXEC_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15);

#[async_trait]
pub trait Transport: Send + Sync {
    async fn exec_with_deadline(
        &self,
        line: &str,
        timeout: std::time::Duration,
    ) -> anyhow::Result<ExecResult>;
    async fn exec(&self, line: &str) -> anyhow::Result<ExecResult> {
        self.exec_with_deadline(line, DEFAULT_EXEC_DEADLINE).await
    }
    async fn exec_mutation(&self, line: &str) -> anyhow::Result<ExecResult> {
        self.exec(line).await
    }
    async fn dispose(&self);
}

// No PTY channel in the `Transport` trait: `open_attach` is on purpose an
// INHERENT method of `RusshTransport`. The trait stays limited to
// exec/dispose, so that a second backend can implement it without
// rebuilding PTY semantics; hence only a re-export of `PtyHandle` here, no
// trait extension.
pub use russh_transport::{PendingPty, PtyHandle, RusshTransport};
