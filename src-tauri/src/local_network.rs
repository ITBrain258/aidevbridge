//! Access to the local network on Android 17 (spec 2026-10-27 §7.3).
//!
//! For apps with `targetSdk` 37, Android 17 blocks every connection into the
//! local network until the user allows `ACCESS_LOCAL_NETWORK`. The block sits
//! in the network stack and also hits the sockets of this library; according
//! to Google, a blocked TCP connection attempt ends in a timeout. Only
//! `android_getnetworkblockedreason` from the API 37 NDK names the reason, and
//! this app does not call it.
//!
//! So `prepare` asks for the permission before connecting, when it is missing
//! and the target is on the local network. If the user declines, the app
//! connects anyway: only the system decides which addresses it blocks, and
//! Google's documentation does not list the ranges. An address that counts as
//! local here but is reachable over a VPN would otherwise stay blocked for no
//! reason. If the attempt then fails on the network before the host answered,
//! `Gate::explain` puts the reason in place of the network error
//! (`connect_host_core`). The dedicated error code `local_network_denied` also
//! stops the automatic reconnect (UX spec §5.4): without the permission, every
//! further attempt would fail the same way.
//!
//! Android blocks only the route over Wi-Fi and Ethernet, not over a VPN or the
//! mobile network. When the app reaches a host despite a denial, it remembers
//! that until it quits (`note_reached`): it no longer asks for that host, and a
//! later failure does not count as the block.
//!
//! On the desktop and before Android 17, `prepare` does nothing.

use std::collections::BTreeSet;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use tokio::sync::oneshot;
// Tokio's clock, so that the tests with paused time also see `RECENT_DENIAL`
// run out.
use tokio::time::Instant;

use crate::commands::ConnectError;

pub const DENIED_CODE: &str = "local_network_denied";

/// The text names the way through the settings, because after repeated
/// denials Android does not show the dialog on every attempt.
pub const DENIED_MESSAGE: &str = "The connection failed, and aidevbridge isn't allowed to reach \
     devices on your local network. Allow \"Nearby devices\" for aidevbridge in Android's \
     settings (Apps → aidevbridge → Permissions), then connect again.";

/// Is the address on the local network? Private IPv4 ranges, link-local,
/// multicast and broadcast; for IPv6 unique local (`fc00::/7`), link-local and
/// multicast; and IPv4-mapped IPv6 (`::ffff:192.168.1.2`).
///
/// Not local:
/// - loopback, which never leaves the device
/// - `100.64.0.0/10` (carrier-grade NAT, also Tailscale), reached through the
///   provider or a VPN
/// - Tailscale's IPv6 range `fd7a:115c:a1e0::/48`, which would otherwise count
///   as unique local. Tailscale names usually resolve to both addresses and
///   would bring up the dialog through the IPv6 one.
pub fn is_local_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_local_v4(ip),
        IpAddr::V6(ip) => match ip.to_ipv4_mapped() {
            Some(ip) => is_local_v4(ip),
            None => is_local_v6(ip),
        },
    }
}

fn is_local_v4(ip: Ipv4Addr) -> bool {
    ip.is_private() || ip.is_link_local() || ip.is_multicast() || ip.is_broadcast()
}

fn is_local_v6(ip: Ipv6Addr) -> bool {
    (ip.is_unique_local() && !is_tailscale_v6(ip))
        || ip.is_unicast_link_local()
        || ip.is_multicast()
}

/// `fd7a:115c:a1e0::/48`, Tailscale's IPv6 addresses.
fn is_tailscale_v6(ip: Ipv6Addr) -> bool {
    let segments = ip.segments();
    segments[0] == 0xfd7a && segments[1] == 0x115c && segments[2] == 0xa1e0
}

/// Names under `.local` are resolved by mDNS on the local network, and
/// Android 17 requires the permission for them too.
pub fn is_local_name(hostname: &str) -> bool {
    hostname
        .trim_end_matches('.')
        .to_ascii_lowercase()
        .ends_with(".local")
}

/// The result of `prepare`: `Denied` when the target is on the local network
/// and the user has not granted the permission.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    Open,
    Denied,
}

