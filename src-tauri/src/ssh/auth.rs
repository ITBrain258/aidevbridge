//! Three ways to authenticate against the SSH server: a key (with an optional
//! passphrase), ssh-agent, a password (spec 2026-07-25 §8.4).
//!
//! Real users have passphrases, an ssh-agent service that Windows 11 disables
//! by default, and password logins. So every failure has to be
//! distinguishable: the message alone has to tell the user what to do
//! (spec 2026-07-25 §7.5).

use super::rsa_signer::PreparedRsa;
use russh::client::{self, Handle};
use russh::keys::agent::AgentIdentity;
use russh::keys::{ssh_key::private::KeypairData, PrivateKey, PrivateKeyWithHashAlg};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use zeroize::Zeroizing;

/// Windows: the named pipe of the OpenSSH `ssh-agent` Windows service, which
/// Windows 11 disables by default. Without the pipe (service off),
/// `connect_named_pipe` fails at once with `NotFound`; only on
/// `ERROR_PIPE_BUSY` (the service runs but is busy) does russh wait in a
/// loop. That case can wait: the controlled transport bounds the pipe connect
/// and all identities together with its single auth budget.
#[cfg(windows)]
const WINDOWS_SSH_AGENT_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";

/// One of the three authentication methods (spec 2026-07-25 §8.4).
#[derive(Clone)]
pub enum AuthMethod {
    Key {
        path: PathBuf,
        passphrase: Option<Zeroizing<String>>,
    },
    Agent,
    Password(Zeroizing<String>),
}

// Written by hand so that passphrase and password never reach a log or a
// panic. `Zeroizing` only zeroes on drop; up to zeroize 1.9.0 its derived
// `Debug` printed the plaintext. 1.9.1 prints `Zeroizing { .. }`, but
// Cargo.toml accepts any zeroize 1.x, so this type does not rely on that.
impl std::fmt::Debug for AuthMethod {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Key { path, passphrase } => f
                .debug_struct("Key")
                .field("path", path)
                .field("passphrase", &passphrase.as_ref().map(|_| "<redacted>"))
                .finish(),
            Self::Agent => write!(f, "Agent"),
            Self::Password(_) => write!(f, "Password(<redacted>)"),
        }
    }
}

/// The attempted method in `AuthError::MethodNotOffered`, by which
/// `user_message` picks its text. The key file way carries "publickey" and
/// falls into the general branch there.
const METHOD_PASSWORD: &str = "password";
const METHOD_AGENT: &str = "publickey (agent)";

/// Each variant needs its own message that tells the user what to do
/// (spec 2026-07-25 §7.5).
#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("host unreachable")]
    HostUnreachable,
    #[error("key unreadable: {0}")]
    KeyUnreadable(String),
    /// An encrypted key in the PEM format older than PKCS#8 (a `DEK-Info:`
    /// line) that russh cannot read: it takes only an RSA key encrypted with
    /// AES-128-CBC.
    #[error("legacy encrypted PEM key unreadable")]
    LegacyPemUnreadable,
    #[error("passphrase required")]
    PassphraseRequired,
    #[error("passphrase wrong")]
    PassphraseWrong,
    #[error("password wrong")]
    PasswordWrong,
    #[error("agent unavailable: {0}")]
    AgentUnavailable(String),
    /// The agent is reachable, but `request_identities()` returns no
    /// identity. Separate from `AgentUnavailable` because the right action
    /// differs: there, make the agent reachable (on Windows, start the
    /// service); here, load a key with `ssh-add`. The display text starts like
    /// that of `AgentUnavailable`.
    #[error("agent unavailable: no identities loaded: {0}")]
    AgentNoIdentities(String),
    #[error("method not offered: {0}")]
    MethodNotOffered(String),
    /// `AuthResult::Failure.partial_success`: the server accepted EXACTLY THE
    /// FACTOR THAT WAS TRIED, but per RFC 4252 §5.1 requires at least one
    /// more (for example `AuthenticationMethods publickey,password` in
    /// `sshd_config`). The factor may then no longer be in
    /// `remaining_methods`; "method not offered" or "wrong password" would be
    /// a lie. Multi-factor sign-in is not a goal of this version
    /// (spec 2026-07-25 §8.4), but the application has to SAY so. The display
    /// text starts like that of `MethodNotOffered`.
    #[error("method not offered: partial-success: {0}")]
    MultiFactorRequired(String),
    #[error("secure signing failed")]
    SigningFailed,
}

impl AuthError {
    /// Each variant needs its own message that tells the user what to do
    /// (spec 2026-07-25 §7.5). The carried text never changes the message,
    /// except for `MethodNotOffered`: there it is the ATTEMPTED method, which
    /// this module sets itself (`METHOD_PASSWORD`, `METHOD_AGENT`, otherwise
    /// "publickey" for the key file), not text from the server.
    pub fn user_message(&self) -> &'static str {
        match self {
            Self::HostUnreachable => "Host not reachable. Check hostname, port and network.",
            Self::KeyUnreadable(_) => "Key file could not be read. Check the path and permissions.",
            Self::LegacyPemUnreadable => {
                "This key is encrypted in an old PEM format, and aidevbridge could not read it. \
                 Convert it with: ssh-keygen -p -f <key file>"
            }
            Self::PassphraseRequired => "This key is passphrase-protected. Enter the passphrase.",
            Self::PassphraseWrong => "Wrong passphrase for this key.",
            Self::PasswordWrong => "Wrong password for this account.",
            Self::SigningFailed => {
                "Secure signing failed. Try again or choose another authentication method."
            }
            // The way to the agent differs per system: on Windows the
            // service behind the named pipe, on macOS the socket that launchd
            // puts into `SSH_AUTH_SOCK` (`connect_agent`).
            Self::AgentUnavailable(_) if cfg!(windows) => {
                "ssh-agent not reachable. On Windows 11 the service is disabled by default — \
                 start it with: Set-Service ssh-agent -StartupType Automatic; Start-Service ssh-agent"
            }
            Self::AgentUnavailable(_) if cfg!(target_os = "macos") => {
                "ssh-agent not reachable. On macOS launchd provides it: check that \
                 launchctl getenv SSH_AUTH_SOCK names a socket and that ssh-add -l answers, \
                 or choose a key file."
            }
            Self::AgentUnavailable(_) => {
                "ssh-agent not reachable. Check that SSH_AUTH_SOCK names a running agent and \
                 that ssh-add -l answers, or choose a key file."
            }
            Self::AgentNoIdentities(_) => {
                "ssh-agent is reachable but has no keys loaded. Add one with: ssh-add"
            }
            // Spec 2026-11-15 §3.4: a refused key is the most common first
            // error of a new user (wrong user name, public key missing on the
            // host), and a message saying the server does not offer the
            // method would send them to the server configuration instead of
            // `authorized_keys`. For a key the classifier cannot tell
            // "refused" from "not offered at all"
            // (`classify_publickey_failure`); the first sentence holds in
            // both cases, the second names the likely cause.
            Self::MethodNotOffered(method) if method == METHOD_PASSWORD => {
                "This server doesn't accept password sign-in for this account. Sign in with \
                 an SSH key instead."
            }
            Self::MethodNotOffered(method) if method == METHOD_AGENT => {
                "The server didn't accept any key from ssh-agent for this user. Check the \
                 user name, and that one of the agent's public keys is in \
                 ~/.ssh/authorized_keys on the host."
            }
            Self::MethodNotOffered(_) => {
                "The server didn't accept this key for this user. Check the user name, and \
                 that the key's public half is in ~/.ssh/authorized_keys on the host."
            }
            Self::MultiFactorRequired(_) => {
                "This account requires more than one authentication factor (e.g. key + \
                 password). aidevbridge does not support multi-factor authentication in \
                 this version."
            }
        }
    }
}

/// Maps the error texts of the key loader (`russh::keys::Error`, through
/// `.to_string()`) to the variants.
///
/// What counts are the real error texts, not made-up examples like
/// `"PEM error: ..."`: the russh/ssh-key error chain uses other words. This is
/// checked against the sources (the vendored russh, ssh-key) and by hermetic
/// tests against real key fixtures (`real_encrypted_key_*` in the test module
/// below, and the format tests of `rsa_signer`):
///
/// - No passphrase given, key encrypted: `russh::keys::Error::KeyIsEncrypted`
///   -> `"The key is encrypted"`, or for a PuTTY file
///   `"PPK parsing error: private key is encrypted"`; `contains("encrypted")`
///   matches both.
/// - Wrong passphrase, OpenSSH format with a non-AEAD cipher (such as
///   `aes256-ctr`, the default of `ssh-keygen`): the "checkint" comparison
///   in `ssh_key::PrivateKey::decode_privatekey_comment_pair` fails with
///   `ssh_key::Error::Crypto` -> `"SshKey: cryptographic error"`. That holds
///   NEITHER `"decryption failed"` NOR `"incorrect mac"`. Without the extra
///   `contains("crypto")` clause, every wrong passphrase for a standard
///   ed25519 key would be sorted as `KeyUnreadable`: a misleading message
///   ("file not readable" instead of "wrong passphrase").
/// - `"decryption failed"` is the text for encrypted PKCS#8 keys, whose
///   errors come through the `pkcs8` crate (`"PKCS#5 decryption failed"`),
///   and `"incorrect mac"` the one for encrypted PuTTY files (`"incorrect
///   MAC"`). The whole phrase, not `"mac"` alone: a PuTTY file without its
///   `Private-MAC` line says `"missing value for key: Mac"`, and that file is
///   damaged, whatever the passphrase.
/// - A wrong passphrase for a legacy encrypted PEM key (`Proc-Type:
///   4,ENCRYPTED`, `DEK-Info: AES-128-CBC`) is recognised by its error type in
///   `decode_key_source`, not here: its text, `"Padding error"`, names no key.
///   A damaged file of that format gives the same error and so reads as a
///   wrong passphrase too, even with the right one.
pub fn classify_key_error(msg: &str) -> AuthError {
    let m = msg.to_ascii_lowercase();
    if m.contains("encrypted") && !m.contains("decryption") {
        AuthError::PassphraseRequired
    } else if m.contains("decryption failed") || m.contains("incorrect mac") || m.contains("crypto")
    {
        AuthError::PassphraseWrong
    } else {
        AuthError::KeyUnreadable(msg.to_string())
    }
}

