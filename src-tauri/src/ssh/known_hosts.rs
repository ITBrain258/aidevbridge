use anyhow::Context;
use base64::{
    engine::general_purpose::STANDARD, engine::general_purpose::STANDARD_NO_PAD, Engine as _,
};
use hmac::{Hmac, KeyInit, Mac};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyDecision {
    /// `known_hosts` lists the host with exactly this key, and no `@revoked`
    /// line covers the key (see `lookup`).
    Known,
    /// No line lists this host with this key type, no plain line lists it
    /// with a readable key of another type, and no `@revoked` line covers the
    /// key: the user is asked (TOFU). CA lines, patterns, hashed `@revoked`
    /// fields and lines with an invalid marker do not list a host.
    Unknown,
    /// A different or explicitly revoked key. Never accept it silently or let
    /// the user confirm it through TOFU.
    Mismatch,
}

/// The name `known_hosts` keeps a host under: the host itself on port 22,
/// otherwise `[host]:port` (an IPv6 literal too). `lookup` and `format_entry`
/// look up and write under this name, and the message about a changed key
/// (`commands::classify_connect_error`) names it, so that the user finds the
/// entry to remove.
pub(crate) fn host_token(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

pub fn format_entry(host: &str, port: u16, key_type: &str, key_b64: &str) -> String {
    format!("{} {} {}", host_token(host, port), key_type, key_b64)
}

/// Characters that occur in no host name and no address. Most of them mean
/// something in a `known_hosts` line: `*` and `?` are patterns, `!` negates,
/// `,` separates aliases, `[` `]` enclose the port form, `|` starts a hashed
/// name, `#` a comment and `@` a marker. `@` is also the most common typo
/// (`user@host`); `/` and `\` occur in no name.
const NEVER_IN_A_HOSTNAME: &[char] = &[',', '*', '?', '!', '[', ']', '|', '@', '#', '/', '\\'];

/// Whether `host` can be a host name or an address at all. The app checks
/// this before it connects or saves a host, because `format_entry` writes the
/// name raw into `known_hosts`. If the resolver did lead such a name to a
/// server, then after the confirmation the file would hold a line that
/// OpenSSH reads as a pattern or a list, with `*` for every host. Whether a
/// resolver does that depends on the platform (glibc reads `*` as an empty
/// name and returns loopback as soon as a service is given); the check does
/// not depend on it.
///
/// On purpose only a denylist of values that can never be valid: empty, with
/// whitespace (it separates the fields of a line, a line break the lines),
/// with control characters, or with a character from `NEVER_IN_A_HOSTNAME`.
/// Everything else stays allowed, so that no working setup is lost:
/// internationalized names, `_`, a trailing dot, `:` for IPv6 and `%` for the
/// zone ID.
pub(crate) fn is_acceptable_hostname(host: &str) -> bool {
    !host.is_empty()
        && !host
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || NEVER_IN_A_HOSTNAME.contains(&c))
}

/// Serializes the writers of this file within the process:
/// `append_if_still_unknown`, `forget_host` and `remove_host_keys`. Without
/// it, a line appended between the read and the replace in a rewrite would
/// be lost with the replace. It does not cover other processes (OpenSSH, a
/// second instance): that is why `forget_host` runs only on Android, where no
/// one else knows the file, and why `remove_host_keys` compares the file
/// again right before it replaces it.
static WRITERS: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The mutex guards no data, only the order; after a panic it stays usable.
fn writers() -> std::sync::MutexGuard<'static, ()> {
    WRITERS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The fields of a `known_hosts` line, split at space and tab only, as
/// OpenSSH reads them (measured 2026-12-21 with `ssh-keygen -F` of OpenSSH
/// 10.6p2 and 9.5p2): a no-break space after the host name belongs to the
/// name, so the line is no entry for the host.
/// CR, vertical tab and form feed at the line end make no field of their own.
fn line_fields(line: &str) -> impl Iterator<Item = &str> {
    line.trim_end_matches(['\n', '\r', '\x0b', '\x0c'])
        .split([' ', '\t'])
        .filter(|field| !field.is_empty())
}

/// The key field as OpenSSH reads it: its base64 reader skips CR, vertical tab
/// and form feed anywhere in the key (measured as for `line_fields`), so
/// `KEY<CR> comment` still trusts, or revokes, KEY.
fn key_text(field: &str) -> String {
    field.replace(['\r', '\x0b', '\x0c'], "")
}

/// Whether a line's first field makes it a comment or a marker line. Odd
/// whitespace before the sign does not turn such a line into a host list,
/// though OpenSSH reads one there: `<no-break space>@revoked,host KEY` would
/// trust KEY without a question. On purpose stricter than OpenSSH.
fn is_comment_or_marker(first: &str) -> bool {
    first.trim_start().starts_with(['#', '@'])
}

/// `known_hosts` without the entries the app itself writes for `host` and
/// `port` (`format_entry`): lines whose host field is exactly one literal
/// name equal to `host_token` (ASCII case-insensitive, as in `lookup`),
/// followed by a key type and a key. Everything else stays byte for byte,
/// line endings included: comments, marker lines (`@revoked`,
/// `@cert-authority`), alias lists, hashed names and patterns. The app never
/// writes those, and a revocation must not disappear here. Returns the new
/// text and the number of removed lines.
pub(crate) fn without_host(known_hosts: &str, host: &str, port: u16) -> (String, usize) {
    let token = host_token(host, port);
    let mut kept = String::with_capacity(known_hosts.len());
    let mut removed = 0;
    for line in known_hosts.split_inclusive('\n') {
        let mut fields = line_fields(line);
        let ours = fields
            .next()
            .is_some_and(|field| !field.contains(',') && field.eq_ignore_ascii_case(&token))
            && fields.next().is_some()
            && fields.next().is_some();
        if ours {
            removed += 1;
        } else {
            kept.push_str(line);
        }
    }
    (kept, removed)
}

/// Forgets the keys the app entered for `host` and `port` in `path`
/// (`without_host`); the next connection then asks as on a first contact and
/// shows the fingerprint. Called only on Android, when the user removes the
/// host (`commands::remove_host_impl`): there the file lives in the app's
/// private storage, and without this way a host would stay unreachable after
/// a new server key. On the desktop the app shares the file with OpenSSH;
/// there "Remove old key" goes through `remove_host_keys`, with a backup.
///
/// Replaces the file atomically and durably (`settings::replace_durably`),
/// and only when something changes. A missing file has nothing to forget.
pub(crate) fn forget_host(path: &Path, host: &str, port: u16) -> anyhow::Result<usize> {
    let _writers = writers();
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => {
            return Err(error).with_context(|| format!("could not read {}", path.display()))
        }
    };
    let (kept, removed) = without_host(&text, host, port);
    if removed == 0 {
        return Ok(0);
    }
    crate::settings::replace_durably(
        path,
        |file, tmp_path| {
            file.write_all(kept.as_bytes())
                .with_context(|| format!("could not write {}", tmp_path.display()))
        },
        || Ok(true),
    )?;
    Ok(removed)
}

/// `known_hosts` without the host's entries, for "Remove old key"
/// (`remove_host_keys`; design 2026-12-19 §3): every line without a marker
/// whose host field names the host as `lookup` reads it (a literal name in a
/// list, ASCII case-insensitive, or a hashed name; `[host]:port` off port
/// 22), with a key type and a key, of any type and readable or not. The whole
/// line goes, other names in its list included, as with `ssh-keygen -R`.
/// Everything else stays byte for byte: comments, marker lines (a revocation
/// must not go by a click) and lines with an invalid marker, which `lookup`
/// skips as OpenSSH does, pattern lines (the app does not read patterns),
/// other hosts' lines, broken ones too, line ends and bytes that are not
/// UTF-8. Returns the new content and what went (`Removed`).
pub(crate) fn without_host_entries(
    known_hosts: &[u8],
    host: &str,
    port: u16,
) -> (Vec<u8>, Removed) {
    let token = host_token(host, port);
    let mut kept = Vec::with_capacity(known_hosts.len());
    let mut removed = Removed::default();
    for line in known_hosts.split_inclusive(|&byte| byte == b'\n') {
        let text = String::from_utf8_lossy(line);
        let mut fields = line_fields(&text);
        // The same lines `lookup` reads as entries: a first field that is
        // neither a comment nor a marker. A line with an invalid marker
        // (`@x,host`) is no entry to `lookup` and stays as well.
        let host_field = fields
            .next()
            .filter(|field| !is_comment_or_marker(field) && host_field_matches(field, &token));
        match host_field {
            Some(field) if fields.next().is_some() && fields.next().is_some() => {
                removed.lines += 1;
                removed.note_names(field);
            }
            _ => kept.extend_from_slice(line),
        }
    }
    if removed.lines > 0 {
        removed.note_names(&token);
    }
    (kept, removed)
}

/// What `without_host_entries` took out: the number of lines, and the
/// literal names on them (lowercased, as `lookup` compares them), the host
/// asked for included. An alias line goes whole, so its other names lose
/// their entry too; their next host key question then says so as well.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Removed {
    pub lines: usize,
    pub names: Vec<String>,
}

impl Removed {
    fn note_names(&mut self, host_field: &str) {
        for name in host_field.split(',') {
            // A hashed name tells nothing, and a pattern is no host.
            if name.is_empty() || name.starts_with('|') || name.contains(['*', '?', '!']) {
                continue;
            }
            let name = name.to_ascii_lowercase();
            if !self.names.contains(&name) {
                self.names.push(name);
            }
        }
    }
}

/// The backup `remove_host_keys` writes before it changes the file: the
/// file's name with `.old` added, as `ssh-keygen -R` names it.
pub(crate) fn backup_path(path: &Path) -> std::path::PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".old");
    path.with_file_name(name)
}

/// Removes the host's entries from `known_hosts` (`without_host_entries`)
/// when the user chooses "Remove old key" after a changed key, on the
/// desktop, where the file is shared with OpenSSH (design 2026-12-19 §4).
/// The next connection then asks as on a first contact.
///
/// The complete previous content goes to `known_hosts.old` first, replacing
/// an older one, as with `ssh-keygen -R`; if that fails, nothing changes.
/// `known_hosts` is then replaced atomically, and only if it still holds what
/// was read: the writer lock covers this process only, so OpenSSH or a second
/// instance may have written meanwhile. A symbolic link is not rewritten: the
/// rename would put a file in its place. A missing file, or one without an
/// entry for the host, is left alone and gives `Removed` with 0 lines.
pub(crate) fn remove_host_keys(path: &Path, host: &str, port: u16) -> anyhow::Result<Removed> {
    remove_host_keys_with(path, host, port, || {})
}

/// `remove_host_keys` with `before_rename`, which runs right before the
/// content is compared and the file replaced: a test writes there what
/// another process might write.
fn remove_host_keys_with(
    path: &Path,
    host: &str,
    port: u16,
    mut before_rename: impl FnMut(),
) -> anyhow::Result<Removed> {
    let _writers = writers();
    if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink()) {
        anyhow::bail!(
            "{} is a symbolic link, which aidevbridge does not rewrite; remove the old entry \
             with ssh-keygen -R",
            path.display()
        );
    }
    // A temporary file that an aborted run left here holds a full copy of
    // the file; the cleanup at start only looks beside settings.toml.
    for file in [path.to_path_buf(), backup_path(path)] {
        let now = std::time::SystemTime::now();
        for error in crate::settings::remove_stale_temp_files_beside(&file, now) {
            eprintln!("[known_hosts] could not remove a leftover temporary file: {error:#}");
        }
    }
    let before = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Removed::default()),
        Err(error) => {
            return Err(error).with_context(|| format!("could not read {}", path.display()))
        }
    };
    let (after, removed) = without_host_entries(&before, host, port);
    if removed.lines == 0 {
        return Ok(removed);
    }
    let backup = backup_path(path);
    crate::settings::replace_durably(
        &backup,
        |file, tmp_path| {
            file.write_all(&before)
                .with_context(|| format!("could not write {}", tmp_path.display()))
        },
        || Ok(true),
    )
    .with_context(|| format!("could not keep the old entries in {}", backup.display()))?;
    let replaced = crate::settings::replace_durably(
        path,
        |file, tmp_path| {
            file.write_all(&after)
                .with_context(|| format!("could not write {}", tmp_path.display()))
        },
        || {
            before_rename();
            let now = std::fs::read(path)
                .with_context(|| format!("could not read {} again", path.display()))?;
            Ok(now == before)
        },
    )?;
    if !replaced {
        anyhow::bail!(
            "{} changed while aidevbridge removed the entry, so nothing was removed; try again",
            path.display()
        );
    }
    Ok(removed)
}

