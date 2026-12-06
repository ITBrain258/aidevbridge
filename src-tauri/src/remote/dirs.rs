//! Eine Ebene Unterverzeichnisse auf dem entfernten Rechner: das Fernskript
//! und die Auswertung seiner Ausgabe. Beides ohne SSH, ohne Tauri und ohne
//! Zustand -- deshalb hier und nicht in `commands.rs`.

/// Warum eine Ebene nicht gelesen werden konnte.
///
/// Drei unterschiedene Faelle statt eines: "kein Leserecht" ist auf einer
/// fremden VM der Normalfall und darf den Baum nicht abbrechen, waehrend
/// "gibt es nicht" den gespeicherten Pfad entwertet (Spec §6).
///
/// [`ListError::Failed`] ist bewusst KEIN vierter Grund, sondern das
/// Eingestaendnis, keinen zu kennen. Ohne ihn landete jede kuenftige,
/// hier noch unbekannte Antwort des Skripts bei `PermissionDenied` -- der
/// harmlosesten der drei Diagnosen, und damit derjenigen, die am
/// gruendlichsten in die Irre fuehrt.
#[derive(Debug)]
pub enum ListError {
    NotFound,
    NotADirectory,
    PermissionDenied,
    Failed,
}

/// Die Meldung ist ein MASCHINENLESBARES Kuerzel, keine Prosa: der
/// `#[tauri::command]` gibt sie als `Err(String)` an den WebView, und der
/// Baum muss die Faelle dort auseinanderhalten koennen, um den betroffenen
/// Knoten zu beschriften, ohne den Rest abzubrechen. Genau diese vier
/// Kuerzel sind die Werte, die `DirNode.error` im Frontend annimmt; die
/// uebersetzte Anzeige entsteht dort aus `en.json`.
///
/// Warum die Trennung scharf sein MUSS: derselbe `Err(String)` traegt auch
/// Prosa -- `"host not connected"` aus `list_directories_impl` und jeden
/// beliebigen Transportfehler. Nur solange die bekannten Kuerzel
/// ausschliesslich aus diesem `impl` stammen, kann das Frontend die beiden
/// Kanaele auseinanderhalten.
impl std::fmt::Display for ListError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            ListError::NotFound => "notfound",
            ListError::NotADirectory => "notdir",
            ListError::PermissionDenied => "denied",
            ListError::Failed => "failed",
        })
    }
}

/// Eine gelesene Ebene: der tatsaechlich aufgeloeste Pfad und die Namen
/// (nicht Pfade) der Untereintraege.
#[derive(Debug)]
pub struct Listing {
    pub path: String,
    pub entries: Vec<String>,
}

/// Das Fernskript. Der Pfad kommt als `$1` an -- als Positionsargument,
/// niemals in die Kommandozeile eingesetzt. `remote::build` kodiert es
/// zusaetzlich base64, ein Verzeichnisname kann also weder aus seinen
/// Anfuehrungszeichen ausbrechen noch als Option gelesen werden.
///
/// Leeres `$1` bedeutet Heimatverzeichnis (Spec §3.3): dieses Projekt
/// loest Tilden nirgends auf, und jeder andere Pfad muss absolut sein
/// (Gesamtspec §8.2, an der Command-Grenze per `is_acceptable_remote_path`
/// geprueft) -- ohne diese Aufloesung muesste der Baum bei `/` beginnen.
///
/// Bewusst POSIX statt `find -printf` (GNU): der Preflight prueft GNU-find
/// nicht, und ein Skript, das auf einer schlanken VM still nichts liefert,
/// waere schlimmer als eines, das eine Schleife braucht.
///
/// Der Pfad steht AUSSCHLIESSLICH geklammert (`${d}`), nirgends als
/// blankes `$d`. `das_skript_setzt_den_pfad_nie_in_die_kommandozeile_ein`
/// besteht darauf (`!contains("$d")`) -- wer hier "vereinfacht", macht
/// jenen Test rot. Die Klammern sind in POSIX bedeutungsgleich; sie sind
/// eine SCHREIBREGEL, deren Nutzen darin liegt, dass jede Verwendung des
/// Pfades an einer Stelle steht, die die Zusicherung sieht.
///
/// Bekannte Grenze: ein Verzeichnisname MIT ZEILENUMBRUCH bricht das
/// zeilenweise Protokoll. Nicht abgefangen -- kein realer Fall bekannt,
/// und ein laengenpraefigiertes Protokoll waere hier deutlich mehr
/// Maschinerie als Nutzen.
pub fn script() -> &'static str {
    r#"d=$1
