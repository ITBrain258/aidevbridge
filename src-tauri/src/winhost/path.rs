//! Paths on a Windows host. The folder tree and the session dialog compute
//! the same paths in `src/state/remote-path.ts`; both sides follow the cases
//! of the tests here.
//!
//! The tree has one root for every host, `/`. On a Windows host its entries
//! are the drives, each as `C:/` (`worker.ps1`), and below them the paths are
//! native: `C:\`, `C:\Users`.

/// The tree's root. On a Windows host it lists the drives.
pub const ROOT: &str = "/";

/// A path the app accepts on a Windows host: a drive letter with a
/// separator, or a UNC share with server and share, and no control
/// characters.
pub fn is_absolute(path: &str) -> bool {
    if path.chars().any(char::is_control) {
        return false;
    }
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && is_separator(bytes[2]);
    let unc = path.starts_with("\\\\")
        && path[2..]
            .split('\\')
            .filter(|part| !part.is_empty())
            .count()
            >= 2;
    drive || unc
}

fn is_separator(byte: u8) -> bool {
    byte == b'\\' || byte == b'/'
}

/// `path` with `\` as its only separator, as the host prints it.
pub fn native(path: &str) -> String {
    path.replace('/', "\\")
}

/// The path of `name` in `parent`, as the tree computes it (`joinPath`).
pub fn child(parent: &str, name: &str) -> String {
    if parent.ends_with('\\') {
        format!("{parent}{name}")
    } else {
        format!("{parent}\\{name}")
    }
}

/// Names Windows keeps for devices, in any case and with any extension.
const DEVICE_NAMES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Why `name` is not a folder name on a Windows host, or `None`. Expects the
/// name trimmed, as `remote::dirs::folder_name_problem` does. Windows refuses
/// these characters and the device names, and drops a trailing dot or space
/// without a word, so the folder would get another name than the one asked
/// for.
pub fn folder_name_problem(name: &str) -> Option<&'static str> {
    if name.is_empty() {
        return Some("folder name must not be empty");
    }
    if name == "." || name == ".." {
        return Some("folder name must not be '.' or '..'");
    }
    if name.chars().any(char::is_control) {
        return Some("folder name must not contain control characters");
    }
    if name.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
        return Some("folder name must not contain \\ / : * ? \" < > |");
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Some("folder name must not end with a dot or a space");
    }
    let stem = name.split('.').next().unwrap_or(name).trim_end();
    if DEVICE_NAMES
        .iter()
        .any(|device| device.eq_ignore_ascii_case(stem))
    {
        return Some("folder name must not be a Windows device name such as CON or NUL");
    }
    if name.encode_utf16().count() > 255 {
        return Some("folder name must be at most 255 characters long");
    }
    if crate::tmux::start_directory_ends_in_separator(name) {
        return Some("folder name must not end with a semicolon");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_paths_need_a_drive_or_a_share() {
        for good in [
            "C:\\",
            "C:\\Users\\u\\work",
            "d:/src",
            "\\\\server\\share",
            "\\\\server\\share\\dir",
            "C:\\Program Files\\x",
        ] {
            assert!(is_absolute(good), "{good}");
        }
        for bad in [
            "",
            "work",
            "C:",
            "C:work",
            "/home/u",
            "/",
            "\\\\server",
            "\\\\server\\",
            "C:\\a\nb",
            "C:\\a\u{1b}b",
        ] {
            assert!(!is_absolute(bad), "{bad}");
        }
    }

    #[test]
    fn a_child_path_has_one_backslash_before_the_name() {
        assert_eq!(child("C:\\", "Users"), "C:\\Users");
        assert_eq!(child("C:\\Users", "u"), "C:\\Users\\u");
        assert_eq!(native("C:/Users/u"), "C:\\Users\\u");
    }

    #[test]
    fn folder_names_follow_the_windows_rules() {
        for good in ["work", "my repo", ".git", "a.b", "con2", "Ärger", "-x"] {
            assert_eq!(folder_name_problem(good), None, "{good}");
        }
        for bad in [
            "", ".", "..", "a\\b", "a/b", "a:b", "a*", "a?", "a\"b", "a<b", "a>b", "a|b", "a.",
            "a ", "CON", "con", "nul.txt", "COM1", "lpt9.x", "a\tb", "a;",
        ] {
            assert!(folder_name_problem(bad).is_some(), "{bad:?}");
        }
        assert!(folder_name_problem(&"x".repeat(256)).is_some());
        assert_eq!(folder_name_problem(&"x".repeat(255)), None);
    }
}
