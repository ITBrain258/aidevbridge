//! Host suggestions from `~/.ssh/config`: for each concrete name on a `Host`
//! line the `HostName`, `User`, `Port` and `IdentityFile` that OpenSSH would
//! use, as `ssh -G` (OpenSSH 10.6) prints them.
//!
//! Different on purpose:
//!
//! - `Match` blocks stay unread, `Match all` too, with any `Include` in them.
//! - Only the user's own file counts, not the system-wide one. A field without
//!   a line stays empty: no local user name, no default key files.
//! - Where OpenSSH stops with an error (a line without a value or with two, an
//!   open quote, an unreadable or too deeply nested `Include`), only that line
//!   or file is left out.
//! - `Include` knows `*` and `?`, but no `[...]`, `%` token or environment
//!   variable, and network shares are skipped. All files together end at
//!   `MAX_BYTES`; a file beyond it is left out.
//! - A `Port` that is no number (a service name) leaves the field empty, and
//!   `%` tokens in `User` stay as they are.
//! - The app takes one key file: the first `IdentityFile` that exists, else the
//!   first. One with an environment variable or a `%` token that
//!   `Config::resolve` does not know is left out.

use std::path::{Component, Path, PathBuf, Prefix};
use std::rc::Rc;

/// OpenSSH nests `Include` this deep.
const MAX_DEPTH: usize = 16;

/// The limit for all files together. Each counts as at least
/// `MIN_FILE_BYTES`: a small file that includes itself twice would otherwise be
/// read 2^16 times.
const MAX_BYTES: u64 = 1024 * 1024;
const MIN_FILE_BYTES: u64 = 1024;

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
    let mut config = Config {
        home,
        aliases: Vec::new(),
        settings: Vec::new(),
        bytes_left: MAX_BYTES,
    };
    config.read(&home.join(".ssh").join("config"), &Scope::from([]), 0);
    config.aliases.iter().map(|a| config.resolve(a)).collect()
}

/// The patterns of the `Host` lines a line stands under: its own and, in an
/// included file, those around the `Include`. All of them have to match.
type Scope = Rc<[Vec<String>]>;

struct Setting {
    scope: Scope,
    keyword: String,
    value: String,
}

/// All files, read in the order in which OpenSSH reads them.
struct Config<'a> {
    home: &'a Path,
    aliases: Vec<String>,
    settings: Vec<Setting>,
    bytes_left: u64,
}

impl Config<'_> {
    fn read(&mut self, path: &Path, outer: &Scope, depth: usize) {
        // Only regular files: a pipe would block.
        let size = match std::fs::metadata(path) {
            Ok(meta) if meta.is_file() => meta.len().max(MIN_FILE_BYTES),
            _ => return,
        };
        if depth > MAX_DEPTH || size > self.bytes_left {
            return;
        }
        self.bytes_left -= size;
        let bytes = std::fs::read(path).unwrap_or_default();

        let mut scope = outer.clone();
        // Lossy: a comment in another encoding must not cost the whole file.
        let text = String::from_utf8_lossy(&bytes);
        // With a byte order mark, as Windows editors write it, the first
        // `Host` would go unread and its values would apply to every host.
        for line in text.trim_start_matches('\u{feff}').lines() {
            let (keyword, words) = split_line(line);
            match (keyword.as_str(), words.as_slice()) {
                ("host", patterns) => {
                    scope = [outer, [patterns.to_vec()].as_slice()].concat().into();
                    for name in patterns {
                        if is_concrete(name)
                            && applies(&scope, name)
                            && !self.aliases.contains(name)
                        {
                            self.aliases.push(name.clone());
                        }
                    }
                }
                // An empty list of patterns matches no host.
                ("match", _) => scope = Scope::from([Vec::new()]),
                ("include", patterns) => {
                    for file in patterns.iter().flat_map(|p| included(self.home, p)) {
                        self.read(&file, &scope, depth + 1);
                    }
                }
                ("hostname" | "user" | "port" | "identityfile", [value]) if !value.is_empty() => {
                    self.settings.push(Setting {
                        scope: scope.clone(),
                        keyword,
                        value: value.clone(),
                    });
                }
                _ => {}
            }
        }
    }

    /// The first value of a keyword wins, wherever it stands. Only
    /// `IdentityFile` adds up, and OpenSSH tries the files in turn.
    fn resolve(&self, alias: &str) -> SshConfigHost {
        let own: Vec<&Setting> = self
            .settings
            .iter()
            .filter(|s| applies(&s.scope, alias))
            .collect();
        let values = |keyword| {
            own.iter()
                .filter(move |s| s.keyword == keyword)
                .map(|s| s.value.as_str())
        };

        let hostname = values("hostname")
            .next()
            .and_then(|v| expand(v, |token| (token == 'h').then_some(alias)));
        let user = values("user").next().map(str::to_string);
        let target = hostname.as_deref().unwrap_or(alias).to_ascii_lowercase();
        let keys: Vec<String> = values("identityfile")
            .filter(|v| !v.eq_ignore_ascii_case("none") && !v.contains("${"))
            .filter_map(|v| {
                expand(v, |token| match token {
                    'd' => self.home.to_str(),
                    'h' => Some(&target),
                    'n' => Some(alias),
                    'r' => user.as_deref(),
                    _ => None,
                })
            })
            // A local path: the SSH layer would take the `~` for a file name.
            .map(|v| match v.strip_prefix("~/") {
                Some(rest) => self.home.join(rest).to_string_lossy().into_owned(),
                None => v,
            })
            .collect();
        let existing = keys.iter().find(|key| {
            let key = Path::new(key);
            !is_share(key) && key.is_file()
        });

        SshConfigHost {
            alias: alias.to_string(),
            port: values("port").next().and_then(|v| v.parse().ok()),
            identity_file: existing.or(keys.first()).cloned(),
            hostname,
            user,
        }
    }
}

