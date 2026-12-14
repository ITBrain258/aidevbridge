//! Whether the SSH account of a Windows host has administrator rights
//! (host platforms spec 2026-12-12 §5). With them, any program of the
//! account without administrator rights could run commands with full rights
//! through psmux, without a UAC prompt, so the host check warns about them.
//!
//! The answer is the integrity level of the login's token: the mandatory
//! label that `whoami /groups` lists. Its SID (`S-1-16-<level>`) is read,
//! not its name, which is in the host's language.

use crate::transport::ExecResult;

/// The arguments of `whoami`: the groups as CSV without a header line.
pub const WHOAMI_ARGS: [&str; 4] = ["/groups", "/fo", "csv", "/nh"];

/// The level of High Mandatory Level (`S-1-16-12288`). An administrator's
/// SSH login gets it; System is above it.
const HIGH: u32 = 0x3000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Integrity {
    /// Below High, as for an account without administrator rights.
    Standard,
    /// High or above: the login has administrator rights.
    Elevated,
    /// `whoami` failed or listed no mandatory label.
    Unreadable,
}

pub const ELEVATED: &str = "this account has administrator rights on the Windows host. Through \
     psmux, any program of the account could then run commands with full rights, without a UAC \
     prompt. Use an account without administrator rights for aidevbridge";

pub const UNREADABLE: &str =
    "could not read whether this account has administrator rights on the Windows host";

impl Integrity {
    /// Why the host check warns about this account, or `None`. The app
    /// works with it all the same (host platforms spec 2026-12-12 §5).
    pub fn problem(self) -> Option<&'static str> {
        match self {
            Integrity::Standard => None,
            Integrity::Elevated => Some(ELEVATED),
            Integrity::Unreadable => Some(UNREADABLE),
        }
    }
}

/// The integrity level from `whoami /groups /fo csv /nh`: the highest
/// mandatory label among the groups.
pub fn parse(result: &ExecResult) -> Integrity {
    if result.code != 0 {
        return Integrity::Unreadable;
    }
    let level = result
        .stdout
        .lines()
        .filter_map(|line| {
            let fields = csv_fields(line);
            fields.get(2)?.strip_prefix("S-1-16-")?.parse::<u32>().ok()
        })
        .max();
    match level {
        Some(level) if level >= HIGH => Integrity::Elevated,
        Some(_) => Integrity::Standard,
        None => Integrity::Unreadable,
    }
}

/// The fields of one CSV line as `whoami` writes it: each in double quotes,
/// where a name may hold a comma.
fn csv_fields(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    for c in line.trim().chars() {
        match c {
            '"' => quoted = !quoted,
            ',' if !quoted => fields.push(std::mem::take(&mut field)),
            c => field.push(c),
        }
    }
    fields.push(field);
    fields
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(code: u32, stdout: &str) -> ExecResult {
        ExecResult {
            utf8_valid: true,
            stdout: stdout.into(),
            stderr: String::new(),
            code,
        }
    }

    // Shapes as `whoami /groups /fo csv /nh` printed them on Windows 11 for
    // an administrator's and a standard account's SSH key login.
    const ADMIN: &str = "\"Everyone\",\"Well-known group\",\"S-1-1-0\",\"Mandatory group, Enabled by default, Enabled group\"\r\n\
\"BUILTIN\\Administrators\",\"Alias\",\"S-1-5-32-544\",\"Mandatory group, Enabled by default, Enabled group, Group owner\"\r\n\
\"Mandatory Label\\High Mandatory Level\",\"Label\",\"S-1-16-12288\",\"\"\r\n";
    const STANDARD: &str = "\"Everyone\",\"Well-known group\",\"S-1-1-0\",\"Mandatory group, Enabled by default, Enabled group\"\r\n\
\"BUILTIN\\Users\",\"Alias\",\"S-1-5-32-545\",\"Mandatory group, Enabled by default, Enabled group\"\r\n\
\"Mandatory Label\\Medium Mandatory Level\",\"Label\",\"S-1-16-8192\",\"\"\r\n";

    #[test]
    fn an_administrators_login_is_elevated() {
        assert_eq!(parse(&answer(0, ADMIN)), Integrity::Elevated);
        assert_eq!(Integrity::Elevated.problem(), Some(ELEVATED));
    }

    #[test]
    fn a_standard_login_passes() {
        assert_eq!(parse(&answer(0, STANDARD)), Integrity::Standard);
        assert_eq!(Integrity::Standard.problem(), None);
    }

    /// The SID decides, not the name: a German host names the label
    /// "Verbindliche Bezeichnung\Hohe Verbindlichkeitsstufe".
    #[test]
    fn the_level_comes_from_the_sid() {
        let german = "\"Verbindliche Bezeichnung\\Hohe Verbindlichkeitsstufe\",\"Bezeichnung\",\"S-1-16-12288\",\"\"\r\n";
        assert_eq!(parse(&answer(0, german)), Integrity::Elevated);
        let system =
            "\"Mandatory Label\\System Mandatory Level\",\"Label\",\"S-1-16-16384\",\"\"\r\n";
        assert_eq!(parse(&answer(0, system)), Integrity::Elevated);
        let medium_plus =
            "\"Mandatory Label\\Medium Plus Mandatory Level\",\"Label\",\"S-1-16-8448\",\"\"\r\n";
        assert_eq!(parse(&answer(0, medium_plus)), Integrity::Standard);
    }

    /// A comma inside a quoted name does not move the SID to another field.
    #[test]
    fn a_comma_in_a_name_stays_in_its_field() {
        let line = "\"Mandatory Label\\High, odd\",\"Label\",\"S-1-16-12288\",\"\"";
        assert_eq!(parse(&answer(0, line)), Integrity::Elevated);
        // A SID in another field is not a label.
        let other = "\"S-1-16-12288\",\"Label\",\"S-1-5-32-545\",\"\"";
        assert_eq!(parse(&answer(0, other)), Integrity::Unreadable);
    }

    #[test]
    fn no_label_or_a_failure_is_unreadable() {
        assert_eq!(parse(&answer(0, "")), Integrity::Unreadable);
        assert_eq!(parse(&answer(1, ADMIN)), Integrity::Unreadable);
        let no_label = "\"Everyone\",\"Well-known group\",\"S-1-1-0\",\"\"\r\n";
        assert_eq!(parse(&answer(0, no_label)), Integrity::Unreadable);
        assert_eq!(Integrity::Unreadable.problem(), Some(UNREADABLE));
    }
}
