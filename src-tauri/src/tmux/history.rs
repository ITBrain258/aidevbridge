//! History on attach (UX spec §5.6): the one tmux call that reads a pane's
//! history, and the preparation of its answer for xterm.js. Delivery and
//! deadline live in `commands.rs`.

use super::socket::TmuxSocket;

/// The first line of the answer (UX spec §5.6): `1` means "nothing to
/// restore", that is a full-screen program (`alternate_on`) OR an empty
/// history. Without the `history_size` check, tmux clamps `-E -1` on an empty
/// history to line 0 of the VISIBLE area (measured with tmux 3.6: a fresh
/// session returned `first visible\n`), and that line would stand twice in
/// the history after the redraw.
const FIRST_LINE_FORMAT: &str = "#{?history_size,#{alternate_on},1}";

/// argv for `remote::build`: ONE tmux call, `;` as an element of its own as
/// in `prepare_server`. `-S -5000 -E -1` reaches up to the last history line;
/// tmux draws the visible area itself on attach. `-J` joins wrapped lines, and
/// xterm.js wraps them again at its own width. Built like `query_command`:
/// read-only, starts no server, and `-u` leaves non-ASCII text untouched.
pub fn history_command(socket: &TmuxSocket, pane_id: u32) -> Vec<String> {
    let [flag, name] = socket.args();
    let pane = format!("%{pane_id}");
    [
        "env",
        "LC_ALL=C",
        "tmux",
        "-u",
        flag,
        name,
        "display-message",
        "-p",
        "-t",
        &pane,
        FIRST_LINE_FORMAT,
        ";",
        "capture-pane",
        "-p",
        "-e",
        "-J",
        "-S",
        "-5000",
        "-E",
        "-1",
        "-t",
        &pane,
    ]
    .iter()
    .map(|arg| (*arg).to_owned())
    .collect()
}