/// Splits a line into its keyword in lower case and its words. The keyword
/// ends at the first whitespace or `=`; one `=` after it is dropped.
fn split_line(line: &str) -> (String, Vec<String>) {
    let line = line.trim();
    let end = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let (keyword, rest) = line.split_at(end);
    let rest = rest.trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest);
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
            _ if c.is_whitespace() && quote.is_none() => words.extend(word.take()),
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

/// Whether a pattern names one host: no wildcard, not negated.
fn is_concrete(pattern: &str) -> bool {
    !pattern.is_empty() && !pattern.contains(['*', '?']) && !pattern.starts_with('!')
}

/// Whether every `Host` line of the scope matches: one of its patterns does,
/// and none of the negated ones.
fn applies(scope: &Scope, host: &str) -> bool {
    scope.iter().all(|patterns| {
        patterns.iter().any(|p| matches(p, host))
            && !patterns
                .iter()
                .filter_map(|p| p.strip_prefix('!'))
                .any(|p| matches(p, host))
    })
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
/// relative path starts in `~/.ssh`; wildcards may stand in any part.
fn included(home: &Path, pattern: &str) -> Vec<PathBuf> {
    let path = match pattern.strip_prefix("~/") {
        Some(rest) => home.join(rest),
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
    found.sort();
    found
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

/// Replaces the `%` tokens of a value. `None` if `value_of` does not know one.
fn expand<'a>(value: &str, value_of: impl Fn(char) -> Option<&'a str>) -> Option<String> {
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
             Host web-?\n  Port 9\nHost x !x\nHost web-10 !y\nHost !z\n  User nobody\n",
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
                "Include nope d/* \"my conf\"\nInclude ~/.ssh/p/*/conf?\nInclude d\n\
                 Host *\n  User all\n",
            ),
            ("d/b", "Host b a\n  HostName from-b\n"),
            ("d/a", "Host a\n  HostName from-a\n"),
            ("d/.hidden", "User hidden\n"),
            ("my conf", "Host spaced\n  Port 5\n"),
            ("p/z/conf1", "Host b\n  Port 1\n"),
            ("p/y/conf2", "Host b\n  Port 2\n"),
        ]);
        assert_eq!(
            hosts,
            ["a from-a all - -", "b from-b all 2 -", "spaced - all 5 -"]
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

    /// A chain of includes: the last file OpenSSH still reads is the 16th.
    #[test]
    fn includes_end_at_the_depth_of_openssh() {
        let mut files = vec![("config".to_string(), "Include 1\nHost a\n".to_string())];
        for n in 1..=17 {
            files.push((n.to_string(), format!("Include {}\nHost h{n}\n", n + 1)));
        }
        let files: Vec<(&str, &str)> = files.iter().map(|(n, t)| (&**n, &**t)).collect();
        let hosts = suggest(&files);
        assert_eq!(hosts.len(), 17);
        assert_eq!(hosts[0], "h16 - - - -");
    }

    #[test]
    fn a_cycle_and_a_huge_file_come_to_an_end() {
        let hosts = suggest_from("Host a\n  User u\nHost *\n  Include config config\n");
        assert_eq!(hosts, ["a - u - -"]);

        let huge = "#".repeat(MAX_BYTES as usize);
        let hosts = suggest(&[("config", "Include huge\nHost a\n"), ("huge", &huge)]);
        assert_eq!(hosts, ["a - - - -"]);
    }

    #[test]
    fn the_first_identity_file_that_exists_is_taken() {
        let config = "Host a\n  IdentityFile ~/.ssh/one\n  IdentityFile \"~/.ssh/two\"\n\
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