/// What [`append_if_still_unknown`] found in the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Confirmation {
    /// The file still did not know the host: the entry was appended.
    Appended,
    /// The key is in the file by now (written by OpenSSH, say): nothing to
    /// append.
    AlreadyKnown,
    /// The file lists the host with another key by now, or revokes the key:
    /// nothing was written, and the key is refused after all, for the reason
    /// `refusal` gives.
    Changed(Refusal),
}

/// Appends the entry for a key the user has just trusted, after reading
/// `known_hosts` again. The question can stay open for minutes, and the
/// decision behind it read the file when the connection began: OpenSSH or
/// another instance may have written the host meanwhile. Only a host the
/// file still does not know gets the entry; a key that is a change by now is
/// not written. Read and append happen under the same lock as every other
/// write of the app.
pub fn append_if_still_unknown(
    path: &Path,
    host: &str,
    port: u16,
    key_type: &str,
    key_b64: &str,
) -> anyhow::Result<Confirmation> {
    let _writers = writers();
    let current = match std::fs::read(path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => {
            return Err(error).with_context(|| format!("could not read {}", path.display()))
        }
    };
    match lookup(&current, host, port, key_type, key_b64) {
        HostKeyDecision::Known => Ok(Confirmation::AlreadyKnown),
        HostKeyDecision::Mismatch => Ok(Confirmation::Changed(refusal(
            &current, host, port, key_type, key_b64,
        ))),
        HostKeyDecision::Unknown => {
            append_line(path, &format_entry(host, port, key_type, key_b64))?;
            Ok(Confirmation::Appended)
        }
    }
}

/// [`append_line`] under the writers' lock, for the tests of the append
/// itself; the app appends through [`append_if_still_unknown`].
#[cfg(test)]
pub fn append_entry(path: &Path, line: &str) -> anyhow::Result<()> {
    let _writers = writers();
    append_line(path, line)
}

/// Appends `line` to the file at `path` (TOFU, spec 2026-07-25 §8.1). Creates
/// the file and its parent directory if they do not exist yet. The caller
/// holds [`writers`].
///
/// Existing lines are NEVER changed or rewritten; the file is read only to
/// see whether it ends with a line break. It is written only with
/// `.append(true)` (`O_APPEND` on Unix, `FILE_APPEND_DATA` on Windows): every
/// write goes to the end of the file as it is at that moment, and the file is
/// never truncated or rewritten (no `truncate(true)`, no read-modify-write of
/// the existing bytes).
///
/// A missing line break at the end of the file is added BEFORE the new line;
/// otherwise `line` would merge with the last existing line into one invalid
/// entry (see the test
/// `append_entry_adds_a_missing_trailing_newline_before_the_new_line`).
fn append_line(path: &Path, line: &str) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            create_private_dir_all(parent)
                .with_context(|| format!("could not create {}", parent.display()))?;
        }
    }

    // Only a read, to see whether a leading line break is needed; it does not
    // change the file. A missing file needs none (the new line is then the
    // first). If the read fails otherwise, the end of the file is unknown:
    // then a line break goes first, to be safe. A blank line is harmless in
    // `known_hosts`, a new line merged with the last one is not.
    let needs_leading_newline = match std::fs::read(path) {
        Ok(existing) => !existing.is_empty() && !existing.ends_with(b"\n"),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    };

    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .with_context(|| format!("could not open {}", path.display()))?;

    let mut payload = String::new();
    if needs_leading_newline {
        payload.push('\n');
    }
    payload.push_str(line);
    payload.push('\n');

    file.write_all(payload.as_bytes())
        .with_context(|| format!("could not append to {}", path.display()))?;
    Ok(())
}

/// The SHA256 fingerprint in the form `ssh-keygen -lf` prints (such as
/// `SHA256:cd4xJCbJywoyJ+atpjT31411tIy9KUZajEpme8VfVOc`). The user is shown
/// this short string, which can be compared with another source (the server's
/// admin, a cloud console), NEVER the raw base64 key itself (nobody compares
/// 68 or more characters by hand).
///
/// `key_b64` is standard base64 (as in `known_hosts` lines and as russh's
/// `PublicKeyBase64::public_key_base64()` returns it); the fingerprint is
/// SHA256 over the DECODED raw bytes, base64-encoded WITHOUT padding (as
/// OpenSSH does it: no `=` at the end).
///
/// Returns `Err` when `key_b64` cannot even be decoded. Such a key must not be
/// shown to the user for confirmation with a placeholder ("?"): that would be
/// a blind request to confirm, with nothing to compare (the caller,
/// `commands::TofuPolicy::decide`, rejects at once in this case instead of
/// asking).
pub fn fingerprint(key_b64: &str) -> anyhow::Result<String> {
    let raw = STANDARD
        .decode(key_b64)
        .context("host key is not valid base64 -- cannot compute a fingerprint")?;
    let digest = Sha256::digest(&raw);
    Ok(format!("SHA256:{}", STANDARD_NO_PAD.encode(digest)))
}

/// Checks a host key against the content of a `known_hosts` file.
///
/// Supports several comma-separated aliases per line
/// (`host1,host2,1.2.3.4 ssh-ed25519 AAAA`), as real `known_hosts` files use
/// them when, for example, a host name and an IP address share a key.
///
/// The host comparison is ASCII case-insensitive (as in OpenSSH: an entry for
/// `HOST.example` matches a request for `host.example`). The key comparison
/// stays exact on purpose: base64 is case-sensitive, and a case-insensitive
/// key comparison would be a security hole.
///
/// `@revoked` lines (see `sshd(8)`) mark a key for a host as explicitly
/// revoked. The marker is recognized and split off, then host and key are
/// compared as usual. If host *and* key of a `@revoked` line match, the
/// result is `Mismatch`, never `Known` and never `Unknown`, even if a plain
/// line elsewhere in the same file has the same key (a revocation beats any
/// `Known` match). A key the `@revoked` line does not name (another key of
/// the same type for the same host) is judged as usual, with the `@revoked`
/// line counting as an entry for the host: the revocation is per key, not per
/// host.
/// If the host field uses syntax that is not supported (`*`, `?`, `!` or
/// `|`), however, the same type and key are conservatively revoked for ALL
/// hosts and ports, even against a plain match in another line. Negated
/// exceptions are not evaluated. This can also block legitimate hosts with
/// the same key; an unclear revocation must neither pass as `Known` nor reach
/// the TOFU confirmation as `Unknown`. `HostKeyDecision` has exactly three
/// variants on purpose: `Mismatch` already carries "known and not
/// trustworthy", so it covers a revoked key too and gets the same handling as
/// a real MITM suspicion. A `Revoked` variant of its own would be more precise,
/// but is not built: `refusal` tells the cases apart where the message and
/// "Remove old key" need it.
///
/// `@cert-authority` lines (CA-based trust) are not supported and are skipped
/// entirely: they count neither as a match nor as "host seen". A host trusted
/// only through a CA therefore appears as `Unknown`, not `Known`. A line whose
/// first field is another word with `@` (`@revoked,host`, `@REVOKED`) is
/// skipped as well, as OpenSSH skips it as an invalid marker.
///
/// A plain line for the host with ANOTHER key type also counts as an entry
/// for the host when its key can be read (`readable_key`): a server that
/// presents a type the file does not list for it gets `Mismatch`, as in
/// OpenSSH, so nobody on the network can offer only a new type to reach the
/// question instead of the refusal. A line of another type that cannot be
/// read is skipped, as OpenSSH skips it. A line of the presented type counts
/// even when its key cannot be read, which is stricter than OpenSSH: the
/// refusal of a changed key never depends on the app's key parser.
///
/// Hashed host fields (`|1|salt|hash`, as `HashKnownHosts yes` and
/// `ssh-keygen -H` write them) are evaluated by `host_field_matches` as
/// OpenSSH does: a hashed entry for the host counts like a plain one, under
/// the same rules, so a presented key that differs from the hashed entry's
/// key is `Mismatch` (for an entry of another type, when its key can be
/// read), not a first contact. That holds for positive lines; a hashed
/// `@revoked` field takes the conservative way above.
///
/// Apart from that, host fields stay literal alias lists: wildcards
/// (`*.example.com`, `?`) and negation (`!`) are not evaluated, and an entry
/// with only a wildcard matches no concrete host name. This is a
/// compatibility limit, not a complete OpenSSH host key check.
pub fn lookup(
    known_hosts: &str,
    host: &str,
    port: u16,
    key_type: &str,
    key_b64: &str,
) -> HostKeyDecision {
    let found = scan(known_hosts, host, port, key_type, key_b64);
    // In order of priority: a revocation of exactly the presented key beats
    // any `Known` match found elsewhere (see the doc comment above). Only then
    // does a regular key match count, and then the bare "host seen" fallback.
    if found.revoked_hit {
        HostKeyDecision::Mismatch
    } else if found.key_matched {
        HostKeyDecision::Known
    } else if found.saw_host {
        HostKeyDecision::Mismatch
    } else {
        HostKeyDecision::Unknown
    }
}

/// Why `lookup` refuses a key (`Mismatch`): what the message says, and
/// whether "Remove old key" can help (design 2026-12-19 §6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The file lists the host with another key; removing the host's entries
    /// (`without_host_entries`) lets the next connection ask.
    Changed,
    /// A `@revoked` line covers exactly the presented key; removing entries
    /// would delete valid lines and still refuse it.
    RevokedKey,
    /// A `@revoked` line of the presented type for the host, with another
    /// key, would still refuse the key after the removal, because `lookup`
    /// counts it as an entry (stricter than OpenSSH, which asks) and the
    /// removal keeps it; so the removal cannot help, whatever else the file
    /// holds for the host.
    RevocationLine,
}

/// The reason for a `Mismatch` of `lookup` on the same input (`Refusal`).
/// For a key `lookup` does not refuse it says `Changed`, which nothing reads.
pub fn refusal(known_hosts: &str, host: &str, port: u16, key_type: &str, key_b64: &str) -> Refusal {
    if scan(known_hosts, host, port, key_type, key_b64).revoked_hit {
        return Refusal::RevokedKey;
    }
    let (after, _) = without_host_entries(known_hosts.as_bytes(), host, port);
    let after = String::from_utf8_lossy(&after);
    if lookup(&after, host, port, key_type, key_b64) == HostKeyDecision::Mismatch {
        Refusal::RevocationLine
    } else {
        Refusal::Changed
    }
}

/// What `scan` found for one host and key, which `lookup` weighs.
struct Scan {
    saw_host: bool,
    key_matched: bool,
    revoked_hit: bool,
}

/// The pass over the file behind `lookup` and `refusal`; the rules are in
/// the doc comment of `lookup`.
fn scan(known_hosts: &str, host: &str, port: u16, key_type: &str, key_b64: &str) -> Scan {
    let token = host_token(host, port);
    let mut saw_host = false;
    let mut key_matched = false;
    let mut revoked_hit = false;

    // A `@revoked` line is read a second time, split at any whitespace: pasted
    // text with a no-break space in it must still revoke its key.
    let readings = known_hosts.lines().flat_map(|line| {
        let generous = line
            .trim_start()
            .starts_with("@revoked")
            .then(|| line.split_whitespace().collect());
        [Some(line_fields(line).collect::<Vec<_>>()), generous]
    });
    for fields in readings.flatten() {
        let mut fields = fields.into_iter();
        let Some(first) = fields.next() else {
            continue;
        };

        // `@cert-authority`: CA-based trust is not supported. Any other first
        // field with `@` is an "invalid marker", which OpenSSH skips too,
        // `@REVOKED` and `@revoked,host` included (measured 2026-12-20 with
        // OpenSSH 10.6p2 and 9.5p2). None counts as a match or as "host seen".
        if first != "@revoked" && is_comment_or_marker(first) {
            continue;
        }

        // `@revoked`: split off the marker, then read on as usual.
        let (revoked, host_field) = if first == "@revoked" {
            let Some(h) = fields.next() else {
                continue;
            };
            (true, h)
        } else {
            (false, first)
        };

        let (Some(line_key_type), Some(k)) = (fields.next(), fields.next().map(key_text)) else {
            continue;
        };

        // A revocation whose host field cannot be evaluated must not let the
        // same key pass, neither through a positive entry nor through TOFU.
        // Across hosts and ports on purpose, accepting false positives; see
        // the doc comment above.
        if revoked
            && line_key_type == key_type
            && k == key_b64
            && host_field.contains(['*', '?', '!', '|'])
        {
            revoked_hit = true;
            continue;
        }

        // Hashed fields count only in positive lines: a hashed `@revoked`
        // field has already taken the conservative way above, and
        // `ssh-keygen -H` never hashes marker lines.
        let host_matches = if revoked {
            literal_aliases_match(host_field, &token)
        } else {
            host_field_matches(host_field, &token)
        };
        if !host_matches {
            continue;
        }
        if line_key_type == key_type {
            // A line of the presented type counts as an entry for the host
            // whatever its key, also one that cannot be read or a `@revoked`
            // one: stricter than OpenSSH, which skips an unreadable line (see
            // the doc comment above), so that refusing a changed key never
            // depends on what the app's key parser reads.
            saw_host = true;
            if k == key_b64 {
                if revoked {
                    revoked_hit = true;
                } else {
                    key_matched = true;
                }
            }
        } else {
            // A plain line of another type counts as "host seen" when
            // OpenSSH can read its key: the key the server presents is then a
            // changed key, refused without a question, as OpenSSH does
            // (`check_hostkeys_by_key_or_type` in `hostfile.c`; measured
            // 2026-12-19 with OpenSSH 10.6p2 and 9.5p2). A line OpenSSH
            // cannot read (a DSA key, which OpenSSH 10 no longer reads, a
            // broken key, an unknown type, an SSH1 line) does not count:
            // OpenSSH skips it with "parse error in hostkeys file" and asks
            // as for a new host. Nor does a `@revoked` line of another type:
            // OpenSSH judges a change by the lines without a marker.
            saw_host |= !revoked && readable_key(line_key_type, &k);
        }
    }
    Scan {
        saw_host,
        key_matched,
        revoked_hit,
    }
}