impl Gate {
    /// Replaces a network failure with the reason, when the permission is
    /// missing and the host has not answered. `reached` means the TCP
    /// connection was made, a host key arrived, or the host refused the
    /// connection (`host_answered`): then the route was open, and even a
    /// timeout has another cause. Other errors (sign-in, host key, cancel) stay as they
    /// are.
    pub fn explain(self, error: ConnectError, reached: bool) -> ConnectError {
        match (self, error.code) {
            (Gate::Denied, "connect_timeout" | "host_unreachable") if !reached => ConnectError {
                code: DENIED_CODE,
                message: DENIED_MESSAGE.to_string(),
            },
            _ => error,
        }
    }
}

/// Did the host itself answer the connection attempt? A refused, reset or
/// aborted TCP connection comes from the host; the block of Android 17 lets
/// the attempt time out silently instead.
pub fn host_answered(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause.downcast_ref::<std::io::Error>().is_some_and(|error| {
            matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionRefused
                    | std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted
            )
        })
    })
}

/// Hosts the app reached despite a denied permission, with their port. The
/// list lives only until the app quits: a host reachable over a VPN today can
/// be on the Wi-Fi tomorrow.
static REACHED: Mutex<BTreeSet<(String, u16)>> = Mutex::new(BTreeSet::new());

fn reached_key(hostname: &str, port: u16) -> (String, u16) {
    (hostname.trim_end_matches('.').to_ascii_lowercase(), port)
}

/// `connect_host_core` reports a host it reached despite `Gate::Denied`.
pub fn note_reached(hostname: &str, port: u16) {
    REACHED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(reached_key(hostname, port));
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn was_reached(hostname: &str, port: u16) -> bool {
    REACHED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .contains(&reached_key(hostname, port))
}

/// For this long after a denial, the next attempts count as denied
/// (`Gate::Denied`) without a dialog: the hosts of one start would otherwise
/// get one dialog after another.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const RECENT_DENIAL: Duration = Duration::from_secs(10);

/// Where the question stands on Android; one dialog at a time
/// (`android::LocalNetwork`).
#[derive(Default)]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
struct Asking {
    /// When the user last denied.
    last_denial: Option<Instant>,
    /// The answer to the dialog that is open now. It stays here until it
    /// comes or the request ends without one, even if nobody waits for it any
    /// more (the wait ran out, or the attempt's future was dropped;
    /// `connect_host` does not drop it, so that case is defensive).
    ///
    /// Until then no attempt asks again. While the dialog is open, Android
    /// answers a second request at once and empty, that is as a denial, and
    /// the first dialog then loses its callback (not reproduced on a device).
    /// For the same reason the request has no deadline of its own: a dialog
    /// that stays open longer would bring the same failure back. If the answer
    /// never came and the request never ended, there would be no dialog until
    /// the app quits, and attempts would go on as if the app had not asked.
    pending: Option<oneshot::Receiver<Option<bool>>>,
}

/// The part of `prepare` on Android that asks for the permission, without
/// Tauri, so the tests can check it on any system. `check` only reads the
/// state (`None`: no state, for example an error in the plugin). `request`
/// shows the system dialog and returns its answer; the dialog stays open, and
/// its answer still arrives, when nobody waits any more.
///
/// An attempt waits here at most `answer_wait`, counted from when it arrives,
/// at the lock and on the dialog together. On top of that come the state
/// checks of the attempts that hold the lock before it, and its own (`check`,
/// at most 5 s each on Android). An attempt that starts while another one
/// waits therefore waits only for the rest, even if it then opens the dialog
/// itself. While the dialog is open, every attempt goes on without an answer
/// as soon as it has the lock, as if the app had not asked. A second wait under
/// the lock would otherwise add to the first and use up the total deadline of
/// the attempt (240 s, `transport::connect_control`), which would then end as
/// cancelled.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
async fn ask_with<C, F, Q>(
    asking: &tokio::sync::Mutex<Asking>,
    check: C,
    request: Q,
    answer_wait: Duration,
) -> Gate
where
    C: Fn() -> F,
    F: Future<Output = Option<bool>>,
    Q: FnOnce() -> oneshot::Receiver<Option<bool>>,
{
    let started = Instant::now();
    let mut asking = asking.lock().await;
    // Another attempt may have got the permission while this one waited.
    if check().await != Some(false) {
        return Gate::Open;
    }
    if asking
        .last_denial
        .is_some_and(|denied| denied.elapsed() < RECENT_DENIAL)
    {
        return Gate::Denied;
    }
    if let Some(pending) = asking.pending.as_mut() {
        match pending.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => return Gate::Open,
            // The denial came while nobody waited: it counts, without showing
            // the next dialog at once.
            Ok(Some(false)) => {
                asking.pending = None;
                asking.last_denial = Some(Instant::now());
                return Gate::Denied;
            }
            // A grant (which `check` contradicts), an error in the plugin or
            // a request that ended without an answer: ask again.
            Ok(_) | Err(oneshot::error::TryRecvError::Closed) => asking.pending = None,
        }
    }
    let answer = asking.pending.insert(request());
    let rest = answer_wait.saturating_sub(started.elapsed());
    let Ok(answer) = tokio::time::timeout(rest, answer).await else {
        return Gate::Open;
    };
    asking.pending = None;
    if matches!(answer, Ok(Some(false))) {
        asking.last_denial = Some(Instant::now());
        Gate::Denied
    } else {
        Gate::Open
    }
}