/// Builds `MultiFactorRequired` for the `partial_success` case, shared by all
/// three ways, so that the text is built the same for key, agent and
/// password. The key and password ways reach it through their `classify_*`
/// function; the agent loop calls it itself.
fn partial_success_error(method_label: &str) -> AuthError {
    AuthError::MultiFactorRequired(format!(
        "{method_label} was accepted by the server, but it requires an additional \
         authentication factor (multi-factor authentication is not supported)"
    ))
}

/// Maps a failed `AuthResult` of the public key ways (key and agent,
/// spec 2026-07-25 §8.4) to the right variant. The key way passes its
/// `partial_success`; the agent loop handles `partial_success` itself
/// (`partial_success_error`) and calls this only with `false`, once no
/// identity fits.
///
/// Checks `partial_success` FIRST, see `AuthError::MultiFactorRequired`. If
/// `partial_success` is false, the result is `MethodNotOffered`, without
/// reading `remaining_methods`. Unlike the password way
/// (`classify_password_failure`), there is no `AuthError` variant that would
/// tell "key decrypted correctly but refused by the server" from "method not
/// offered": both map to `MethodNotOffered(method_label)` anyway, so reading
/// `remaining_methods` would add nothing here (a known limit).
fn classify_publickey_failure(partial_success: bool, method_label: &str) -> AuthError {
    if partial_success {
        return partial_success_error(method_label);
    }
    AuthError::MethodNotOffered(method_label.to_string())
}

/// Maps a failed password attempt to the right variant, instead of reporting
/// every failure as "wrong password".
///
/// Checks `partial_success` FIRST, see `AuthError::MultiFactorRequired`: a
/// password accepted under server-enforced multi-factor authentication must
/// be reported neither as `PasswordWrong` (the password was right) nor as the
/// generic `MethodNotOffered` (the method was offered and accepted).
///
/// Only then does the rest apply. Per russh's doc comment ("The server
/// suggests to proceed with these auth methods"), `remaining_methods` lists
/// the methods with which the server thinks a further attempt makes sense:
/// the list RFC 4252 §5.1 calls "authentications that can continue". If
/// `Password` is missing there, the server does not offer password
/// authentication for this account at all (for example
/// `PasswordAuthentication no` in `sshd_config`): "wrong password" would
/// mislead, as the password was never checked. If `Password` is still there,
/// the server refused this password but does offer the method.
///
/// Takes `&MethodSet` and `bool` on purpose instead of the whole
/// `AuthResult`: an `unreachable!()` for `AuthResult::Success` would only be
/// unreachable at a correctly guarded call site, and so a silent panic path
/// on reuse. With this signature the success case is ruled out by structure
/// at the caller (`authenticate_prepared`): no value of these parameters
/// stands for `AuthResult::Success`, so there is no panic path to define
/// away.
fn classify_password_failure(
    remaining_methods: &russh::MethodSet,
    partial_success: bool,
) -> AuthError {
    if partial_success {
        return partial_success_error("password");
    }
    if remaining_methods.contains(&russh::MethodKind::Password) {
        AuthError::PasswordWrong
    } else {
        AuthError::MethodNotOffered(METHOD_PASSWORD.into())
    }
}

/// Maps any connection error (pipe or socket not reachable, `SSH_AUTH_SOCK`
/// not set, ...) to `AuthError::AgentUnavailable`. Shared by the Windows and
/// Unix branches, so that the classification sits in one place.
fn agent_unavailable(e: impl std::fmt::Display) -> AuthError {
    AuthError::AgentUnavailable(e.to_string())
}

/// Builds `AgentNoIdentities` for "agent reachable, but no identities
/// loaded". A function of its own so that it can be unit-tested without a
/// real agent process (see the test module below).
fn agent_has_no_identities_error() -> AuthError {
    AuthError::AgentNoIdentities("agent is reachable but has no identities loaded".into())
}

#[cfg(unix)]
async fn connect_agent(
) -> Result<russh::keys::agent::client::AgentClient<tokio::net::UnixStream>, AuthError> {
    russh::keys::agent::client::AgentClient::connect_env()
        .await
        .map_err(agent_unavailable)
}

/// Like `connect_agent`, but with a Unix socket path of the caller's choice;
/// the counterpart of the Windows `connect_agent_at`, for tests only. The
/// production `connect_agent` stays with `connect_env()` on purpose (it reads
/// `SSH_AUTH_SOCK`, with russh's special mapping of `NotFound` to
/// `BadAuthSock`), but a test needs a path that surely does not exist,
/// whatever `SSH_AUTH_SOCK` is on the build machine. Hence separate and only
/// under `#[cfg(test)]`, so that a normal build has no dead, unused symbol.
#[cfg(all(unix, test))]
async fn connect_agent_at(
    path: &str,
) -> Result<russh::keys::agent::client::AgentClient<tokio::net::UnixStream>, AuthError> {
    russh::keys::agent::client::AgentClient::connect_uds(path)
        .await
        .map_err(agent_unavailable)
}

#[cfg(windows)]
async fn connect_agent() -> Result<
    russh::keys::agent::client::AgentClient<tokio::net::windows::named_pipe::NamedPipeClient>,
    AuthError,
> {
    connect_agent_at(WINDOWS_SSH_AGENT_PIPE).await
}

/// Like `connect_agent`, but with a pipe path of the caller's choice, so that
/// a test can reproduce "service off" without depending on the state of the
/// `ssh-agent` service on the build machine (see the test module below).
#[cfg(windows)]
async fn connect_agent_at(
    pipe: &str,
) -> Result<
    russh::keys::agent::client::AgentClient<tokio::net::windows::named_pipe::NamedPipeClient>,
    AuthError,
> {
    russh::keys::agent::client::AgentClient::connect_named_pipe(pipe)
        .await
        .map_err(agent_unavailable)
}

/// Asks the agent for its loaded identities and tries them in turn. Generic
/// over the stream type, so that the Unix socket and the Windows named pipe
/// share the logic.
async fn authenticate_with_agent<H, S>(
    handle: &mut Handle<H>,
    user: &str,
    mut agent: russh::keys::agent::client::AgentClient<S>,
) -> Result<(), AuthError>
where
    H: client::Handler,
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send,
{
    let ids = agent
        .request_identities()
        .await
        .map_err(agent_unavailable)?;
    if ids.is_empty() {
        // The agent IS reachable and only lacks loaded keys: the right action
        // is `ssh-add`, not making the agent reachable (see
        // `AuthError::AgentNoIdentities`).
        return Err(agent_has_no_identities_error());
    }
    // Whether the agent refused a signature; if no identity fits, that
    // refusal, not the server's rejection, is the reason.
    let mut refused = false;
    for id in ids {
        // Certificate identities need `authenticate_certificate_with`, a way
        // of their own that is out of scope here (spec 2026-07-25 §8.4 names
        // key, agent and password, no certificates).
        let AgentIdentity::PublicKey { key, .. } = id else {
            continue;
        };
        // The RSA hash follows server-sig-algs. `best_supported_rsa_hash()`
        // waits up to one second for EXT_INFO (RFC 8308), which must not
        // slow down an ed25519 login, so it is only asked for RSA keys.
        let hash = if key.algorithm().is_rsa() {
            choose_rsa_hash(handle.best_supported_rsa_hash().await)
        } else {
            None
        };
        // If the agent refuses the signature (SSH_AGENT_FAILURE, for example
        // after a declined `ssh-add -c` confirmation or for a FIDO key that
        // was not touched), the loop goes on with the next identity, as
        // OpenSSH does. That needs russh 0.65 or later (upstream #788), which
        // keeps the session usable after such a refusal; older versions left
        // it hanging. Any other error ends the loop: without a session
        // (`Send`) or with a broken agent (IO or protocol error), the next
        // identity would fail too. If the server ends the session only after
        // a refusal (for example MaxAuthTries, or LoginGraceTime while the
        // confirmation was open), the refusal stays the reason:
        // `SigningFailed` stops the automatic reconnect instead of asking
        // again.
        let result = match handle
            .authenticate_publickey_with(user, key, hash, &mut agent)
            .await
        {
            Ok(result) => result,
            Err(russh::AgentAuthError::Key(russh::keys::Error::AgentFailure)) => {
                refused = true;
                continue;
            }
            Err(russh::AgentAuthError::Send(_)) if refused => {
                return Err(AuthError::SigningFailed);
            }
            Err(error) => return Err(agent_sign_error(error)),
        };
        match result {
            russh::client::AuthResult::Success => return Ok(()),
            // Check partial_success FIRST and report it at once instead of
            // trying more identities: a second key does not usually supply
            // the missing second factor (spec 2026-07-25 §8.4 leaves 2FA out
            // of this version), and an honest stop beats a silent chain of
            // further failures.
            russh::client::AuthResult::Failure {
                partial_success: true,
                ..
            } => return Err(partial_success_error("publickey (agent)")),
            russh::client::AuthResult::Failure {
                partial_success: false,
                ..
            } => continue,
        }
    }
    if refused {
        return Err(AuthError::SigningFailed);
    }
    Err(classify_publickey_failure(false, METHOD_AGENT))
}

/// Maps the error of an agent sign-in. `Send` means the SSH session itself is
/// gone: a connection error. `Key` comes from the agent: a refused signature
/// (SSH_AGENT_FAILURE, for example after a declined `ssh-add -c` confirmation
/// or for a FIDO key that was not touched), but also IO and protocol errors
/// of the agent. All of them count as signing failures; `SigningFailed` is a
/// sign-in error and so ends the automatic reconnect instead of asking again
/// on every attempt. `authenticate_with_agent` handles a refused signature
/// itself: it tries the next identity and reports `SigningFailed` only when
/// none fits.
fn agent_sign_error(error: russh::AgentAuthError) -> AuthError {
    match error {
        russh::AgentAuthError::Send(_) => AuthError::HostUnreachable,
        russh::AgentAuthError::Key(_) => AuthError::SigningFailed,
    }
}

