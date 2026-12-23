//! Puts keys on the device (spec 2026-10-27 §5.3): generates a new ed25519
//! key, or copies a chosen key file into the app's `.ssh` folder.
//!
//! Needed on Android: there is neither the user's `~/.ssh` nor an ssh-agent,
//! and the file picker gives a `content://` URI that can only be read during
//! that pick. So both ways write a private file and its `.pub` to
//! `paths::ssh_dir()`; `keys::list_keys_in` then lists them like any other
//! key. The desktop calls neither, and `commands::hosts::android_only` refuses
//! both there.
//!
//! An exception to the rule in `keys` that private files are never read: the
//! imported file has to be read, or neither its type could be checked nor its
//! `.pub` derived. The app's own buffers for its content are `Zeroizing`, and
//! the content goes into the new file unchanged. The key decoders keep
//! intermediate buffers of their own, as in `auth::load_key`.

use russh::keys::ssh_key::LineEnding;
use russh::keys::{Algorithm, PrivateKey};
use std::io::Write;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

use super::auth::AuthError;
use super::keys::SshKeyDto;

/// No key file is larger. Guards against a large file picked by mistake, and
/// also bounds the read of a key file at sign-in (`auth::read_key_file`).
pub const MAX_KEY_FILE_BYTES: usize = 64 * 1024;

/// A generated key: the entry for the list and the line for `authorized_keys`
/// on the host.
#[derive(serde::Serialize)]
pub struct GeneratedKeyDto {
    pub key: SshKeyDto,
    pub public_key: String,
}

/// Generates an ed25519 key without a passphrase in `dir`: the app's private
/// storage is open to the app alone, and a passphrase would have to be typed
/// again for every connection. The name is `aidevbridge_ed25519`, with a
/// counter when needed.
pub fn generate_into(dir: &Path, comment: &str) -> Result<GeneratedKeyDto, String> {
    // The comment goes verbatim into the line for `authorized_keys`: a line
    // break in it would make a second line there.
    if comment.chars().any(char::is_control) {
        return Err("the key comment must not contain control characters".to_string());
    }
    let mut key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519)
        .map_err(|error| format!("could not generate a key: {error}"))?;
    key.set_comment(comment);
    let private = key
        .to_openssh(LineEnding::LF)
        .map_err(|error| format!("could not encode the key: {error}"))?;
    let public_key = key
        .public_key()
        .to_openssh()
        .map_err(|error| format!("could not encode the public key: {error}"))?;
    let path = write_pair(dir, "aidevbridge_ed25519", private.as_bytes(), &public_key)?;
    Ok(GeneratedKeyDto {
        key: dto(&path, "ed25519", comment),
        public_key,
    })
}

/// Copies the text of a private key file into `dir`. It takes what the
/// sign-in can load later: the OpenSSH format, also encrypted, and,
/// unencrypted only, the PEM and PuTTY formats `russh` reads. The name is
/// `imported_<type>`, with a counter when needed.
pub fn import_into(dir: &Path, source: &[u8]) -> Result<SshKeyDto, String> {
    if source.len() > MAX_KEY_FILE_BYTES {
        return Err("The file is too large to be a private key".to_string());
    }
    let text = Zeroizing::new(
        std::str::from_utf8(source)
            .map_err(|_| "The file is not a private key".to_string())?
            .to_string(),
    );
    let public = public_key_of(&text)?;
    let key_type = file_safe(&super::keys::short_type(public.algorithm().as_str()));
    let public_key = public
        .to_openssh()
        .map_err(|error| format!("could not encode the public key: {error}"))?;
    let comment = public.comment().as_str_lossy().to_string();
    let path = write_pair(
        dir,
        &format!("imported_{key_type}"),
        text.as_bytes(),
        &public_key,
    )?;
    Ok(dto(&path, &key_type, &comment))
}