/// The key types OpenSSH 10 reads as plain host keys: not DSA, which it has
/// dropped (russh still reads it), and no certificate type (`known_hosts`
/// holds plain keys; a CA's key sits under `@cert-authority`, which the app
/// skips).
const READABLE_KEY_TYPES: &[&str] = &[
    "ssh-ed25519",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "ssh-rsa",
    "sk-ssh-ed25519@openssh.com",
    "sk-ecdsa-sha2-nistp256@openssh.com",
];

/// Whether `key_b64` is a public key of type `key_type` that OpenSSH 10
/// reads, as far as the app tells: the type is one of `READABLE_KEY_TYPES`,
/// and the key decodes as a key of that type. Any other name, such as
/// `foo@example.com`, does not count, though russh would decode it as an
/// opaque key. russh also reads a few keys OpenSSH 10 refuses (RSA under
/// 1024 bits, say); such a line counts, which is stricter than OpenSSH.
fn readable_key(key_type: &str, key_b64: &str) -> bool {
    READABLE_KEY_TYPES.contains(&key_type)
        && STANDARD
            .decode(key_b64)
            .ok()
            .and_then(|raw| russh::keys::PublicKey::from_bytes(&raw).ok())
            .is_some_and(|key| key.algorithm().to_string() == key_type)
}