/// Maps `server-sig-algs` (from `Handle::best_supported_rsa_hash()`, EXT_INFO
/// per RFC 8308) to the hash for an RSA public key sign-in. `None` (the server
/// says nothing, because it sends no EXT_INFO or the wait for it fails): fall
/// back to SHA-256, because every OpenSSH from 7.2 on can do it and OpenSSH
/// from 8.8 on refuses the old `ssh-rsa`/SHA-1. `Some(None)`: the server did
/// answer but can only do `ssh-rsa`; then `hash_alg` stays `None` (no other
/// way would be left). `Some(Some(h))`: the server supports `h`, which is
/// used. `Err(_)`: the query itself failed (for example `SendError`), handled
/// like "the server says nothing": SHA-256.
pub fn choose_rsa_hash(
    negotiated: Result<Option<Option<russh::keys::HashAlg>>, russh::Error>,
) -> Option<russh::keys::HashAlg> {
    match negotiated {
        // `Some(None)` only comes when the server lists no rsa-sha2-*; then
        // the sign-in uses `ssh-rsa`/SHA-1 (signed by the agent, or by
        // `LocalRsaSigner` for a key file). This fallback stays on purpose
        // and is in SECURITY.md as an accepted risk.
        Ok(Some(inner)) => inner,
        Ok(None) | Err(_) => Some(russh::keys::HashAlg::Sha256),
    }
}

pub(crate) enum PreparedKey {
    Rsa(Box<PreparedRsa>),
    Other(Arc<PrivateKey>),
}

/// One authentication's prepared credentials. A connection pair may share its
/// password/non-RSA owner; there is no private-key Clone or app-wide cache.
pub(crate) enum PreparedAuth {
    Key(PreparedKey),
    Password(Arc<Zeroizing<String>>),
    Agent,
}

/// Without a password, russh (0.67.1) parses an encrypted PKCS#8 envelope as
/// plaintext. So only a structurally valid envelope is recognized here, at
/// the decoder boundary, and the UI can ask for the missing passphrase.
///
/// The import of a key file (`key_files::public_key_of`) asks the same
/// question: without a passphrase, `PassphraseRequired` means the file is
/// encrypted.
pub(super) fn decode_key_source(
    source: &str,
    passphrase: Option<&str>,
) -> Result<PrivateKey, AuthError> {
    if passphrase.is_none() && is_encrypted_pkcs8(source) {
        return Err(AuthError::PassphraseRequired);
    }
    russh::keys::decode_secret_key(source, passphrase).map_err(|error| {
        let message = error.to_string();
        // Only the decoder of legacy encrypted PEM keys unpads, and only with
        // a passphrase. A wrong one gives a wrong AES key, and the PKCS#7
        // padding of the decrypted text breaks. About one wrong passphrase in
        // 256 leaves a valid padding by chance; the PKCS#1 decoding after it
        // then fails instead, and its text decides. A damaged file (a corrupt
        // last block, or a body whose length is not a multiple of 16) breaks
        // the padding as well and is then reported as a wrong passphrase,
        // even with the right one; a wrong passphrase is the common case.
        let classified = if matches!(error, russh::keys::Error::Unpad(_)) {
            AuthError::PassphraseWrong
        } else {
            classify_key_error(&message)
        };
        match classified {
            // Without a passphrase none can be wrong: a checksum error
            // ("cryptographic error") then means the file itself is damaged.
            AuthError::PassphraseWrong if passphrase.is_none() => AuthError::KeyUnreadable(message),
            // russh parses a key with a cipher it does not know as if it were
            // not encrypted, and any key it decrypts as RSA; its error names
            // neither cause.
            AuthError::KeyUnreadable(_)
                if source.lines().any(|line| line.starts_with("DEK-Info: ")) =>
            {
                AuthError::LegacyPemUnreadable
            }
            classified => classified,
        }
    })
}

fn is_encrypted_pkcs8(source: &str) -> bool {
    use rsa::pkcs8::{der::pem::Decoder, EncryptedPrivateKeyInfoRef};

    // PuTTY has decoder precedence. An inline comment, another PEM block,
    // or a header without a valid PEM/DER body must not trigger the dialog.
    if source.trim_start().starts_with("PuTTY-User-Key-File-")
        || source.lines().find(|line| line.starts_with("-----BEGIN "))
            != Some("-----BEGIN ENCRYPTED PRIVATE KEY-----")
    {
        return false;
    }
    // russh also accepts unwrapped PEM output. Let the existing PEM library
    // detect the line width rather than restricting files to 64 columns.
    let Ok(mut decoder) = Decoder::new_detect_wrap(source.trim_end().as_bytes()) else {
        return false;
    };
    let mut document = Zeroizing::new(Vec::new());
    decoder.type_label() == "ENCRYPTED PRIVATE KEY"
        && decoder.decode_to_end(&mut document).is_ok()
        && EncryptedPrivateKeyInfoRef::try_from(document.as_slice())
            .is_ok_and(|info| !info.encrypted_data.as_bytes().is_empty())
}

/// Load/decrypt/validate before opening a network connection. The outer file
/// buffer is zeroizing; the existing decoder still owns its own intermediate
/// buffers, so this does not promise complete erasure of all decoder memory.
fn load_key(path: &Path, passphrase: Option<&str>) -> Result<PrivateKey, AuthError> {
    let source = read_key_file(path)?;
    decode_key_source(&source, passphrase)
}

/// Reads a key file: only a regular file, and at most `MAX_KEY_FILE_BYTES`,
/// the limit of the import on Android. The path comes from the settings or
/// from a suggestion of `~/.ssh/config`; an `IdentityFile /dev/zero` or a
/// very large file would otherwise fill the memory, and a device or a pipe
/// would hold one of the few preparation workers. The buffer is large enough
/// from the start: a growing one would leave parts of the key behind, not
/// zeroed, when it is copied.
fn read_key_file(path: &Path) -> Result<Zeroizing<String>, AuthError> {
    use crate::ssh::key_files::MAX_KEY_FILE_BYTES;
    let unreadable = |error: std::io::Error| AuthError::KeyUnreadable(error.to_string());
    if names_device(path) || !std::fs::metadata(path).map_err(unreadable)?.is_file() {
        return Err(AuthError::KeyUnreadable("not a regular file".into()));
    }
    let mut source = Zeroizing::new(String::with_capacity(MAX_KEY_FILE_BYTES + 1));
    std::fs::File::open(path)
        .and_then(|file| {
            file.take(MAX_KEY_FILE_BYTES as u64 + 1)
                .read_to_string(&mut source)
        })
        .map_err(unreadable)?;
    if source.len() > MAX_KEY_FILE_BYTES {
        return Err(AuthError::KeyUnreadable(
            "larger than a key file can be".into(),
        ));
    }
    Ok(source)
}

/// Does the path name a device or a named pipe on Windows (`\\.\pipe\...`,
/// `\\?\pipe\...`, `\\server\pipe\...`)? There `FileType::is_file()` takes
/// anything that is neither folder nor link for a file, and reading a silent
/// pipe would never return. A key file lives on a drive or a share. On Unix,
/// `is_file()` is false for devices and FIFOs.
#[cfg(windows)]
fn names_device(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::DeviceNS(_) | Prefix::Verbatim(_) => true,
            Prefix::UNC(_, share) | Prefix::VerbatimUNC(_, share) => {
                share.eq_ignore_ascii_case("pipe")
            }
            Prefix::Disk(_) | Prefix::VerbatimDisk(_) => false,
        },
        _ => false,
    }
}

#[cfg(not(windows))]
fn names_device(_path: &Path) -> bool {
    false
}

pub(crate) fn prepare_auth(method: &AuthMethod) -> Result<PreparedAuth, AuthError> {
    match method {
        AuthMethod::Key { path, passphrase } => {
            let key = load_key(path, passphrase.as_ref().map(|value| value.as_str()))?;
            let prepared = match key.key_data() {
                KeypairData::Rsa(rsa) => {
                    PreparedKey::Rsa(Box::new(PreparedRsa::new(rsa, key.public_key().clone())?))
                }
                _ => PreparedKey::Other(Arc::new(key)),
            };
            Ok(PreparedAuth::Key(prepared))
        }
        AuthMethod::Password(password) => Ok(PreparedAuth::Password(Arc::new(password.clone()))),
        AuthMethod::Agent => Ok(PreparedAuth::Agent),
    }
}

/// Production preparation transfers password ownership without a second copy.
/// Key passphrases are released as soon as this bounded worker finishes.
pub(crate) fn prepare_auth_owned(method: AuthMethod) -> Result<PreparedAuth, AuthError> {
    match method {
        AuthMethod::Password(password) => Ok(PreparedAuth::Password(Arc::new(password))),
        method => prepare_auth(&method),
    }
}

/// Prepare both sequential connections before either opens TCP. File loading
/// and decoding happen once; both RSA preparations finish here, before hash
/// negotiation. The password buffer is moved into one attempt-local owner and
/// borrowed by each authentication until the last prepared value is dropped.
pub(crate) fn prepare_auth_pair_owned(
    method: AuthMethod,
) -> Result<(PreparedAuth, PreparedAuth), AuthError> {
    prepare_auth_pair_with_loader(method, load_key)
}

fn prepare_auth_pair_with_loader(
    method: AuthMethod,
    load: impl FnOnce(&Path, Option<&str>) -> Result<PrivateKey, AuthError>,
) -> Result<(PreparedAuth, PreparedAuth), AuthError> {
    match method {
        AuthMethod::Key { path, passphrase } => {
            let key = load(&path, passphrase.as_ref().map(|value| value.as_str()))?;
            drop(passphrase);
            let (first, second) = match key.key_data() {
                KeypairData::Rsa(rsa) => (
                    PreparedKey::Rsa(Box::new(PreparedRsa::new(rsa, key.public_key().clone())?)),
                    PreparedKey::Rsa(Box::new(PreparedRsa::new(rsa, key.public_key().clone())?)),
                ),
                _ => {
                    let key = Arc::new(key);
                    (
                        PreparedKey::Other(Arc::clone(&key)),
                        PreparedKey::Other(key),
                    )
                }
            };
            Ok((PreparedAuth::Key(first), PreparedAuth::Key(second)))
        }
        AuthMethod::Password(password) => {
            let password = Arc::new(password);
            Ok((
                PreparedAuth::Password(Arc::clone(&password)),
                PreparedAuth::Password(password),
            ))
        }
        AuthMethod::Agent => Ok((PreparedAuth::Agent, PreparedAuth::Agent)),
    }
}

