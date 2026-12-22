//! Host suggestions from `~/.ssh/config`: for each concrete name on a `Host`
//! line the `HostName`, `User`, `Port` and `IdentityFile` that OpenSSH would
//! use. Measured against `ssh -G` (OpenSSH 9.5 and 10.6).
//!
//! Different on purpose:
//!
//! - `Match` blocks stay unread, `Match all` too, and so does an `Include` on
//!   a network share or with `[...]`, `~user/`, a `%` token, an environment
//!   variable, or `/C:/` or `__PROGRAMDATA__` as in Windows' own OpenSSH, or
//!   `/c/` as in Git's. A value only they set is missing, or a later default
//!   such as that of `Host *` takes its place.
//! - Only the user's own file counts, not the system-wide one. A field without
//!   a line stays empty: no local user name, no default key files.
//! - Where OpenSSH stops with an error (a line without a value or with two, an
//!   open quote, an unreadable `Include`), only that line or file is left out.
//! - A line that starts with `=`, or has a carriage return between keyword
//!   and value, is misread. No editor writes one.
//! - Beyond the limits below there are no suggestions at all: without the rest
//!   of the files a later default could win.
//! - A `Port` that is no number (a service name) leaves the field empty. So
//!   does a `User` that `expand` cannot resolve; the form then asks for it.
//! - Host names keep their case; OpenSSH makes them lower case.
//! - The app takes one key file: the first `IdentityFile` that exists, else the
//!   first. One that `expand` cannot resolve is left out.

use std::path::{is_separator, Component, Path, PathBuf, Prefix};

/// OpenSSH nests `Include` this deep.
const MAX_DEPTH: usize = 16;

/// The limit for all files together. A file counts as at least
/// `MIN_FILE_BYTES`, because a small one can include itself again and again.
/// Each pattern costs `PATTERN_BYTES` more, because every name is matched
/// against every pattern.
const MAX_BYTES: u64 = 1024 * 1024;
const MIN_FILE_BYTES: u64 = 1024;
const PATTERN_BYTES: u64 = 50;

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

/// Reads `.ssh/config` in the folder `home` with everything it includes. A
/// missing file gives no suggestions.
pub fn suggest_hosts(home: &Path) -> Vec<SshConfigHost> {
    let mut reader = Reader {
        home,
        names: Vec::new(),
        bytes_left: MAX_BYTES,
    };
    let Some(blocks) = reader.read(&home.join(".ssh").join("config"), 0) else {
        return Vec::new();
    };
    reader
        .names
        .iter()
        .filter_map(|name| resolve(&blocks, name, home))
        .collect()
}

/// A `Host` line and what stands under it. The lines before the first `Host`
/// of a file stand under `*`.
struct Block {
    patterns: Vec<String>,
    lines: Vec<Line>,
}

enum Line {
    Value(String, String),
    /// The blocks of one included file.
    Include(Vec<Block>),
}

struct Reader<'a> {
    home: &'a Path,
    /// The concrete names of all `Host` lines, each once.
    names: Vec<String>,
    bytes_left: u64,
}

impl Reader<'_> {
    /// `None` beyond the limits.
    fn read(&mut self, path: &Path, depth: usize) -> Option<Vec<Block>> {
        // Only regular files: a pipe would block.
        let size = match std::fs::metadata(path) {
            Ok(meta) if meta.is_file() => meta.len().max(MIN_FILE_BYTES),
            _ => return Some(Vec::new()),
        };
        if depth > MAX_DEPTH {
            return None;
        }
        self.bytes_left = self.bytes_left.checked_sub(size)?;
        let bytes = std::fs::read(path).unwrap_or_default();
        // Lossy: a comment in another encoding must not cost the whole file.
        let text = String::from_utf8_lossy(&bytes);

        let mut blocks = Vec::new();
        let mut block = Block {
            patterns: vec!["*".to_string()],
            lines: Vec::new(),
        };
        // With a byte order mark, as Windows editors write it, the first
        // `Host` would go unread and its values would apply to every host.
        for line in text.trim_start_matches('\u{feff}').lines() {
            let (keyword, words) = split_line(line);
            match (keyword.as_str(), words.as_slice()) {
                ("host" | "match", _) => {
                    // Without patterns a block applies to no host.
                    let patterns = if keyword == "host" { words } else { Vec::new() };
                    let cost = PATTERN_BYTES * patterns.len() as u64;
                    self.bytes_left = self.bytes_left.checked_sub(cost)?;
                    for name in patterns.iter().filter(|p| is_concrete(p)) {
                        if !self.names.contains(name) {
                            self.names.push(name.clone());
                        }
                    }
                    let lines = Vec::new();
                    blocks.push(std::mem::replace(&mut block, Block { patterns, lines }));
                }
                ("include", patterns) => {
                    for file in patterns.iter().flat_map(|p| included(self.home, p)) {
                        let file = self.read(&file, depth + 1)?;
                        block.lines.push(Line::Include(file));
                    }
                }
                ("hostname" | "user" | "port" | "identityfile", [value]) if !value.is_empty() => {
                    block.lines.push(Line::Value(keyword, value.clone()));
                }
                _ => {}
            }
        }
        blocks.push(block);
        Some(blocks)
    }
}

