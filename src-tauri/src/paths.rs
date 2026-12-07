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
