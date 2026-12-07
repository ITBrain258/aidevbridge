use std::path::Path;

// `serde::Serialize`: `suggest_hosts()` returns this type to the WebView as
// the result of a `#[tauri::command]`, and Tauri's IPC needs `Serialize` for
// every return type (`IpcResponse`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct SshConfigHost {
    pub alias: String,
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
}

/// A minimal parser for `~/.ssh/config`. It covers `Host`, `HostName`,
/// `User`, `Port` and `IdentityFile`; the many other keywords of the real
/// `ssh_config` (`ProxyJump` and `Include`, among others) are left out on
/// purpose. The function reads only the text it is given; the caller does the
/// file I/O. One exception: `IdentityFile` resolves a leading `~/` against
/// `crate::paths::home_dir()` (see `resolve_identity_file`). It is a LOCAL
/// path that only this process can resolve, so a literal `~/` must not leave
/// this process.
///
/// As far as the suggestions are concerned, lines are read as OpenSSH reads
/// them: a suggestion can connect directly on the first start, so a value
/// read wrong leads to a failed attempt.
///
/// - The keyword ends at the first whitespace or `=`; `Key=value`,
///   `Key = value` and `Key value` are the same. An `=` in the value itself
///   stays.
/// - A single value (`HostName`, `User`, `Port`, `IdentityFile`) loses one
///   enclosing pair of double quotes. Backslashes are NOT read as escapes, so
///   that Windows paths like `"C:\Users\Max Muster\.ssh\id_ed25519"` stay as
///   they are.
/// - A `#` at the start of a word outside double quotes starts a comment up
///   to the end of the line, as in OpenSSH: `Host web # prod` gives only
///   `web`, `HostName h # lab` the name `h`. A `#` inside a word stays
///   (`web#1`). Only the double quote counts as a quote here; OpenSSH also
///   knows the single one. If no value is left after the comment, the line
///   does not count.
/// - A `Host` line can carry several patterns (quotes group them). Each
///   concrete pattern becomes a suggestion of its own; patterns with `*` or
///   `?` and negated patterns (`!x`) name no target host and are skipped. The
///   keywords that follow apply to ALL aliases of the line. A `Host` line
///   without a concrete pattern ends the previous block.
/// - `Match` ends the current block too; its conditions are not evaluated,
///   and its keywords reach no suggestion.
/// - Within a block the FIRST value of a keyword applies, as in OpenSSH for
///   `HostName`, `User` and `Port`; later repetitions change nothing.
///   (OpenSSH tries every `IdentityFile`; this parser keeps the first.) This
///   also holds for a first value this parser cannot use (a `Port` that is
///   not a number, a `~/` path without a known home directory): the
///   suggestion gets the field empty, and a later value does not fill it.
///   OpenSSH takes no later `Port` either: it resolves a service name such as
///   `ssh` itself or stops with an error. A line with no value at all (such
///   as `HostName # x`) is not a first value.
///
/// Keyword lines before the first `Host` are dropped. In the real
/// `ssh_config` they apply to every host, and as first values they win over
/// the blocks below; but this parser only makes concrete suggestions per host
/// and has no host to give them to. Also not handled: `Include`, `%` tokens,
/// merging `Host` blocks that occur more than once, and several
/// `IdentityFile` values.
pub fn parse(text: &str) -> Vec<SshConfigHost> {
    parse_with_home(text, crate::paths::home_dir().as_deref())
}