/// The suggestion for a name, or `None` if it stands only on `Host` lines that
/// do not apply to it: negated there, or included for other hosts.
fn resolve(blocks: &[Block], alias: &str, home: &Path) -> Option<SshConfigHost> {
    let mut values = Vec::new();
    if !collect(blocks, alias, &mut values) {
        return None;
    }
    // The first value wins, wherever it stands. Only `IdentityFile` adds up,
    // and OpenSSH tries the files in turn.
    let all = |keyword| {
        values
            .iter()
            .filter(move |(k, _)| *k == keyword)
            .map(|(_, value)| *value)
    };

    let hostname = all("hostname").next().map(|v| {
        // With the text from the file the connection fails, as in OpenSSH;
        // without it the app would connect to the alias.
        expand(v, |token| (token == 'h').then_some(alias)).unwrap_or_else(|| v.to_string())
    });
    let target = hostname.as_deref().unwrap_or(alias).to_ascii_lowercase();
    let token_value = |token| match token {
        'd' => home.to_str(),
        'h' => Some(target.as_str()),
        'n' => Some(alias),
        _ => None,
    };
    let user = all("user").next().and_then(|v| expand(v, token_value));
    let keys: Vec<String> = all("identityfile")
        .filter(|v| !v.eq_ignore_ascii_case("none"))
        .filter_map(|v| {
            expand(v, |token| match token {
                'r' => user.as_deref(),
                _ => token_value(token),
            })
        })
        // A local path: the SSH layer would take the `~` for a file name.
        .map(|v| match v.strip_prefix("~/") {
            Some(rest) => in_home(home, rest).to_string_lossy().into_owned(),
            None => v,
        })
        .collect();
    let existing = keys.iter().find(|key| {
        let key = Path::new(key);
        !is_share(key) && key.is_file()
    });

    Some(SshConfigHost {
        alias: alias.to_string(),
        port: all("port").next().and_then(|v| v.parse().ok()),
        identity_file: existing.or(keys.first()).cloned(),
        hostname,
        user,
    })
}

/// Collects the values that apply to a host, in the order in which OpenSSH
/// reads them, and returns whether a `Host` line that applies names it.
fn collect<'a>(blocks: &'a [Block], alias: &str, values: &mut Vec<(&'a str, &'a str)>) -> bool {
    let mut named = false;
    for block in blocks.iter().filter(|b| applies(&b.patterns, alias)) {
        named |= block.patterns.iter().any(|p| p == alias);
        for line in &block.lines {
            match line {
                Line::Value(keyword, value) => values.push((keyword, value)),
                Line::Include(blocks) => named |= collect(blocks, alias, values),
            }
        }
    }
    named
}

/// Splits a line into its keyword in lower case and its words. The keyword
/// ends at the first space, tab or `=`, and one `=` after it is dropped; in
/// double quotes it ends with them. Other whitespace, such as a no-break space
/// from a web page, separates nothing in OpenSSH.
fn split_line(line: &str) -> (String, Vec<String>) {
    let line = line.trim_matches([' ', '\t', '\r', '\x0c']);
    let quoted = line.strip_prefix('"').and_then(|l| l.split_once('"'));
    let (keyword, rest) = quoted.unwrap_or_else(|| {
        let end = line.find([' ', '\t', '=']).unwrap_or(line.len());
        let (keyword, rest) = line.split_at(end);
        let rest = rest.trim_start_matches([' ', '\t']);
        (keyword, rest.strip_prefix('=').unwrap_or(rest))
    });
    (keyword.to_ascii_lowercase(), split_words(rest))
}