/// Before connecting: asks for the permission when it is missing and
/// `hostname` is on the local network.
pub async fn prepare<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    hostname: &str,
    port: u16,
) -> Gate {
    #[cfg(target_os = "android")]
    {
        android::prepare(app, hostname, port).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, hostname, port);
        Gate::Open
    }
}

#[cfg(target_os = "android")]
pub use android::init;

#[cfg(target_os = "android")]
mod android {
    use std::net::{IpAddr, ToSocketAddrs};
    use std::time::Duration;

    use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
    use tauri::{AppHandle, Manager, Runtime};

    use super::{ask_with, is_local_address, is_local_name, was_reached, Asking, Gate};

    /// The Kotlin class `LocalNetworkPlugin` in `gen/android`.
    struct LocalNetwork<R: Runtime> {
        handle: PluginHandle<R>,
        /// One dialog at a time: Tauri's `PluginManager` keeps only one
        /// callback for permission answers, so a second dialog would take the
        /// first one's answer. At start, though, the app connects several
        /// hosts at once.
        asking: tokio::sync::Mutex<Asking>,
    }

    #[derive(serde::Deserialize)]
    struct Access {
        granted: bool,
    }

    /// How long an attempt waits for the answer in the system dialog. If none
    /// comes (the dialog stayed open that long), it goes on without an answer,
    /// as if the app had not asked; the dialog stays the open request
    /// (`Asking::pending`).
    const ANSWER_WAIT: Duration = Duration::from_secs(120);
    /// Reading the state shows no dialog and answers at once. If it hangs, it
    /// does not hold up the attempt for long, nor, under the lock, the others.
    const CHECK_WAIT: Duration = Duration::from_secs(5);
    /// Name resolution only to tell whether the target is local. It runs only
    /// while the permission is missing; Android does not block DNS itself.
    const RESOLVE_WAIT: Duration = Duration::from_secs(10);

    pub fn init<R: Runtime>() -> TauriPlugin<R> {
        Builder::new("local-network")
            .setup(|app, api| {
                let handle = api.register_android_plugin(
                    "io.github.itbrain258.aidevbridge",
                    "LocalNetworkPlugin",
                )?;
                app.manage(LocalNetwork {
                    handle,
                    asking: tokio::sync::Mutex::new(Asking::default()),
                });
                Ok(())
            })
            .build()
    }

    async fn check<R: Runtime>(handle: &PluginHandle<R>) -> Option<bool> {
        match tokio::time::timeout(
            CHECK_WAIT,
            handle.run_mobile_plugin_async::<Access>("checkLocalNetwork", ()),
        )
        .await
        {
            Ok(Ok(access)) => Some(access.granted),
            _ => None,
        }
    }