/// Only accepts credentials prepared before connect; there is no second,
/// late-loading RSA authentication entry point.
pub(crate) async fn authenticate_prepared<H: client::Handler>(
    handle: &mut Handle<H>,
    user: &str,
    method: PreparedAuth,
) -> Result<(), AuthError> {
    match method {
        PreparedAuth::Key(key) => {
            let result = match key {
                PreparedKey::Rsa(key) => {
                    let hash = choose_rsa_hash(handle.best_supported_rsa_hash().await);
                    let mut signer = key.into_signer(hash)?;
                    handle
                        .authenticate_publickey_with(
                            user,
                            signer.public_key().clone(),
                            hash,
                            &mut signer,
                        )
                        .await
                        .map_err(AuthError::from)?
                }
                PreparedKey::Other(key) => {
                    // Keep this boundary fail-closed even if a future caller
                    // constructs the wrong prepared variant inside the crate.
                    if key.algorithm().is_rsa() {
                        return Err(AuthError::SigningFailed);
                    }
                    handle
                        .authenticate_publickey(user, PrivateKeyWithHashAlg::new(key, None))
                        .await
                        .map_err(|_| AuthError::HostUnreachable)?
                }
            };
            match result {
                russh::client::AuthResult::Success => Ok(()),
                russh::client::AuthResult::Failure {
                    partial_success, ..
                } => Err(classify_publickey_failure(partial_success, "publickey")),
            }
        }
        PreparedAuth::Password(pw) => {
            let r = handle
                .authenticate_password(user, pw.as_str())
                .await
                .map_err(|_| AuthError::HostUnreachable)?;
            match r {
                russh::client::AuthResult::Success => Ok(()),
                russh::client::AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                } => Err(classify_password_failure(
                    &remaining_methods,
                    partial_success,
                )),
            }
        }
        PreparedAuth::Agent => {
            let agent = connect_agent().await?;
            authenticate_with_agent(handle, user, agent).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const ENCRYPTED_PKCS8: &str =
        include_str!("../../tests/fixtures/rsa-signing/russh-rsa-pkcs8-encrypted.pem");
    const PLAIN_PKCS8: &str = include_str!("../../tests/fixtures/rsa-signing/rsa2048-pkcs8.pem");

    struct AuthPairFixture(PathBuf);

    impl AuthPairFixture {
        fn new(source: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "aidevbridge-auth-pair-public-fixture-{}.key",
                rand::random::<u64>()
            ));
            std::fs::write(&path, source).unwrap();
            Self(path)
        }

        fn method(&self, passphrase: Option<&str>) -> AuthMethod {
            AuthMethod::Key {
                path: self.0.clone(),
                passphrase: passphrase.map(|value| Zeroizing::new(value.to_owned())),
            }
        }
    }

    impl Drop for AuthPairFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn auth_pair_loads_and_decodes_once_then_shares_non_rsa_owner() {
        let fixture = AuthPairFixture::new(ED25519_AESCTR_KEY);
        let mut loads = 0;
        let pair = prepare_auth_pair_with_loader(fixture.method(Some("test")), |path, phrase| {
            loads += 1;
            assert_eq!(phrase, Some("test"));
            let key = load_key(path, phrase)?;
            // Neither preparation may read/decode this replacement. The same
            // loader boundary is used by the consuming production entry point.
            std::fs::write(path, "changed synthetic file after first decode").unwrap();
            Ok(key)
        })
        .unwrap();
        assert_eq!(loads, 1);
        let (
            PreparedAuth::Key(PreparedKey::Other(first)),
            PreparedAuth::Key(PreparedKey::Other(second)),
        ) = pair
        else {
            panic!("fixture must prepare two non-RSA authentications")
        };
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(Arc::strong_count(&first), 2);
        let lifetime = Arc::downgrade(&first);
        drop(first);
        assert_eq!(lifetime.strong_count(), 1);
        assert!(!second.algorithm().is_rsa());
        drop(second);
        assert!(lifetime.upgrade().is_none());
        assert!(matches!(
            prepare_auth_pair_owned(fixture.method(Some("test"))),
            Err(AuthError::KeyUnreadable(_))
        ));
    }

    /// The path of a key file can also come from a suggestion of
    /// `~/.ssh/config`. Only a regular file is read, and only up to the limit
    /// of a key file.
    #[test]
    fn key_file_read_is_bounded_and_takes_regular_files_only() {
        use crate::ssh::key_files::MAX_KEY_FILE_BYTES;
        let reason = |path: &Path| match read_key_file(path) {
            Err(AuthError::KeyUnreadable(reason)) => reason,
            other => panic!("falsches Ergebnis: {:?}", other.map(|source| source.len())),
        };

        let at_limit = AuthPairFixture::new(&"a".repeat(MAX_KEY_FILE_BYTES));
        assert_eq!(
            read_key_file(&at_limit.0).unwrap().len(),
            MAX_KEY_FILE_BYTES
        );
        let too_large = AuthPairFixture::new(&"a".repeat(MAX_KEY_FILE_BYTES + 1));
        assert!(reason(&too_large.0).contains("larger"));
        assert!(reason(&std::env::temp_dir()).contains("regular file"));
        let missing = std::env::temp_dir().join(format!(
            "aidevbridge-auth-missing-key-{}.key",
            rand::random::<u64>()
        ));
        assert!(reason(&missing).contains("os error"));
        // The limit also holds on the sign-in path itself.
        assert!(matches!(
            prepare_auth_pair_owned(too_large.method(None)),
            Err(AuthError::KeyUnreadable(_))
        ));
    }

    /// On Windows `is_file()` takes a named pipe for a file, and reading it
    /// would never return. The app refuses such paths without touching them.
    #[cfg(windows)]
    #[test]
    fn a_windows_device_or_pipe_path_is_not_a_key_file() {
        for path in [
            r"\\.\pipe\openssh-ssh-agent",
            r"\\.\COM1",
            r"\\?\pipe\aidevbridge-no-such-pipe",
            r"\\server\pipe\name",
            r"\\server\PIPE\name",
        ] {
            assert!(names_device(Path::new(path)), "{path}");
            match read_key_file(Path::new(path)) {
                Err(AuthError::KeyUnreadable(reason)) => {
                    assert!(reason.contains("regular file"), "{path}: {reason}")
                }
                other => panic!(
                    "falsches Ergebnis fuer {path}: {:?}",
                    other.map(|source| source.len())
                ),
            }
        }
        for path in [
            r"C:\Users\U\.ssh\id_ed25519",
            r"\\?\C:\Users\U\.ssh\id_ed25519",
            r"\\server\share\keys\id_ed25519",
            r"\\?\UNC\server\share\id_ed25519",
            r"relative\id_ed25519",
        ] {
            assert!(!names_device(Path::new(path)), "{path}");
        }
    }

    #[test]
    fn auth_pair_password_moves_one_buffer_and_releases_after_last_owner() {
        for reverse_drop_order in [false, true] {
            let password = Zeroizing::new("synthetic-pair-password".to_owned());
            let storage = password.as_ptr();
            let (PreparedAuth::Password(first), PreparedAuth::Password(second)) =
                prepare_auth_pair_owned(AuthMethod::Password(password)).unwrap()
            else {
                panic!("password pair")
            };
            assert!(Arc::ptr_eq(&first, &second));
            assert_eq!(
                first.as_ptr(),
                storage,
                "owned preparation must not clone plaintext"
            );
            assert_eq!(second.as_ptr(), storage);
            assert_eq!(Arc::strong_count(&first), 2);
            let lifetime = Arc::downgrade(&first);
            let (first, second) = if reverse_drop_order {
                (second, first)
            } else {
                (first, second)
            };
            drop(first);
            assert_eq!(lifetime.strong_count(), 1);
            assert_eq!(second.as_str(), "synthetic-pair-password");
            drop(second);
            assert!(lifetime.upgrade().is_none(), "last owner drops Zeroizing");
        }
    }

    #[test]
    fn auth_pair_agent_prepares_two_independent_agent_attempts() {
        assert!(matches!(
            prepare_auth_pair_owned(AuthMethod::Agent),
            Ok((PreparedAuth::Agent, PreparedAuth::Agent))
        ));
    }

    #[test]
    fn auth_pair_preserves_encrypted_pkcs8_and_file_error_classes() {
        let fixture = AuthPairFixture::new(ENCRYPTED_PKCS8);
        assert!(matches!(
            prepare_auth_pair_owned(fixture.method(None)),
            Err(AuthError::PassphraseRequired)
        ));
        assert!(matches!(
            prepare_auth_pair_owned(fixture.method(Some("wrong"))),
            Err(AuthError::PassphraseWrong)
        ));
        assert!(matches!(
            prepare_auth_pair_owned(fixture.method(Some("blabla"))),
            Ok((
                PreparedAuth::Key(PreparedKey::Rsa(_)),
                PreparedAuth::Key(PreparedKey::Rsa(_))
            ))
        ));
        std::fs::remove_file(&fixture.0).unwrap();
        assert!(matches!(
            prepare_auth_pair_owned(fixture.method(Some("blabla"))),
            Err(AuthError::KeyUnreadable(_))
        ));
    }

    #[test]
    fn auth_single_password_preparation_remains_compatible() {
        let password = Zeroizing::new("synthetic-single-password".to_owned());
        let storage = password.as_ptr();
        let PreparedAuth::Password(prepared) =
            prepare_auth_owned(AuthMethod::Password(password)).unwrap()
        else {
            panic!("owned password")
        };
        assert_eq!(prepared.as_ptr(), storage);
        assert_eq!(Arc::strong_count(&prepared), 1);
        let method = AuthMethod::Password(Zeroizing::new("synthetic-borrowed-password".to_owned()));
        let PreparedAuth::Password(borrowed) = prepare_auth(&method).unwrap() else {
            panic!("borrowed password")
        };
        assert_eq!(borrowed.as_str(), "synthetic-borrowed-password");
        drop(borrowed);
        let AuthMethod::Password(original) = method else {
            unreachable!()
        };
        assert_eq!(original.as_str(), "synthetic-borrowed-password");
    }

    #[test]
    fn pkcs8_missing_passphrase_requests_dialog_for_valid_envelope() {
        let unwrapped_body: String = ENCRYPTED_PKCS8
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect();
        for source in [
            ENCRYPTED_PKCS8.to_string(),
            format!("exported public test fixture\n{ENCRYPTED_PKCS8}\n\n"),
            ENCRYPTED_PKCS8.replace('\n', "\r\n"),
            format!("-----BEGIN ENCRYPTED PRIVATE KEY-----\n{unwrapped_body}\n-----END ENCRYPTED PRIVATE KEY-----"),
        ] {
            assert!(matches!(
                decode_key_source(&source, None),
                Err(AuthError::PassphraseRequired)
            ));
        }
    }

    #[test]
    fn pkcs8_supplied_passphrase_uses_existing_decoder() {
        assert!(decode_key_source(ENCRYPTED_PKCS8, Some("blabla")).is_ok());
        for password in ["wrong", ""] {
            assert!(matches!(
                decode_key_source(ENCRYPTED_PKCS8, Some(password)),
                Err(AuthError::PassphraseWrong)
            ));
        }
    }

    #[test]
    fn pkcs8_malformed_or_empty_envelopes_do_not_request_passphrase() {
        use rsa::pkcs8::{der::asn1::OctetStringRef, EncryptedPrivateKeyInfoRef, SecretDocument};
        let (_, document) = SecretDocument::from_pem(ENCRYPTED_PKCS8).unwrap();
        let mut info = document
            .decode_msg::<EncryptedPrivateKeyInfoRef<'_>>()
            .unwrap();
        info.encrypted_data = OctetStringRef::new(&[]).unwrap();
        let empty = SecretDocument::encode_msg(&info)
            .unwrap()
            .to_pem("ENCRYPTED PRIVATE KEY", rsa::pkcs8::LineEnding::LF)
            .unwrap();
        for source in [
            "-----BEGIN ENCRYPTED PRIVATE KEY-----\n-----END ENCRYPTED PRIVATE KEY-----",
            "-----BEGIN ENCRYPTED PRIVATE KEY-----\n%%%\n-----END ENCRYPTED PRIVATE KEY-----",
            "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMAA=\n-----END ENCRYPTED PRIVATE KEY-----",
            "-----BEGIN ENCRYPTED PRIVATE KEY-----",
            empty.as_str(),
        ] {
            assert!(matches!(
                decode_key_source(source, None),
                Err(AuthError::KeyUnreadable(_))
            ));
        }
    }

    #[test]
    fn pkcs8_header_detection_is_bound_to_the_valid_envelope() {
        for header in [
            "PRIVATE KEY",
            "RSA PRIVATE KEY",
            "EC PRIVATE KEY",
            "CERTIFICATE",
        ] {
            let source = ENCRYPTED_PKCS8.replace("ENCRYPTED PRIVATE KEY", header);
            assert!(matches!(
                decode_key_source(&source, None),
                Err(AuthError::KeyUnreadable(_))
            ));
        }
        // A label alone does not prove encryption; preserve russh's ability
        // to decode plaintext DER even under this mislabeled PEM envelope.
        let mislabeled = PLAIN_PKCS8.replace("PRIVATE KEY", "ENCRYPTED PRIVATE KEY");
        assert!(decode_key_source(&mislabeled, None).is_ok());
        assert!(decode_key_source(PLAIN_PKCS8, None).is_ok());
        let mixed = format!("{PLAIN_PKCS8}\n{ENCRYPTED_PKCS8}");
        assert!(
            decode_key_source(&mixed, None).is_ok(),
            "first key keeps decoder precedence"
        );
        let comment = format!("# -----BEGIN ENCRYPTED PRIVATE KEY-----\n{PLAIN_PKCS8}");
        assert!(decode_key_source(&comment, None).is_ok());
        let ppk = include_str!("../../tests/fixtures/rsa-signing/rsa3072-putty-v3.ppk");
        assert!(!is_encrypted_pkcs8(&format!("{ppk}\n{ENCRYPTED_PKCS8}")));
    }

    // --- server-sig-algs -> hash algorithm for RSA. `hash_alg = None` maps
    // every RSA key to `ssh-rsa`/SHA-1, which OpenSSH refuses from 8.8 on.

    #[test]
    fn choose_rsa_hash_falls_back_to_sha256_when_server_says_nothing() {
        use russh::keys::HashAlg;
        assert_eq!(choose_rsa_hash(Ok(None)), Some(HashAlg::Sha256));
        assert_eq!(choose_rsa_hash(Ok(Some(None))), None); // the server can only do ssh-rsa
        assert_eq!(
            choose_rsa_hash(Ok(Some(Some(HashAlg::Sha512)))),
            Some(HashAlg::Sha512)
        );
        assert_eq!(
            choose_rsa_hash(Err(russh::Error::SendError)),
            Some(HashAlg::Sha256)
        );
    }

    #[test]
    fn passphrase_protected_key_reports_passphrase_required() {
        // A made-up text (see `classify_key_error`); the real loader texts
        // are tested in `real_encrypted_key_*` below.
        let err = classify_key_error("PEM error: encrypted private key");
        assert!(matches!(err, AuthError::PassphraseRequired));
    }

    #[test]
    fn wrong_passphrase_is_distinct_from_missing_one() {
        let err = classify_key_error("PEM error: decryption failed");
        assert!(matches!(err, AuthError::PassphraseWrong));
    }

    #[test]
    fn unreadable_file_keeps_the_original_reason() {
        let err = classify_key_error("No such file or directory (os error 2)");
        match err {
            AuthError::KeyUnreadable(msg) => assert!(msg.contains("os error 2")),
            other => panic!("falsche Variante: {other:?}"),
        }
    }

    #[test]
    fn every_variant_has_a_distinct_user_message() {
        use std::collections::HashSet;
        let msgs: HashSet<String> = [
            AuthError::HostUnreachable,
            AuthError::KeyUnreadable("x".into()),
            AuthError::LegacyPemUnreadable,
            AuthError::PassphraseRequired,
            AuthError::PassphraseWrong,
            AuthError::PasswordWrong,
            AuthError::AgentUnavailable("x".into()),
            AuthError::AgentNoIdentities("x".into()),
            AuthError::MethodNotOffered("x".into()),
            AuthError::MultiFactorRequired("x".into()),
            AuthError::SigningFailed,
        ]
        .iter()
        .map(|e| e.user_message().to_string())
        .collect();
        assert_eq!(
            msgs.len(),
            11,
            "Meldungen muessen unterscheidbar sein (Spec §7.5)"
        );
    }

    /// Complements the test of distinct variants above: the same messages,
    /// but as their producers really build them
    /// (`agent_has_no_identities_error`, `classify_password_failure` with
    /// `partial_success`) instead of with the placeholder text "x". Fails when
    /// a producer picks the wrong variant and so, for example, the ssh-add
    /// message becomes the same as the generic agent message.
    #[test]
    fn reachable_user_messages_are_pairwise_distinct() {
        use std::collections::HashSet;
        let mut remaining_with_publickey = russh::MethodSet::empty();
        remaining_with_publickey.push(russh::MethodKind::PublicKey);
        let msgs: HashSet<&'static str> = [
            AuthError::HostUnreachable.user_message(),
            AuthError::KeyUnreadable("x".into()).user_message(),
            AuthError::LegacyPemUnreadable.user_message(),
            AuthError::PassphraseRequired.user_message(),
            AuthError::PassphraseWrong.user_message(),
            AuthError::PasswordWrong.user_message(),
            AuthError::SigningFailed.user_message(),
            AuthError::AgentUnavailable("connection refused".into()).user_message(),
            agent_has_no_identities_error().user_message(),
            AuthError::MethodNotOffered("publickey".into()).user_message(),
            classify_password_failure(&remaining_with_publickey, true).user_message(),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            msgs.len(),
            11,
            "alle erreichbaren Meldungen muessen unterscheidbar sein"
        );
    }

    // --- Hermetic evidence for the real error texts (see the doc comment of
    // `classify_key_error`): real russh key fixtures instead of made-up
    // strings. Both constants are copied verbatim from the test module of
    // russh's `src/keys/mod.rs` (in `vendor/russh`), each with its password
    // in its doc comment. The tests below need no network, no VM and no
    // temporary key file: `decode_secret_key` takes the PEM text directly.

    /// aes256-cbc, password "blabla" (from russh's test suite).
    const ED25519_KEY: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jYmMAAAAGYmNyeXB0AAAAGAAAABDLGyfA39
