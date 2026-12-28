//! The app's home and configuration folders (spec 2026-10-27 §4.2).
//!
//! On the desktop, the user's own through `dirs`: `~/.ssh` for
//! `known_hosts`, `config` and the keys, the configuration folder for
//! `settings.toml`.
//!
//! On Android there is no home folder the app may write to: `dirs::home_dir()`
//! reads only `HOME` there, and that, if it is set at all, does not point into
//! the app's private storage. Both folders are the private data folder there,
//! which only Tauri's path resolver in `setup` knows (`lib.rs`); until then
//! both return `None`. So `~/.ssh` lies at `<data folder>/.ssh`, and
//! `settings.toml` in `<data folder>/io.github.itbrain258.aidevbridge/`.

use std::path::PathBuf;

#[cfg(mobile)]
static MOBILE_BASE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Sets the private data folder, once in `setup`. A second call changes
/// nothing.
#[cfg(mobile)]
pub fn init_mobile(base: PathBuf) {
    let _ = MOBILE_BASE.set(base);
}

/// The home folder that holds `.ssh`.
#[cfg(not(mobile))]
pub fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

/// The configuration folder that holds the folder of `settings.toml`.
#[cfg(not(mobile))]
pub fn config_dir() -> Option<PathBuf> {
    dirs::config_dir()
}

/// On Android the private data folder, `None` before `setup`.
#[cfg(mobile)]
pub fn home_dir() -> Option<PathBuf> {
    MOBILE_BASE.get().cloned()
}

/// On Android the same folder as `home_dir`.
#[cfg(mobile)]
pub fn config_dir() -> Option<PathBuf> {
    MOBILE_BASE.get().cloned()
}

/// `~/.ssh`.
pub fn ssh_dir() -> Option<PathBuf> {
    home_dir().map(|home| home.join(".ssh"))
}

#[cfg(desktop)]
pub(crate) fn isolated_window_run() -> bool {
    cfg!(debug_assertions) && std::env::var_os("AIDEVBRIDGE_KNOWN_HOSTS").is_some()
}

/// Use the same file for initial trust, connection repairs and key changes.
/// If a window test is misconfigured, never fall back to the real file.
pub(crate) fn known_hosts_path() -> Result<PathBuf, String> {
    #[cfg(all(debug_assertions, desktop))]
    if let Some(path) = std::env::var_os("AIDEVBRIDGE_KNOWN_HOSTS") {
        return window_run_path(
            PathBuf::from(path),
            std::env::var_os(crate::settings::SETTINGS_DIR_ENV).map(PathBuf::from),
        );
    }
    ssh_dir()
        .map(|dir| dir.join("known_hosts"))
        .ok_or_else(|| "could not determine home directory".to_string())
}

#[cfg(any(all(debug_assertions, desktop), test))]
fn window_run_path(path: PathBuf, settings: Option<PathBuf>) -> Result<PathBuf, String> {
    if path.is_absolute() && settings.is_some_and(|dir| dir.join("known_hosts") == path) {
        Ok(path)
    } else {
        Err("AIDEVBRIDGE_KNOWN_HOSTS must name known_hosts inside the absolute test settings directory".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_run_uses_only_the_test_settings_directory() {
        let dir = std::env::temp_dir().join("window-run");
        let file = dir.join("known_hosts");
        assert_eq!(
            window_run_path(file.clone(), Some(dir.clone())).unwrap(),
            file
        );
        assert!(window_run_path(file, None).is_err());
        assert!(window_run_path(dir.join("other"), Some(dir)).is_err());
        assert!(window_run_path("test/known_hosts".into(), Some("test".into())).is_err());
    }
}