/// OpenSSH's `argv_split`: a `#` at the start of a word begins a comment, and
/// a backslash escapes only quotes, itself and a space outside quotes, so
/// `C:\Users\u` stays as it is. An open quote gives no words at all.
fn split_words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut quote = None;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '#' if word.is_none() => break,
            ' ' | '\t' if quote.is_none() => words.extend(word.take()),
            '"' | '\'' if quote.is_none() => {
                quote = Some(c);
                word.get_or_insert_default();
            }
            _ if quote == Some(c) => quote = None,
            '\\' => {
                let escaped = chars.next_if(|&next| {
                    matches!(next, '"' | '\'' | '\\') || (next == ' ' && quote.is_none())
                });
                word.get_or_insert_default().push(escaped.unwrap_or(c));
            }
            _ => word.get_or_insert_default().push(c),
        }
    }
    if quote.is_some() {
        return Vec::new();
    }
    words.extend(word);
    words
}

/// Whether a pattern names one host: no wildcard, not negated. OpenSSH reads
/// `git@work` on its command line as a user and `work`, so a name with `@`
/// never reaches its own block.
fn is_concrete(pattern: &str) -> bool {
    !pattern.is_empty() && !pattern.contains(['*', '?', '@']) && !pattern.starts_with('!')
}

/// Whether the patterns of a `Host` line match: one of them does, and none of
/// the negated ones.
fn applies(patterns: &[String], host: &str) -> bool {
    patterns.iter().any(|p| matches(p, host))
        && !patterns
            .iter()
            .filter_map(|p| p.strip_prefix('!'))
            .any(|p| matches(p, host))
}

/// `*` stands for any text, `?` for one character. A loop that goes back to
/// the last `*`, because recursion could overflow the stack on a huge word.
fn matches(pattern: &str, text: &str) -> bool {
    let (pattern, text) = (pattern.as_bytes(), text.as_bytes());
    let (mut p, mut t) = (0, 0);
    let mut last_star = None;
    while t < text.len() {
        match pattern.get(p) {
            Some(b'*') => {
                last_star = Some((p, t));
                p += 1;
            }
            Some(&c) if c == b'?' || c == text[t] => {
                p += 1;
                t += 1;
            }
            _ => {
                let Some((star, from)) = last_star else {
                    return false;
                };
                last_star = Some((star, from + 1));
                p = star + 1;
                t = from + 1;
            }
        }
    }
    pattern[p..].iter().all(|&c| c == b'*')
}

/// The files an `Include` pattern names, sorted as OpenSSH reads them. A
/// relative path starts in `~/.ssh`; wildcards may stand in any part. Windows'
/// own OpenSSH reads `~\` like `~/`.
fn included(home: &Path, pattern: &str) -> Vec<PathBuf> {
    let tilde = pattern
        .strip_prefix('~')
        .filter(|rest| rest.starts_with(is_separator));
    let path = match tilde {
        Some(rest) => in_home(home, rest),
        None => home.join(".ssh").join(pattern),
    };
    if is_share(&path) {
        return Vec::new();
    }
    let mut found = vec![PathBuf::new()];
    for part in path.components() {
        let name = part.as_os_str().to_string_lossy();
        found = if name.contains(['*', '?']) {
            found.iter().flat_map(|dir| entries(dir, &name)).collect()
        } else {
            found.iter().map(|dir| dir.join(part)).collect()
        };
    }
    // By the text of the whole path: sorted by its parts, `web/c` would come
    // before `web-old/c`.
    found.sort_by_key(|path| path.to_string_lossy().replace('\\', "/"));
    found
}

/// The path for what follows `~/`. In `~//x` that is `/x`, which `join` would
/// take for an absolute path.
fn in_home(home: &Path, rest: &str) -> PathBuf {
    home.join(rest.trim_start_matches(is_separator))
}

