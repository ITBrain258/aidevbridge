pub mod attach_confirmation;
pub mod client;
pub mod history;
pub mod inventory;
pub mod names;
pub mod session_binding;
pub mod socket;

pub use client::{CreateOutcome, OwnTmuxClient, ServerAbsent, TmuxClient};
pub use names::{new_session_name, session_name_is_acceptable, SESSION_NAME_RULE};
pub use session_binding::{start_directory_ends_in_separator, START_DIRECTORY_SEPARATOR_RULE};
pub use socket::{OwnSocket, SocketKind, TmuxSocket, DEFAULT_SOCKET_NAME};

/// Turns the status line off on the app's own socket. It comes first in the
/// same tmux call as every attach there; the attach on the user's default
/// socket leaves the status line alone. The tile header shows session name,
/// host and status; tmux's own line cost every tile a row and cut the name to
/// ten characters (UX spec §6.8). `-g` is the global session option: it
/// applies at once to every session of the socket without its own setting,
/// also for a client that attaches by hand. `;` is tmux's command separator,
/// as an argv element of its own as in `prepare_server`.
pub const HIDE_STATUS: [&str; 5] = ["set", "-g", "status", "off", ";"];

/// What the app's attaching tmux client asks tmux for beyond `TERM`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientFeatures {
    /// No `-T`.
    Plain,
    /// `-T hyperlinks`: tmux passes OSC 8 links on to this client. Without
    /// the feature, tmux 3.4 and later drop them; an agent that breaks a
    /// long URL into rows itself then leaves only the text of each row
    /// (`messung-2026-12-12-umbrochene-links.md`). The flag belongs to this
    /// client only: it changes no option of the server.
    Hyperlinks,
}

impl ClientFeatures {
    /// From the installed `tmux -V`. An unmeasured or missing answer gives
    /// [`Self::Plain`].
    pub fn for_installed(version: Option<inventory::MeasuredVersion>) -> Self {
        match version {
            Some(version) if version.forwards_hyperlinks() => Self::Hyperlinks,
            _ => Self::Plain,
        }
    }

    /// The client flags, placed before the socket flag.
    pub(crate) fn args(self) -> &'static [&'static str] {
        match self {
            Self::Plain => &[],
            Self::Hyperlinks => &["-T", "hyperlinks"],
        }
    }
}