    pub async fn prepare<R: Runtime>(app: &AppHandle<R>, hostname: &str, port: u16) -> Gate {
        let Some(plugin) = app.try_state::<LocalNetwork<R>>() else {
            return Gate::Open;
        };
        // Reached before despite a denial: the route does not lead through the
        // block, for example over a VPN.
        if was_reached(hostname, port) {
            return Gate::Open;
        }
        // An error in the plugin counts as a grant: then the system decides,
        // as if the app had not asked.
        if check(&plugin.handle).await != Some(false) {
            return Gate::Open;
        }
        if !targets_local_network(hostname, port).await {
            return Gate::Open;
        }
        ask_with(
            &plugin.asking,
            || check(&plugin.handle),
            || {
                // In a task of its own, so that the answer arrives even when
                // this attempt no longer waits (`Asking::pending`).
                let (sender, answer) = tokio::sync::oneshot::channel();
                let handle = plugin.handle.clone();
                tauri::async_runtime::spawn(async move {
                    let granted = handle
                        .run_mobile_plugin_async::<Access>("requestLocalNetwork", ())
                        .await
                        .ok()
                        .map(|access| access.granted);
                    let _ = sender.send(granted);
                });
                answer
            },
            ANSWER_WAIT,
        )
        .await
    }

    async fn targets_local_network(hostname: &str, port: u16) -> bool {
        if let Ok(ip) = hostname.parse::<IpAddr>() {
            return is_local_address(ip);
        }
        if is_local_name(hostname) {
            return true;
        }
        let host = hostname.to_string();
        let lookup = tauri::async_runtime::spawn_blocking(move || {
            (host.as_str(), port)
                .to_socket_addrs()
                .map(Iterator::collect::<Vec<_>>)
        });
        match tokio::time::timeout(RESOLVE_WAIT, lookup).await {
            Ok(Ok(Ok(addresses))) => addresses
                .iter()
                .any(|address| is_local_address(address.ip())),
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local(address: &str) -> bool {
        is_local_address(address.parse().unwrap())
    }

    #[test]
    fn private_link_local_and_multicast_addresses_are_local() {
        for address in [
            "10.0.0.5",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.178.20",
            "169.254.10.1",
            "224.0.0.251",
            "255.255.255.255",
            "fd12:3456:789a::1",
            "fe80::1",
            "febf::1",
            "ff02::fb",
            "fc00::1",
            "fd7a:115c:a1e1::1",
            "::ffff:192.168.1.2",
            "::ffff:10.0.0.1",
        ] {
            assert!(local(address), "{address}");
        }
    }

    #[test]
    fn public_loopback_carrier_nat_and_tailscale_addresses_are_not_local() {
        for address in [
            "8.8.8.8",
            "172.32.0.1",
            "192.0.2.20",
            "100.64.0.1",
            "100.101.102.103",
            "100.128.0.1",
            "fd7a:115c:a1e0::1",
            "fd7a:115c:a1e0:ab12:4843:cd96:6465:6667",
            "fec0::1",
            "127.0.0.1",
            "::1",
            "0.0.0.0",
            "::",
            "2001:db8::1",
            "2a00:1450:4001::1",
            "::ffff:8.8.8.8",
            "::ffff:100.64.0.1",
            "::192.168.1.2",
        ] {
            assert!(!local(address), "{address}");
        }
    }

    #[test]
    fn names_under_local_are_local() {
        assert!(is_local_name("raspberrypi.local"));
        assert!(is_local_name("NAS.Local."));
        assert!(!is_local_name("local"));
        assert!(!is_local_name("example.com"));
        assert!(!is_local_name("my.localhost"));
    }

    fn error(code: &'static str) -> ConnectError {
        ConnectError {
            code,
            message: "original".to_string(),
        }
    }

    #[test]
    fn a_denied_gate_explains_network_failures_only() {
        for code in ["connect_timeout", "host_unreachable"] {
            let explained = Gate::Denied.explain(error(code), false);
            assert_eq!(explained.code, DENIED_CODE);
            assert_eq!(explained.message, DENIED_MESSAGE);
        }
        for code in [
            "auth_rejected",
            "host_key_rejected",
            "connect_cancelled",
            "other",
        ] {
            let kept = Gate::Denied.explain(error(code), false);
            assert_eq!((kept.code, kept.message.as_str()), (code, "original"));
        }
    }

    #[test]
    fn a_denied_gate_keeps_failures_after_the_host_answered() {
        for code in ["connect_timeout", "host_unreachable"] {
            let kept = Gate::Denied.explain(error(code), true);
            assert_eq!((kept.code, kept.message.as_str()), (code, "original"));
        }
    }

    #[test]
    fn an_open_gate_keeps_every_error() {
        let kept = Gate::Open.explain(error("connect_timeout"), false);
        assert_eq!(
            (kept.code, kept.message.as_str()),
            ("connect_timeout", "original")
        );
    }

    fn io_failure(kind: std::io::ErrorKind) -> anyhow::Error {
        anyhow::Error::from(std::io::Error::from(kind)).context("Host not reachable.")
    }

    #[test]
    fn a_refused_or_reset_connection_was_answered_by_the_host() {
        for kind in [
            std::io::ErrorKind::ConnectionRefused,
            std::io::ErrorKind::ConnectionReset,
            std::io::ErrorKind::ConnectionAborted,
        ] {
            assert!(host_answered(&io_failure(kind)), "{kind:?}");
        }
        for kind in [
            std::io::ErrorKind::TimedOut,
            std::io::ErrorKind::HostUnreachable,
            std::io::ErrorKind::NetworkUnreachable,
            std::io::ErrorKind::PermissionDenied,
        ] {
            assert!(!host_answered(&io_failure(kind)), "{kind:?}");
        }
        assert!(!host_answered(&anyhow::anyhow!("no such host")));
    }

    #[test]
    fn a_reached_host_is_remembered_by_name_and_port() {
        note_reached("Reached-Host.example.", 2222);
        assert!(was_reached("reached-host.example", 2222));
        assert!(!was_reached("reached-host.example", 22));
        assert!(!was_reached("other-host.example", 2222));
    }

    // `android::ANSWER_WAIT`, which exists only on Android.
    const WAIT: Duration = Duration::from_secs(120);

    async fn missing() -> Option<bool> {
        Some(false)
    }

    fn no_request() -> oneshot::Receiver<Option<bool>> {
        panic!("a second request while the dialog is open");
    }

    #[tokio::test(start_paused = true)]
    async fn attempts_during_an_open_dialog_go_on_at_once_without_a_request() {
        let asking = tokio::sync::Mutex::new(Asking::default());
        let (dialog, answer) = oneshot::channel();

        assert_eq!(
            ask_with(&asking, missing, || answer, WAIT).await,
            Gate::Open
        );
        assert!(asking.lock().await.pending.is_some());

        let start = tokio::time::Instant::now();
        assert_eq!(
            ask_with(&asking, missing, no_request, WAIT).await,
            Gate::Open
        );
        assert_eq!(start.elapsed(), Duration::ZERO);
        assert!(asking.lock().await.pending.is_some());

        // The late denial counts, without another dialog.
        dialog.send(Some(false)).unwrap();
        assert_eq!(
            ask_with(&asking, missing, no_request, WAIT).await,
            Gate::Denied
        );
        let state = asking.lock().await;
        assert!(state.pending.is_none());
        assert!(state.last_denial.is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn the_waits_of_concurrent_attempts_do_not_add_up() {
        let asking = tokio::sync::Mutex::new(Asking::default());
        let (_dialog, answer) = oneshot::channel();
        let start = tokio::time::Instant::now();

        let (first, second) = tokio::join!(
            ask_with(&asking, missing, || answer, WAIT),
            ask_with(&asking, missing, no_request, WAIT),
        );
        assert_eq!((first, second), (Gate::Open, Gate::Open));
        assert_eq!(start.elapsed(), WAIT);
    }

    // The first request ends without an answer a second before its wait runs
    // out, and the queued attempt opens the next dialog.
    #[tokio::test(start_paused = true)]
    async fn a_queued_attempt_that_opens_the_next_dialog_waits_only_the_rest() {
        let asking = tokio::sync::Mutex::new(Asking::default());
        let (lost, first) = oneshot::channel();
        tokio::spawn(async move {
            tokio::time::sleep(WAIT - Duration::from_secs(1)).await;
            lost.send(None).unwrap();
        });
        let (_dialog, second) = oneshot::channel();
        let start = tokio::time::Instant::now();

        let (one, two) = tokio::join!(
            ask_with(&asking, missing, || first, WAIT),
            ask_with(&asking, missing, || second, WAIT),
        );
        assert_eq!((one, two), (Gate::Open, Gate::Open));
        assert_eq!(start.elapsed(), WAIT);
        assert!(asking.lock().await.pending.is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancelled_attempt_keeps_the_open_dialog() {
        let asking = tokio::sync::Mutex::new(Asking::default());
        let (_dialog, answer) = oneshot::channel();

        let cancelled = tokio::time::timeout(
            Duration::from_secs(5),
            ask_with(&asking, missing, || answer, WAIT),
        )
        .await;
        assert!(cancelled.is_err());
        assert!(asking.lock().await.pending.is_some());
        assert_eq!(
            ask_with(&asking, missing, no_request, WAIT).await,
            Gate::Open
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_late_grant_a_plugin_error_or_a_lost_request_leads_to_a_new_request() {
        for outcome in [Some(Some(true)), Some(None), None] {
            let asking = tokio::sync::Mutex::new(Asking::default());
            let (dialog, answer) = oneshot::channel();
            assert_eq!(
                ask_with(&asking, missing, || answer, WAIT).await,
                Gate::Open
            );
            match outcome {
                Some(late) => dialog.send(late).unwrap(),
                None => drop(dialog),
            }

            let (again, second) = oneshot::channel();
            again.send(Some(false)).unwrap();
            let requested = std::cell::Cell::new(false);
            let gate = ask_with(
                &asking,
                missing,
                || {
                    requested.set(true);
                    second
                },
                WAIT,
            )
            .await;
            assert!(requested.get(), "{outcome:?}");
            assert_eq!(gate, Gate::Denied, "{outcome:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_denial_answers_the_next_attempts_for_a_moment_without_a_dialog() {
        let asking = tokio::sync::Mutex::new(Asking::default());
        let (dialog, answer) = oneshot::channel();
        dialog.send(Some(false)).unwrap();
        assert_eq!(
            ask_with(&asking, missing, || answer, WAIT).await,
            Gate::Denied
        );
        assert_eq!(
            ask_with(&asking, missing, no_request, WAIT).await,
            Gate::Denied
        );
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_recent_denial_the_next_attempt_asks_again() {
        let asking = tokio::sync::Mutex::new(Asking::default());
        let (dialog, answer) = oneshot::channel();
        dialog.send(Some(false)).unwrap();
        assert_eq!(
            ask_with(&asking, missing, || answer, WAIT).await,
            Gate::Denied
        );

        tokio::time::advance(RECENT_DENIAL).await;
        let (again, second) = oneshot::channel();
        again.send(Some(true)).unwrap();
        let requested = std::cell::Cell::new(false);
        let gate = ask_with(
            &asking,
            missing,
            || {
                requested.set(true);
                second
            },
            WAIT,
        )
        .await;
        assert!(requested.get());
        assert_eq!(gate, Gate::Open);
    }

    #[tokio::test(start_paused = true)]
    async fn a_grant_a_plugin_error_or_a_lost_request_lets_the_attempt_go_on() {
        for outcome in [Some(Some(true)), Some(None), None] {
            let asking = tokio::sync::Mutex::new(Asking::default());
            let (dialog, answer) = oneshot::channel();
            match outcome {
                Some(granted) => dialog.send(granted).unwrap(),
                None => drop(dialog),
            }
            assert_eq!(
                ask_with(&asking, missing, || answer, WAIT).await,
                Gate::Open,
                "{outcome:?}"
            );
            let state = asking.lock().await;
            assert!(
                state.pending.is_none() && state.last_denial.is_none(),
                "{outcome:?}"
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_permission_granted_meanwhile_needs_no_dialog() {
        let asking = tokio::sync::Mutex::new(Asking::default());
        for state in [Some(true), None] {
            let gate = ask_with(&asking, || async move { state }, no_request, WAIT).await;
            assert_eq!(gate, Gate::Open, "{state:?}");
        }
    }
}