/// The testable core of [`parse`]: `home` is the home directory that
/// `resolve_identity_file` resolves a leading tilde against.
fn parse_with_home(text: &str, home: Option<&Path>) -> Vec<SshConfigHost> {
    let mut out: Vec<SshConfigHost> = Vec::new();
    // The indices in `out` that belong to the current host block. `out` grows
    // only on a `Host` line, so the range stays valid until the next `Host`
    // or `Match` line. Empty while no block with a concrete alias is open; the
    // keywords then go nowhere.
    let mut block = 0..0;
    // Shared by all aliases of `block`: they come from the same `Host` line
    // and get every assignment together.
    let mut seen = Seen::default();

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (key, value) = split_keyword(line);
        let value = strip_comment(value);
        // Without a value (such as `HostName # x`) OpenSSH stops with an error
        // ("missing argument"); here the line does not count, so that no
        // empty name or user gets into a suggestion. `Host` and `Match`
        // without an argument end the block all the same.
        if value.is_empty() && !matches!(key.to_ascii_lowercase().as_str(), "host" | "match") {
            continue;
        }

        match key.to_ascii_lowercase().as_str() {
            "host" => {
                let start = out.len();
                for pattern in split_patterns(value) {
                    if is_concrete_pattern(&pattern) {
                        out.push(SshConfigHost {
                            alias: pattern,
                            hostname: None,
                            user: None,
                            port: None,
                            identity_file: None,
                        });
                    }
                }
                block = start..out.len();
                seen = Seen::default();
            }
            "match" => {
                block = out.len()..out.len();
                seen = Seen::default();
            }
            // The guard marks the field as seen; every repetition in the same
            // block falls through to the empty arm below.
            "hostname" if first(&mut seen.hostname) => {
                let value = unquote(value);
                for h in &mut out[block.clone()] {
                    h.hostname = Some(value.to_string());
                }
            }
            "user" if first(&mut seen.user) => {
                let value = unquote(value);
                for h in &mut out[block.clone()] {
                    h.user = Some(value.to_string());
                }
            }
            "port" if first(&mut seen.port) => {
                let port = unquote(value).parse().ok();
                for h in &mut out[block.clone()] {
                    h.port = port;
                }
            }
            "identityfile" if first(&mut seen.identity_file) => {
                let path = resolve_identity_file(unquote(value), home);
                for h in &mut out[block.clone()] {
                    h.identity_file.clone_from(&path);
                }
            }
            _ => {}
        }
    }
    out
}

/// Which fields already had a value in the current block. A field counts as
/// seen from its first keyword on, even if the value was unusable and the
/// field stayed empty: otherwise a later value would fill it, and the first
/// would no longer apply. A line without a value does not reach `Seen`.
#[derive(Default)]
struct Seen {
    hostname: bool,
    user: bool,
    port: bool,
    identity_file: bool,
}

/// `true` only on the first call for a field of the block.
fn first(seen: &mut bool) -> bool {
    !std::mem::replace(seen, true)
}

/// Splits an (already trimmed) line into keyword and value, as OpenSSH does:
/// the keyword ends at the first whitespace or `=`; after it, whitespace, at
/// most ONE `=` and more whitespace are dropped. The rest is the value, so an
/// `=` inside it stays.
fn split_keyword(line: &str) -> (&str, &str) {
    let end = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let (key, rest) = line.split_at(end);
    let rest = rest.trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest).trim_start();
    (key, rest)
}

/// Cuts off a comment at the end of a line, from a `#` that starts a word
/// outside double quotes (at the start of the value or after whitespace).
/// Otherwise the `#` and the words after it would become more aliases or part
/// of the value.
fn strip_comment(value: &str) -> &str {
    let mut quoted = false;
    let mut word_start = true;
    for (index, c) in value.char_indices() {
        match c {
            '#' if !quoted && word_start => return value[..index].trim_end(),
            '"' => quoted = !quoted,
            _ => {}
        }
        word_start = c.is_whitespace() && !quoted;
    }
    value
}

/// Removes one enclosing pair of double quotes. On purpose without escape
/// handling: a backslash stays a backslash, or every Windows path would fall
/// apart.
fn unquote(value: &str) -> &str {
    value
        .strip_prefix('"')
        .and_then(|v| v.strip_suffix('"'))
        .unwrap_or(value)
}