[ -n "${d}" ] || d=$HOME
if [ ! -e "${d}" ]; then printf 'ERR notfound\n'; exit 0; fi
if [ ! -d "${d}" ]; then printf 'ERR notdir\n'; exit 0; fi
if [ ! -r "${d}" ] || [ ! -x "${d}" ]; then printf 'ERR denied\n'; exit 0; fi
cd -- "${d}" || { printf 'ERR denied\n'; exit 0; }
printf 'OK %s\n' "$(pwd)"
for e in ./* ./.*; do
  [ -d "$e" ] || continue
  b=${e#./}
  case "$b" in .|..) continue;; esac
  printf '%s\n' "$b"
done
"#
}

/// Wertet die Ausgabe von [`script`] aus.
///
/// Nur die drei BEKANNTEN Kuerzel werden einem Grund zugeordnet. Alles
/// andere -- eine kuenftige `ERR`-Art ebenso wie eine Ausgabe ohne
/// verwertbare Kopfzeile (leerer Datenstrom: das Skript ist gar nicht
/// gelaufen) -- faellt auf [`ListError::Failed`]. Es waere nicht ehrlicher,
/// sondern nur beruhigender, dafuer einen der drei Gruende zu behaupten.
///
/// Blank lines before the head are skipped: a shell that prints empty lines
/// on every SSH command puts them there, and they cannot be taken for an
/// answer. Text before the head still leaves no readable answer.
pub fn parse(stdout: &str) -> Result<Listing, ListError> {
    let mut lines = stdout.lines().skip_while(|line| line.trim().is_empty());
    let head = lines.next().unwrap_or_default();
    if let Some(kind) = head.strip_prefix("ERR ") {
        return Err(match kind.trim() {
            "notfound" => ListError::NotFound,
            "notdir" => ListError::NotADirectory,
            "denied" => ListError::PermissionDenied,
            _ => ListError::Failed,
        });
    }
    let path = head
        .strip_prefix("OK ")
        .ok_or(ListError::Failed)?
        .to_string();
    Ok(Listing {
        path,
        // H6/H9: eine Zeile mit einem Steuerzeichen (NUL, ESC, ...)
        // kann in diesem zeilenweisen Protokoll nur von einem manipulierten
        // oder kaputten Fernaufruf stammen -- sie wird verworfen, statt roh
        // an das Frontend (und von dort potenziell weiter in eine
        // `remote::build`-Zeile, siehe `commands::list_directories_impl`)
        // durchgereicht zu werden. Die uebrigen Zeilen bleiben erhalten: ein
        // einzelner kaputter Eintrag darf die ganze Listung nicht verwerfen.
        entries: lines
            .filter(|l| !l.is_empty() && !l.chars().any(|c| c.is_control()))
            .map(str::to_string)
            .collect(),
    })
}

// ---------------------------------------------------------------------
// Einen Ordner anlegen (Spec 2026-12-06 §2): Namensregel, Fernskript und
// die Auswertung seiner einen Antwortzeile.
// ---------------------------------------------------------------------

/// Warum ein Ordner nicht angelegt wurde.
///
/// Wie bei [`ListError`] ist die Meldung ein Kuerzel, keine Prosa: der
/// Dialog haengt an jedes einen eigenen Satz und trennt sie so von der Prosa
/// eines Transportfehlers, die durch dasselbe `Err(String)` reist.
///
/// [`CreateError::OutcomeUnknown`] steht fuer jede Antwort, die weder `OK`
/// noch ein bekanntes `ERR` ist. Anders als beim Lesen waere "gescheitert"
/// hier eine Behauptung: eine Shell, die vor dem Skript Text ausgibt, macht
/// die Antwort unlesbar, auch wenn `mkdir` gelang.
#[derive(Debug, PartialEq, Eq)]
pub enum CreateError {
    Exists,
    PermissionDenied,
    NotFound,
    NotADirectory,
    Failed,
    OutcomeUnknown,
}

impl std::fmt::Display for CreateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            CreateError::Exists => "exists",
            CreateError::PermissionDenied => "denied",
            CreateError::NotFound => "notfound",
            CreateError::NotADirectory => "notdir",
            CreateError::Failed => "failed",
            CreateError::OutcomeUnknown => "outcome_unknown",
        })
    }
}

/// Laengster Ordnername in Bytes. Die Grenze der gaengigen Dateisysteme
/// (`NAME_MAX`); ein laengerer Name scheiterte erst auf dem Host und kaeme
/// als "failed" ohne Grund zurueck.
pub const FOLDER_NAME_MAX_BYTES: usize = 255;

/// Weshalb `name` kein Ordnername fuer [`create_script`] ist, oder `None`.
///
/// Erwartet den schon getrimmten Namen. Die Regel steht ein zweites Mal im
/// Dialog (`folderNameProblem` in `src/state/dir-tree.ts`), damit die
/// Meldung am Feld steht, bevor etwas zum Host geht; hier steht sie, weil
/// das Frontend kein Vertrauensanker ist. Beide Seiten pruefen dieselbe
/// Tabelle von Faellen.
///
/// Abgelehnt wird nur, was kein einzelnes Glied ist oder nachweislich
/// scheitert. Alles andere bleibt erlaubt und wird nicht ersetzt:
/// Leerzeichen, Umlaute, ein fuehrender Strich oder Punkt, `#`, `$`.
///
/// Ein `;` am Ende waere als Ordner moeglich. tmux liest ein Argument, das
/// so endet, aber als Trenner (`start_directory_ends_in_separator`): der
/// Dialog legte einen Ordner an, in dem er danach keine Session startet.
pub fn folder_name_problem(name: &str) -> Option<&'static str> {
    if name.is_empty() {
        return Some("folder name must not be empty");
    }
    if name.contains('/') {
        return Some("folder name must be a single path segment without a slash");
    }
    if name == "." || name == ".." {
        return Some("folder name must not be '.' or '..'");
    }
    if name.chars().any(|c| c.is_control()) {
        return Some("folder name must not contain control characters");
    }
    if name.len() > FOLDER_NAME_MAX_BYTES {
        return Some("folder name must be at most 255 bytes long");
    }
    if crate::tmux::start_directory_ends_in_separator(name) {
        return Some("folder name must not end with a semicolon");
    }
    None
}

/// Der Pfad des neuen Ordners. Dieselbe Rechnung wie `joinPath` im Frontend:
/// der Baum fuehrt seine Knoten nach genau ihr, ein vom Host aufgeloester
/// Pfad (`pwd` hinter einem Verweis) koennte davon abweichen und faende im
/// Baum keinen Knoten.
pub fn child_path(parent: &str, name: &str) -> String {
    if parent.ends_with('/') {
        format!("{parent}{name}")
    } else {
        format!("{parent}/{name}")
    }
}

/// Das Fernskript des Anlegens: `$1` ist der Elternordner, `$2` der Name.
/// Beide kommen als Positionsargumente an und stehen wie in [`script`]
/// ausschliesslich geklammert (`${p}`, `${n}`).
///
/// Genau EINE Ebene, `mkdir` ohne `-p`: "gibt es schon" bekommt so seine
/// eigene Antwort, und ein Tippfehler legt keine Kette von Ordnern an. Das
/// `./` vor dem Namen und `--` halten einen fuehrenden Strich davon ab, als
/// Option gelesen zu werden. Die Rechte folgen der `umask` des Kontos wie
/// bei einem `mkdir` im Terminal; das Skript setzt keine.
///
/// `-L` neben `-e`: ein Verweis ins Leere besteht `-e` nicht, belegt den
/// Namen aber trotzdem. Die Pruefung auf Schreibrecht steht hinter der auf
/// "gibt es schon", damit ein vorhandener Ordner in einem schreibgeschuetzten
/// Elternordner nicht als "kein Recht" gemeldet wird. Scheitert `mkdir`
/// selbst, entscheidet ein zweiter Blick: ist der Name jetzt belegt, kam
/// jemand zuvor.
///
/// Jeder Zweig endet mit Status 0, wie in [`script`]: die Antwort steht in
/// der Zeile, nicht im Status.
pub fn create_script() -> &'static str {
    r#"p=$1
n=$2
if [ ! -e "${p}" ]; then printf 'ERR notfound\n'; exit 0; fi
if [ ! -d "${p}" ]; then printf 'ERR notdir\n'; exit 0; fi
cd -- "${p}" 2>/dev/null || { printf 'ERR denied\n'; exit 0; }
if [ -e "./${n}" ] || [ -L "./${n}" ]; then printf 'ERR exists\n'; exit 0; fi
if [ ! -w . ]; then printf 'ERR denied\n'; exit 0; fi
if mkdir -- "./${n}" 2>/dev/null; then printf 'OK\n'; exit 0; fi
if [ -e "./${n}" ]; then printf 'ERR exists\n'; else printf 'ERR failed\n'; fi
"#
}

/// Wertet die Antwort von [`create_script`] aus: die erste Zeile ist `OK`
/// oder `ERR` mit einem der fuenf Kuerzel. Alles andere, auch eine leere
/// Ausgabe oder Text davor, ist [`CreateError::OutcomeUnknown`]. Blank
/// lines of the shell before the answer are skipped, as in [`parse`].
pub fn parse_create(stdout: &str) -> Result<(), CreateError> {
    let head = stdout
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or_default();
    if head == "OK" {
        return Ok(());
    }
    Err(match head.strip_prefix("ERR ") {
        Some("exists") => CreateError::Exists,
        Some("denied") => CreateError::PermissionDenied,
        Some("notfound") => CreateError::NotFound,
        Some("notdir") => CreateError::NotADirectory,
        Some("failed") => CreateError::Failed,
        _ => CreateError::OutcomeUnknown,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_liest_pfad_und_eintraege() {
        let out = "OK /home/u\nrepo\ndotfiles\n.cache\n";
        let l = parse(out).expect("gueltige Ausgabe");
        assert_eq!(l.path, "/home/u");
        assert_eq!(l.entries, vec!["repo", "dotfiles", ".cache"]);
    }

    #[test]
    fn parse_unterscheidet_die_drei_fehlerarten() {
        // Der Sinn der Unterscheidung: "kein Leserecht" ist auf einer
        // fremden VM der Normalfall und darf den Baum nicht abbrechen,
        // waehrend "gibt es nicht" den gespeicherten Pfad entwertet.
        assert!(matches!(parse("ERR notfound\n"), Err(ListError::NotFound)));
        assert!(matches!(
            parse("ERR notdir\n"),
            Err(ListError::NotADirectory)
        ));
        assert!(matches!(
            parse("ERR denied\n"),
            Err(ListError::PermissionDenied)
        ));
    }

    #[test]
    fn blank_lines_of_the_shell_before_the_answer_are_skipped() {
        // A shell with `echo` in its startup file, as measured on a real
        // host: the listing failed with a bare "failed".
        let l = parse("\n\n  \nOK /home/u\nrepo\n").expect("valid output");
        assert_eq!(l.path, "/home/u");
        assert_eq!(l.entries, vec!["repo"]);
        assert!(matches!(
            parse("\n\nERR denied\n"),
            Err(ListError::PermissionDenied)
        ));
        assert!(matches!(parse("\n\n"), Err(ListError::Failed)));
        assert_eq!(parse_create("\n\nOK\n"), Ok(()));
        assert_eq!(parse_create("\n\nERR exists\n"), Err(CreateError::Exists));
        assert_eq!(parse_create("\n\n"), Err(CreateError::OutcomeUnknown));
        // Text is no blank line: the answer stays unreadable.
        assert!(matches!(
            parse("\nWelcome\nOK /home/u\n"),
            Err(ListError::Failed)
        ));
        assert_eq!(
            parse_create("\nWelcome\nOK\n"),
            Err(CreateError::OutcomeUnknown)
        );
    }

    #[test]
    fn parse_akzeptiert_ein_leeres_verzeichnis() {
        let l = parse("OK /tmp/leer\n").expect("gueltige Ausgabe");
        assert_eq!(l.path, "/tmp/leer");
        assert!(l.entries.is_empty());
    }

    #[test]
    fn das_skript_setzt_den_pfad_nie_in_die_kommandozeile_ein() {
        // Der Pfad kommt als POSITIONSARGUMENT ($1), niemals interpoliert.
        // Genau das macht einen Verzeichnisnamen mit `;` oder `$(...)`
        // harmlos -- zusammen damit, dass `remote::build` jedes Argument
        // base64 kodiert.
        assert!(script().contains("$1"), "der Pfad muss ueber $1 ankommen");
        assert!(
            !script().contains("$d"), // ausschliesslich geklammert: ${d}
            "Platzhalter deuten auf Interpolation hin"
        );
    }

    #[test]
    fn parse_behauptet_bei_einer_unbekannten_antwort_keinen_grund() {
        // Eine kuenftige `ERR`-Art darf NICHT als "kein Leserecht"
        // durchgehen: das ist die harmloseste der drei Diagnosen und
        // fuehrt deshalb am gruendlichsten in die Irre.
        assert!(matches!(parse("ERR irgendwas\n"), Err(ListError::Failed)));
        // Dasselbe fuer eine Ausgabe ohne verwertbare Kopfzeile. Leer
        // heisst "das Skript ist gar nicht gelaufen", nicht "den Pfad gibt
        // es nicht" -- letzteres wuerde den Baum aufs Heimatverzeichnis
        // zurueckfallen lassen und den Grund verschweigen (Spec §5).
        assert!(matches!(parse(""), Err(ListError::Failed)));
        assert!(matches!(parse("voellig anderes\n"), Err(ListError::Failed)));
    }

    /// H6/H9: eine Zeile mit einem Steuerzeichen (hier NUL bzw.
    /// ESC) kann nur von einem Verzeichnisnamen stammen, den ein fremder
    /// Host oder ein manipuliertes Skript geliefert hat -- sie wird
    /// verworfen, statt roh weiterzureichen. Die uebrigen, harmlosen
    /// Zeilen bleiben erhalten: eine kaputte Zeile darf den Rest der
    /// Listung nicht mit sich reissen.
    #[test]
    fn eine_zeile_mit_steuerzeichen_wird_verworfen_die_uebrigen_bleiben() {
        let out = "OK /home/u\nrepo\nbo\0se\nprojekt\nesc\x1bape\ndotfiles\n";
        let l = parse(out).expect("gueltige Ausgabe");
        assert_eq!(l.entries, vec!["repo", "projekt", "dotfiles"]);
    }

    #[test]
    fn die_meldungen_sind_genau_die_kuerzel_auf_die_sich_der_baum_stuetzt() {
        // `DirNode.error` in `src/state/dir-tree.ts` ist genau diese Union.
        // Ein Prosasatz waere im Frontend nicht von einem Transportfehler oder
        // von "host not connected" zu unterscheiden -- beide reisen durch
        // dasselbe `Err(String)`.
        assert_eq!(ListError::NotFound.to_string(), "notfound");
        assert_eq!(ListError::NotADirectory.to_string(), "notdir");
        assert_eq!(ListError::PermissionDenied.to_string(), "denied");
        assert_eq!(ListError::Failed.to_string(), "failed");
    }

    // -----------------------------------------------------------------
    // Schritt 4b: das Skript WIRKLICH ausfuehren.
    //
    // Die vier Tests oben belegen die Auswertung und dass der Pfad ueber
    // `$1` ankommt. Sie sagen NICHTS darueber, ob das Skript tut, was es
    // soll -- dort ist es nur ein `&'static str`. Ein Fehler DARIN bliebe
    // unsichtbar, waehrend alle anderen Tests gruen stehen.
    // -----------------------------------------------------------------

    fn tmpdir(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("ab_dirs_{name}"));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// Wo eine POSIX-`sh` gesucht wird, in dieser Reihenfolge.
    ///
    /// Die beiden festen Pfade sind kein Luxus: Git fuer Windows legt
    /// `sh.exe` unter `Git\usr\bin` bzw. `Git\bin` ab, in den PATH schreibt
    /// sein Installer aber nur `Git\cmd` -- und dort liegt keine `sh`. Aus
    /// einer PowerShell heraus gestartet findet `Command::new("sh")` also
    /// nichts, aus einer Git-Bash heraus schon. Ohne diesen Rueckfall
    /// haenge es an der Shell, aus der `cargo test` gestartet wurde, ob
    /// dieser Block ueberhaupt laeuft -- und ein uebersprungener Test sieht
    /// im Bericht aus wie ein bestandener.
    const SH_KANDIDATEN: &[&str] = &[
        "sh",
        r"C:\Program Files\Git\usr\bin\sh.exe",
        r"C:\Program Files\Git\bin\sh.exe",
    ];

    /// Fuehrt `script()` durch eine echte `sh` gegen `pfad` aus -- dieselbe
    /// Aufrufform wie auf der VM (`sh -c <skript> sh <pfad>`), nur ohne SSH
    /// dazwischen.
    ///
    /// `None` heisst: keine `sh` gefunden. Der Aufrufer ueberspringt dann
    /// mit sichtbarem Grund, statt rot zu werden -- eine fehlende Git-Bash
    /// ist kein Produktfehler. Jeder ANDERE Startfehler bricht ab: ein
    /// vorhandenes, aber unstartbares `sh` stillschweigend zu ueberspringen
    /// waere genau das Muster, gegen das dieser Block steht.
    fn run_sh(pfad: &str) -> Option<String> {
        run_sh_with(script(), &[pfad])
    }

    /// Dasselbe fuer ein beliebiges Skript dieses Moduls und seine
    /// Positionsargumente.
    fn run_sh_with(skript: &str, argumente: &[&str]) -> Option<String> {
        for prog in SH_KANDIDATEN {
            match std::process::Command::new(prog)
                .arg("-c")
                .arg(skript)
                .arg("sh")
                .args(argumente)
                .output()
            {
                Ok(out) => return Some(String::from_utf8_lossy(&out.stdout).into_owned()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => panic!("{prog} liess sich nicht starten: {e}"),
            }
        }
        eprintln!(
            "UEBERSPRUNGEN: keine POSIX-sh gefunden (gesucht: {SH_KANDIDATEN:?}) -- das \
             Fernskript wurde NICHT ausgefuehrt, nur seine Zeichenkette geprueft"
        );
        None
    }

    fn run_script(dir: &std::path::Path) -> Option<String> {
        run_sh(dir.to_str().expect("Testpfad ist kein gueltiges UTF-8"))
    }

    #[test]
    fn skript_listet_verzeichnisse_und_keine_dateien() {
        let d = tmpdir("inhalt");
        std::fs::create_dir(d.join("src")).unwrap();
        std::fs::create_dir(d.join(".git")).unwrap();
        std::fs::write(d.join("README.md"), b"x").unwrap();

        let Some(out) = run_script(&d) else { return };
        let l = parse(&out).expect("gueltige Ausgabe");
        let mut got = l.entries.clone();
        got.sort();
        assert_eq!(got, vec![".git", "src"], "Dateien duerfen nicht erscheinen");
    }

    #[test]
    fn skript_meldet_ein_fehlendes_verzeichnis_als_notfound() {
        let d = tmpdir("fehlt").join("gibtesnicht");
        let Some(out) = run_script(&d) else { return };
        assert!(matches!(parse(&out), Err(ListError::NotFound)));
    }

    #[test]
    fn skript_meldet_eine_datei_als_notdir() {
        let d = tmpdir("keindir");
        let f = d.join("datei");
        std::fs::write(&f, b"x").unwrap();
        let Some(out) = run_script(&f) else { return };
        assert!(matches!(parse(&out), Err(ListError::NotADirectory)));
    }

    #[test]
    fn skript_loest_den_leeren_pfad_zum_heimatverzeichnis_auf() {
        let Some(out) = run_sh("") else { return };
        let l = parse(&out).expect("gueltige Ausgabe");
        assert!(
            l.path.starts_with('/'),
            "aufgeloester Pfad muss absolut sein: {}",
            l.path
        );
        assert!(!l.path.is_empty());
    }

    // -----------------------------------------------------------------
    // Einen Ordner anlegen (Spec 2026-12-06 §2).
    // -----------------------------------------------------------------

    #[test]
    fn parse_create_liest_die_eine_antwortzeile() {
        assert_eq!(parse_create("OK\n"), Ok(()));
        assert_eq!(parse_create("ERR exists\n"), Err(CreateError::Exists));
        assert_eq!(
            parse_create("ERR denied\n"),
            Err(CreateError::PermissionDenied)
        );
        assert_eq!(parse_create("ERR notfound\n"), Err(CreateError::NotFound));
        assert_eq!(
            parse_create("ERR notdir\n"),
            Err(CreateError::NotADirectory)
        );
        assert_eq!(parse_create("ERR failed\n"), Err(CreateError::Failed));
    }

    #[test]
    fn parse_create_behauptet_bei_einer_unlesbaren_antwort_weder_erfolg_noch_scheitern() {
        // Leer: das Skript lief nicht oder seine Antwort kam nicht an.
        assert_eq!(parse_create(""), Err(CreateError::OutcomeUnknown));
        // Text der Shell VOR der Antwort: `mkdir` kann gelungen sein.
        assert_eq!(
            parse_create("Welcome back\nOK\n"),
            Err(CreateError::OutcomeUnknown)
        );
        // Eine kuenftige Fehlerart und ein `OK` mit Anhang sind keine
        // Antwort dieses Skripts.
        assert_eq!(
            parse_create("ERR irgendwas\n"),
            Err(CreateError::OutcomeUnknown)
        );
        assert_eq!(
            parse_create("OK /home/u\n"),
            Err(CreateError::OutcomeUnknown)
        );
        assert_eq!(parse_create("OKAY\n"), Err(CreateError::OutcomeUnknown));
    }

    #[test]
    fn die_meldungen_des_anlegens_sind_genau_die_kuerzel_des_dialogs() {
        // `createErrorKind` in `src/state/dir-tree.ts` kennt genau diese
        // sechs; alles andere gilt dort als Prosa eines Transportfehlers.
        assert_eq!(CreateError::Exists.to_string(), "exists");
        assert_eq!(CreateError::PermissionDenied.to_string(), "denied");
        assert_eq!(CreateError::NotFound.to_string(), "notfound");
        assert_eq!(CreateError::NotADirectory.to_string(), "notdir");
        assert_eq!(CreateError::Failed.to_string(), "failed");
        assert_eq!(CreateError::OutcomeUnknown.to_string(), "outcome_unknown");
    }

    #[test]
    fn das_anlegeskript_setzt_weder_pfad_noch_namen_in_die_kommandozeile_ein() {
        let s = create_script();
        assert!(
            s.contains("p=$1"),
            "der Elternordner muss ueber $1 ankommen"
        );
        assert!(s.contains("n=$2"), "der Name muss ueber $2 ankommen");
        // Ausschliesslich geklammert: ${p}, ${n}.
        assert!(!s.contains("$p"), "blankes $p deutet auf Interpolation hin");
        assert!(!s.contains("$n"), "blankes $n deutet auf Interpolation hin");
        // Eine Ebene: kein `-p`, das eine Kette von Ordnern anlegte.
        assert!(!s.contains("mkdir -p"));
    }

    /// Dieselbe Tabelle wie in `src/state/dir-tree.test.ts`
    /// (`folderNameProblem`): was die eine Seite ablehnt, lehnt die andere ab.
    #[test]
    fn die_namensregel_lehnt_ab_was_kein_einzelnes_glied_ist_oder_scheitert() {
        for name in [
            "", "a/b", "/a", "a/", ".", "..", "a\nb", "a\tb", "a\u{0}b", "a\u{1b}b", "a\u{7f}b",
            // C1: `char::is_control` zaehlt U+0080 bis U+009F mit.
            "a\u{85}b", "a\u{9f}b", "x;", ";",
        ] {
            assert!(
                folder_name_problem(name).is_some(),
                "{name:?} muss abgelehnt werden"
            );
        }
        // 255 Bytes gehen, 256 nicht; gezaehlt werden Bytes, nicht Zeichen.
        assert_eq!(folder_name_problem(&"x".repeat(255)), None);
        assert!(folder_name_problem(&"x".repeat(256)).is_some());
        assert_eq!(folder_name_problem(&"\u{e4}".repeat(127)), None);
        assert!(folder_name_problem(&"\u{e4}".repeat(128)).is_some());

        for name in [
            "neu",
            "mit leer",
            "-rf",
            "--",
            ".venv",
            "...",
            "a;b",
            "a.b",
            "#1",
            "a$(id)",
            "~",
            "*",
            "Gr\u{fc}n",
        ] {
            assert_eq!(folder_name_problem(name), None, "{name:?} ist erlaubt");
        }
    }

    #[test]
    fn child_path_rechnet_wie_der_baum() {
        assert_eq!(child_path("/", "srv"), "/srv");
        assert_eq!(child_path("/home/u", "neu"), "/home/u/neu");
        assert_eq!(child_path("/home/u", "mit leer"), "/home/u/mit leer");
    }

    fn run_create(parent: &std::path::Path, name: &str) -> Option<String> {
        let parent = parent.to_str().expect("Testpfad ist kein gueltiges UTF-8");
        run_sh_with(create_script(), &[parent, name])
    }

    #[test]
    fn anlegeskript_legt_genau_einen_ordner_an_und_meldet_den_zweiten_versuch_als_exists() {
        let d = tmpdir("anlegen");
        let Some(out) = run_create(&d, "neu") else {
            return;
        };
        assert_eq!(parse_create(&out), Ok(()), "Antwort: {out:?}");
        assert!(d.join("neu").is_dir());
        assert_eq!(
            std::fs::read_dir(&d).unwrap().count(),
            1,
            "es darf nichts ausser dem einen Ordner entstehen"
        );

        let out = run_create(&d, "neu").expect("sh war eben noch da");
        assert_eq!(parse_create(&out), Err(CreateError::Exists));
    }

    #[test]
    fn anlegeskript_meldet_eine_datei_gleichen_namens_als_exists() {
        let d = tmpdir("anlegen_datei");
        std::fs::write(d.join("belegt"), b"x").unwrap();
        let Some(out) = run_create(&d, "belegt") else {
            return;
        };
        assert_eq!(parse_create(&out), Err(CreateError::Exists));
        assert!(d.join("belegt").is_file(), "die Datei bleibt, was sie war");
    }

    #[test]
    fn anlegeskript_nimmt_jeden_namen_woertlich() {
        // Ein fuehrender Strich ist keine Option, ein Leerzeichen trennt
        // nichts, und `$(...)` wird nicht ausgefuehrt: jeder Name entsteht
        // als genau dieser eine Ordner.
        //
        // Ohne `~` in der Liste: aus einem Windows-Prozess gestartet, loest
        // die Laufzeit der Git-Bash ein Argument `~` selbst zum
        // Heimatverzeichnis auf, bevor `sh` es sieht (gemessen am
        // 06.12.2026). Das ist eine Eigenheit dieses Testwegs, nicht des
        // Skripts; ueber SSH kommt der Name base64-kodiert an, und
        // `tests/integration_commands.rs` legt dort einen Ordner `~` an.
        let d = tmpdir("anlegen_namen");
        let namen = ["-rf", "--", "mit leer", "a;b$(id)", ".hidden", "#1"];
        for name in namen {
            let Some(out) = run_create(&d, name) else {
                return;
            };
            assert_eq!(parse_create(&out), Ok(()), "{name:?}: {out:?}");
            assert!(d.join(name).is_dir(), "{name:?} fehlt");
        }
        assert_eq!(
            std::fs::read_dir(&d).unwrap().count(),
            namen.len(),
            "kein Name darf etwas Zweites angelegt haben"
        );
    }

    #[test]
    fn anlegeskript_unterscheidet_fehlenden_elternordner_datei_und_tiefen_namen() {
        let d = tmpdir("anlegen_fehler");

        let Some(out) = run_create(&d.join("gibtesnicht"), "neu") else {
            return;
        };
        assert_eq!(parse_create(&out), Err(CreateError::NotFound));
        assert!(
            !d.join("gibtesnicht").exists(),
            "ohne `-p` entsteht kein Elternordner"
        );

        let datei = d.join("datei");
        std::fs::write(&datei, b"x").unwrap();
        let out = run_create(&datei, "neu").expect("sh war eben noch da");
        assert_eq!(parse_create(&out), Err(CreateError::NotADirectory));

        // Die Namensregel lehnt `a/b` vorher ab. Kaeme es doch an, legt das
        // Skript keine zwei Ebenen an.
        let out = run_create(&d, "a/b").expect("sh war eben noch da");
        assert_eq!(parse_create(&out), Err(CreateError::Failed));
        assert!(!d.join("a").exists());
    }

    /// Ein Verweis ins Leere besteht `-e` nicht, belegt den Namen aber. Nur
    /// unter Unix: Windows legt Verweise nicht ohne besonderes Recht an.
    #[cfg(unix)]
    #[test]
    fn anlegeskript_meldet_einen_verweis_ins_leere_als_exists() {
        let d = tmpdir("anlegen_verweis");
        std::os::unix::fs::symlink(d.join("ziel_fehlt"), d.join("verweis")).unwrap();
        let Some(out) = run_create(&d, "verweis") else {
            return;
        };
        assert_eq!(parse_create(&out), Err(CreateError::Exists));
    }

    /// "Kein Schreibrecht" laesst sich nur unter Unix herstellen: unter
    /// Windows sperrt `chmod` der Git-Bash das Anlegen nicht (gemessen am
    /// 06.12.2026, der Lauf ergab dort `OK`). Dort sagt der Test sichtbar,
    /// dass er den Zweig nicht prueft; der Lauf unter Linux in der CI und der
    /// Live-Test decken ihn.
    #[test]
    fn anlegeskript_meldet_fehlendes_schreibrecht_als_denied() {
        #[cfg(not(unix))]
        eprintln!(
            "UEBERSPRUNGEN: fehlendes Schreibrecht laesst sich unter Windows nicht herstellen -- \
             der Zweig `denied` des Anlegeskripts wurde NICHT ausgefuehrt"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // Root darf ueberall schreiben; `-w` waere dort wahr.
            let Some(uid) = run_sh_with("id -u", &[]) else {
                return;
            };
            if uid.trim() == "0" {
                eprintln!(
                    "UEBERSPRUNGEN: der Test laeuft als root -- der Zweig `denied` des \
                     Anlegeskripts wurde NICHT ausgefuehrt"
                );
                return;
            }
            let d = tmpdir("anlegen_recht");
            let zu = d.join("zu");
            std::fs::create_dir(&zu).unwrap();
            std::fs::create_dir(zu.join("vorhanden")).unwrap();
            std::fs::set_permissions(&zu, std::fs::Permissions::from_mode(0o555)).unwrap();

            let out = run_create(&zu, "neu").expect("sh war eben noch da");
            let vorhanden = run_create(&zu, "vorhanden").expect("sh war eben noch da");

            // Vor den Zusicherungen zurueck, damit `tmpdir` den Ordner beim
            // naechsten Lauf wieder loeschen kann.
            std::fs::set_permissions(&zu, std::fs::Permissions::from_mode(0o755)).unwrap();

            assert_eq!(parse_create(&out), Err(CreateError::PermissionDenied));
            assert!(!zu.join("neu").exists());
            // "Gibt es schon" geht vor "kein Recht".
            assert_eq!(parse_create(&vorhanden), Err(CreateError::Exists));
        }
    }
}
