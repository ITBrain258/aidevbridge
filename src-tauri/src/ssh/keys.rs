//! Lists the usable SSH keys in a directory (usually `~/.ssh`). A binding
//! rule: ONLY `.pub` files are opened. The private path is checked with
//! `Path::exists()` alone and never read: building a list is no reason to
//! touch key material. The tests never touch the user's `~/.ssh/known_hosts`,
//! and the product path holds itself to the same standard here. The test
//! `ein_unlesbarer_privater_schluessel_laesst_die_liste_stehen` checks part of
//! this: the list does not depend on the private file's content.

use std::path::Path;

/// A usable key found in a directory: a `.pub` file WITH an existing private
/// counterpart (see `list_keys_in`).
///
/// `serde::Serialize` (like `ssh::config_parser::SshConfigHost`):
/// `list_ssh_keys` and the Android key commands hand this type to the WebView
/// as a `#[tauri::command]` result, and Tauri's IPC needs `Serialize` for
/// every return type (`IpcResponse`).
#[derive(serde::Serialize)]
pub struct SshKeyDto {
    /// Path of the PRIVATE file, the value `HostSpecDto::key_path` expects.
    /// `list_keys_in` only checks that it exists and never reads it.
    pub path: String,
    pub file_name: String,
    pub key_type: String,
    pub comment: String,
}

/// The rank for sorting: `ed25519` before `ecdsa` before `rsa` before
/// everything else. On purpose NOT the order OpenSSH itself documents: the
/// aim is that the strongest key present is preselected in the form's key
/// menu (`src/views/host-form.ts`). The ssh-agent fallback (an empty key
/// field) needs administrator rights on Windows 11 to start the service,
/// which is disabled there by default, and a good suggestion avoids exactly
/// that trap.
fn type_rank(key_type: &str) -> u8 {
    match key_type {
        "ed25519" => 0,
        "ecdsa" => 1,
        "rsa" => 2,
        _ => 3,
    }
}

/// Reads the short type from the OpenSSH prefix of the `.pub` line
/// (`ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256` and so on). Unknown
/// prefixes keep their raw value: better an unexpected string in the list
/// than a line silently dropped. Also used for the names of imported keys
/// (`key_files::import_into`).
pub(crate) fn short_type(prefix: &str) -> String {
    match prefix {
        "ssh-ed25519" => "ed25519".to_string(),
        "ssh-rsa" => "rsa".to_string(),
        p if p.starts_with("ecdsa-sha2-") => "ecdsa".to_string(),
        other => other.to_string(),
    }
}

/// Builds a `SshKeyDto` from a `.pub` file when (a) its first line splits
/// into at least type and key value AND (b) the private counterpart exists.
/// The private path is checked ONLY with `Path::exists()`: apart from
/// `pub_path`, this function opens no file.
fn read_pub_entry(pub_path: &Path, private_path: &Path, file_name: &str) -> Option<SshKeyDto> {
    if !private_path.exists() {
        return None;
    }
    let content = std::fs::read_to_string(pub_path).ok()?;
    let first_line = content.lines().next()?;
    let mut fields = first_line.split_whitespace();
    let prefix = fields.next()?;
    fields.next()?; // the base64 key value itself, not needed here
    let comment = fields.next().unwrap_or("").to_string();

    Some(SshKeyDto {
        path: private_path.to_string_lossy().to_string(),
        file_name: file_name.to_string(),
        key_type: short_type(prefix),
        comment,
    })
}

/// Lists all usable keys in `dir`. "Usable" means a `.pub` file WITH an
/// existing private counterpart. A directory that does not exist or cannot be
/// read gives an empty list, not an error for the caller
/// (`commands::list_ssh_keys`): a fresh system without `~/.ssh` is the normal
/// case, not the exception.
pub fn list_keys_in(dir: &Path) -> Vec<SshKeyDto> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };

    let mut keys: Vec<SshKeyDto> = entries
        .flatten()
        .filter_map(|entry| {
            let pub_path = entry.path();
            let file_name = pub_path.file_name()?.to_str()?;
            let base_name = file_name.strip_suffix(".pub")?;
            let private_path = dir.join(base_name);
            read_pub_entry(&pub_path, &private_path, base_name)
        })
        .collect();

    keys.sort_by(|a, b| {
        type_rank(&a.key_type)
            .cmp(&type_rank(&b.key_type))
            .then_with(|| a.file_name.cmp(&b.file_name))
    });

    keys
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tmpdir(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("ab_keys_{name}"));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write(dir: &std::path::Path, name: &str, content: &str) {
        let mut f = std::fs::File::create(dir.join(name)).unwrap();
        f.write_all(content.as_bytes()).unwrap();
    }

    const PUB_ED: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAD1+Ea/eX8XGszB1Ee5udPD85hQSr6XBZCh4YIzFLng u@test-pc\n";

    #[test]
    fn liest_typ_und_kommentar_aus_der_pub_datei() {
        let d = tmpdir("typ");
        write(&d, "id_ed25519.pub", PUB_ED);
        write(&d, "id_ed25519", "PRIVAT-DARF-NIE-GELESEN-WERDEN");
        let keys = list_keys_in(&d);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].file_name, "id_ed25519");
        assert_eq!(keys[0].key_type, "ed25519");
        assert_eq!(keys[0].comment, "u@test-pc");
    }

    #[test]
    fn eine_pub_datei_ohne_privaten_gegenpart_erscheint_nicht() {
        let d = tmpdir("verwaist");
        write(&d, "verwaist.pub", PUB_ED);
        assert!(
            list_keys_in(&d).is_empty(),
            "eine .pub ohne zugehoerige private Datei ist kein benutzbarer Schluessel"
        );
    }

    #[test]
    fn ein_unlesbarer_privater_schluessel_laesst_die_liste_stehen() {
        // The private file is on purpose not a valid key: an implementation
        // that opened and parsed it, and dropped keys it cannot read, would
        // fail here. This test cannot show that the file is never opened.
        let d = tmpdir("unlesbar");
        write(&d, "id_rsa.pub", "ssh-rsa AAAAB3NzaC1yc2EAAAA kommentar\n");
        write(&d, "id_rsa", "\u{0}\u{0}KEIN GUELTIGER SCHLUESSEL\u{0}");
        let keys = list_keys_in(&d);
        assert_eq!(
            keys.len(),
            1,
            "die Liste haengt nicht am Inhalt der privaten Datei"
        );
        assert_eq!(keys[0].key_type, "rsa");
    }

    #[test]
    fn sortiert_ed25519_vor_ecdsa_vor_rsa() {
        // On purpose NOT the order OpenSSH documents (see `type_rank`).
        let d = tmpdir("reihenfolge");
        for (n, t) in [
            ("id_rsa", "ssh-rsa"),
            ("id_ed25519", "ssh-ed25519"),
            ("id_ecdsa", "ecdsa-sha2-nistp256"),
        ] {
            write(&d, &format!("{n}.pub"), &format!("{t} AAAAB3Nz k\n"));
            write(&d, n, "x");
        }
        let names: Vec<_> = list_keys_in(&d).into_iter().map(|k| k.file_name).collect();
        assert_eq!(names, vec!["id_ed25519", "id_ecdsa", "id_rsa"]);
    }
}
