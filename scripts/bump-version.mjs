// scripts/bump-version.mjs -- usage: npm run bump 0.1.1
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setSelectionVersion, WINDOWS_SELECTION } from "./release-version.mjs";

// Five files carry the version. npm writes the first two itself, cargo the
// last; this script replaces the two in the middle by regex. It also sets the
// version of the own package in the Windows license selection (eight places,
// setSelectionVersion); `npm run licenses:derive` derives macOS and Android
// from it. `node scripts/release-version.mjs` lists what is still missing
// after that.
const PACKAGE_JSON = "package.json";
const PACKAGE_LOCK = "package-lock.json";
const TAURI_CONF = "src-tauri/tauri.conf.json";
const CARGO_TOML = "src-tauri/Cargo.toml";
const CARGO_LOCK = "Cargo.lock";
const FILES = [PACKAGE_JSON, PACKAGE_LOCK, TAURI_CONF, CARGO_TOML, CARGO_LOCK, WINDOWS_SELECTION];

const CONF_VERSION = /"version": "[^"]+"/;
const CARGO_VERSION = /^version = "[^"]+"/m;

/** The number of matches of `pattern` in `text`, with or without the g flag. */
function countMatches(text, pattern) {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return (text.match(new RegExp(pattern.source, flags)) ?? []).length;
}

/** `text` as a literal part of a regular expression. */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Does `lockText` (a Cargo.lock) give the package `crateName` exactly the
 * version `version`? Name and version enter the expression escaped: a dot in
 * the version matches only a dot, not any character.
 */
export function cargoLockHasVersion(lockText, crateName, version) {
  const entry = new RegExp(
    `^name = "${escapeRegExp(crateName)}"\\r?\\nversion = "${escapeRegExp(version)}"`,
    "m",
  );
  return entry.test(lockText);
}

function main() {
  const version = process.argv[2];
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
    console.error("Aufruf: node scripts/bump-version.mjs <major.minor.patch>");
    process.exit(1);
  }

  // A snapshot of ALL six files before the first write. If any step below
  // fails, every file goes back to this state, so no half-bumped tree is left,
  // whichever step breaks.
  const before = new Map(FILES.map((file) => [file, readFileSync(file, "utf8")]));
  function restoreAll() {
    for (const [file, text] of before) writeFileSync(file, text);
  }

  // 1. Check first, write nothing. No match would be a silently skipped field
  //    (after the key was renamed, say), more than one a replacement at an
  //    unknown place -- both abort here.
  /** @type {Array<[string, RegExp]>} */
  const versionFields = [
    [TAURI_CONF, CONF_VERSION],
    [CARGO_TOML, CARGO_VERSION],
  ];
  for (const [file, pattern] of versionFields) {
    const count = countMatches(before.get(file), pattern);
    if (count !== 1) {
      console.error(
        `${file}: erwartet genau einen Treffer fuer ${pattern}, gefunden: ${count}. Abgebrochen, nichts geschrieben.`,
      );
      process.exit(1);
    }
  }

  // The package name from Cargo.toml, so that the Cargo.lock check below
  // survives a rename of the crate.
  const crateName = /^name = "([^"]+)"/m.exec(before.get(CARGO_TOML))?.[1];
  if (!crateName) {
    console.error(`${CARGO_TOML}: kein Paketname gefunden. Abgebrochen, nichts geschrieben.`);
    process.exit(1);
  }

  // The Windows selection is at the current version from package.json;
  // setSelectionVersion throws if it is not, or if a place has an unknown
  // form. Only computed here; it is written below.
  const previous = JSON.parse(before.get(PACKAGE_JSON)).version;
  let selection;
  try {
    selection = setSelectionVersion(before.get(WINDOWS_SELECTION), crateName, previous, version);
  } catch (err) {
    console.error(`${WINDOWS_SELECTION}: ${err.message}. Abgebrochen, nichts geschrieben.`);
    process.exit(1);
  }

  // 2. Then write, in dependency order: `cargo update` reads the version from
  //    Cargo.toml and writes it into Cargo.lock. So it has to run AFTER the
  //    replacement in Cargo.toml, or Cargo.lock stays at the old version and
  //    `cargo test --locked` fails.
  try {
    execSync(`npm version ${version} --no-git-tag-version --allow-same-version`, { stdio: "inherit" });
    writeFileSync(TAURI_CONF, before.get(TAURI_CONF).replace(CONF_VERSION, `"version": "${version}"`));
    writeFileSync(CARGO_TOML, before.get(CARGO_TOML).replace(CARGO_VERSION, `version = "${version}"`));
    execSync("cargo update --workspace --offline", { stdio: "inherit", cwd: "src-tauri" });

    // 3. Cross-check: is the new version really in Cargo.lock?
    if (!cargoLockHasVersion(readFileSync(CARGO_LOCK, "utf8"), crateName, version)) {
      throw new Error(`${CARGO_LOCK} traegt fuer ${crateName} nicht die Version ${version}`);
    }
    writeFileSync(WINDOWS_SELECTION, selection);
  } catch (err) {
    restoreAll();
    console.error(`Bump abgebrochen, alle sechs Dateien zurueckgesetzt: ${err.message}`);
    process.exit(1);
  }

  console.log(
    `Version ${version} in fuenf Dateien und der Windows-Lizenzauswahl gesetzt. ` +
      "Was noch fehlt, listet: node scripts/release-version.mjs",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