/// Splits the arguments of a `Host` line at whitespace outside double quotes;
/// the quotes themselves are dropped. An unclosed quote runs to the end of the
/// line. Empty patterns (such as `""`) are dropped.
fn split_patterns(value: &str) -> Vec<String> {
    let mut patterns = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for c in value.chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => {
                if !current.is_empty() {
                    patterns.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        patterns.push(current);
    }
    patterns
}

/// A pattern names a concrete target host only if it has no wildcards (`*`,
/// `?`) and is not negated (`!x` excludes `x` instead of naming it).
fn is_concrete_pattern(pattern: &str) -> bool {
    !pattern.contains(['*', '?']) && !pattern.starts_with('!')
}

/// Resolves a leading `~/` in an `IdentityFile` value against `home`
/// (`crate::paths::home_dir()` in [`parse`]). Unlike working directories on
/// the REMOTE host (there the path MUST be absolute and a tilde is never
/// resolved, see `settings::is_absolute_remote_path`), an `IdentityFile` is a
/// LOCAL path: this process can and must resolve it before it reaches the SSH
/// layer, where a tilde passed on literally would just be a file name that
/// does not exist.
///
/// Returns `None` for a `~/` path when the home directory is unknown (on
/// Android, `crate::paths::home_dir()` knows none before the app's `setup`);
/// any other value comes back unchanged. Without the field, a suggestion that
/// connects directly uses the SSH agent (`AuthMethod::Agent`, see
/// `resolve_auth_method`): known to be inconvenient (on Windows the agent
/// service is off by default), but at least an HONEST state. Passing the `~/`
/// on literally would be the worse choice: it would look like a valid path and
/// fail only on connecting, with a misleading "file not found".
///
/// Only the leading `~/` form is handled, the only one common for
/// `IdentityFile` in real `ssh_config` files; `~`, `~user/` and `~\` pass
/// unchanged. No globbing, no multiple values, no `IdentitiesOnly`.
fn resolve_identity_file(raw: &str, home: Option<&Path>) -> Option<String> {
    match raw.strip_prefix("~/") {
        Some(rest) => home.map(|home| home.join(rest).to_string_lossy().into_owned()),
        None => Some(raw.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
Host 192.0.2.20
  HostName 192.0.2.20
  User u

Host jump
  HostName bastion.example
  User ops
  Port 2222
";

    #[test]
    fn parses_two_hosts() {
        let hosts = parse(SAMPLE);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].alias, "192.0.2.20");
        assert_eq!(hosts[0].user.as_deref(), Some("u"));
        assert_eq!(hosts[0].port, None);
        assert_eq!(hosts[1].port, Some(2222));
    }

    #[test]
    fn ignores_comments_and_wildcards() {
        let hosts = parse("# comment\nHost *\n  User nobody\nHost real\n  HostName r\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "real");
    }

    #[test]
    fn keywords_are_case_insensitive() {
        let hosts = parse("host a\n  hostname h\n  USER u\n");
        assert_eq!(hosts[0].hostname.as_deref(), Some("h"));
        assert_eq!(hosts[0].user.as_deref(), Some("u"));
    }

    #[test]
    fn keywords_before_first_host_are_ignored() {
        let hosts = parse("User global\nPort 22\nHost real\n  HostName r\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "real");
        assert_eq!(hosts[0].user, None);
        assert_eq!(hosts[0].port, None);
    }

    #[test]
    fn wildcard_block_does_not_leak_into_previous_named_host() {
        let hosts = parse("Host real\n  HostName r\nHost *\n  User nobody\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "real");
        assert_eq!(hosts[0].hostname.as_deref(), Some("r"));
        assert_eq!(
            hosts[0].user, None,
            "User aus dem Wildcard-Block darf nicht beim vorherigen Host landen"
        );
    }

    #[test]
    fn reads_the_identity_file_and_resolves_the_tilde() {
        let hosts =
            parse("Host vm\n  HostName 192.0.2.20\n  User u\n  IdentityFile ~/.ssh/id_ed25519\n");
        let h = &hosts[0];
        let got = h.identity_file.as_deref().expect("IdentityFile fehlt");
        assert!(
            !got.starts_with('~'),
            "die Tilde muss aufgeloest sein -- sie zeigt auf einen LOKALEN Pfad, \
             den die App selbst aufloesen kann; woertlich weitergereicht waere sie \
             ein nicht existierender Dateiname. Bekommen: {got:?}"
        );
        assert!(got.ends_with("id_ed25519"));
    }

    #[test]
    fn without_an_identity_file_the_field_stays_empty() {
        let hosts = parse("Host vm\n  HostName 192.0.2.20\n  User u\n");
        assert_eq!(hosts[0].identity_file, None);
    }

    #[test]
    fn match_block_does_not_leak_into_previous_host() {
        let hosts = parse(
            "Host real\n  HostName r\nMatch host other exec \"true\"\n  User nobody\n  Port 2200\n",
        );
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "real");
        assert_eq!(hosts[0].hostname.as_deref(), Some("r"));
        assert_eq!(
            hosts[0].user, None,
            "User aus dem Match-Block darf nicht beim vorherigen Host landen"
        );
        assert_eq!(hosts[0].port, None);
    }

    #[test]
    fn first_value_wins() {
        let hosts = parse(
            "Host a\n  HostName first\n  HostName second\n  User u1\n  User u2\n  \
             Port 2201\n  Port 2202\n  IdentityFile /k/one\n  IdentityFile /k/two\n",
        );
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].hostname.as_deref(), Some("first"));
        assert_eq!(hosts[0].user.as_deref(), Some("u1"));
        assert_eq!(hosts[0].port, Some(2201));
        assert_eq!(hosts[0].identity_file.as_deref(), Some("/k/one"));
    }

    /// An unusable first value counts too: a later `Port` in the same block
    /// does not fill the field, it stays empty. The next block starts afresh.
    #[test]
    fn an_unparsable_first_port_is_not_replaced_by_a_later_one() {
        let hosts = parse("Host a\n  Port ssh\n  Port 2222\nHost b\n  Port 2200\n");
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].port, None);
        assert_eq!(hosts[1].port, Some(2200));
    }

    /// A `~/` path without a known home directory is the first value as well:
    /// a later `IdentityFile` does not fill the field.
    #[test]
    fn a_tilde_identity_file_without_a_home_is_not_replaced_by_a_later_one() {
        let text = "Host a\n  IdentityFile ~/.ssh/id\n  IdentityFile /k/two\n\
                    Host b\n  IdentityFile /k/three\n";
        let hosts = parse_with_home(text, None);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].identity_file, None);
        assert_eq!(hosts[1].identity_file.as_deref(), Some("/k/three"));

        let home = Path::new("/home/u");
        let hosts = parse_with_home(text, Some(home));
        assert_eq!(
            hosts[0].identity_file.as_deref(),
            Some(home.join(".ssh/id").to_string_lossy().as_ref())
        );
    }

    #[test]
    fn host_line_with_several_patterns() {
        let hosts = parse("Host a b *.x !c\n  HostName h\n  User u\n");
        let aliases: Vec<&str> = hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, ["a", "b"]);
        for h in &hosts {
            assert_eq!(h.hostname.as_deref(), Some("h"), "Alias {}", h.alias);
            assert_eq!(h.user.as_deref(), Some("u"), "Alias {}", h.alias);
        }
    }

    #[test]
    fn a_comment_at_the_end_of_a_line_is_dropped() {
        let hosts = parse(
            r##"Host web # prod servers
  HostName 192.0.2.30 # lab
  User u #x
  Port 2222 # ssh
Host "#quoted" web#1
  IdentityFile "C:\keys #2\id" # key
"##,
        );
        let aliases: Vec<&str> = hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, ["web", "#quoted", "web#1"]);
        assert_eq!(hosts[0].hostname.as_deref(), Some("192.0.2.30"));
        assert_eq!(hosts[0].user.as_deref(), Some("u"));
        assert_eq!(hosts[0].port, Some(2222));
        assert_eq!(hosts[1].identity_file.as_deref(), Some(r"C:\keys #2\id"));
        assert_eq!(hosts[2].identity_file.as_deref(), Some(r"C:\keys #2\id"));
        // If no value is left after the comment, the line does not count.
        let hosts = parse("Host a\n  HostName # x\n  User #\n  HostName h\n");
        assert_eq!(hosts[0].hostname.as_deref(), Some("h"));
        assert_eq!(hosts[0].user, None);
        assert_eq!(strip_comment("# all of it"), "");
        assert_eq!(strip_comment("a#b c"), "a#b c");
    }

    #[test]
    fn key_equals_value_forms() {
        let hosts = parse(
            "Host=a\n  HostName=h\n  Port = 2222\n  User=u\n  IdentityFile=C:\\x\n  \
             HostKeyAlias=x=y\n",
        );
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "a");
        assert_eq!(hosts[0].hostname.as_deref(), Some("h"));
        assert_eq!(hosts[0].port, Some(2222));
        assert_eq!(hosts[0].user.as_deref(), Some("u"));
        assert_eq!(hosts[0].identity_file.as_deref(), Some("C:\\x"));

        // A value may itself contain an '='; only the one separator after the
        // keyword is dropped.
        let hosts = parse("Host a\n  User = x=y\n");
        assert_eq!(hosts[0].user.as_deref(), Some("x=y"));
    }

    #[test]
    fn quoted_identity_file_with_spaces() {
        let hosts = parse(
            r#"Host win
  HostName "w.example"
  IdentityFile "C:\Users\Max Muster\.ssh\id_ed25519"
Host tilde
  IdentityFile "~/.ssh/id"
"#,
        );
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].hostname.as_deref(), Some("w.example"));
        assert_eq!(
            hosts[0].identity_file.as_deref(),
            Some(r"C:\Users\Max Muster\.ssh\id_ed25519"),
            "Anfuehrungszeichen fallen weg, einfache Backslashes bleiben stehen"
        );
        let tilde = hosts[1]
            .identity_file
            .as_deref()
            .expect("IdentityFile fehlt");
        assert!(
            !tilde.starts_with('~') && !tilde.contains('"'),
            "die Tilde muss auch in Anfuehrungszeichen aufgeloest werden: {tilde:?}"
        );
        assert!(tilde.ends_with("id"), "{tilde:?}");
    }

    #[test]
    fn negated_pattern_is_skipped() {
        assert_eq!(parse("Host !c\n  HostName h\n"), Vec::new());

        let hosts = parse("Host real\n  HostName r\nHost !c\n  User nobody\n");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "real");
        assert_eq!(
            hosts[0].user, None,
            "eine Host-Zeile ohne konkretes Muster beendet den vorherigen Block"
        );
    }
}