J2FcJygtYqi5ISAAAAEAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIN+Wjn4+4Fcvl2Jl
KpggT+wCRxpSvtqqpVrQrKN1/A22AAAAkOHDLnYZvYS6H9Q3S3Nk4ri3R2jAZlQlBbUos5
FkHpYgNw65KCWCTXtP7ye2czMC3zjn2r98pJLobsLYQgRiHIv/CUdAdsqbvMPECB+wl/UQ
e+JpiSq66Z6GIt0801skPh20jxOO3F52SoX1IeO5D5PXfZrfSZlw6S8c7bwyp2FHxDewRx
7/wNsnDM0T7nLv/Q==
-----END OPENSSH PRIVATE KEY-----";

    /// aes256-ctr (not AEAD, so the password is checked through the
    /// checkint), password "test" (from russh's test suite).
    const ED25519_AESCTR_KEY: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHIAAAAGYmNyeXB0AAAAGAAAABD1phlku5
A2G7Q9iP+DcOc9AAAAEAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIHeLC1lWiCYrXsf/
85O/pkbUFZ6OGIt49PX3nw8iRoXEAAAAkKRF0st5ZI7xxo9g6A4m4l6NarkQre3mycqNXQ
dP3jryYgvsCIBAA5jMWSjrmnOTXhidqcOy4xYCrAttzSnZ/cUadfBenL+DQq6neffw7j8r
0tbCxVGp6yCQlKrgSZf6c0Hy7dNEIU2bJFGxLe6/kWChcUAt/5Ll5rI7DVQPJdLgehLzvv
sJWR7W+cGvJ/vLsw==
-----END OPENSSH PRIVATE KEY-----";

    /// An unencrypted OpenSSH key file with a damaged check value (the two
    /// "checkint" values differ) gives the same "cryptographic error" as a
    /// wrong passphrase. Without a passphrase it is unreadable, not wrongly
    /// unlocked.
    #[test]
    fn a_damaged_unencrypted_key_is_unreadable_not_a_wrong_passphrase() {
        use base64::Engine;
        let key = PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
        let pem = key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .unwrap();
        let body: String = pem
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect();
        let mut bytes = base64::engine::general_purpose::STANDARD
            .decode(body)
            .unwrap();
        // Layout per PROTOCOL.key: magic, ciphername, kdfname, kdfoptions,
        // number of keys, public key, then the length of the private part,
        // and in it first the two checkints.
        let mut pos = b"openssh-key-v1\0".len();
        let skip = |bytes: &[u8], pos: &mut usize| {
            let len = u32::from_be_bytes(bytes[*pos..*pos + 4].try_into().unwrap()) as usize;
            *pos += 4 + len;
        };
        for _ in 0..3 {
            skip(&bytes, &mut pos);
        }
        pos += 4;
        skip(&bytes, &mut pos);
        pos += 4;
        bytes[pos + 4] ^= 0xff;
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let lines: Vec<&str> = encoded
            .as_bytes()
            .chunks(70)
            .map(|chunk| std::str::from_utf8(chunk).unwrap())
            .collect();
        let damaged = format!(
            "-----BEGIN OPENSSH PRIVATE KEY-----\n{}\n-----END OPENSSH PRIVATE KEY-----\n",
            lines.join("\n")
        );
        let message = russh::keys::decode_secret_key(&damaged, None)
            .unwrap_err()
            .to_string();
        assert!(
            matches!(classify_key_error(&message), AuthError::PassphraseWrong),
            "der Fall muss derselbe Text wie eine falsche Passphrase sein: {message:?}"
        );
        let err = decode_key_source(&damaged, None).unwrap_err();
        assert!(matches!(err, AuthError::KeyUnreadable(_)), "{err:?}");
        // With a passphrase the message stays that of a wrong passphrase.
        let wrong = decode_key_source(ED25519_AESCTR_KEY, Some("definitely-wrong")).unwrap_err();
        assert!(matches!(wrong, AuthError::PassphraseWrong), "{wrong:?}");
    }

    #[test]
    fn real_encrypted_key_without_password_yields_passphrase_required() {
        let err = russh::keys::decode_secret_key(ED25519_KEY, None).unwrap_err();
        let classified = classify_key_error(&err.to_string());
        assert!(
            matches!(classified, AuthError::PassphraseRequired),
            "echte russh-Fehlermeldung war {:?}, klassifiziert als {classified:?}",
            err.to_string()
        );
    }

    #[test]
    fn real_encrypted_key_with_wrong_password_yields_passphrase_wrong() {
        // aes256-ctr: the checkint comparison fails on a wrong password, and
        // the message holds "cryptographic error", NOT "decryption failed"
        // or "incorrect mac" (see the doc comment of `classify_key_error`).
        let err = russh::keys::decode_secret_key(ED25519_AESCTR_KEY, Some("definitely-wrong"))
            .unwrap_err();
        let msg = err.to_string();
        let classified = classify_key_error(&msg);
        assert!(
            matches!(classified, AuthError::PassphraseWrong),
            "echte russh-Fehlermeldung war {msg:?}, klassifiziert als {classified:?}"
        );
    }

    #[test]
    fn real_key_with_correct_password_decodes() {
        // Counter-check to the previous test: the right password works, so
        // the fixture really is what it claims to be.
        assert!(russh::keys::decode_secret_key(ED25519_AESCTR_KEY, Some("test")).is_ok());
        assert!(russh::keys::decode_secret_key(ED25519_KEY, Some("blabla")).is_ok());
    }

    /// A legacy encrypted PEM key (`Proc-Type: 4,ENCRYPTED`, `DEK-Info:
    /// AES-128-CBC`) as `ssh-keygen -m PEM` writes it, with the passphrase
    /// "legacy-pem-test-passphrase" (see `SOURCES.md` beside it).
    const LEGACY_PEM: &str =
        include_str!("../../tests/fixtures/rsa-signing/test-only-rsa2048-legacy-pem-aes128cbc.pem");

    /// A wrong passphrase breaks the padding of the decrypted text. The
    /// loader's text, "Padding error", matches none of the texts of
    /// `classify_key_error`; its error type says what happened.
    #[test]
    fn a_wrong_passphrase_for_a_legacy_encrypted_pem_key_is_a_wrong_passphrase() {
        let raw = russh::keys::decode_secret_key(LEGACY_PEM, Some("definitely-wrong")).unwrap_err();
        assert!(matches!(raw, russh::keys::Error::Unpad(_)), "{raw:?}");
        assert_eq!(raw.to_string(), "Padding error");
        for wrong in ["definitely-wrong", "wrong", ""] {
            let err = decode_key_source(LEGACY_PEM, Some(wrong)).unwrap_err();
            assert!(
                matches!(err, AuthError::PassphraseWrong),
                "{wrong:?}: {err:?}"
            );
        }
        assert!(matches!(
            decode_key_source(LEGACY_PEM, None),
            Err(AuthError::PassphraseRequired)
        ));
        assert!(decode_key_source(LEGACY_PEM, Some("legacy-pem-test-passphrase")).is_ok());
    }

    /// russh goes by the cipher in the header, so the fixture with another name
    /// there stands for a key encrypted with that cipher. No passphrase helps,
    /// so none is asked for.
    #[test]
    fn a_legacy_encrypted_pem_key_russh_cannot_read_names_the_way_out() {
        let passphrase = Some("legacy-pem-test-passphrase");
        for cipher in ["DES-EDE3-CBC", "AES-192-CBC", "AES-256-CBC"] {
            let source = LEGACY_PEM.replace("AES-128-CBC", cipher);
            assert_ne!(source, LEGACY_PEM);
            for passphrase in [None, passphrase] {
                let err = decode_key_source(&source, passphrase).unwrap_err();
                assert!(
                    matches!(err, AuthError::LegacyPemUnreadable),
                    "{cipher}: {err:?}"
                );
            }
        }
    }

    /// Only PuTTY's "incorrect MAC" means a wrong passphrase. An encrypted
    /// PuTTY file whose last line, `Private-MAC`, is cut off names the MAC
    /// too ("missing value for key: Mac"), but it is damaged, and another
    /// passphrase would not help.
    #[test]
    fn a_putty_file_without_its_mac_line_is_unreadable_not_a_wrong_passphrase() {
        for source in [
            include_str!("../../tests/fixtures/rsa-signing/rsa3072-putty-v2-encrypted.ppk"),
            include_str!("../../tests/fixtures/rsa-signing/rsa3072-putty-v3-encrypted.ppk"),
        ] {
            let cut: String = source
                .lines()
                .filter(|line| !line.starts_with("Private-MAC: "))
                .map(|line| format!("{line}\n"))
                .collect();
            let message = russh::keys::decode_secret_key(&cut, Some("123"))
                .unwrap_err()
                .to_string();
            assert!(message.contains("Mac"), "{message}");
            let err = decode_key_source(&cut, Some("123")).unwrap_err();
            assert!(matches!(err, AuthError::KeyUnreadable(_)), "{err:?}");
        }
        assert!(matches!(
            classify_key_error("PPK parsing error: incorrect MAC"),
            AuthError::PassphraseWrong
        ));
    }

    // --- Password branch: unit tests against the error classification
    // instead of a real host. `classify_password_failure` takes a `MethodSet`,
    // which can be built from outside, so no network connection is needed.

    #[test]
    fn password_wrong_when_server_still_offers_password_auth() {
        let mut remaining = russh::MethodSet::empty();
        remaining.push(russh::MethodKind::Password);
        assert!(matches!(
            classify_password_failure(&remaining, false),
            AuthError::PasswordWrong
        ));
    }

    #[test]
    fn password_not_offered_when_server_drops_it_from_remaining_methods() {
        // The server's answer offers only publickey: password authentication
        // was never an option for this account (for example
        // `PasswordAuthentication no`). The password was never checked, so
        // "wrong password" would be the wrong message.
        let mut remaining = russh::MethodSet::empty();
        remaining.push(russh::MethodKind::PublicKey);
        match classify_password_failure(&remaining, false) {
            AuthError::MethodNotOffered(m) => assert_eq!(m, "password"),
            other => panic!("falsche Variante: {other:?}"),
        }
    }

    /// Spec 2026-11-15 §3.4: the message for a refused sign-in names, per way,
    /// what the user checks next. Built through the producers
    /// (`classify_publickey_failure` with the labels of both ways,
    /// `classify_password_failure`), so that a producer with another label
    /// does not silently fall into the general branch.
    #[test]
    fn a_refused_sign_in_names_the_next_check_for_its_method() {
        let key = classify_publickey_failure(false, "publickey").user_message();
        assert!(key.contains("this key"), "{key}");
        assert!(key.contains("user name"), "{key}");
        assert!(key.contains("~/.ssh/authorized_keys"), "{key}");

        let agent = classify_publickey_failure(false, METHOD_AGENT).user_message();
        assert!(agent.contains("ssh-agent"), "{agent}");
        assert!(agent.contains("user name"), "{agent}");
        assert!(agent.contains("~/.ssh/authorized_keys"), "{agent}");

        let mut remaining = russh::MethodSet::empty();
        remaining.push(russh::MethodKind::PublicKey);
        let password = classify_password_failure(&remaining, false).user_message();
        assert!(password.contains("password sign-in"), "{password}");
        assert!(password.contains("SSH key"), "{password}");
        assert!(
            !password.contains("authorized_keys"),
            "ein nicht angebotenes Passwort hat mit authorized_keys nichts zu tun: {password}"
        );

        assert_ne!(key, agent);
        assert_ne!(key, password);
        assert_ne!(agent, password);
        // Neither the key nor the agent message claims that the server does
        // not offer the method: for public keys the classifier cannot know.
        for message in [key, agent] {
            assert!(!message.contains("does not offer"), "{message}");
        }
    }

    // --- partial_success in all three auth branches. A correct password,
    // key or agent key under server-enforced multi-factor authentication
    // (`AuthenticationMethods publickey,password`) gives
    // `AuthResult::Failure { partial_success: true, .. }`. Without the check
    // it would be misclassified as `MethodNotOffered` (password and key
    // branch alike) or as `PasswordWrong`, though the factor was accepted.

    #[test]
    fn password_partial_success_is_neither_wrong_password_nor_generic_not_offered() {
        // The server accepted a CORRECT password but still requires a second
        // factor: neither "wrong password" (the password was right) nor the
        // generic "the server does not offer this" (it does, and accepted
        // it) would be honest here.
        let mut remaining = russh::MethodSet::empty();
        remaining.push(russh::MethodKind::PublicKey);
        let err = classify_password_failure(&remaining, true);
        assert!(
            matches!(err, AuthError::MultiFactorRequired(_)),
            "falsche Variante fuer partial_success: {err:?}"
        );
        assert_ne!(
            err.user_message(),
            AuthError::PasswordWrong.user_message(),
            "partial_success darf nicht als 'falsches Passwort' erscheinen"
        );
        assert_ne!(
            err.user_message(),
            AuthError::MethodNotOffered("password".into()).user_message(),
            "partial_success darf nicht mit der generischen 'nicht angeboten'-Meldung \
             verwechselt werden"
        );
    }

    #[test]
    fn publickey_partial_success_is_reported_as_multi_factor_required() {
        // The key way reaches `partial_success_error` through
        // `classify_publickey_failure`; the agent loop calls it itself
        // (pinned in
        // `multi_factor_and_empty_agent_errors_keep_their_display_and_user_text`).
        let err = classify_publickey_failure(true, "publickey");
        assert!(
            matches!(err, AuthError::MultiFactorRequired(_)),
            "falsche Variante fuer partial_success: {err:?}"
        );
        assert_ne!(
            err.user_message(),
            AuthError::MethodNotOffered("publickey".into()).user_message()
        );
    }

    /// The display and user texts of the multi-factor and the empty-agent
    /// errors are pinned word for word: both end up in error chains and with
    /// the user, and a change of the error types must not change any of them.
    #[test]
    fn multi_factor_and_empty_agent_errors_keep_their_display_and_user_text() {
        let mut remaining = russh::MethodSet::empty();
        remaining.push(russh::MethodKind::PublicKey);
        let multi_factor = "This account requires more than one authentication factor (e.g. key + \
                            password). aidevbridge does not support multi-factor authentication in \
                            this version.";
        for (error, display) in [
            (
                classify_password_failure(&remaining, true),
                "method not offered: partial-success: password was accepted by the server, but \
                 it requires an additional authentication factor (multi-factor authentication \
                 is not supported)",
            ),
            (
                classify_publickey_failure(true, "publickey"),
                "method not offered: partial-success: publickey was accepted by the server, but \
                 it requires an additional authentication factor (multi-factor authentication \
                 is not supported)",
            ),
            (
                partial_success_error("publickey (agent)"),
                "method not offered: partial-success: publickey (agent) was accepted by the \
                 server, but it requires an additional authentication factor (multi-factor \
                 authentication is not supported)",
            ),
        ] {
            assert_eq!(error.to_string(), display);
            assert_eq!(error.user_message(), multi_factor);
        }
        let empty_agent = agent_has_no_identities_error();
        assert_eq!(
            empty_agent.to_string(),
            "agent unavailable: no identities loaded: agent is reachable but has no identities \
             loaded"
        );
        assert_eq!(
            empty_agent.user_message(),
            "ssh-agent is reachable but has no keys loaded. Add one with: ssh-add"
        );
    }

    #[test]
    fn publickey_failure_without_partial_success_stays_generic_method_not_offered() {
        // Counter-check to
        // `publickey_partial_success_is_reported_as_multi_factor_required`:
        // without partial_success the generic behaviour stays.
        let err = classify_publickey_failure(false, "publickey");
        match err {
            AuthError::MethodNotOffered(detail) => assert_eq!(detail, "publickey"),
            other => panic!("falsche Variante: {other:?}"),
        }
    }

    #[test]
    fn auth_method_debug_does_not_leak_passphrase_or_password() {
        let with_passphrase = AuthMethod::Key {
            path: PathBuf::from("/home/x/.ssh/id_ed25519"),
            passphrase: Some(Zeroizing::new("super-secret-passphrase".to_string())),
        };
        let dbg = format!("{with_passphrase:?}");
        assert!(
            !dbg.contains("super-secret-passphrase"),
            "Debug-Ausgabe: {dbg}"
        );

        let pw = AuthMethod::Password(Zeroizing::new("super-secret-password".to_string()));
        let dbg = format!("{pw:?}");
        assert!(
            !dbg.contains("super-secret-password"),
            "Debug-Ausgabe: {dbg}"
        );
    }

    // --- "Agent not reachable" and "agent reachable, but no identities
    // loaded" must give distinct messages: the first names the way to the
    // agent, the second advises `ssh-add`. Swapped, both pieces of advice
    // would be wrong.

    #[test]
    fn agent_unreachable_is_distinct_from_agent_reachable_without_identities() {
        let unreachable = AuthError::AgentUnavailable("connection refused".into());
        let no_identities = agent_has_no_identities_error();
        assert!(
            matches!(no_identities, AuthError::AgentNoIdentities(_)),
            "{no_identities:?}"
        );
        assert_ne!(
            unreachable.user_message(),
            no_identities.user_message(),
            "'Agent nicht erreichbar' und 'Agent ohne Identitaeten' duerfen nicht dieselbe \
             Meldung liefern"
        );
        // On Windows the service, otherwise the socket from `SSH_AUTH_SOCK`.
        let hint = if cfg!(windows) {
            "start-service"
        } else {
            "ssh_auth_sock"
        };
        assert!(
            unreachable
                .user_message()
                .to_ascii_lowercase()
                .contains(hint),
            "'Agent nicht erreichbar' muss den Weg zum Agent nennen ({hint}): {}",
            unreachable.user_message()
        );
        assert!(
            no_identities
                .user_message()
                .to_ascii_lowercase()
                .contains("ssh-add"),
            "'Agent ohne Identitaeten' muss zu ssh-add raten: {}",
            no_identities.user_message()
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn agent_unavailable_when_pipe_does_not_exist() {
        // Tests the Windows 11 default ("service off") deterministically,
        // whether or not a real ssh-agent service happens to run on the build
        // machine: a made-up pipe name surely does not exist. Per the russh
        // source, `connect_named_pipe` does not hang here (only
        // `ERROR_PIPE_BUSY` leads to the retry loop, `NotFound` ends it at
        // once); the timeout is still there as a net, in case that changes.
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            connect_agent_at(r"\\.\pipe\aidevbridge-nonexistent-test-pipe"),
        )
        .await
        .expect("connect_agent_at ist haengengeblieben statt sofort NotFound zu melden");
        assert!(matches!(result, Err(AuthError::AgentUnavailable(_))));
    }

    /// The Unix counterpart of `agent_unavailable_when_pipe_does_not_exist`
    /// above. A Windows development machine never compiles the `#[cfg(unix)]`
    /// code; this test runs it in the Linux and macOS CI. It calls the
    /// test-only `connect_agent_at`: the production `connect_agent`
    /// (`connect_env()`) runs only in the ignored VM acceptance suite.
    #[cfg(unix)]
    #[tokio::test]
    async fn agent_unavailable_when_socket_does_not_exist() {
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            connect_agent_at("/tmp/aidevbridge-nonexistent-test-socket-xyz"),
        )
        .await
        .expect("connect_agent_at ist haengengeblieben statt sofort einen Fehler zu melden");
        assert!(matches!(result, Err(AuthError::AgentUnavailable(_))));
    }

    #[test]
    fn agent_sign_error_separates_a_lost_session_from_a_refused_signature() {
        assert!(matches!(
            agent_sign_error(russh::AgentAuthError::Send(russh::SendError {})),
            AuthError::HostUnreachable
        ));
        for agent_error in [
            russh::keys::Error::AgentFailure,
            russh::keys::Error::AgentProtocolError,
            russh::keys::Error::IO(std::io::ErrorKind::UnexpectedEof.into()),
        ] {
            assert!(matches!(
                agent_sign_error(russh::AgentAuthError::Key(agent_error)),
                AuthError::SigningFailed
            ));
        }
    }

    // --- The agent way against a real russh server in the process. Server
    // and agent are connected through `tokio::io::duplex`, so that the test
    // runs without a socket, pipe or real ssh-agent, also in the Windows CI.

    struct AnyHostKey;

    impl russh::client::Handler for AnyHostKey {
        type Error = russh::Error;
        async fn check_server_key(
            &mut self,
            _: &russh::keys::PublicKeyOrCertificate,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    /// Answers every offered key with PK_OK, so that the client really has to
    /// sign. It accepts a signature only for `accept`. With `hang_up_at` it
    /// ends the session at that offer, counted from 1, like a server after
    /// MaxAuthTries or LoginGraceTime.
    struct OfferingServer {
        offered: Arc<AtomicUsize>,
        accept: Option<russh::keys::PublicKey>,
        hang_up_at: Option<usize>,
    }

    impl russh::server::Handler for OfferingServer {
        type Error = russh::Error;
        async fn auth_publickey_offered(
            &mut self,
            _: &str,
            _: russh::server::PublicKeyOffer<'_>,
        ) -> Result<russh::server::Auth, Self::Error> {
            let offer = self.offered.fetch_add(1, Ordering::SeqCst) + 1;
            if self.hang_up_at == Some(offer) {
                return Err(russh::Error::Disconnect);
            }
            Ok(russh::server::Auth::Accept)
        }
        async fn auth_publickey(
            &mut self,
            _: &str,
            key: russh::server::VerifiedPublicKey<'_>,
        ) -> Result<russh::server::Auth, Self::Error> {
            if self
                .accept
                .as_ref()
                .is_some_and(|accept| accept.key_data() == key.public_key.key_data())
            {
                Ok(russh::server::Auth::Accept)
            } else {
                Ok(russh::server::Auth::reject())
            }
        }
    }

    /// What the fixture agent does on a sign request for an identity.
    enum AgentAnswer {
        /// SSH_AGENT_FAILURE, as after a declined `ssh-add -c` confirmation
        /// or for a FIDO key that was not touched.
        Refuse,
        /// Signs with the private key.
        Sign(Box<russh::keys::PrivateKey>),
        /// Closes the connection, like a crashed agent.
        HangUp,
    }

    /// A minimal ssh-agent after draft-miller-ssh-agent: lists the identities
    /// and answers each sign request according to `AgentAnswer`.
    async fn fixture_agent(
        mut io: tokio::io::DuplexStream,
        identities: Vec<(russh::keys::PublicKey, AgentAnswer)>,
        sign_requests: Arc<AtomicUsize>,
    ) -> std::io::Result<()> {
        use russh::keys::signature::Signer;
        use russh::keys::ssh_encoding::Encode;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        const FAILURE: u8 = 5;
        const REQUEST_IDENTITIES: u8 = 11;
        const IDENTITIES_ANSWER: u8 = 12;
        const SIGN_REQUEST: u8 = 13;
        const SIGN_RESPONSE: u8 = 14;
        fn put_string(out: &mut Vec<u8>, value: &[u8]) {
            out.extend_from_slice(&(value.len() as u32).to_be_bytes());
            out.extend_from_slice(value);
        }
        fn take_string<'a>(input: &mut &'a [u8]) -> &'a [u8] {
            let (length, rest) = input.split_at(4);
            let length = u32::from_be_bytes(length.try_into().unwrap()) as usize;
            let (value, rest) = rest.split_at(length);
            *input = rest;
            value
        }
        let blobs: Vec<Vec<u8>> = identities
            .iter()
            .map(|(key, _)| key.to_bytes().unwrap())
            .collect();
        loop {
            let mut length = [0u8; 4];
            if io.read_exact(&mut length).await.is_err() {
                // The client closed its side.
                return Ok(());
            }
            let mut request = vec![0u8; u32::from_be_bytes(length) as usize];
            io.read_exact(&mut request).await?;
            let mut answer = Vec::new();
            match request.first() {
                Some(&REQUEST_IDENTITIES) => {
                    answer.push(IDENTITIES_ANSWER);
                    answer.extend_from_slice(&(blobs.len() as u32).to_be_bytes());
                    for blob in &blobs {
                        put_string(&mut answer, blob);
                        put_string(&mut answer, b"fixture-agent");
                    }
                }
                Some(&SIGN_REQUEST) => {
                    sign_requests.fetch_add(1, Ordering::SeqCst);
                    let mut rest = &request[1..];
                    let blob = take_string(&mut rest);
                    let data = take_string(&mut rest);
                    let index = blobs.iter().position(|b| b == blob);
                    match index.map(|i| &identities[i].1) {
                        Some(AgentAnswer::Sign(private)) => {
                            let signature: russh::keys::ssh_key::Signature =
                                private.try_sign(data).unwrap();
                            let mut encoded = Vec::new();
                            signature.encode(&mut encoded).unwrap();
                            answer.push(SIGN_RESPONSE);
                            put_string(&mut answer, &encoded);
                        }
                        Some(AgentAnswer::HangUp) => return Ok(()),
                        Some(AgentAnswer::Refuse) | None => answer.push(FAILURE),
                    }
                }
                _ => answer.push(FAILURE),
            }
            io.write_all(&(answer.len() as u32).to_be_bytes()).await?;
            io.write_all(&answer).await?;
            io.flush().await?;
        }
    }

    /// The two ed25519 keys of the fixtures, in a fixed order.
    fn agent_fixture_keys() -> [russh::keys::PrivateKey; 2] {
        [(ED25519_AESCTR_KEY, "test"), (ED25519_KEY, "blabla")].map(|(source, password)| {
            russh::keys::decode_secret_key(source, Some(password)).unwrap()
        })
    }

    struct AgentRun {
        result: Result<(), AuthError>,
        offered: usize,
        sign_requests: usize,
    }

    /// Signs in with the fixture agent at an `OfferingServer`, then checks
    /// that server and agent see the end.
    async fn run_agent_auth(
        identities: Vec<(russh::keys::PublicKey, AgentAnswer)>,
        accept: Option<russh::keys::PublicKey>,
    ) -> AgentRun {
        run_agent_auth_with(identities, accept, None).await
    }

    async fn run_agent_auth_with(
        identities: Vec<(russh::keys::PublicKey, AgentAnswer)>,
        accept: Option<russh::keys::PublicKey>,
        hang_up_at: Option<usize>,
    ) -> AgentRun {
        use std::time::Duration;

        let host_key = russh::keys::decode_secret_key(PLAIN_PKCS8, None).unwrap();
        let offered = Arc::new(AtomicUsize::new(0));
        let sign_requests = Arc::new(AtomicUsize::new(0));
        let mut server_config = russh::server::Config::default();
        server_config.keys = vec![host_key];
        server_config.auth_rejection_time = Duration::ZERO;
        server_config.auth_rejection_time_initial = Some(Duration::ZERO);
        server_config.inactivity_timeout = None;
        let server_config = Arc::new(server_config);
        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let handler = OfferingServer {
            offered: offered.clone(),
            accept,
            hang_up_at,
        };
        let mut server = tokio::spawn(async move {
            russh::server::run_stream(server_config, server_io, handler)
                .await?
                .await
        });
        let (agent_io, agent_peer) = tokio::io::duplex(64 * 1024);
        let agent = tokio::spawn(fixture_agent(agent_peer, identities, sign_requests.clone()));

        let mut client = tokio::time::timeout(
            Duration::from_secs(10),
            russh::client::connect_stream(Default::default(), client_io, AnyHostKey),
        )
        .await
        .expect("hermetic handshake deadline")
        .unwrap();
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            authenticate_with_agent(
                &mut client,
                "fixture-user",
                russh::keys::agent::client::AgentClient::connect(agent_io),
            ),
        )
        .await
        .expect("an agent sign-in must end promptly");

        drop(client);
        let ended = tokio::time::timeout(Duration::from_secs(3), &mut server).await;
        if ended.is_err() {
            server.abort();
            panic!("server session remained open after the client handle was dropped");
        }
        ended.unwrap().expect("server task must not panic").ok();
        tokio::time::timeout(Duration::from_secs(3), agent)
            .await
            .expect("fake agent must see the closed client side")
            .expect("fake agent task must not panic")
            .unwrap();
        AgentRun {
            result,
            offered: offered.load(Ordering::SeqCst),
            sign_requests: sign_requests.load(Ordering::SeqCst),
        }
    }

    #[tokio::test]
    async fn a_refused_agent_signature_moves_on_to_the_next_identity() {
        let [first, second] = agent_fixture_keys();
        let accept = second.public_key().clone();
        let run = run_agent_auth(
            vec![
                (first.public_key().clone(), AgentAnswer::Refuse),
                (
                    second.public_key().clone(),
                    AgentAnswer::Sign(Box::new(second)),
                ),
            ],
            Some(accept),
        )
        .await;
        assert!(
            run.result.is_ok(),
            "the second identity must sign in: {:?}",
            run.result
        );
        assert_eq!(run.offered, 2);
        assert_eq!(run.sign_requests, 2);
    }

    #[tokio::test]
    async fn refused_signatures_for_every_identity_are_a_signing_failure() {
        let [first, second] = agent_fixture_keys();
        let run = run_agent_auth(
            vec![
                (first.public_key().clone(), AgentAnswer::Refuse),
                (second.public_key().clone(), AgentAnswer::Refuse),
            ],
            None,
        )
        .await;
        assert!(
            matches!(run.result, Err(AuthError::SigningFailed)),
            "refused agent signatures classified as {:?}",
            run.result
        );
        assert_eq!(run.offered, 2, "every identity is tried");
        assert_eq!(run.sign_requests, 2);
    }

    /// If the server rejects the second identity after the agent refused the
    /// first, the refusal stays the reason.
    #[tokio::test]
    async fn a_refusal_outweighs_a_later_rejection_by_the_server() {
        let [first, second] = agent_fixture_keys();
        let run = run_agent_auth(
            vec![
                (first.public_key().clone(), AgentAnswer::Refuse),
                (
                    second.public_key().clone(),
                    AgentAnswer::Sign(Box::new(second)),
                ),
            ],
            None,
        )
        .await;
        assert!(
            matches!(run.result, Err(AuthError::SigningFailed)),
            "classified as {:?}",
            run.result
        );
        assert_eq!(run.sign_requests, 2);
    }

    /// An agent that loses the connection in the middle of the sign-in ends
    /// the loop: the next identity would get no signature either.
    #[tokio::test]
    async fn an_agent_that_hangs_up_ends_the_identity_loop() {
        let [first, second] = agent_fixture_keys();
        let run = run_agent_auth(
            vec![
                (first.public_key().clone(), AgentAnswer::HangUp),
                (
                    second.public_key().clone(),
                    AgentAnswer::Sign(Box::new(second)),
                ),
            ],
            None,
        )
        .await;
        assert!(
            matches!(run.result, Err(AuthError::SigningFailed)),
            "a lost agent classified as {:?}",
            run.result
        );
        assert_eq!(run.offered, 1, "only the first identity");
        assert_eq!(run.sign_requests, 1);
    }

    /// If the server ends the session after a refused signature, for example
    /// because MaxAuthTries is reached, the refusal stays the reason and does
    /// not turn into "host not reachable".
    #[tokio::test]
    async fn a_session_lost_after_a_refusal_stays_a_signing_failure() {
        let [first, second] = agent_fixture_keys();
        let run = run_agent_auth_with(
            vec![
                (first.public_key().clone(), AgentAnswer::Refuse),
                (
                    second.public_key().clone(),
                    AgentAnswer::Sign(Box::new(second)),
                ),
            ],
            None,
            Some(2),
        )
        .await;
        assert!(
            matches!(run.result, Err(AuthError::SigningFailed)),
            "classified as {:?}",
            run.result
        );
        assert_eq!(run.offered, 2);
        assert_eq!(
            run.sign_requests, 1,
            "the second key never reaches the agent"
        );
    }
}