/// The type goes into the file name. An unknown algorithm is named whatever
/// the file says (`name@domain`, any ASCII, also `/` and `..`); without this
/// replacement a crafted file would land outside `dir`.
fn file_safe(key_type: &str) -> String {
    key_type
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// The public key of a private key file. The OpenSSH format carries it in
/// plain text even when encrypted; the PEM formats only in the encrypted
/// part, so they are refused when encrypted. An encrypted PuTTY file carries
/// it in plain text too, but is refused all the same, with its own hint:
/// `ssh-keygen` cannot read PuTTY files. Whether a file is encrypted is
/// decided as at sign-in (`auth::decode_key_source`).
fn public_key_of(text: &str) -> Result<russh::keys::PublicKey, String> {
    if let Ok(key) = PrivateKey::from_openssh(text) {
        return Ok(key.public_key().clone());
    }
    match super::auth::decode_key_source(text, None) {
        Ok(key) => Ok(key.public_key().clone()),
        Err(AuthError::PassphraseRequired)
            if text.trim_start().starts_with("PuTTY-User-Key-File-") =>
        {
            Err(
                "This key is encrypted in the PuTTY format; in PuTTYgen, use Conversions > \
                 Export OpenSSH key (force new file format) first"
                    .to_string(),
            )
        }
        Err(AuthError::PassphraseRequired | AuthError::LegacyPemUnreadable) => Err(
            "This key is encrypted in a PEM format; convert it with `ssh-keygen -p -f <file>` first"
                .to_string(),
        ),
        Err(_) => Err("The file is not a private key".to_string()),
    }
}

fn dto(path: &Path, key_type: &str, comment: &str) -> SshKeyDto {
    SshKeyDto {
        path: path.to_string_lossy().to_string(),
        file_name: path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default(),
        key_type: key_type.to_string(),
        comment: comment.to_string(),
    }
}

/// Writes the private file (on Unix readable by its owner only) and its
/// `.pub` under the first free name `stem`, `stem_2`, ... A name whose `.pub`
/// already exists is skipped, and `create_new` never overwrites a private
/// file.
fn write_pair(
    dir: &Path,
    stem: &str,
    private: &[u8],
    public_line: &str,
) -> Result<PathBuf, String> {
    create_private_dir(dir)?;
    for n in 1..=99u32 {
        let name = if n == 1 {
            stem.to_string()
        } else {
            format!("{stem}_{n}")
        };
        let private_path = dir.join(&name);
        let public_path = dir.join(format!("{name}.pub"));
        if public_path.exists() {
            continue;
        }
        let mut file = match open_new_private(&private_path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "could not write {}: {error}",
                    private_path.display()
                ))
            }
        };
        let written = file
            .write_all(private)
            .and_then(|()| file.sync_all())
            .and_then(|()| std::fs::write(&public_path, format!("{}\n", public_line.trim_end())));
        if let Err(error) = written {
            let _ = std::fs::remove_file(&private_path);
            let _ = std::fs::remove_file(&public_path);
            return Err(format!(
                "could not write {}: {error}",
                private_path.display()
            ));
        }
        return Ok(private_path);
    }
    Err(format!("no free file name for {stem} in {}", dir.display()))
}