/// The entries of a folder that match; hidden ones only if the pattern starts
/// with a dot itself.
fn entries(dir: &Path, pattern: &str) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            matches(pattern, &name) && (pattern.starts_with('.') || !name.starts_with('.'))
        })
        .map(|entry| entry.path())
        .collect()
}

/// Whether a path lies on a Windows network share. The suggestions touch none:
/// they would wait for a server that does not answer, and Windows would offer
/// it the account's sign-in.
fn is_share(path: &Path) -> bool {
    matches!(path.components().next(), Some(Component::Prefix(prefix))
        if !matches!(prefix.kind(), Prefix::Disk(_)))
}

/// Replaces the `%` tokens of a value. `None` if `value_of` does not know one,
/// or if the value has an environment variable or a byte that is not UTF-8.
fn expand<'a>(value: &str, value_of: impl Fn(char) -> Option<&'a str>) -> Option<String> {
    if value.contains("${") || value.contains(char::REPLACEMENT_CHARACTER) {
        return None;
    }
    let mut out = String::new();
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        match c {
            '%' => match chars.next()? {
                '%' => out.push('%'),
                token => out.push_str(value_of(token)?),
            },
            _ => out.push(c),
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Writes the files into `.ssh` of an empty home folder and returns the
    /// suggestions as lines "alias hostname user port key", `-` for an empty
    /// field and `~` for the home folder.
    fn suggest(files: &[(&str, &str)]) -> Vec<String> {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let home = std::env::temp_dir().join(format!(
            "ab_ssh_config_{}_{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        for (name, text) in files {
            let path = home.join(".ssh").join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            // Latin-1: each char of the test text is one byte.
            std::fs::write(path, text.chars().map(|c| c as u8).collect::<Vec<_>>()).unwrap();
        }
        let hosts = suggest_hosts(&home);
        std::fs::remove_dir_all(&home).unwrap();
        let or_dash = |field: Option<String>| field.unwrap_or_else(|| "-".to_string());
        hosts
            .into_iter()
            .map(|h| {
                let key = or_dash(h.identity_file).replace(home.to_str().unwrap(), "~");
                [
                    h.alias,
                    or_dash(h.hostname),
                    or_dash(h.user),
                    or_dash(h.port.map(|p| p.to_string())),
                    key.replace("~\\", "~/"),
                ]
                .join(" ")
            })
            .collect()
    }

    fn suggest_from(config: &str) -> Vec<String> {
        suggest(&[("config", config)])
    }

    #[test]
    fn the_first_value_that_applies_wins() {
        let hosts = suggest_from(
            "Port 2200\nHost a\n  User ua\n  User again\n  Port 1\nHost b\n  HostName hb\n\
             Host *\n  User all\n  HostName star\nHost a\n  HostName late\n",
        );
        assert_eq!(hosts, ["a star ua 2200 -", "b hb all 2200 -"]);
    }

    #[test]
    fn patterns_and_negations_choose_the_hosts() {
        let hosts = suggest_from(
            "Host web-* !web-9\n  User w\nHost web-1 web-9 Web-1\n  HostName %h.example\n\
             Host web-?\n  Port 9\nHost x !x\nHost web-10 !y\nHost !z git@work\n  User nobody\n",
        );
        assert_eq!(
            hosts,
            [
                "web-1 web-1.example w 9 -",
                "web-9 web-9.example - 9 -",
                "Web-1 Web-1.example - - -",
                "web-10 - w - -",
            ]
        );
        for (pattern, text, expected) in [
            ("*", "", true),
            ("a*b*c", "a-b-b-c", true),
            ("a*b*c", "a-b-b", false),
            ("?", "", false),
            ("a?", "ab", true),
        ] {
            assert_eq!(matches(pattern, text), expected, "{pattern} {text}");
        }
    }

    #[test]
    fn lines_split_into_words_as_in_openssh() {
        let hosts = suggest_from(
            r##"host=web # prod
  HOSTNAME 192.0.2.30 # lab
  User = x=y
  Port "2222"
Host "#q" web#1 'one two'
  HostName fe80::1%%eth0
  User a\ b
  IdentityFile "C:\Users\Max Muster\keys #2\id" # key
Host esc
  User 'x "y"'
  IdentityFile C:\\Users\u\id
"##,
        );
        let key = r"fe80::1%eth0 a b - C:\Users\Max Muster\keys #2\id";
        assert_eq!(
            hosts,
            [
                "web 192.0.2.30 x=y 2222 -".to_string(),
                format!("#q {key}"),
                format!("web#1 {key}"),
                format!("one two {key}"),
                r#"esc - x "y" - C:\Users\u\id"#.to_string(),
            ]
        );
    }

    #[test]
    fn a_quoted_keyword_and_a_no_break_space_are_read_as_in_openssh() {
        // \u{c2}\u{a0} are the two bytes of the no-break space.
        let hosts = suggest_from(
            "Host a\n  \"User\" ua\n\"Host\" b\n  User one\u{c2}\u{a0}two\u{c2}\u{a0}\n  \
             \"Port\" 99 \u{c}\nHost c\n  \"User\"=uc\nHost *\n  User star\n",
        );
        assert_eq!(
            hosts,
            ["a - ua - -", "b - one\u{a0}two\u{a0} 99 -", "c - =uc - -"]
        );
    }

    #[test]
    fn tokens_are_expanded_or_leave_the_user_empty() {
        let hosts = suggest_from(
            "Host a\n  User %n-%h\n  HostName H.%h\nHost b\n  User x%%y\n\
             Host c\n  User ${USER}\nHost d\n  User %u\nHost e\n  User m\u{fc}ller\n\
             Host f\n  HostName %n.example\nHost *\n  User star\n",
        );
        assert_eq!(
            hosts,
            [
                "a H.a a-h.a - -",
                "b - x%y - -",
                "c - - - -",
                "d - - - -",
                "e - - - -",
                "f %n.example star - -",
            ]
        );
    }

    /// OpenSSH stops with an error at each of these lines.
    #[test]
    fn a_broken_line_is_left_out() {
        let hosts = suggest_from(
            "Host a\n  HostName # x\n  HostName one two\n  HostName \"open\n  HostName\n  \
             HostName h\n  User \"\"\nHost \"b\n  User nobody\nHost\n  Port 1\n",
        );
        assert_eq!(hosts, ["a h - - -"]);
    }

    /// OpenSSH looks the name up as a service; the app leaves the field empty
    /// and does not take the later line.
    #[test]
    fn a_port_that_is_no_number_leaves_the_field_empty() {
        let hosts = suggest_from("Host a\n  Port ssh\n  Port 2222\n");
        assert_eq!(hosts, ["a - - - -"]);
    }

    #[test]
    fn match_blocks_stay_unread() {
        let hosts = suggest(&[
            (
                "config",
                "Host a\n  User u\nMatch all\n  Port 9\n  Include more\nHost b\n  Port 7\n",
            ),
            ("more", "Host c\n  User c\n"),
        ]);
        assert_eq!(hosts, ["a - u - -", "b - - 7 -"]);
    }

    #[test]
    fn the_encoding_of_the_file_costs_nothing() {
        let hosts = suggest_from("# Stra\u{df}e\r\nHost a\r\n  User u\r\n");
        assert_eq!(hosts, ["a - u - -"]);
        // The byte order mark of UTF-8.
        let hosts = suggest_from("\u{ef}\u{bb}\u{bf}Host a\n  User u\nHost b\n");
        assert_eq!(hosts, ["a - u - -", "b - - - -"]);
    }

    #[test]
    fn include_reads_the_named_files_in_order() {
        let hosts = suggest(&[
            (
                "config",
                "Include ~.ssh/user nope d/* \"my conf\"\nInclude ~//.ssh/p/*/conf?\nInclude d */c\n\
                 Host *\n  User all\n",
            ),
            ("d/b", "Host b a\n  HostName from-b\n"),
            ("d/a", "Host a\n  HostName from-a\n"),
            ("d/.hidden", "User hidden\n"),
            // `~.ssh` would be the home folder of a user `.ssh`.
            ("user", "User nobody\n"),
            ("my conf", "Host spaced\n  Port 5\n"),
            ("p/z/conf1", "Host b\n  Port 1\n"),
            ("p/y/conf2", "Host b\n  Port 2\n"),
            ("web/c", "Host web two\n  Port 3\n"),
            ("web-old/c", "Host web\n  Port 4\n"),
            // Sorts before `web/c` with a backslash as the separator.
            ("web2/c", "Host two\n  Port 6\n"),
        ]);
        assert_eq!(
            hosts,
            [
                "a from-a all - -",
                "b from-b all 2 -",
                "spaced - all 5 -",
                "web - all 4 -",
                "two - all 3 -",
            ]
        );
    }

    #[test]
    fn an_include_in_a_host_block_applies_only_there() {
        let hosts = suggest(&[
            (
                "config",
                "Host a\n  Include in-a\n  Port 23\nHost c\n  User c\nHost web-*\n  Include web\n",
            ),
            (
                "in-a",
                "User in-a\nHost c\n  Port 99\nHost a\n  HostName h-a\nHost zzz\n",
            ),
            ("web", "Host web-1 db-1\n  User w\n"),
        ]);
        assert_eq!(hosts, ["a h-a in-a 23 -", "c - c - -", "web-1 - w - -"]);
    }

    /// A chain of includes: OpenSSH still reads the 16th and stops at the 17th.
    #[test]
    fn includes_end_at_the_depth_of_openssh() {
        let chain = |length: usize| {
            let files: Vec<(String, String)> = (0..=length)
                .map(|n| match n {
                    0 => ("config".to_string(), "Include 1\n".to_string()),
                    _ => (n.to_string(), format!("Include {}\nHost h{n}\n", n + 1)),
                })
                .collect();
            let files: Vec<(&str, &str)> = files.iter().map(|(n, t)| (&**n, &**t)).collect();
            suggest(&files).len()
        };
        assert_eq!((chain(16), chain(17)), (16, 0));
    }

    #[test]
    fn beyond_the_limits_there_are_no_suggestions() {
        let cycle = "Host a\n  User u\nHost *\n  Include config config\n".to_string();
        let bytes = format!("Host a\n{}", "#".repeat(MAX_BYTES as usize));
        let patterns = "a ".repeat((MAX_BYTES / PATTERN_BYTES) as usize);
        let patterns = format!("Host {patterns}\n");
        for text in [cycle, bytes, patterns] {
            let hosts = suggest(&[("config", "Include big\nHost b\n"), ("big", &text)]);
            assert_eq!(hosts, Vec::<String>::new(), "{}", &text[..20]);
        }
    }

    #[test]
    fn the_first_identity_file_that_exists_is_taken() {
        let config = "Host a\n  IdentityFile ~//.ssh/one\n  IdentityFile \"~/.ssh/two\"\n\
                      Host b\n  IdentityFile none\nHost c\n  IdentityFile /k/%r@%h_%n%%\n  \
                      HostName C.example\n  User u\nHost d\n  IdentityFile /k/%C\n  \
                      IdentityFile ${HOME}/k\n  IdentityFile %d/k\n\
                      Host a b\n  IdentityFile ~/.ssh/three\n";
        let missing = suggest_from(config);
        assert_eq!(
            missing,
            [
                "a - - - ~/.ssh/one",
                "b - - - ~/.ssh/three",
                "c C.example u - /k/u@c.example_c%",
                "d - - - ~/k",
            ]
        );
        let existing = suggest(&[("config", config), ("two", ""), ("three", "")]);
        assert_eq!(existing[0], "a - - - ~/.ssh/two");
    }

    #[cfg(windows)]
    #[test]
    fn an_include_may_name_the_home_folder_with_a_backslash() {
        let hosts = suggest(&[
            (
                "config",
                "Include ~\\.ssh\\x \"~\\.ssh\\d\\*\"\nHost *\n  User star\n",
            ),
            ("x", "Host a\n  User x\n"),
            ("d/y", "Host b\n  User y\n"),
        ]);
        assert_eq!(hosts, ["a - x - -", "b - y - -"]);
    }

    #[cfg(windows)]
    #[test]
    fn network_shares_are_skipped() {
        for share in [r"\\srv\share\config", "//srv/share/*"] {
            assert!(is_share(Path::new(share)), "{share}");
            assert!(included(Path::new(r"C:\Users\u"), share).is_empty());
        }
        assert!(!is_share(Path::new(r"C:\Users\u\.ssh\config")));
        assert!(!is_share(Path::new("id_ed25519")));
    }

    #[test]
    fn no_file_no_suggestions() {
        assert_eq!(suggest(&[("other", "Host a\n")]), Vec::<String>::new());
    }
}
