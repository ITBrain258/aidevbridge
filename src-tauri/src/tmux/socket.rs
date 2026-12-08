//! Which tmux sockets the app talks to (standard-socket spec 2026-10-25 §2,
//! §6.1).
//!
//! The own socket (`agentbridge`) belongs to the app: only there does it set
//! server options, create sessions and end them. The user's default socket it
//! only reads, and it attaches there only through the checked guard. The split
//! is in the type: whatever changes a server takes an [`OwnSocket`], and there
//! is one only for a plain name ([`is_plain_socket_name`]), never for
//! `default`.

/// The name of tmux's default socket. `-L default` is the same path as a call
/// without `-L`, but does not fall back to `$TMUX` (standard-socket spec
/// 2026-10-25 §6.1).
pub const DEFAULT_SOCKET_NAME: &str = "default";

/// The kind of a socket, as a tag in keys and at the IPC boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SocketKind {
    /// The app's own socket.
    App,
    /// The user's tmux default socket.
    Default,
}

impl SocketKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::App => "app",
            Self::Default => "default",
        }
    }
}

/// The app's own socket. Only this one may reach commands that change a
/// server (options, creating, ending, `set -g status off`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnSocket(String);

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error(
    "the app's own tmux socket needs a name of ASCII letters, digits, '_' and '-' \
     other than '{DEFAULT_SOCKET_NAME}'"
)]
pub struct NotAnOwnSocket;

/// Whether `name` is a plain socket name: not empty, only ASCII letters,
/// digits, `_` and `-`. tmux appends the name after `-L` to its socket
/// directory. Without `/` it stays in that directory and never hits a socket
/// like `../tmux-1000/default`; without `.` it cannot be `.` or `..` either.
///
/// The length is no security property and stays open here: the derived live
/// test sockets are up to 65 characters long. Whoever needs a limit checks it
/// themselves (`settings::socket_override`).
pub fn is_plain_socket_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl OwnSocket {
    /// Takes only a plain name ([`is_plain_socket_name`]) and never the
    /// default socket's, in any letter case (`Default`, `DEFAULT`): no command
    /// that changes a server may reach the user's server, not through a
    /// setting, a test environment or a path in the name either.
    pub fn new(name: impl Into<String>) -> Result<Self, NotAnOwnSocket> {
        let name = name.into();
        if !is_plain_socket_name(&name) || name.eq_ignore_ascii_case(DEFAULT_SOCKET_NAME) {
            return Err(NotAnOwnSocket);
        }
        Ok(Self(name))
    }

    /// Only for tests that use a deliberately hostile name to check the
    /// quoting or the refusal by a lower layer.
    #[cfg(test)]
    pub(crate) fn unchecked_for_test(name: &str) -> Self {
        Self(name.into())
    }

    pub fn name(&self) -> &str {
        &self.0
    }

    /// `-L <name>` for a tmux command line.
    pub fn args(&self) -> [&str; 2] {
        ["-L", &self.0]
    }
}

/// A socket the app reads: its own or the default socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TmuxSocket {
    name: String,
    kind: SocketKind,
}

impl TmuxSocket {
    pub fn own(socket: &OwnSocket) -> Self {
        Self {
            name: socket.name().to_string(),
            kind: SocketKind::App,
        }
    }

    /// The default socket under `name`: always [`DEFAULT_SOCKET_NAME`] in the
    /// product, a test socket in tests, so that no automatic test touches the
    /// real default socket (standard-socket spec 2026-10-25 §6.1). The rules
    /// follow the kind, not the name.
    pub fn default_named(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            kind: SocketKind::Default,
        }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn kind(&self) -> SocketKind {
        self.kind
    }

    /// `-L <name>`, the same for both kinds: `-L default` instead of a call
    /// without `-L` (standard-socket spec 2026-10-25 §6.1).
    pub fn args(&self) -> [&str; 2] {
        ["-L", &self.name]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_socket_can_never_be_an_own_socket() {
        for name in [
            "default",
            "DEFAULT",
            "Default",
            "",
            "../tmux-1000/default",
            "a/b",
            "a.b",
            "a b",
            "own'|$socket",
            "sockä",
            "x\n",
        ] {
            assert_eq!(OwnSocket::new(name), Err(NotAnOwnSocket), "{name:?}");
        }
        // The derived live test sockets (`tests/common/mod.rs`,
        // `test_socket_for`) are up to 48 + 1 + 16 = 65 characters long.
        let longest_test_socket = format!("{}_{}", "a".repeat(48), "b".repeat(16));
        assert_eq!(longest_test_socket.len(), 65);
        for name in ["agentbridge", "abtest_x-1", longest_test_socket.as_str()] {
            assert_eq!(OwnSocket::new(name).unwrap().name(), name);
        }
    }

    #[test]
    fn a_read_socket_keeps_its_name_and_kind() {
        let own = TmuxSocket::own(&OwnSocket::new("agentbridge").unwrap());
        assert_eq!((own.name(), own.kind()), ("agentbridge", SocketKind::App));
        let default = TmuxSocket::default_named(DEFAULT_SOCKET_NAME);
        assert_eq!(
            (default.name(), default.kind()),
            ("default", SocketKind::Default)
        );
        let redirected = TmuxSocket::default_named("abtest_default");
        assert_eq!(redirected.kind(), SocketKind::Default);
        assert_eq!(default.args(), ["-L", "default"]);
        assert_eq!(own.args(), ["-L", "agentbridge"]);
    }

    #[test]
    fn the_kind_crosses_the_ipc_border_as_app_or_default() {
        assert_eq!(serde_json::to_string(&SocketKind::App).unwrap(), "\"app\"");
        assert_eq!(
            serde_json::to_string(&SocketKind::Default).unwrap(),
            "\"default\""
        );
        assert_eq!(SocketKind::Default.as_str(), "default");
    }
}
