// In rand 0.10, `random_range` lives in the blanket trait `RngExt`: it is
// implemented for every `R: Rng`, but cannot be called without importing the
// trait. This import only brings the method into scope; the public signature
// stays `impl rand::Rng`.
use rand::RngExt as _;

/// Creates `ab_<6-hex>`. Only `[a-z0-9_]`, so that tmux's silent replacement
/// of characters (spec 2026-07-25, V13) can never apply.
pub fn new_session_name(rng: &mut impl rand::Rng) -> String {
    let n: u32 = rng.random_range(0..0x100_0000);
    format!("ab_{n:06x}")
}

/// The characters allowed in a session name the user CHOOSES: `A-Z`, `a-z`,
/// `0-9`, space, `_` and `-`.
///
/// An ALLOWLIST, and that is the whole point. A denylist built from spec
/// 2026-07-25, V13 ("`.` and `:` are replaced, `#{…}` is refused") does not
/// hold. Measured on the VM (tmux 3.4, each name created and read back with
/// `#{session_name}`):
///
/// | typed | stored |
/// |---|---|
/// | `zzr2#H` | `zzr2test-vm`, the VM's host name |
/// | `zzr4##` | `zzr4#` |
/// | `zzqa#{x}` | `zzqa` |
/// | `zzs1#(touch /tmp/…)` | `zzs1`, **and the file existed afterwards** |
///
/// So on 3.4, `#{…}` is NOT refused but silently expanded; `#S`, `#H`, `#W`
/// and `##` are further format syntax that a denylist with `#{` does not
/// know; and `#(…)` runs a command on the host. That does not break
/// `remote::build` (the transport holds, spec 2026-07-25 §8.2): tmux expands
/// the name itself. But it ends the promise that a session name is only a
/// name.
///
/// A second measurement makes the list this narrow: a `$` creates a session
/// this application can neither open nor end. tmux stores `$zznew` as
/// `\$zznew`; neither `attach -t '$zznew'` nor the `=` form finds it. Only the
/// internal session ID would reach it, and this application never learns it.
///
/// **Umlauts and other non-ASCII characters are left out on purpose**, even
/// though they survive on 3.4: the preflight accepts tmux >= 3.0, and 3.3a
/// mangles them. A name that differs with the server version is exactly the
/// silent surprise this check is there to prevent. The price, paid on
/// purpose: a name with an umlaut or an accent has to be spelled in ASCII.
pub fn session_name_is_acceptable(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '_' || c == '-')
}

/// The sentence that NAMES the rule instead of only refusing. It lives here
/// and not in `commands.rs`, so that the rule and its explanation cannot
/// drift apart.
pub const SESSION_NAME_RULE: &str =
    "a session name may only contain letters A-Z a-z, digits, spaces, '_' and '-'";

#[cfg(test)]
mod tests {
    use super::*;
    use rand::SeedableRng;

    #[test]
    fn name_matches_required_shape() {
        let mut rng = rand::rngs::StdRng::seed_from_u64(1);
        for _ in 0..100 {
            let n = new_session_name(&mut rng);
            assert!(n.starts_with("ab_"));
            assert_eq!(n.len(), 9);
            assert!(n
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'));
        }
    }

    #[test]
    fn generated_names_pass_the_rule_for_typed_names() {
        // Otherwise one system would have two ideas of a name: the one the
        // application creates and the one it accepts.
        let mut rng = rand::rngs::StdRng::seed_from_u64(3);
        for _ in 0..100 {
            assert!(session_name_is_acceptable(&new_session_name(&mut rng)));
        }
    }

    #[test]
    fn the_rule_rejects_every_measured_hostile_form() {
        // The `#` and `$` forms were measured on the VM (see the doc
        // comment), the `.`, `:` and non-ASCII forms are spec 2026-07-25,
        // V13; an empty string is no name at all.
        for hostile in [
            "zzr2#H",                   // -> the VM's host name
            "zzr4##",                   // -> "zzr4#"
            "zzqa#{x}",                 // -> "zzqa"
            "zzs1#(touch /tmp/beweis)", // -> runs a command
            "$zznew",                   // -> can no longer be addressed
            "mit.punkt",                // -> tmux replaces it silently (V13)
            "mit:doppelpunkt",          // -> the same
            "b\u{00fc}ro",              // -> differs with the server version
            "",                         // -> empty is no name
        ] {
            assert!(
                !session_name_is_acceptable(hostile),
                "haette abgelehnt werden muessen: {hostile:?}"
            );
        }
    }

    #[test]
    fn the_rule_accepts_the_forms_a_user_would_actually_type() {
        for ok in ["deploy", "Build 2", "feature-x", "log_tail", "abc123"] {
            assert!(
                session_name_is_acceptable(ok),
                "haette gelten muessen: {ok:?}"
            );
        }
    }

    #[test]
    fn name_never_contains_tmux_hostile_characters() {
        let mut rng = rand::rngs::StdRng::seed_from_u64(7);
        for _ in 0..100 {
            let n = new_session_name(&mut rng);
            // tmux silently replaces '.' and ':' with '_' (spec V13)
            assert!(!n.contains('.') && !n.contains(':'));
        }
    }
}