/// Prepares the answer of [`history_command`] for xterm.js.
///
/// `None` when there is nothing to restore: first line `1`, no history line,
/// a history of blank lines only, or an answer that does not have the shape
/// of tmux's output. A blank history is what zsh leaves in a pane it just
/// started: its `PROMPT_SP` (on by default) pushes one line of spaces into
/// tmux's history before the first prompt (measured 2026-12-13 with tmux 3.8
/// on macOS; `/bin/sh` and `zsh -o no_prompt_sp` leave none). Otherwise, as
/// in UX spec §5.6:
/// - `\n` becomes `\r\n`; the escape sequences from `-e` stay unchanged.
/// - At most `max_bytes`, otherwise the oldest lines are dropped. Always
///   whole lines, so that neither an escape sequence nor a character breaks.
/// - If the history put out contains an ESC, `\e[m` follows: otherwise the
///   attributes from `-e` run past the end of the line, and every feed line
///   would get the last background colour.
/// - Then exactly `rows - 1` times `\r\n`: the redraw on attach overwrites
///   the visible area, and ED2 pushes nothing into the history in xterm.js.
///   Without these feeds the last history lines would disappear; with `rows`
///   an empty line would stay between the history and the screen.
pub fn prepare_history(raw: &str, rows: u16, max_bytes: usize) -> Option<Vec<u8>> {
    let (first, captured) = raw.split_once('\n')?;
    if first != "0" {
        return None;
    }
    // `capture-pane -p` always ends its output with exactly one `\n`.
    let lines: Vec<&str> = captured.strip_suffix('\n')?.split('\n').collect();
    if lines.iter().all(|line| line.bytes().all(|b| b == b' ')) {
        return None;
    }
    let mut kept = 0;
    let mut size = 0;
    for line in lines.iter().rev() {
        let next = size + line.len() + 2;
        if next > max_bytes {
            break;
        }
        size = next;
        kept += 1;
    }
    if kept == 0 {
        return None;
    }
    let kept = &lines[lines.len() - kept..];
    let reset: &[u8] = if kept.iter().any(|line| line.contains('\x1b')) {
        b"\x1b[m"
    } else {
        b""
    };
    let feeds = usize::from(rows.saturating_sub(1));
    let mut prepared = Vec::with_capacity(size + reset.len() + 2 * feeds);
    for line in kept {
        prepared.extend_from_slice(line.as_bytes());
        prepared.extend_from_slice(b"\r\n");
    }
    prepared.extend_from_slice(reset);
    for _ in 0..feeds {
        prepared.extend_from_slice(b"\r\n");
    }
    Some(prepared)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tmux::OwnSocket;

    const TWO_MIB: usize = 2 * 1024 * 1024;

    fn own(name: &str) -> TmuxSocket {
        TmuxSocket::own(&OwnSocket::new(name).unwrap())
    }

    fn pad(rows: usize) -> Vec<u8> {
        b"\r\n".repeat(rows)
    }

    /// UX spec §5.6: exactly `rows - 1` feeds. With `rows`, an empty line
    /// would stay between the history and the redrawn screen. Without an
    /// escape sequence in the history, no `\e[m` follows either.
    #[test]
    fn history_then_rows_minus_one_line_feeds_and_no_reset_for_plain_text() {
        assert_eq!(
            prepare_history("0\nline1\nline2\n", 3, TWO_MIB).unwrap(),
            b"line1\r\nline2\r\n\r\n\r\n"
        );
    }

    #[test]
    fn one_or_zero_rows_append_no_line_feeds() {
        for rows in [0, 1] {
            assert_eq!(
                prepare_history("0\nonly\n", rows, TWO_MIB).unwrap(),
                b"only\r\n",
                "{rows}"
            );
        }
    }

    #[test]
    fn a_full_screen_program_or_an_empty_history_restores_nothing() {
        assert_eq!(prepare_history("1\nline1\nline2\n", 3, TWO_MIB), None);
        assert_eq!(prepare_history("1\n", 3, TWO_MIB), None);
        // An empty history: no feeds, so no output at all.
        assert_eq!(prepare_history("0\n", 3, TWO_MIB), None);
    }

    /// zsh's `PROMPT_SP` leaves one line of spaces in the history of a pane
    /// it just started; blank lines alone are nothing to restore. A blank
    /// line among others stays, and so does one with an escape sequence.
    #[test]
    fn a_history_of_blank_lines_only_restores_nothing() {
        let spaces = " ".repeat(80);
        assert_eq!(
            prepare_history(&format!("0\n{spaces}\n"), 24, TWO_MIB),
            None
        );
        assert_eq!(prepare_history("0\n\n \n\n", 24, TWO_MIB), None);
        assert_eq!(
            prepare_history(&format!("0\n{spaces}\nls\n"), 2, TWO_MIB).unwrap(),
            format!("{spaces}\r\nls\r\n\r\n").into_bytes()
        );
        assert!(prepare_history("0\n\x1b[7m \x1b[m\n", 2, TWO_MIB).is_some());
        assert!(prepare_history("0\n\t\n", 2, TWO_MIB).is_some());
    }

    #[test]
    fn responses_not_shaped_like_tmux_restore_nothing() {
        for raw in [
            "",
            "0",
            "2\nline\n",
            " 0\nline\n",
            "0\r\nline\n",
            "true\nline\n",
            // capture-pane -p always ends its output with `\n`.
            "0\nunterminated",
        ] {
            assert_eq!(prepare_history(raw, 3, TWO_MIB), None, "{raw:?}");
        }
    }

    /// Escape sequences and empty lines stay unchanged; then `\e[m` resets
    /// the attributes before the feed lines come (UX spec §5.6).
    #[test]
    fn escape_sequences_pass_through_and_end_with_an_sgr_reset_before_the_padding() {
        assert_eq!(
            prepare_history("0\n\x1b[41mred\n\nnext \u{20ac}\n", 3, TWO_MIB).unwrap(),
            [
                b"\x1b[41mred\r\n\r\nnext \xe2\x82\xac\r\n\x1b[m".as_slice(),
                &pad(2)
            ]
            .concat()
        );
    }

    /// What counts is the history put out: if the only escape sequence was
    /// dropped with the oldest lines, no `\e[m` is needed; if it is in a kept
    /// line, it is.
    #[test]
    fn the_reset_follows_the_lines_actually_kept() {
        let dropped = prepare_history("0\n\x1b[31mold\nnew\n", 2, 5).unwrap();
        assert_eq!(dropped, b"new\r\n\r\n");
        let kept = prepare_history("0\nold\n\x1b[31mnew\n", 2, 10).unwrap();
        assert_eq!(kept, b"\x1b[31mnew\r\n\x1b[m\r\n");
    }

    /// UX spec §5.6: at most `max_bytes`, otherwise the oldest lines are
    /// dropped. Whole lines; the newest stay.
    #[test]
    fn an_oversized_history_drops_its_oldest_lines() {
        let lines: Vec<String> = (1..=100).map(|n| format!("line {n:03}")).collect();
        let raw = format!("0\n{}\n", lines.join("\n"));
        // Each line costs 8 + 2 bytes; 95 bytes hold exactly nine lines.
        let rows = 4;
        let prepared = prepare_history(&raw, rows, 95).unwrap();
        let expected: String = lines[91..].iter().map(|l| format!("{l}\r\n")).collect();
        assert_eq!(prepared, [expected.as_bytes(), &pad(3)].concat());
        assert!(prepared.len() <= 95 + usize::from(rows) * 2);
        // A line exactly at the limit stays.
        let fits = prepare_history(&raw, rows, 100).unwrap();
        assert_eq!(fits.len(), 100 + 3 * 2);
        assert!(fits.starts_with(b"line 091\r\n"));
    }

    #[test]
    fn a_newest_line_larger_than_the_limit_restores_nothing() {
        assert_eq!(prepare_history("0\nshort\nmuch too long\n", 3, 10), None);
    }

    #[test]
    fn the_command_is_one_read_only_tmux_call_for_the_numeric_pane() {
        assert_eq!(
            history_command(&own("own_socket"), 7),
            [
                "env",
                "LC_ALL=C",
                "tmux",
                "-u",
                "-L",
                "own_socket",
                "display-message",
                "-p",
                "-t",
                "%7",
                "#{?history_size,#{alternate_on},1}",
                ";",
                "capture-pane",
                "-p",
                "-e",
                "-J",
                "-S",
                "-5000",
                "-E",
                "-1",
                "-t",
                "%7",
            ]
        );
    }

    /// The line is built only through `remote::build`; the `%` of the target
    /// and the format braces arrive unchanged.
    #[test]
    fn the_command_survives_remote_build_unchanged() {
        let argv = history_command(&own("own_socket"), 4_294_967_295);
        let refs: Vec<&str> = argv.iter().map(String::as_str).collect();
        let line = crate::remote::build(&refs);
        assert!(line.starts_with("set -eu;"));
        assert_eq!(crate::remote::command::decoded_argv(&line), argv);
        assert!(argv.contains(&"%4294967295".to_owned()));
    }
}