/// The key types `known_hosts` already lists the host with (marker lines left
/// out). The host key negotiation puts their algorithms first, as OpenSSH
/// does (`HostKeyPolicy::known_key_types`, `host_key_order` in the russh
/// transport), so that a server that still has its known key presents it. A
/// line whose key cannot be read is left out, as OpenSSH leaves it out; a
/// key the server presents in another type than these meets the rules of
/// `lookup`.
pub fn key_types_for(known_hosts: &str, host: &str, port: u16) -> Vec<String> {
    let token = host_token(host, port);
    let mut types = Vec::new();
    for line in known_hosts.lines() {
        let mut fields = line_fields(line);
        let (Some(host_field), Some(t), Some(k)) = (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if is_comment_or_marker(host_field) {
            continue;
        }
        // A line `lookup` skips as unreadable steers nothing either, as in
        // OpenSSH, which orders the types by the keys it could read.
        if host_field_matches(host_field, &token)
            && !types.iter().any(|x| x == t)
            && readable_key(t, &key_text(k))
        {
            types.push(t.to_string());
        }
    }
    types
}

/// The salt length in a hashed host field: 20 bytes, the size of a SHA-1
/// digest. OpenSSH skips a field with another salt length.
const HASHED_HOST_SALT_LEN: usize = 20;

/// Does a host field from `known_hosts` match the name `token`
/// (`host_token`)?
///
/// A hashed entry `|1|salt|hash` (as `HashKnownHosts yes` and `ssh-keygen -H`
/// write a host, one per line) matches when HMAC-SHA1 over the lowercased
/// token, keyed with the decoded salt, gives the hash. OpenSSH computes it the
/// same way (`hostfile.c`, `host_hash`) and lowercases names before hashing.
/// Such an entry that cannot be read (no hash, no base64, a salt that is not
/// 20 bytes) never matches; OpenSSH skips it too.
///
/// Unlike OpenSSH, each entry of a comma list counts on its own here, hashed
/// or literal (literal ones ASCII case-insensitive, as in
/// `literal_aliases_match`); russh's `match_hostname` also checks each entry
/// on its own, though literal ones exactly. OpenSSH (`match_maybe_hashed`)
/// reads a field that starts with `|` as a single hash and never writes hashed
/// names into a list. Counting each entry on its own keeps every match a
/// purely literal comparison gives, and a hashed entry in a list still matches
/// only if its HMAC fits exactly this token.
fn host_field_matches(host_field: &str, token: &str) -> bool {
    host_field
        .split(',')
        .any(|alias| match alias.strip_prefix("|1|") {
            Some(salt_and_hash) => hashed_name_matches(salt_and_hash, token),
            None => alias.eq_ignore_ascii_case(token),
        })
}

/// The comma list of literal aliases, compared ASCII case-insensitively;
/// hashes, wildcards and negation are not evaluated.
fn literal_aliases_match(host_field: &str, token: &str) -> bool {
    host_field
        .split(',')
        .any(|alias| alias.eq_ignore_ascii_case(token))
}

/// `salt|hash` after `|1|`: does the HMAC-SHA1 of the lowercased token match?
/// `verify_slice` compares in constant time and checks the hash length too.
fn hashed_name_matches(salt_and_hash: &str, token: &str) -> bool {
    let Some((salt, hash)) = salt_and_hash.split_once('|') else {
        return false;
    };
    let (Ok(salt), Ok(hash)) = (STANDARD.decode(salt), STANDARD.decode(hash)) else {
        return false;
    };
    if salt.len() != HASHED_HOST_SALT_LEN {
        return false;
    }
    let Ok(mac) = Hmac::<Sha1>::new_from_slice(&salt) else {
        return false;
    };
    mac.chain_update(token.to_ascii_lowercase().as_bytes())
        .verify_slice(&hash)
        .is_ok()
}

/// Creates missing directories, on Unix for the owner only (0700), as OpenSSH
/// creates `~/.ssh`. Existing directories keep their permissions.
fn create_private_dir_all(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A real ECDSA (nistp256) and RSA (2048 bit) public key, made for these
    /// tests with `ssh-keygen` and thrown away: a line of another type counts
    /// only with a key that can be read (`readable_key`).
    const ECDSA_KEY: &str =
        "AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBN7ID23tH1da+2G7+C2vjXScMomsPimhqH9qh3fTgKx7PcUbae0y6gEPF32H9axD9wpfHVZzjBjSO30xG1DvrZg=";
    const RSA_KEY: &str = "AAAAB3NzaC1yc2EAAAADAQABAAABAQCIS2letsPimVExfJuS6GuD7cbA14AYXIh/zwgkKxFC2cTv8cCclrjfe4S2qJ9B7ZgE6y6n1o/h2TgrXHyn6boqNOr41c0HhJBLx1ZI4TtjUBUpTuUT9Kf2gjet6ARZnzd2LDXv1w9eiyPqc2u/wYhhzIuzOv9cv6S4GYk2caUDmF2nLv8H/jCn9tCKpmMtaLZlpxdyC7H9qEo58LlF10EX3mAVxpomOvJ/1D2UpAHzSxIXBS1lvgjXF8Jvb2Be4a/hRxNsrg4Dle6Qd8FGMIWS2Bwhyd2NJUSaaMcZif8VxneTLLtirALSrrG5Cb0lXZkbYv0rWYGvHcHC0yxM+1An";
    /// A DSA key in the wire form, which OpenSSH 10 no longer reads.
    const DSA_KEY: &str = "AAAAB3NzaC1kc3MAAACCAIEREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREREQAAABUAIiIiIiIiIiIiIiIiIiIiIiIiIiIAAACCAIEzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMwAAAIIAgURERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE";

    const KH: &str = "\
192.0.2.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKEY1
[192.0.2.10]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKEY2
";

    /// The name a `known_hosts` line keeps the host under: the host itself on
    /// port 22, otherwise `[host]:port` (an IPv6 literal too). The message
    /// about a changed key names exactly this name
    /// (`commands::classify_connect_error`), under which the user finds the
    /// entry to remove; `lookup` searches with the same token.
    #[test]
    fn host_token_is_the_name_a_known_hosts_line_uses() {
        assert_eq!(host_token("192.0.2.20", 22), "192.0.2.20");
        assert_eq!(host_token("vm.example", 22), "vm.example");
        assert_eq!(host_token("192.0.2.10", 2222), "[192.0.2.10]:2222");
        assert_eq!(host_token("fe80::1", 22), "fe80::1");
        assert_eq!(host_token("fe80::1", 2222), "[fe80::1]:2222");
        // The same token starts the line that `format_entry` writes.
        assert!(format_entry("192.0.2.10", 2222, "ssh-ed25519", "KEY")
            .starts_with("[192.0.2.10]:2222 "));
    }

    /// The denylist hits only values that can never be a host name; every form
    /// a connection works with stays allowed.
    #[test]
    fn only_values_that_can_never_be_a_hostname_are_refused() {
        for host in [
            "localhost",
            "localhost.",
            "example.com",
            "192.0.2.10",
            "::1",
            "fe80::1%eth0",
            "my_host",
            "bücher.example",
        ] {
            assert!(is_acceptable_hostname(host), "refused {host:?}");
        }
        for host in [
            "",
            "*",
            "a,b",
            "a b",
            "h\nx",
            "|1|x",
            "@x",
            "[::1]",
            "user@host",
            "a/b",
            "a\\b",
            "#x",
            "!x",
            "?",
            "a\tb",
            "a\u{0}b",
            "a\u{a0}b",
        ] {
            assert!(!is_acceptable_hostname(host), "accepted {host:?}");
        }
    }

    #[test]
    fn known_key_is_accepted() {
        assert_eq!(
            lookup(
                KH,
                "192.0.2.20",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIKEY1"
            ),
            HostKeyDecision::Known
        );
    }

    #[test]
    fn nonstandard_port_uses_bracket_form() {
        assert_eq!(
            lookup(
                KH,
                "192.0.2.10",
                2222,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIKEY2"
            ),
            HostKeyDecision::Known
        );
    }

    #[test]
    fn unknown_host_is_unknown_not_known() {
        assert_eq!(
            lookup(
                KH,
                "192.0.2.1",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIKEYX"
            ),
            HostKeyDecision::Unknown
        );
    }

    #[test]
    fn changed_key_is_mismatch_not_unknown() {
        assert_eq!(
            lookup(
                KH,
                "192.0.2.20",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIOTHER"
            ),
            HostKeyDecision::Mismatch
        );
    }

    #[test]
    fn entry_format_matches_openssh() {
        assert_eq!(
            format_entry("192.0.2.20", 22, "ssh-ed25519", "AAAA"),
            "192.0.2.20 ssh-ed25519 AAAA"
        );
        assert_eq!(
            format_entry("h", 2222, "ssh-ed25519", "AAAA"),
            "[h]:2222 ssh-ed25519 AAAA"
        );
    }

    // known_hosts allows several comma-separated aliases on one line
    // (`host1,host2,1.2.3.4 ssh-ed25519 AAAA`). This test would fail (Unknown
    // instead of Known) if `lookup` wrongly compared only the first alias
    // before the comma; it checks a middle alias on purpose, not the first.
    const KH_MULTI: &str = "jump,192.0.2.30,bastion ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKEY3\n";

    #[test]
    fn comma_separated_aliases_all_match() {
        assert_eq!(
            lookup(
                KH_MULTI,
                "192.0.2.30",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIKEY3"
            ),
            HostKeyDecision::Known,
            "Match ueber einen mittleren Alias in einer Komma-Liste muss erkannt werden"
        );
    }

    // A changed key behind a comma alias must still be found as Mismatch, not
    // Unknown. If the comma split did not set `saw_host` correctly, this test
    // would wrongly fall back to Unknown.
    #[test]
    fn comma_separated_alias_change_is_mismatch_not_unknown() {
        assert_eq!(
            lookup(
                KH_MULTI,
                "bastion",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIOTHER"
            ),
            HostKeyDecision::Mismatch
        );
    }

    // --- Hashed host fields (`|1|salt|hash`), evaluated as OpenSSH does ---
    //
    // `HashKnownHosts yes` (the default on Debian and Ubuntu) and
    // `ssh-keygen -H` write the host only as HMAC-SHA1 with a random salt.
    // Both fields were verified against OpenSSH with
    // `ssh-keygen -F <host> -f <file>` (OpenSSH for Windows and OpenSSH
    // 10.5p1): the first is `node.example.test` (salt 0x29..0x3c), the second
    // `[node.example.test]:2222` (salt 0x15..0x28).
    const HASHED_NODE: &str = "|1|KSorLC0uLzAxMjM0NTY3ODk6Ozw=|PF+6EwBlzN80tHgE6xcOVDraMSU=";
    const HASHED_NODE_2222: &str = "|1|FRYXGBkaGxwdHh8gISIjJCUmJyg=|8t6nSWvT27FA1osycHmX2KTGecU=";
    const HASHED_OLD_KEY: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIHASHEDOLD";
    const HASHED_NEW_KEY: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIHASHEDNEW";

    fn hashed_line(field: &str, key_type: &str, key: &str) -> String {
        format!("{field} {key_type} {key}\n")
    }

    /// The core of the evaluation: if the host is in known_hosts only hashed,
    /// another key of the same type is a change (`Mismatch`, refused without
    /// a question), not a first contact.
    #[test]
    fn hashed_entry_with_another_key_is_mismatch_not_unknown() {
        let kh = hashed_line(HASHED_NODE, "ssh-ed25519", HASHED_OLD_KEY);
        assert_eq!(
            lookup(&kh, "node.example.test", 22, "ssh-ed25519", HASHED_NEW_KEY),
            HostKeyDecision::Mismatch,
            "ein gehashter Eintrag mit anderem Schluessel ist ein Wechsel, kein Erstkontakt"
        );
    }

    #[test]
    fn hashed_entry_with_the_same_key_is_known() {
        let kh = hashed_line(HASHED_NODE, "ssh-ed25519", HASHED_OLD_KEY);
        assert_eq!(
            lookup(&kh, "node.example.test", 22, "ssh-ed25519", HASHED_OLD_KEY),
            HostKeyDecision::Known
        );
    }

    /// As in OpenSSH, which lowercases host names before hashing; the plain
    /// comparison is case-insensitive anyway.
    #[test]
    fn hashed_entry_matches_the_host_in_any_case() {
        let kh = hashed_line(HASHED_NODE, "ssh-ed25519", HASHED_OLD_KEY);
        assert_eq!(
            lookup(&kh, "NODE.Example.test", 22, "ssh-ed25519", HASHED_NEW_KEY),
            HostKeyDecision::Mismatch
        );
    }

    /// The port belongs to the hashed name (`[host]:port`, see `host_token`):
    /// the entry for port 2222 does not apply to port 22, nor the other way
    /// round.
    #[test]
    fn hashed_entry_keeps_the_port_boundary() {
        let kh_2222 = hashed_line(HASHED_NODE_2222, "ssh-ed25519", HASHED_OLD_KEY);
        assert_eq!(
            lookup(
                &kh_2222,
                "node.example.test",
                2222,
                "ssh-ed25519",
                HASHED_NEW_KEY
            ),
            HostKeyDecision::Mismatch
        );
        assert_eq!(
            lookup(
                &kh_2222,
                "node.example.test",
                22,
                "ssh-ed25519",
                HASHED_NEW_KEY
            ),
            HostKeyDecision::Unknown
        );
        let kh_22 = hashed_line(HASHED_NODE, "ssh-ed25519", HASHED_OLD_KEY);
        assert_eq!(
            lookup(
                &kh_22,
                "node.example.test",
                2222,
                "ssh-ed25519",
                HASHED_NEW_KEY
            ),
            HostKeyDecision::Unknown
        );
    }

    /// A hashed entry for ANOTHER host does not match, and it does not hide
    /// the plain entry of a further host.
    #[test]
    fn hashed_entry_for_another_host_neither_matches_nor_shadows_plaintext() {
        let kh = format!(
            "{}192.0.2.99 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPLAIN\n",
            hashed_line(HASHED_NODE, "ssh-ed25519", HASHED_OLD_KEY)
        );
        assert_eq!(
            lookup(&kh, "other.example.test", 22, "ssh-ed25519", HASHED_NEW_KEY),
            HostKeyDecision::Unknown
        );
        assert_eq!(
            lookup(
                &kh,
                "192.0.2.99",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIPLAIN"
            ),
            HostKeyDecision::Known
        );
    }

    /// As with plain entries: when the host's hashed entry has another type,
    /// the presented key is a changed key, and the known type goes first in
    /// the negotiation.
    #[test]
    fn hashed_entry_of_another_type_is_mismatch_and_listed_as_known_type() {
        let kh = hashed_line(HASHED_NODE, "ecdsa-sha2-nistp256", ECDSA_KEY);
        assert_eq!(
            lookup(&kh, "node.example.test", 22, "ssh-ed25519", HASHED_NEW_KEY),
            HostKeyDecision::Mismatch
        );
        assert_eq!(
            key_types_for(&kh, "node.example.test", 22),
            vec!["ecdsa-sha2-nistp256".to_string()]
        );
    }

    /// As in OpenSSH (`ssh-keygen -F node.example.test` finds none of them):
    /// an ID other than `1`, a missing hash, a salt that is not base64, and a
    /// salt of 19 instead of 20 bytes (its hash is computed correctly).
    #[test]
    fn malformed_hashed_fields_never_match() {
        for field in [
            "|2|KSorLC0uLzAxMjM0NTY3ODk6Ozw=|PF+6EwBlzN80tHgE6xcOVDraMSU=",
            "|1|KSorLC0uLzAxMjM0NTY3ODk6Ozw=",
            "|1|!!!!|PF+6EwBlzN80tHgE6xcOVDraMSU=",
            "|1|KSorLC0uLzAxMjM0NTY3ODk6Ow==|jFkgiuRPv2VtQ9xlyovurnYUZU0=",
        ] {
            let kh = hashed_line(field, "ssh-ed25519", HASHED_OLD_KEY);
            for key in [HASHED_OLD_KEY, HASHED_NEW_KEY] {
                assert_eq!(
                    lookup(&kh, "node.example.test", 22, "ssh-ed25519", key),
                    HostKeyDecision::Unknown,
                    "{field}"
                );
            }
            assert!(
                key_types_for(&kh, "node.example.test", 22).is_empty(),
                "{field}"
            );
        }
    }

    /// OpenSSH reads a host field that starts with `|` as a single hash and
    /// never writes hashed names into a comma list. Here each entry of the
    /// list counts on its own (`host_field_matches`): the literal alias
    /// matches, in either order, and the hashed one matches only its exact
    /// token (host and port).
    #[test]
    fn hashed_alias_in_a_comma_list_matches_only_its_exact_token() {
        for field in [
            format!("other.example.test,{HASHED_NODE}"),
            format!("{HASHED_NODE},other.example.test"),
        ] {
            let kh = hashed_line(&field, "ssh-ed25519", HASHED_OLD_KEY);
            for (host, port, key, expected) in [
                (
                    "other.example.test",
                    22,
                    HASHED_OLD_KEY,
                    HostKeyDecision::Known,
                ),
                (
                    "other.example.test",
                    22,
                    HASHED_NEW_KEY,
                    HostKeyDecision::Mismatch,
                ),
                (
                    "node.example.test",
                    22,
                    HASHED_OLD_KEY,
                    HostKeyDecision::Known,
                ),
                (
                    "node.example.test",
                    22,
                    HASHED_NEW_KEY,
                    HostKeyDecision::Mismatch,
                ),
                (
                    "node.example.test",
                    2222,
                    HASHED_OLD_KEY,
                    HostKeyDecision::Unknown,
                ),
                (
                    "third.example.test",
                    22,
                    HASHED_OLD_KEY,
                    HostKeyDecision::Unknown,
                ),
            ] {
                assert_eq!(
                    lookup(&kh, host, port, "ssh-ed25519", key),
                    expected,
                    "{field}: {host}:{port}"
                );
            }
        }
    }

    /// A valid hashed entry next to a plain entry for the same host with
    /// another key (say, a line from OpenSSH and one added in plain text):
    /// both keys are known, a third one is a change, in either order of the
    /// lines. `hashed_line_does_not_hide_plaintext_mismatch` below covers only
    /// a hashed field that cannot be decoded.
    #[test]
    fn valid_hashed_and_plaintext_entries_for_the_same_host_are_both_known() {
        const PLAIN_KEY: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIPLAINNODE";
        let hashed = hashed_line(HASHED_NODE, "ssh-ed25519", HASHED_OLD_KEY);
        let plain = format!("node.example.test ssh-ed25519 {PLAIN_KEY}\n");
        for kh in [format!("{hashed}{plain}"), format!("{plain}{hashed}")] {
            for (key, expected) in [
                (HASHED_OLD_KEY, HostKeyDecision::Known),
                (PLAIN_KEY, HostKeyDecision::Known),
                (HASHED_NEW_KEY, HostKeyDecision::Mismatch),
            ] {
                assert_eq!(
                    lookup(&kh, "node.example.test", 22, "ssh-ed25519", key),
                    expected,
                    "{key}: {kh}"
                );
            }
        }
    }

    // The real danger: a hashed line must not hide a real Mismatch present in
    // plain text. If a plain entry for the same host with another key stands
    // next to the hashed line, the result MUST still be Mismatch. This test
    // would fail (Unknown instead of Mismatch) if a future implementation
    // returned Unknown early on a `|1|` line instead of checking the
    // remaining lines.
    const KH_MIXED: &str = "\
|1|F1E1KeoE/eEWhi10WpGv36f/nJvC=|3Fnk7cKehtQ4gGYWpxXP6Voo2vY= ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKEYH
192.0.2.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKEY1
";

    #[test]
    fn hashed_line_does_not_hide_plaintext_mismatch() {
        assert_eq!(
            lookup(
                KH_MIXED,
                "192.0.2.20",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIOTHER"
            ),
            HostKeyDecision::Mismatch
        );
    }

    // format_entry and lookup must fit together: what the TOFU flow writes,
    // lookup must find as Known on the next connection attempt. Without this
    // test both functions could stay "correct" on their own while users were
    // asked to confirm on every connection, because the token building had
    // drifted apart.
    #[test]
    fn format_entry_round_trips_through_lookup() {
        for (host, port) in [("192.0.2.20", 22u16), ("h", 2222)] {
            let line = format_entry(host, port, "ssh-ed25519", "AAAA");
            assert_eq!(
                lookup(&line, host, port, "ssh-ed25519", "AAAA"),
                HostKeyDecision::Known,
                "von format_entry geschriebene Zeile muss von lookup als Known erkannt werden"
            );
        }
    }

    // --- The host comparison must be case-insensitive, ---
    // --- the key comparison explicitly not.            ---

    const KH_CASE: &str = "HOST.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKEYC\n";

    #[test]
    fn host_comparison_is_case_insensitive() {
        assert_eq!(
            lookup(KH_CASE, "host.example", 22, "ssh-ed25519", "AAAAC3NzaC1lZDI1NTE5AAAAIKEYC"),
            HostKeyDecision::Known,
            "Hostvergleich muss ASCII-case-insensitiv erfolgen (wie bei OpenSSH), \
             sonst erscheint ein bekannter Host bei abweichender Gross-/Kleinschreibung als Unknown"
        );
    }

    #[test]
    fn key_comparison_stays_case_sensitive() {
        // Base64 is case-sensitive. Only the host comparison is
        // case-insensitive (see above); the key comparison explicitly not, or
        // it would be a security hole.
        assert_eq!(
            lookup(KH, "192.0.2.20", 22, "ssh-ed25519", "aaaac3nzac1lzdi1nte5aaaaikey1"),
            HostKeyDecision::Mismatch,
            "ein Key mit abweichender Gross-/Kleinschreibung darf nicht als Known akzeptiert werden"
        );
    }

    // --- @revoked and @cert-authority. ---

    const KH_REVOKED: &str = "@revoked 192.0.2.40 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIREVOKED\n";

    // Valid public Ed25519 throwaway keys, made for these tests only; the
    // private parts are discarded.
    const REVOKED_KEY: &str =
        "AAAAC3NzaC1lZDI1NTE5AAAAIAD1+Ea/eX8XGszB1Ee5udPD85hQSr6XBZCh4YIzFLng";
    const OTHER_KEY: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIKx0DhpgHDEtznfG4ogHox1pOezWEVkWVz9zwbcrqHik";
    // The hash of node.example.test, checked with `ssh-keygen -F`.
    const REVOKED_HOST_HASH: &str = "|1|AQIDBAUGBwgJCgsMDQ4PEBESExQ=|7XU5FTvdyNi5n/eSAt36r2y/0Tc=";
    const UNSUPPORTED_REVOCATION_HOSTS: &[&str] = &[
        "*",
        "*.example.test",
        "node.example.tes?",
        REVOKED_HOST_HASH,
        "!other.example.test",
        "!other.example.test,*.example.test",
        "other.example.test,*.example.test",
        "[*.example.test]:2222",
    ];

    #[test]
    fn unsupported_revocation_blocks_known_and_unknown_paths_in_either_line_order() {
        for host_field in UNSUPPORTED_REVOCATION_HOSTS {
            let revoked = format!("@revoked {host_field} ssh-ed25519 {REVOKED_KEY}\n");
            for port in [22, 2222] {
                let known = format_entry("node.example.test", port, "ssh-ed25519", REVOKED_KEY);
                for content in [
                    format!("{known}\n{revoked}"),
                    format!("{revoked}{known}\n"),
                    revoked.clone(),
                ] {
                    assert_eq!(
                        lookup(
                            &content,
                            "node.example.test",
                            port,
                            "ssh-ed25519",
                            REVOKED_KEY
                        ),
                        HostKeyDecision::Mismatch,
                        "unsupported @revoked host field {host_field:?}, port {port}: {content}"
                    );
                }
            }
        }
    }

    #[test]
    fn unsupported_revocation_only_blocks_the_same_key_and_type() {
        for host_field in UNSUPPORTED_REVOCATION_HOSTS {
            // The wrong type with identical key bytes checks the type
            // comparison for an inconsistent known_hosts line too.
            for (revoked_type, revoked_key) in
                [("ssh-ed25519", OTHER_KEY), ("ssh-rsa", REVOKED_KEY)]
            {
                let revoked = format!("@revoked {host_field} {revoked_type} {revoked_key}\n");
                let known = format_entry("node.example.test", 22, "ssh-ed25519", REVOKED_KEY);
                assert_eq!(
                    lookup(
                        &revoked,
                        "node.example.test",
                        22,
                        "ssh-ed25519",
                        REVOKED_KEY
                    ),
                    HostKeyDecision::Unknown
                );
                assert_eq!(
                    lookup(
                        &format!("{revoked}{known}\n"),
                        "node.example.test",
                        22,
                        "ssh-ed25519",
                        REVOKED_KEY
                    ),
                    HostKeyDecision::Known
                );
            }
        }
    }

    #[test]
    fn unsupported_revocation_conservatively_blocks_unrelated_or_excluded_hosts() {
        for host_field in [
            "*.unrelated.test",
            "*,!node.example.test",
            REVOKED_HOST_HASH,
        ] {
            let revoked = format!("@revoked {host_field} ssh-ed25519 {REVOKED_KEY}\n");
            for (host, port) in [("node.example.test", 22), ("other.test", 2222)] {
                assert_eq!(
                    lookup(&revoked, host, port, "ssh-ed25519", REVOKED_KEY),
                    HostKeyDecision::Mismatch,
                    "same-key fallback intentionally ignores host/port and negation: {host_field}"
                );
            }
        }
    }

    #[test]
    fn literal_revocation_preserves_alias_case_and_port_boundaries() {
        let revoked = format!(
            "@revoked [NODE.example.test]:2222,[alias.example.test]:2222 ssh-ed25519 {REVOKED_KEY}\n"
        );
        for (host, port, expected) in [
            ("node.example.test", 2222, HostKeyDecision::Mismatch),
            ("ALIAS.example.test", 2222, HostKeyDecision::Mismatch),
            ("node.example.test", 22, HostKeyDecision::Known),
            ("other.test", 2222, HostKeyDecision::Known),
        ] {
            let known = format_entry(host, port, "ssh-ed25519", REVOKED_KEY);
            for content in [format!("{known}\n{revoked}"), format!("{revoked}{known}\n")] {
                assert_eq!(
                    lookup(&content, host, port, "ssh-ed25519", REVOKED_KEY),
                    expected,
                    "literal revocation for {host}:{port}"
                );
            }
        }
    }

    #[test]
    fn revoked_marker_with_matching_key_is_mismatch_not_known_not_unknown() {
        assert_eq!(
            lookup(
                KH_REVOKED,
                "192.0.2.40",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIREVOKED"
            ),
            HostKeyDecision::Mismatch,
            "ein @revoked-markierter, exakt passender Key muss als Mismatch (gesperrt) erkannt werden"
        );
    }

    #[test]
    fn revoked_marker_with_different_presented_key_is_mismatch_via_normal_logic() {
        // The host matches (seen through the @revoked line), but the
        // presented key differs from the revoked key -> the usual Mismatch
        // logic (saw_host, no Known found).
        assert_eq!(
            lookup(
                KH_REVOKED,
                "192.0.2.40",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIDIFFERENT"
            ),
            HostKeyDecision::Mismatch
        );
    }

    /// `refusal` tells the three reasons of a `Mismatch` apart: a changed
    /// key, which removing the host's entries lets through to the question; a
    /// revoked key; and a key refused only by a `@revoked` line of its type,
    /// which the removal keeps.
    #[test]
    fn refusal_tells_a_changed_key_from_a_revoked_one_and_a_revocation_line() {
        let revoked = "AAAAC3NzaC1lZDI1NTE5AAAAIREVOKED";
        let r = |kh: &str, host: &str, port: u16, key: &str| {
            refusal(kh, host, port, "ssh-ed25519", key)
        };
        let kh = format!("192.0.2.40 ssh-ed25519 AAAAgood\n{KH_REVOKED}");
        assert_eq!(r(&kh, "192.0.2.40", 22, revoked), Refusal::RevokedKey);
        let plain = "192.0.2.40 ssh-ed25519 AAAAgood\n";
        assert_eq!(r(plain, "192.0.2.40", 22, "AAAAnew"), Refusal::Changed);
        // The `@revoked` line of the type stays after a removal and would
        // refuse the key again, alone or beside a plain line.
        for kh in [KH_REVOKED, kh.as_str()] {
            assert_eq!(
                r(kh, "192.0.2.40", 22, "AAAAnew"),
                Refusal::RevocationLine,
                "{kh}"
            );
        }
        // Another key type of a plain line: changed, the removal takes it.
        let rsa = format!("192.0.2.40 ssh-rsa {RSA_KEY}\n");
        assert_eq!(r(&rsa, "192.0.2.40", 22, "AAAAnew"), Refusal::Changed);
        // A hashed `@revoked` field is no literal revocation line: beside a
        // plain line the key is changed. A literal name beside a pattern is.
        let hashed = format!(
            "node.example.test ssh-ed25519 AAAAgood\n@revoked {HASHED_NODE} ssh-ed25519 AAAAother\n"
        );
        assert_eq!(
            r(&hashed, "node.example.test", 22, "AAAAnew"),
            Refusal::Changed
        );
        let listed = "@revoked 192.0.2.*,192.0.2.40 ssh-ed25519 AAAAother\n";
        assert_eq!(
            r(listed, "192.0.2.40", 22, "AAAAnew"),
            Refusal::RevocationLine
        );
        // An unreadable plain line of the type counts as an entry, and the
        // removal takes it.
        let broken = "192.0.2.40 ssh-ed25519 not-base64\n";
        assert_eq!(r(broken, "192.0.2.40", 22, "AAAAnew"), Refusal::Changed);
        // A revocation under a pattern covers the key on every host.
        let pattern = format!("@revoked 192.0.2.* ssh-ed25519 {revoked}\n");
        assert_eq!(
            r(&pattern, "198.51.100.7", 22, revoked),
            Refusal::RevokedKey
        );
    }

    // The real danger: an admin adds a revocation without deleting the old
    // plain entry. If a plain entry with the same host and the same (now
    // revoked) key stands BEFORE the @revoked line, the earlier plain match
    // must not hide the revocation: the result must still be Mismatch, not
    // Known.
    const KH_PLAINTEXT_THEN_REVOKED_SAME_KEY: &str = "\
192.0.2.40 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIREVOKED
@revoked 192.0.2.40 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIREVOKED
";

    #[test]
    fn revoked_entry_overrides_earlier_plaintext_known_match_for_same_key() {
        assert_eq!(
            lookup(
                KH_PLAINTEXT_THEN_REVOKED_SAME_KEY,
                "192.0.2.40",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIREVOKED"
            ),
            HostKeyDecision::Mismatch,
            "eine Revocation muss auch dann greifen, wenn eine fruehere Klartext-Zeile \
             denselben Key bereits als Known bestaetigt hat -- Revoke hat Vorrang"
        );
    }

    // The other direction: the revocation is per key, not per host. ANOTHER,
    // unrevoked key for the same host must still pass as Known as usual.
    const KH_REVOKED_OLD_KEY_PLUS_NEW_KEY: &str = "\
@revoked 192.0.2.41 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOLDREV
192.0.2.41 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINEWGOOD
";

    #[test]
    fn revoked_marker_does_not_block_a_different_key_for_the_same_host() {
        assert_eq!(
            lookup(
                KH_REVOKED_OLD_KEY_PLUS_NEW_KEY,
                "192.0.2.41",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAINEWGOOD"
            ),
            HostKeyDecision::Known,
            "@revoked darf nur den konkret gesperrten Key betreffen, nicht den ganzen Host"
        );
    }

    // `@cert-authority`: CA-based trust is not supported, the line is skipped.
    // A host whose only entry is a CA line must appear as Unknown, even if the
    // host AND the key named in the line match the request exactly. (Simply
    // removing the skip happens to stay green here, because the marker token
    // "@cert-authority" itself never matches as a host; the real danger is an
    // implementation that splits off the marker and treats the line like a
    // normal entry.)
    const KH_CERT_AUTHORITY: &str =
        "@cert-authority ca.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICAKEY\n";

    #[test]
    fn cert_authority_line_is_skipped_not_treated_as_entry() {
        assert_eq!(
            lookup(
                KH_CERT_AUTHORITY,
                "ca.example.com",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAICAKEY"
            ),
            HostKeyDecision::Unknown,
            "@cert-authority-Zeilen duerfen nicht wie normale Eintraege behandelt werden \
             -- CA-Vertrauen wird nicht unterstuetzt"
        );
    }

    // --- More cases. ---

    // Two separate lines for the same host (say, after a key rotation, with
    // the old line not cleaned up yet): if the presented key is in any of the
    // lines, the result must be Known, even though a line read earlier for
    // the same host did not match.
    const KH_TWO_LINES_SAME_HOST: &str = "\
192.0.2.50 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOLDKEY
192.0.2.50 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINEWKEY
";

    #[test]
    fn two_lines_for_same_host_one_matching_is_known() {
        assert_eq!(
            lookup(
                KH_TWO_LINES_SAME_HOST,
                "192.0.2.50",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAINEWKEY"
            ),
            HostKeyDecision::Known,
            "findet sich der praesentierte Key in irgendeiner Zeile fuer den Host, muss \
             das Ergebnis Known sein, auch wenn eine frueher gelesene Zeile nicht passte"
        );
    }

    // Wildcard patterns (`*.example.com`) are not supported: the host field is
    // compared literally (apart from letter case), not read as a glob. Unlike
    // the tests above, no check in the code makes it pass; it records the
    // deliberate limit instead of proving a specific bug.
    const KH_WILDCARD: &str = "*.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWILD\n";

    #[test]
    fn wildcard_host_pattern_is_not_supported_documented_limitation() {
        assert_eq!(
            lookup(
                KH_WILDCARD,
                "sub.example.com",
                22,
                "ssh-ed25519",
                "AAAAC3NzaC1lZDI1NTE5AAAAIWILD"
            ),
            HostKeyDecision::Unknown,
            "Wildcard-Host-Patterns werden nicht als Glob interpretiert -- \
             ein Eintrag '*.example.com' matcht keinen konkreten Hostnamen"
        );
    }

    // --- append_entry (TOFU, spec 2026-07-25 §8.1) ---

    /// If `~/.ssh` is missing, the app creates it as OpenSSH does: for the
    /// owner only. Otherwise other accounts on the machine would see
    /// `known_hosts`, and with it the hosts in plain text.
    #[cfg(unix)]
    #[test]
    fn append_entry_creates_a_missing_directory_for_the_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let root = unique_temp_path("private_dir");
        let path = root.join(".ssh").join("known_hosts");
        append_entry(&path, "192.0.2.64 ssh-ed25519 AAAANEW").unwrap();
        let mode = std::fs::metadata(root.join(".ssh"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// An existing directory keeps its permissions: the app changes only what
    /// it creates itself.
    #[cfg(unix)]
    #[test]
    fn append_entry_leaves_an_existing_directory_unchanged() {
        use std::os::unix::fs::PermissionsExt;
        let root = unique_temp_path("existing_dir");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).unwrap();
        append_entry(&root.join("known_hosts"), "192.0.2.65 ssh-ed25519 AAAANEW").unwrap();
        let mode = std::fs::metadata(&root).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o755);
        let _ = std::fs::remove_dir_all(&root);
    }

    fn unique_temp_path(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("aidevbridge_test_known_hosts_{tag}_{nanos}"))
    }

    #[test]
    fn append_entry_creates_a_missing_file() {
        let path = unique_temp_path("create");
        assert!(!path.exists());
        append_entry(&path, "192.0.2.60 ssh-ed25519 AAAANEW").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(content, "192.0.2.60 ssh-ed25519 AAAANEW\n");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn append_entry_preserves_existing_lines_and_appends_after_them() {
        let path = unique_temp_path("preserve");
        std::fs::write(&path, "192.0.2.20 ssh-ed25519 AAAAEXISTING\n").unwrap();
        append_entry(&path, "192.0.2.61 ssh-ed25519 AAAANEW").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            content,
            "192.0.2.20 ssh-ed25519 AAAAEXISTING\n192.0.2.61 ssh-ed25519 AAAANEW\n"
        );
        let _ = std::fs::remove_file(&path);
    }

    /// The real proof of the pure append: if the line break at the end of the
    /// file is missing, it is added BEFORE the new line; otherwise the new
    /// line would merge with the last existing line into one invalid entry.
    /// Counter-check: with the `needs_leading_newline` check removed, this
    /// test gets the merged string and fails.
    #[test]
    fn append_entry_adds_a_missing_trailing_newline_before_the_new_line() {
        let path = unique_temp_path("no_trailing_newline");
        std::fs::write(&path, "192.0.2.20 ssh-ed25519 AAAAEXISTING").unwrap(); // no \n at the end
        append_entry(&path, "192.0.2.62 ssh-ed25519 AAAANEW").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            content, "192.0.2.20 ssh-ed25519 AAAAEXISTING\n192.0.2.62 ssh-ed25519 AAAANEW\n",
            "ohne die Ergaenzung waeren die beiden Zeilen zu einer verschmolzen"
        );
        // The existing line must be found as a line of its own, unchanged,
        // not as the prefix of a longer merged string.
        assert!(content
            .lines()
            .any(|l| l == "192.0.2.20 ssh-ed25519 AAAAEXISTING"));
        let _ = std::fs::remove_file(&path);
    }

    /// If the file can be written but not read, its end is unknown: the new
    /// line gets a line break first, to be safe, and does not merge with the
    /// last one.
    #[cfg(unix)]
    #[test]
    fn append_entry_puts_a_newline_first_when_the_file_cannot_be_read() {
        use std::os::unix::fs::PermissionsExt;
        let path = unique_temp_path("unreadable");
        std::fs::write(&path, "192.0.2.20 ssh-ed25519 AAAAEXISTING").unwrap(); // no \n at the end
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o200)).unwrap();
        if std::fs::read(&path).is_ok() {
            // As root the file is readable anyway; then the case does not exist.
            let _ = std::fs::remove_file(&path);
            return;
        }
        append_entry(&path, "192.0.2.62 ssh-ed25519 AAAANEW").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            content,
            "192.0.2.20 ssh-ed25519 AAAAEXISTING\n192.0.2.62 ssh-ed25519 AAAANEW\n"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn append_entry_appended_line_round_trips_through_lookup_as_known() {
        let path = unique_temp_path("roundtrip_lookup");
        append_entry(
            &path,
            &format_entry("192.0.2.63", 22, "ssh-ed25519", "AAAART"),
        )
        .unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            lookup(&content, "192.0.2.63", 22, "ssh-ed25519", "AAAART"),
            HostKeyDecision::Known,
            "eine per append_entry geschriebene Zeile muss beim naechsten \
             Verbindungsversuch von lookup als Known erkannt werden"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn append_entry_multiple_calls_produce_independent_lines() {
        let path = unique_temp_path("multiple");
        append_entry(&path, "a ssh-ed25519 AAAA1").unwrap();
        append_entry(&path, "b ssh-ed25519 AAAA2").unwrap();
        append_entry(&path, "c ssh-ed25519 AAAA3").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            content,
            "a ssh-ed25519 AAAA1\nb ssh-ed25519 AAAA2\nc ssh-ed25519 AAAA3\n"
        );
        let _ = std::fs::remove_file(&path);
    }

    // --- fingerprint (TOFU, spec 2026-07-25 §8.1) ---

    /// A known vector that can be recomputed independently: SHA256("") in
    /// base64 without padding is the often quoted constant
    /// "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU", recomputed independently
    /// with `[Convert]::ToBase64String([SHA256]::Create().ComputeHash(@()))`,
    /// which prints it with the padding `=` at the end. `key_b64 = ""` decodes
    /// to empty raw bytes, whose SHA256 is exactly this value.
    #[test]
    fn fingerprint_matches_known_sha256_of_empty_input() {
        assert_eq!(
            fingerprint("").unwrap(),
            "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU"
        );
    }

    /// Checked against a REAL test key file made locally with
    /// `ssh-keygen -t ed25519`: `ssh-keygen -lf` on the `.pub` printed
    /// "256 SHA256:cd4xJCbJywoyJ+atpjT31411tIy9KUZajEpme8VfVOc fp_test
    /// (ED25519)" for exactly the base64 block below. That is the required
    /// property ("SHA256 in the form ssh-keygen -lf prints"), not just an
    /// internal self-consistency check.
    #[test]
    fn fingerprint_matches_real_ssh_keygen_lf_output() {
        let key_b64 = "AAAAC3NzaC1lZDI1NTE5AAAAIGnfcsdz52gqKOHZgB/zulihJmeJX1n9qFxHiNvGwoE4";
        assert_eq!(
            fingerprint(key_b64).unwrap(),
            "SHA256:cd4xJCbJywoyJ+atpjT31411tIy9KUZajEpme8VfVOc"
        );
    }

    #[test]
    fn fingerprint_rejects_undecodable_base64_instead_of_a_placeholder() {
        // "!!!!" is not in the base64 alphabet. A key that cannot be decoded
        // must not be offered for confirmation with a placeholder ("?"); see
        // the doc comment.
        assert!(fingerprint("!!!!").is_err());
    }

    // --- Another key or key type for a known host: a changed key ---
    // --- (`Mismatch`), as in OpenSSH (SECURITY.md).              ---

    #[test]
    fn same_type_different_key_is_mismatch() {
        let kh = "192.0.2.20 ssh-ed25519 AAAAknown\n";
        assert_eq!(
            lookup(kh, "192.0.2.20", 22, "ssh-ed25519", "AAAAother"),
            HostKeyDecision::Mismatch
        );
    }

    /// known_hosts lists only ECDSA, the server presents ed25519: a changed
    /// key, refused as OpenSSH refuses it (measured 2026-12-19, see
    /// `docs/messungen/messung-2026-12-19-openssh-other-key-type.md`).
    #[test]
    fn other_type_for_known_host_is_mismatch_as_in_openssh() {
        let kh = format!("192.0.2.20 ecdsa-sha2-nistp256 {ECDSA_KEY}\n");
        assert_eq!(
            lookup(&kh, "192.0.2.20", 22, "ssh-ed25519", "AAAAed"),
            HostKeyDecision::Mismatch
        );
        // The known type still goes first in the negotiation.
        assert_eq!(
            key_types_for(&kh, "192.0.2.20", 22),
            vec!["ecdsa-sha2-nistp256".to_string()]
        );
        // A matching key of the presented type elsewhere in the file wins.
        let both = format!("{kh}192.0.2.20 ssh-ed25519 AAAAed\n");
        assert_eq!(
            lookup(&both, "192.0.2.20", 22, "ssh-ed25519", "AAAAed"),
            HostKeyDecision::Known
        );
        // The same through an alias list, in another case, with a port and
        // for an RSA key.
        for (line, host, port) in [
            (
                format!("build,192.0.2.20 ecdsa-sha2-nistp256 {ECDSA_KEY}\n"),
                "192.0.2.20",
                22,
            ),
            (
                format!("Build.Example ecdsa-sha2-nistp256 {ECDSA_KEY}\n"),
                "build.example",
                22,
            ),
            (
                format!("[192.0.2.20]:2222 ecdsa-sha2-nistp256 {ECDSA_KEY}\n"),
                "192.0.2.20",
                2222,
            ),
            (format!("192.0.2.20 ssh-rsa {RSA_KEY}\n"), "192.0.2.20", 22),
        ] {
            assert_eq!(
                lookup(&line, host, port, "ssh-ed25519", "AAAAed"),
                HostKeyDecision::Mismatch,
                "{line}"
            );
        }
        // Another host's or port's line of another type does not count.
        for other in [
            format!("192.0.2.21 ecdsa-sha2-nistp256 {ECDSA_KEY}\n"),
            format!("[192.0.2.20]:2222 ecdsa-sha2-nistp256 {ECDSA_KEY}\n"),
        ] {
            assert_eq!(
                lookup(&other, "192.0.2.20", 22, "ssh-ed25519", "AAAAed"),
                HostKeyDecision::Unknown,
                "{other}"
            );
        }
    }

    /// Measured 2026-12-19: OpenSSH counts only lines it can read. A DSA
    /// key (OpenSSH 10 has dropped DSA), a broken key, an unknown type, a
    /// key whose inner type is not the line's, and an SSH1 line leave the
    /// host new.
    #[test]
    fn an_unreadable_line_of_another_type_does_not_count() {
        for line in [
            format!("192.0.2.20 ssh-dss {DSA_KEY}\n"),
            "192.0.2.20 ssh-rsa AAAAgarbage\n".to_string(),
            "192.0.2.20 ssh-foo AAAAC3NzaC1lZDI1NTE5AAAAIOFF\n".to_string(),
            format!("192.0.2.20 ssh-rsa {ECDSA_KEY}\n"),
            "192.0.2.20 1024 35 1234567890\n".to_string(),
            // A name russh would decode as an opaque key.
            "192.0.2.20 foo@example.com AAAAD2Zvb0BleGFtcGxlLmNvbQAAAAA=\n".to_string(),
        ] {
            assert_eq!(
                lookup(&line, "192.0.2.20", 22, "ssh-ed25519", "AAAAed"),
                HostKeyDecision::Unknown,
                "{line}"
            );
            // Nor does it steer the negotiation to its type: the server would
            // then present that type and meet the strict rule below.
            assert!(key_types_for(&line, "192.0.2.20", 22).is_empty(), "{line}");
        }
        // A readable line steers, a broken one beside it does not.
        let both =
            format!("192.0.2.20 ecdsa-sha2-nistp256 AAAAgarbage\n192.0.2.20 ssh-rsa {RSA_KEY}\n");
        assert_eq!(
            key_types_for(&both, "192.0.2.20", 22),
            vec!["ssh-rsa".to_string()]
        );
    }

    /// A line of the presented type counts whatever its key, stricter than
    /// OpenSSH, which skips a broken key there too (measured 2026-12-19): the
    /// refusal of a changed key does not depend on the app's key parser.
    #[test]
    fn an_unreadable_line_of_the_presented_type_still_counts() {
        let kh = "192.0.2.20 ssh-ed25519 AAAAgarbage\n";
        assert_eq!(
            lookup(kh, "192.0.2.20", 22, "ssh-ed25519", "AAAAed"),
            HostKeyDecision::Mismatch
        );
    }

    /// As in OpenSSH, which judges a change by the plain lines only: a
    /// `@revoked` line of another type for the host does not make the
    /// presented key a changed one.
    #[test]
    fn a_revocation_of_another_type_does_not_count_as_an_entry() {
        let kh = format!("@revoked 192.0.2.20 ecdsa-sha2-nistp256 {ECDSA_KEY}\n");
        assert_eq!(
            lookup(&kh, "192.0.2.20", 22, "ssh-ed25519", "AAAAed"),
            HostKeyDecision::Unknown
        );
    }

    #[test]
    fn the_confirmed_key_is_appended_only_while_the_file_does_not_know_the_host() {
        let root =
            std::env::temp_dir().join(format!("ab_known_hosts_confirm_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let path = root.join("known_hosts");
        let confirm =
            || append_if_still_unknown(&path, "192.0.2.70", 2222, "ssh-ed25519", "AAAAnew");

        assert_eq!(confirm().unwrap(), Confirmation::Appended);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "[192.0.2.70]:2222 ssh-ed25519 AAAAnew\n"
        );
        assert_eq!(confirm().unwrap(), Confirmation::AlreadyKnown);
        // The reason travels with it, so that a revocation written while the
        // question was open gets its own message, not the changed-key one.
        for (meanwhile, reason) in [
            (
                "[192.0.2.70]:2222 ssh-ed25519 AAAAother\n".to_string(),
                Refusal::Changed,
            ),
            (
                format!("[192.0.2.70]:2222 ssh-rsa {RSA_KEY}\n"),
                Refusal::Changed,
            ),
            (
                "@revoked [192.0.2.70]:2222 ssh-ed25519 AAAAnew\n".to_string(),
                Refusal::RevokedKey,
            ),
            (
                "@revoked [192.0.2.70]:2222 ssh-ed25519 AAAAother\n".to_string(),
                Refusal::RevocationLine,
            ),
        ] {
            std::fs::write(&path, &meanwhile).unwrap();
            assert_eq!(
                confirm().unwrap(),
                Confirmation::Changed(reason),
                "{meanwhile}"
            );
            assert_eq!(std::fs::read_to_string(&path).unwrap(), meanwhile);
        }
        // A write that fails after a good read: a read-only file.
        std::fs::write(&path, "192.0.2.71 ssh-ed25519 AAAAother\n").unwrap();
        let writable = std::fs::metadata(&path).unwrap().permissions();
        let mut read_only = writable.clone();
        read_only.set_readonly(true);
        std::fs::set_permissions(&path, read_only).unwrap();
        // Root may write a read-only file anyway; only where the file really
        // refuses a write must the append fail.
        let refuses = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .is_err();
        let failed = confirm();
        std::fs::set_permissions(&path, writable).unwrap();
        assert_eq!(failed.is_err(), refuses, "{failed:?}");
        if refuses {
            assert_eq!(
                std::fs::read_to_string(&path).unwrap(),
                "192.0.2.71 ssh-ed25519 AAAAother\n"
            );
        }
        // Port 22 is another host: the entry goes in after it.
        std::fs::write(&path, "192.0.2.70 ssh-ed25519 AAAAother\n").unwrap();
        assert_eq!(confirm().unwrap(), Confirmation::Appended);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn matching_type_and_key_is_known() {
        let kh = "192.0.2.20 ssh-ed25519 AAAAknown\n";
        assert_eq!(
            lookup(kh, "192.0.2.20", 22, "ssh-ed25519", "AAAAknown"),
            HostKeyDecision::Known
        );
    }

    // --- Forgetting (Android spec 2026-10-27, addendum of 2026-11-13) ---

    #[test]
    fn without_host_drops_only_the_apps_own_entries_for_that_host() {
        let kh = "# kommentar 192.0.2.30\n\
                  192.0.2.30 ssh-ed25519 AAAAold\n\
                  192.0.2.31 ssh-ed25519 AAAAother\n\
                  [192.0.2.30]:2222 ssh-ed25519 AAAAport\n\
                  192.0.2.30 ecdsa-sha2-nistp256 AAAAecdsa\n";
        let (kept, removed) = without_host(kh, "192.0.2.30", 22);
        assert_eq!(removed, 2);
        assert_eq!(
            kept,
            "# kommentar 192.0.2.30\n\
             192.0.2.31 ssh-ed25519 AAAAother\n\
             [192.0.2.30]:2222 ssh-ed25519 AAAAport\n"
        );
    }

    #[test]
    fn without_host_uses_the_port_form_and_ignores_case() {
        let kh = "[Build.Example]:2222 ssh-ed25519 AAAAport\nbuild.example ssh-ed25519 AAAA22\n";
        let (kept, removed) = without_host(kh, "build.example", 2222);
        assert_eq!(removed, 1);
        assert_eq!(kept, "build.example ssh-ed25519 AAAA22\n");
    }

    // The app never writes alias lists, hashed names, patterns or markers; a
    // revocation (`@revoked`) must not disappear when a host is forgotten.
    #[test]
    fn without_host_keeps_lists_hashes_patterns_and_markers() {
        let kh = "192.0.2.30,alias ssh-ed25519 AAAAlist\n\
                  |1|c2FsdHNhbHRzYWx0c2FsdHNhbHQ=|aGFzaA== ssh-ed25519 AAAAhashed\n\
                  192.0.2.* ssh-ed25519 AAAApattern\n\
                  @revoked 192.0.2.30 ssh-ed25519 AAAArevoked\n\
                  @cert-authority 192.0.2.30 ssh-ed25519 AAAAca\n\
                  192.0.2.30\n";
        let (kept, removed) = without_host(kh, "192.0.2.30", 22);
        assert_eq!(removed, 0);
        assert_eq!(kept, kh);
    }

    #[test]
    fn without_host_keeps_crlf_and_a_missing_final_newline() {
        let kh = "192.0.2.31 ssh-ed25519 AAAAa\r\n192.0.2.30 ssh-ed25519 AAAAold\r\n192.0.2.32 ssh-ed25519 AAAAb";
        let (kept, removed) = without_host(kh, "192.0.2.30", 22);
        assert_eq!(removed, 1);
        assert_eq!(
            kept,
            "192.0.2.31 ssh-ed25519 AAAAa\r\n192.0.2.32 ssh-ed25519 AAAAb"
        );

        let (kept, removed) = without_host(
            "192.0.2.31 ssh-ed25519 AAAAa\n192.0.2.30 ssh-ed25519 AAAAold",
            "192.0.2.30",
            22,
        );
        assert_eq!(removed, 1);
        assert_eq!(kept, "192.0.2.31 ssh-ed25519 AAAAa\n");
    }

    #[test]
    fn forget_host_turns_a_changed_key_into_a_first_contact() {
        let path = unique_temp_path("forget");
        append_entry(
            &path,
            &format_entry("192.0.2.30", 22, "ssh-ed25519", "AAAAold"),
        )
        .unwrap();
        append_entry(
            &path,
            &format_entry("192.0.2.31", 22, "ssh-ed25519", "AAAAother"),
        )
        .unwrap();
        let before = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            lookup(&before, "192.0.2.30", 22, "ssh-ed25519", "AAAAnew"),
            HostKeyDecision::Mismatch
        );

        assert_eq!(forget_host(&path, "192.0.2.30", 22).unwrap(), 1);

        let after = std::fs::read_to_string(&path).unwrap();
        assert_eq!(after, "192.0.2.31 ssh-ed25519 AAAAother\n");
        assert_eq!(
            lookup(&after, "192.0.2.30", 22, "ssh-ed25519", "AAAAnew"),
            HostKeyDecision::Unknown
        );
        // After that, the confirmation appends as usual.
        append_entry(
            &path,
            &format_entry("192.0.2.30", 22, "ssh-ed25519", "AAAAnew"),
        )
        .unwrap();
        assert_eq!(
            lookup(
                &std::fs::read_to_string(&path).unwrap(),
                "192.0.2.30",
                22,
                "ssh-ed25519",
                "AAAAnew"
            ),
            HostKeyDecision::Known
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn forget_host_without_a_file_or_an_entry_changes_nothing() {
        let missing = unique_temp_path("forget_missing");
        assert_eq!(forget_host(&missing, "192.0.2.30", 22).unwrap(), 0);
        assert!(!missing.exists());

        let path = unique_temp_path("forget_none");
        std::fs::write(&path, "192.0.2.31 ssh-ed25519 AAAAother").unwrap();
        assert_eq!(forget_host(&path, "192.0.2.30", 22).unwrap(), 0);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "192.0.2.31 ssh-ed25519 AAAAother"
        );
        let _ = std::fs::remove_file(&path);
    }

    // `append_entry` and `forget_host` take the same mutex: no line appended
    // while a host is being forgotten is lost with the replace.
    #[test]
    fn appends_during_forgetting_are_never_lost() {
        let path = unique_temp_path("forget_race");
        let appender = {
            let path = path.clone();
            std::thread::spawn(move || {
                for i in 0..50 {
                    append_entry(
                        &path,
                        &format_entry(&format!("192.0.2.{}", 100 + i), 22, "ssh-ed25519", "AAAAk"),
                    )
                    .unwrap();
                }
            })
        };
        // Every round enters the key again, so that every forget really
        // replaces the file.
        for _ in 0..50 {
            append_entry(
                &path,
                &format_entry("192.0.2.30", 22, "ssh-ed25519", "AAAAold"),
            )
            .unwrap();
            assert_eq!(forget_host(&path, "192.0.2.30", 22).unwrap(), 1);
        }
        appender.join().unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        for i in 0..50 {
            assert!(
                text.contains(&format!("192.0.2.{} ", 100 + i)),
                "line {i} lost"
            );
        }
        let _ = std::fs::remove_file(&path);
    }

    /// Design 2026-12-19 §3, after `ssh-keygen -R` (measured 2026-12-19):
    /// the host's lines without a marker go, alias lines whole and hashed
    /// ones too, of any type and broken or not; everything else stays byte
    /// for byte.
    #[test]
    fn removal_takes_the_hosts_lines_as_lookup_reads_them() {
        let kh = format!(
            "# a comment\r\n\
             node.example.test ssh-ed25519 AAAAold\n\
             build,Node.Example.Test ecdsa-sha2-nistp256 {ECDSA_KEY}\n\
             {HASHED_NODE} ssh-rsa {RSA_KEY}\n\
             node.example.test ssh-rsa AAAAgarbage\r\n"
        );
        let kept = format!(
            "192.0.2.31 ssh-ed25519 AAAAother\n\
             [node.example.test]:2222 ssh-ed25519 AAAAport\n\
             {HASHED_NODE_2222} ssh-ed25519 AAAAport\n\
             @revoked node.example.test ssh-ed25519 AAAArevoked\n\
             @cert-authority node.example.test ssh-ed25519 AAAAca\n\
             node.example.* ssh-ed25519 AAAApattern\n\
             192.0.2.32 ssh-dss AAAAbroken\n\
             node.example.test\n\
             \n\
             192.0.2.33 ssh-ed25519 AAAAlast"
        );
        let (after, removed) =
            without_host_entries(format!("{kh}{kept}").as_bytes(), "node.example.test", 22);
        assert_eq!(removed.lines, 4);
        // The other name on the alias line goes too; hashed names tell
        // nothing.
        assert_eq!(removed.names, ["node.example.test", "build"]);
        assert_eq!(
            String::from_utf8(after.clone()).unwrap(),
            format!("# a comment\r\n{kept}")
        );

        // Afterwards no line without a marker refuses a new key; the port
        // 2222 entries are another host's and still do.
        let after = String::from_utf8(after).unwrap();
        for key_type in ["ecdsa-sha2-nistp256", "ssh-rsa"] {
            assert_eq!(
                lookup(&after, "node.example.test", 22, key_type, "AAAAnew"),
                HostKeyDecision::Unknown,
                "{key_type}"
            );
        }
        assert!(key_types_for(&after, "node.example.test", 22).is_empty());
        // A `@revoked` line of the presented type still refuses it: the
        // removal leaves revocations alone.
        assert_eq!(
            lookup(&after, "node.example.test", 22, "ssh-ed25519", "AAAAnew"),
            HostKeyDecision::Mismatch
        );
        assert_eq!(
            lookup(&after, "node.example.test", 2222, "ssh-ed25519", "AAAAnew"),
            HostKeyDecision::Mismatch
        );
    }

    #[test]
    fn removal_works_on_bytes_and_keeps_a_missing_final_newline() {
        let kh: &[u8] = b"node.example.test ssh-ed25519 AAAAold caf\xe9\n# caf\xe9\n192.0.2.31 ssh-ed25519 AAAAx";
        let (after, removed) = without_host_entries(kh, "node.example.test", 22);
        assert_eq!(removed.lines, 1);
        assert_eq!(after, b"# caf\xe9\n192.0.2.31 ssh-ed25519 AAAAx");
        // The last line without a newline goes too.
        let (after, removed) = without_host_entries(
            b"# c\nnode.example.test ssh-ed25519 AAAAold",
            "node.example.test",
            22,
        );
        assert_eq!((after.as_slice(), removed.lines), (b"# c\n".as_slice(), 1));
    }

    /// Space and tab separate the fields of an entry, as in OpenSSH
    /// (`line_fields`); any other whitespace belongs to the field it touches.
    /// The lines of the second group therefore trust no key, refuse none, and
    /// both removals leave them alone.
    #[test]
    fn only_space_and_tab_separate_the_fields_as_in_openssh() {
        let host = "node.example.test";
        let (start, end) = OTHER_KEY.split_at(30);
        for line in [
            format!("{host}\tssh-ed25519\t{OTHER_KEY}\n"),
            format!("  \t{host} \t ssh-ed25519  {OTHER_KEY} a comment\n"),
            format!("{host} ssh-ed25519 {OTHER_KEY}\t\r\n"),
            format!("{host} ssh-ed25519 {OTHER_KEY}\r"),
            format!("{host} ssh-ed25519 {OTHER_KEY}\u{b}\n"),
            format!("{host} ssh-ed25519 {OTHER_KEY}\u{c}\n"),
            // OpenSSH skips these characters anywhere in the key.
            format!("{host} ssh-ed25519 {OTHER_KEY}\r a comment\n"),
            format!("{host} ssh-ed25519 {OTHER_KEY}\r \r\n"),
            format!("{host} ssh-ed25519 {OTHER_KEY}\u{c} a comment\n"),
            format!("{host} ssh-ed25519 \u{b}{OTHER_KEY}\n"),
            format!("{host} ssh-ed25519 {start}\r{end}\n"),
        ] {
            let decision = lookup(&line, host, 22, "ssh-ed25519", OTHER_KEY);
            assert_eq!(decision, HostKeyDecision::Known, "{line:?}");
            assert_eq!(key_types_for(&line, host, 22), ["ssh-ed25519"], "{line:?}");
            assert_eq!(without_host(&line, host, 22).1, 1, "{line:?}");
            let (_, removed) = without_host_entries(line.as_bytes(), host, 22);
            assert_eq!(removed.lines, 1, "{line:?}");
            // The same line as a revocation, for the host and for every host:
            // no plain entry outweighs it, and no removal is offered.
            for revoked in [line.clone(), line.replace(host, "*")] {
                for entry in [OTHER_KEY, "AAAAold"] {
                    let kh = format!("{host} ssh-ed25519 {entry}\n@revoked {revoked}");
                    assert_eq!(
                        refusal(&kh, host, 22, "ssh-ed25519", OTHER_KEY),
                        Refusal::RevokedKey,
                        "{kh:?}"
                    );
                }
            }
        }
        for line in [
            format!("{host}\u{a0}ssh-ed25519 {OTHER_KEY}\n"),
            format!("{host}\u{2003}ssh-ed25519 {OTHER_KEY}\n"),
            format!("{host}\u{b}ssh-ed25519 {OTHER_KEY}\n"),
            format!("{host}\rssh-ed25519 {OTHER_KEY}\n"),
            format!("\u{a0}{host} ssh-ed25519 {OTHER_KEY}\n"),
            // Stricter than OpenSSH, which reads a host list here.
            format!("\u{a0}@revoked,{host} ssh-ed25519 {OTHER_KEY}\n"),
            format!("\u{a0}@cert-authority,{host} ssh-ed25519 {OTHER_KEY}\n"),
            format!("\u{a0}#a,{host} ssh-ed25519 {OTHER_KEY}\n"),
            // The line ends before the key.
            format!("{host} ssh-ed25519 \r\n"),
        ] {
            let decision = lookup(&line, host, 22, "ssh-ed25519", OTHER_KEY);
            assert_eq!(decision, HostKeyDecision::Unknown, "{line:?}");
            assert!(key_types_for(&line, host, 22).is_empty(), "{line:?}");
            assert_eq!(without_host(&line, host, 22), (line.clone(), 0));
            let (after, removed) = without_host_entries(line.as_bytes(), host, 22);
            assert_eq!((after.as_slice(), removed.lines), (line.as_bytes(), 0));
        }
    }

    /// Whatever whitespace stands in a `@revoked` line, it revokes its key, also
    /// beside a plain line that trusts it, and no removal takes it.
    #[test]
    fn a_revocation_counts_with_any_whitespace_in_it() {
        let host = "node.example.test";
        for odd in ["\u{a0}", "\u{2003}", "\u{85}", "\r", "\u{b}", "\u{c}"] {
            for line in [
                format!("@revoked{odd}{host} ssh-ed25519 {OTHER_KEY}\n"),
                format!("@revoked {host}{odd}ssh-ed25519 {OTHER_KEY}\n"),
                format!("@revoked {host} ssh-ed25519 {OTHER_KEY}{odd}a comment\n"),
                format!("{odd}@revoked {host} ssh-ed25519 {OTHER_KEY}\n"),
                format!("{odd}@revoked{odd}a,{host} ssh-ed25519 {OTHER_KEY}\n"),
            ] {
                let kh = format!("{host} ssh-ed25519 {OTHER_KEY}\n{line}");
                assert_eq!(
                    refusal(&kh, host, 22, "ssh-ed25519", OTHER_KEY),
                    Refusal::RevokedKey,
                    "{line:?}"
                );
                assert_eq!(without_host(&line, host, 22).1, 0, "{line:?}");
                let (_, removed) = without_host_entries(line.as_bytes(), host, 22);
                assert_eq!(removed.lines, 0, "{line:?}");
            }
        }
    }

    /// A first field with an `@` that is not one of the two markers makes no
    /// entry, as OpenSSH skips such a line ("invalid marker", measured
    /// 2026-12-20): it trusts no key, refuses none, steers no negotiation,
    /// and the removal leaves it alone.
    #[test]
    fn a_line_with_an_invalid_marker_is_no_entry_as_in_openssh() {
        let host = "node.example.test";
        for line in [
            "@x,node.example.test ssh-ed25519 AAAAkey\n",
            "@revoked,node.example.test ssh-ed25519 AAAAkey\n",
            "@REVOKED node.example.test ssh-ed25519 AAAAkey\n",
            "@ node.example.test ssh-ed25519 AAAAkey\n",
            "  \t@x,node.example.test ssh-ed25519 AAAAkey\n",
        ] {
            for key in ["AAAAkey", "AAAAnew"] {
                assert_eq!(
                    lookup(line, host, 22, "ssh-ed25519", key),
                    HostKeyDecision::Unknown,
                    "{line:?} {key}"
                );
            }
            assert!(key_types_for(line, host, 22).is_empty(), "{line:?}");
            let (after, removed) = without_host_entries(line.as_bytes(), host, 22);
            assert_eq!(
                (after.as_slice(), removed.lines),
                (line.as_bytes(), 0),
                "{line:?}"
            );
        }
        // Beside a plain line it changes nothing either: OpenSSH connected
        // with `@REVOKED host KEY` above `host KEY`.
        let kh = "@REVOKED node.example.test ssh-ed25519 AAAAkey\nnode.example.test ssh-ed25519 AAAAkey\n";
        assert_eq!(
            lookup(kh, host, 22, "ssh-ed25519", "AAAAkey"),
            HostKeyDecision::Known
        );
    }

    fn removal_dir(tag: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!(
            "ab_known_hosts_remove_{tag}_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn remove_host_keys_keeps_the_old_file_and_changes_nothing_without_an_entry() {
        let root = removal_dir("file");
        let path = root.join("known_hosts");
        let backup = root.join("known_hosts.old");

        // A missing file: nothing to remove, nothing created.
        assert_eq!(remove_host_keys(&path, "192.0.2.40", 22).unwrap().lines, 0);
        assert!(!path.exists() && !backup.exists());

        // No entry for the host: no write, no backup.
        let before =
            "192.0.2.41 ssh-ed25519 AAAAkeep\r\n[192.0.2.40]:2222 ssh-ed25519 AAAAport\r\n";
        std::fs::write(&path, before).unwrap();
        assert_eq!(remove_host_keys(&path, "192.0.2.40", 22).unwrap().lines, 0);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
        assert!(!backup.exists());

        // An entry: it goes, and the backup holds the file as it was,
        // replacing an older backup.
        std::fs::write(&backup, "an older backup\n").unwrap();
        let before = format!("{before}192.0.2.40 ssh-ed25519 AAAAold\r\n");
        std::fs::write(&path, &before).unwrap();
        assert_eq!(remove_host_keys(&path, "192.0.2.40", 22).unwrap().lines, 1);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "192.0.2.41 ssh-ed25519 AAAAkeep\r\n[192.0.2.40]:2222 ssh-ed25519 AAAAport\r\n"
        );
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), before);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A temporary copy an aborted run left beside the file goes with the
    /// next removal, once it is old; a young one may be another instance's
    /// write in progress and stays.
    #[test]
    fn remove_host_keys_clears_old_leftover_temporary_copies() {
        let root = removal_dir("leftover");
        let path = root.join("known_hosts");
        std::fs::write(&path, "192.0.2.40 ssh-ed25519 AAAAold\n").unwrap();
        let old = [
            root.join("known_hosts.4294967295.0.tmp"),
            root.join("known_hosts.old.4294967295.1.tmp"),
        ];
        let young = root.join("known_hosts.4294967295.2.tmp");
        for file in old.iter().chain([&young]) {
            std::fs::write(file, "a copy").unwrap();
        }
        let day_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(24 * 60 * 60);
        for file in &old {
            std::fs::File::options()
                .write(true)
                .open(file)
                .unwrap()
                .set_modified(day_ago)
                .unwrap();
        }

        assert_eq!(remove_host_keys(&path, "192.0.2.41", 22).unwrap().lines, 0);
        assert!(old.iter().all(|file| !file.exists()));
        assert!(young.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The temporary copies an aborted write would leave in `dir`.
    fn leftover_temp_files(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect()
    }

    #[test]
    fn remove_host_keys_changes_nothing_when_the_backup_fails() {
        let root = removal_dir("backup");
        let path = root.join("known_hosts");
        // A folder where the backup would go: it cannot be replaced.
        std::fs::create_dir(root.join("known_hosts.old")).unwrap();
        let before = "192.0.2.40 ssh-ed25519 AAAAold\n";
        std::fs::write(&path, before).unwrap();
        let error = remove_host_keys(&path, "192.0.2.40", 22).unwrap_err();
        assert!(
            format!("{error:#}").contains("known_hosts.old"),
            "{error:#}"
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
        assert_eq!(leftover_temp_files(&root), Vec::<String>::new());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remove_host_keys_gives_up_when_the_file_changed_meanwhile() {
        let root = removal_dir("changed");
        let path = root.join("known_hosts");
        std::fs::write(&path, "192.0.2.40 ssh-ed25519 AAAAold\n").unwrap();
        let meanwhile = "192.0.2.40 ssh-ed25519 AAAAold\n192.0.2.42 ssh-ed25519 AAAAnew\n";
        let error = remove_host_keys_with(&path, "192.0.2.40", 22, || {
            std::fs::write(&path, meanwhile).unwrap();
        })
        .unwrap_err();
        assert!(format!("{error:#}").contains("changed"), "{error:#}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), meanwhile);
        // The backup holds what the app had read, and no copy is left.
        assert_eq!(
            std::fs::read_to_string(root.join("known_hosts.old")).unwrap(),
            "192.0.2.40 ssh-ed25519 AAAAold\n"
        );
        assert_eq!(leftover_temp_files(&root), Vec::<String>::new());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn remove_host_keys_does_not_rewrite_a_symbolic_link() {
        let root = removal_dir("link");
        let target = root.join("elsewhere");
        let path = root.join("known_hosts");
        let before = "192.0.2.40 ssh-ed25519 AAAAold\n";
        std::fs::write(&target, before).unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();
        let error = remove_host_keys(&path, "192.0.2.40", 22).unwrap_err();
        assert!(format!("{error:#}").contains("ssh-keygen -R"), "{error:#}");
        assert!(std::fs::symlink_metadata(&path)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), before);
        assert!(!root.join("known_hosts.old").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_backup_is_the_file_name_with_old_added() {
        assert_eq!(
            backup_path(Path::new("/home/user/.ssh/known_hosts")),
            Path::new("/home/user/.ssh/known_hosts.old")
        );
    }
}
