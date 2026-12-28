# Publishing to winget

Roadmap item Z3.11 (winget, train E). The first submission to
[`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs) runs under
the maintainer's GitHub account and token; this page has what it needs.

## The manifests

[`release/winget/0.4.0/`](release/winget/0.4.0/) holds the three manifests
(version, installer, default locale) for release 0.4.0. Their schema is
1.28.0, which the pull request template of `winget-pkgs` asks for (read on
2026-12-23; until then these files said 1.10.0, which is still accepted).
They replace the 0.3.21 manifests, which remain in the Git history.

- **Installer:** the MSI of the release (`InstallerType: wix`,
  `Scope: machine`). The setup EXE and the ZIP are not listed.
- **Identifier:** `ITBrain258.aidevbridge`.
- **Publisher:** the name the MSI and `tauri.conf.json` carry.
- **Codes:** `ProductCode` is the MSI's own, and `AppsAndFeaturesEntries`
  adds the `UpgradeCode`, so that winget can match an installed copy to
  the package. Whether it does, and whether `winget upgrade` finds a new
  version, shows only once the package is in the community source: after
  the install from a local manifest, `winget list --id
  ITBrain258.aidevbridge` and `winget list --name aidevbridge` printed
  nothing.
- **License:** `MIT OR Apache-2.0`, as in `package.json`.

## Checked on 2026-12-28 for 0.4.0

- `winget validate --manifest docs/release/winget/0.4.0` passed with
  winget 1.30.320.
- `winget hash` on the MSI downloaded from the
  [release](https://github.com/ITBrain258/aidevbridge/releases/tag/v0.4.0)
  matched the SHA-256 digest on GitHub and the value in the manifest.
- The MSI property table gives `ProductVersion` `0.4.0`, `ProductCode`
  `{5316CEAC-F3CA-47B9-9C24-A6E9731DAE6B}` and `ALLUSERS` `1`. Its
  manufacturer matches the publisher in the manifest. The upgrade table
  detects the same `UpgradeCode` as 0.3.21.
- The [tag workflow](https://github.com/ITBrain258/aidevbridge/actions/runs/52371790110)
  tested a clean MSI installation and started the app. A winget install
  from these manifests and an in-place upgrade from 0.3.21 remain untested.
  No package was submitted to the community source.

## Checked on 2026-12-24, for 0.3.21

- `winget validate --manifest docs/release/winget/0.3.21` (winget 1.30.320
  on this PC): "Manifest validation succeeded".
- The hash is the SHA-256 of the MSI downloaded from the release, and it
  equals the digest GitHub lists for the asset.
- `ProductCode` `{9A2C3D65-973E-4347-A0C6-5855560F066B}`, `UpgradeCode`,
  `Manufacturer` (`Lukas Hellbach`), `ProductVersion` (`0.3.21`) and
  `ALLUSERS` (`1`, a machine install) were read from the MSI's own
  property table.
- No install on the Windows test host this time. Against 0.3.17, whose
  install test is below, only the version with its URLs, the hash, the
  `ProductCode` and the schema version changed.

## Checked on 2026-12-20, for 0.3.17

- `winget validate --manifest docs/release/winget/0.3.17` (winget 1.30.320
  on this PC): "Manifest validation succeeded".
- On the Windows test host (Windows 11, winget 1.30.320, an administrator
  account over SSH) the app was not installed before the test.
  - Install: `winget settings --enable LocalManifestFiles`, then `winget
    install --manifest <folder> --silent --accept-package-agreements
    --accept-source-agreements`. winget downloaded the MSI from the
    release, reported "Successfully verified installer hash", and installed
    without a window (exit code 0).
  - Afterwards the uninstall entry under `HKLM` was `aidevbridge`, version
    0.3.17, publisher as in the manifest, under the key of the manifest's
    `ProductCode`. `C:\Program Files\aidevbridge` held `aidevbridge.exe`,
    `licenses` and the uninstall shortcut.
- Uninstall:
  - `winget uninstall --manifest <folder> --silent` stopped at the source
    agreements of the `msstore` source. That is a matter of the winget
    client on that machine, not of the manifest; with
    `--accept-source-agreements` it would go on.
  - `msiexec /x <ProductCode> /qn` then removed the app completely: no
    uninstall entry, no folder, no Start menu shortcut.
- Afterwards `LocalManifestFiles` was switched off again, and the scratch
  folder was removed.
- The app was installed silently and not started; an install by hand from
  the README alone, the precondition of Z3.11, is still open.
- `ProductCode` changes with every release (0.3.16 to 0.4.0 all
  differ);
  `UpgradeCode` stays `{94AF4537-041D-51F3-B648-546EBF8B45BD}`.

## Submitting

Steps for the maintainer:

1. Submit after a release, for that release. For a release after 0.4.0,
   let `wingetcreate` write the new manifests from the MSI's URL. It reads
   the hash and the new `ProductCode` itself:
   `wingetcreate update ITBrain258.aidevbridge --version <version> --urls <MSI URL>`.
   The first submission has no package to update yet. Change the version,
   the URL, the hash and the codes in the three files by hand (`winget hash
   <MSI>` gives the hash), or answer `wingetcreate new <MSI URL>` with the
   values above.
2. `winget validate --manifest <folder>`.
3. `wingetcreate submit <folder>`, which signs in through the browser (its
   documentation warns that `--token` may end up in a log), or a pull request
   to `winget-pkgs` under `manifests/i/ITBrain258/aidevbridge/<version>/`.
4. The bot of `winget-pkgs` installs the package in a sandbox and checks
   it. Unsigned installers are common there; whether the checks flag this
   one shows only on the first submission.

After the first package is in, each release needs only step 1 with
`wingetcreate update`, then step 3. `docs/guide/install.md` can name
`winget install ITBrain258.aidevbridge` once the package is live, and not
before.