fn create_private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|error| format!("could not create {}: {error}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn open_new_private(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::keys::list_keys_in;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ab_key_files_{name}"));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn a_generated_key_lands_in_the_list_and_loads_without_passphrase() {
        let d = tmpdir("generate");
        let generated = generate_into(&d, "aidevbridge@phone").unwrap();
        assert_eq!(generated.key.file_name, "aidevbridge_ed25519");
        assert_eq!(generated.key.key_type, "ed25519");
        assert!(generated.public_key.starts_with("ssh-ed25519 "));
        assert!(generated.public_key.ends_with(" aidevbridge@phone"));
        let listed = list_keys_in(&d);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].path, generated.key.path);
        let text = std::fs::read_to_string(&generated.key.path).unwrap();
        assert!(russh::keys::decode_secret_key(&text, None).is_ok());
    }

    #[test]
    fn a_second_key_gets_the_next_free_name_and_nothing_is_overwritten() {
        let d = tmpdir("second");
        let first = generate_into(&d, "a").unwrap();
        let first_text = std::fs::read_to_string(&first.key.path).unwrap();
        let second = generate_into(&d, "b").unwrap();
        assert_eq!(second.key.file_name, "aidevbridge_ed25519_2");
        assert_eq!(
            std::fs::read_to_string(&first.key.path).unwrap(),
            first_text
        );
        assert_eq!(list_keys_in(&d).len(), 2);
    }

    #[test]
    fn an_imported_key_keeps_its_bytes_and_gets_a_derived_pub_file() {
        let source_dir = tmpdir("import_source");
        let generated = generate_into(&source_dir, "u@pc").unwrap();
        let bytes = std::fs::read(&generated.key.path).unwrap();
        let d = tmpdir("import");
        let imported = import_into(&d, &bytes).unwrap();
        assert_eq!(imported.file_name, "imported_ed25519");
        assert_eq!(imported.comment, "u@pc");
        assert_eq!(std::fs::read(&imported.path).unwrap(), bytes);
        let public = std::fs::read_to_string(d.join("imported_ed25519.pub")).unwrap();
        assert_eq!(public.trim_end(), generated.public_key);
    }

    #[test]
    fn an_encrypted_openssh_key_is_accepted_without_its_passphrase() {
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let encrypted = key.encrypt(&mut rand::rng(), "secret").unwrap();
        let text = encrypted.to_openssh(LineEnding::LF).unwrap();
        let d = tmpdir("encrypted");
        let imported = import_into(&d, text.as_bytes()).unwrap();
        assert_eq!(imported.key_type, "ed25519");
        let loaded = std::fs::read_to_string(&imported.path).unwrap();
        assert!(russh::keys::decode_secret_key(&loaded, Some("secret")).is_ok());
    }

    /// An encrypted key file without its public key in plain text, or in a
    /// format `import_into` does not take encrypted, is refused with the hint
    /// for its format, as at sign-in, and not called "not a private key".
    #[test]
    fn an_encrypted_pem_or_putty_key_is_refused_with_the_hint_for_its_format() {
        let legacy_pem = include_str!(
            "../../tests/fixtures/rsa-signing/test-only-rsa2048-legacy-pem-aes128cbc.pem"
        );
        let pem_hint =
            "This key is encrypted in a PEM format; convert it with `ssh-keygen -p -f <file>` first";
        let putty_hint =
            "This key is encrypted in the PuTTY format; in PuTTYgen, use Conversions > \
             Export OpenSSH key (force new file format) first";
        let d = tmpdir("encrypted_formats");
        for (name, source, hint) in [
            (
                "pkcs8",
                include_str!("../../tests/fixtures/rsa-signing/russh-rsa-pkcs8-encrypted.pem"),
                pem_hint,
            ),
            ("legacy pem", legacy_pem, pem_hint),
            (
                "legacy pem with a cipher russh cannot read",
                &legacy_pem.replace("AES-128-CBC", "DES-EDE3-CBC"),
                pem_hint,
            ),
            (
                "putty v2",
                include_str!("../../tests/fixtures/rsa-signing/rsa3072-putty-v2-encrypted.ppk"),
                putty_hint,
            ),
            (
                "putty v3",
                include_str!("../../tests/fixtures/rsa-signing/rsa3072-putty-v3-encrypted.ppk"),
                putty_hint,
            ),
        ] {
            assert_eq!(
                import_into(&d, source.as_bytes()).err().as_deref(),
                Some(hint),
                "{name}"
            );
        }
        assert!(!d.exists() || std::fs::read_dir(&d).unwrap().next().is_none());
    }

    #[test]
    fn an_unknown_algorithm_name_cannot_leave_the_directory() {
        use russh::keys::ssh_key::private::{KeypairData, OpaqueKeypair};
        use russh::keys::ssh_key::public::OpaquePublicKey;
        use russh::keys::ssh_key::AlgorithmName;
        let algorithm = Algorithm::Other(AlgorithmName::new("x/../../escape@b").unwrap());
        let public = OpaquePublicKey::new(vec![1, 2, 3], algorithm);
        let key = PrivateKey::new(
            KeypairData::Other(OpaqueKeypair::new(vec![4, 5, 6], public)),
            "c",
        )
        .unwrap();
        let text = key.to_openssh(LineEnding::LF).unwrap();
        let root = tmpdir("unknown_algorithm");
        let d = root.join("ssh");
        let imported = import_into(&d, text.as_bytes()).unwrap();
        assert_eq!(imported.file_name, "imported_x_______escape_b");
        assert_eq!(Path::new(&imported.path).parent(), Some(d.as_path()));
        let names: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, ["ssh"]);
    }

    #[test]
    fn anything_else_is_refused_and_leaves_no_file() {
        let d = tmpdir("refused");
        for source in [
            &b"ssh-ed25519 AAAA public only"[..],
            b"hello",
            &[0xff, 0xfe, 0x00],
        ] {
            assert!(import_into(&d, source).is_err());
        }
        assert!(import_into(&d, &vec![b'a'; MAX_KEY_FILE_BYTES + 1]).is_err());
        assert!(!d.exists() || std::fs::read_dir(&d).unwrap().next().is_none());
    }

    /// The comment goes verbatim into the line for `authorized_keys`.
    #[test]
    fn a_comment_with_a_line_break_is_refused_and_leaves_no_file() {
        let d = tmpdir("comment");
        for comment in ["a\nssh-ed25519 AAAA second", "a\rb", "a\u{0}b"] {
            assert!(generate_into(&d, comment).is_err());
        }
        assert!(!d.exists() || std::fs::read_dir(&d).unwrap().next().is_none());
    }
}
