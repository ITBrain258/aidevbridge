//! A command line for `CommandLineToArgvW`: Windows hands a program one
//! string, and the program's C runtime splits it back into arguments. The
//! worker passes this string to `ProcessStartInfo.Arguments`, so no shell
//! reads it (host platforms spec 2026-12-12 §3.1).

/// Quotes one argument so that the runtime's split returns it unchanged.
pub fn quote(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\u{b}', '"']) {
        return arg.to_owned();
    }
    let mut quoted = String::with_capacity(arg.len() + 2);
    quoted.push('"');
    let mut backslashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                // Each backslash before a quote is doubled, and the quote
                // itself gets one more.
                quoted.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                quoted.push('"');
                backslashes = 0;
            }
            _ => {
                quoted.extend(std::iter::repeat_n('\\', backslashes));
                quoted.push(c);
                backslashes = 0;
            }
        }
    }
    // Backslashes before the closing quote are doubled too.
    quoted.extend(std::iter::repeat_n('\\', backslashes * 2));
    quoted.push('"');
    quoted
}

/// The command line of `args`, each argument quoted.
pub fn command_line(args: &[&str]) -> String {
    args.iter().map(|a| quote(a)).collect::<Vec<_>>().join(" ")
}

/// Splits a command line as the Microsoft C runtime does since 2008, for
/// the tests: the reverse of `command_line`.
#[cfg(test)]
pub(crate) fn split(line: &str) -> Vec<String> {
    let chars: Vec<char> = line.chars().collect();
    let mut args = Vec::new();
    let mut i = 0;
    loop {
        while i < chars.len() && (chars[i] == ' ' || chars[i] == '\t') {
            i += 1;
        }
        if i >= chars.len() {
            return args;
        }
        let mut arg = String::new();
        let mut in_quotes = false;
        while i < chars.len() {
            let c = chars[i];
            if c == '\\' {
                let mut n = 0;
                while i < chars.len() && chars[i] == '\\' {
                    n += 1;
                    i += 1;
                }
                if i < chars.len() && chars[i] == '"' {
                    arg.extend(std::iter::repeat_n('\\', n / 2));
                    if n % 2 == 1 {
                        arg.push('"');
                        i += 1;
                    }
                } else {
                    arg.extend(std::iter::repeat_n('\\', n));
                }
                continue;
            }
            if c == '"' {
                if in_quotes && i + 1 < chars.len() && chars[i + 1] == '"' {
                    arg.push('"');
                    i += 2;
                    continue;
                }
                in_quotes = !in_quotes;
                i += 1;
                continue;
            }
            if !in_quotes && (c == ' ' || c == '\t') {
                break;
            }
            arg.push(c);
            i += 1;
        }
        args.push(arg);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The values of the injection cases the command layer was measured
    /// with, plus edge cases of the quoting rule.
    const CASES: &[&str] = &[
        "plain",
        "two words",
        "",
        "\"",
        "a\"b",
        "x\" & calc & \"",
        "trailing\\",
        "two words\\",
        "C:\\Program Files\\",
        "\\\\server\\share",
        "back\\\\\"quote",
        "%USERNAME%",
        "!PATH!",
        "a^b",
        "semi;colon",
        "pipe|x",
        "feat|x$(id)",
        "$env:USERNAME",
        "#{session_name}",
        "--%",
        "@args",
        "`backtick`",
        "\u{201c}typographic\u{201d}",
        "tab\there",
        "new\nline",
        "Grüße ✓",
    ];

    #[test]
    fn every_argument_comes_back_unchanged_from_the_runtime_split() {
        for case in CASES {
            assert_eq!(split(&quote(case)), vec![case.to_string()], "{case:?}");
        }
        let all: Vec<&str> = CASES.to_vec();
        let expected: Vec<String> = CASES.iter().map(|c| c.to_string()).collect();
        assert_eq!(split(&command_line(&all)), expected);
    }

    #[test]
    fn plain_arguments_stay_unquoted() {
        assert_eq!(
            command_line(&[
                "-L",
                "agentbridge",
                "list-sessions",
                "-F",
                "#{session_name}"
            ]),
            "-L agentbridge list-sessions -F #{session_name}"
        );
    }

    #[test]
    fn quotes_and_backslashes_follow_the_runtime_rule() {
        assert_eq!(quote(""), "\"\"");
        assert_eq!(quote("two words"), "\"two words\"");
        assert_eq!(quote("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote("two words\\"), "\"two words\\\\\"");
        assert_eq!(quote("back\\\\\"quote"), "\"back\\\\\\\\\\\"quote\"");
        // Backslashes not followed by a quote stay as they are.
        assert_eq!(quote("C:\\work"), "C:\\work");
    }
}
