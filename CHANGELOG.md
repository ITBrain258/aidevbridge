# Changelog

Format nach Keep a Changelog, Versionen nach SemVer. Vor 1.0 kann jede
Minor-Version brechen. 0.1.1 und 0.1.2 erschienen nur privat und noch unter
dem Namen agentbridge.

## [Unreleased]

### Changed

- Shell mit Meldungen oder Leerzeilen: Schreibt die Shell eines Hosts bei jedem SSH-Befehl Meldungen auf die Fehlerausgabe oder nur Leerzeilen, sagen die Meldungen jetzt, was los ist. "New session" meldet, dass die Session wahrscheinlich angelegt ist und die App die Antwort von tmux wegen der Shell nicht lesen kann, statt nur "may have taken effect". Scheitert nach dem Beenden einer Session die Pruefliste, fragt die App einmal `tmux -V` und sagt dann, dass die Session vielleicht schon weg ist, und nennt die Shell. Die Sessionliste spricht von "messages or empty lines" statt von "text", und die Rohmeldung sagt "empty lines", wenn die Shell nur Leerzeilen schreibt. Status und Verlauf brauchen weiter eine stille Shell.

## [0.3.10] - 2026-12-06

Der Dialog "New session" ist aufgeraeumt und legt auf Wunsch einen Ordner auf dem Host an. Die Verzeichnisauswahl scheitert nicht mehr an einer Shell, die bei jedem SSH-Befehl Leerzeilen schreibt.

### Added

- Neue Session: "New folder" ueber der Verzeichnisauswahl legt auf dem Host einen Ordner an, unter dem Ordner, der zuletzt im Baum angeklickt oder mit den Pfeiltasten erreicht wurde (nicht unbedingt dem gewaehlten), und waehlt ihn, sofern inzwischen keine andere Wahl getroffen wurde: Er steht danach im Feld, und der Sessionname ist aus ihm vorgeschlagen, sofern er nicht von Hand geaendert wurde. Erlaubt ist ein einzelner Ordnername (kein `/`, nicht `.` oder `..`, keine Steuerzeichen, hoechstens 255 Bytes, kein `;` am Ende); mehrere Ebenen entstehen nacheinander. Gibt es den Namen schon, fehlt das Schreibrecht oder ist der Ordner darueber inzwischen fort, sagt es die Zeile unter dem Namensfeld, und die Liste des Ordners wird neu gelesen. Kann die App das Anlegen nicht bestaetigen, sagt sie das und wiederholt es nicht von selbst. Ein Name mit Punkt am Anfang schaltet "Show hidden entries" ein, auch wenn es den Ordner schon gibt oder das Anlegen unbestaetigt bleibt. Auf dem Host laeuft dafuer genau ein `mkdir` ohne `-p`; sonst entsteht dort keine Datei.
- Neue Session: "Home" ueber der Verzeichnisauswahl springt ins Heimatverzeichnis und waehlt es.

### Changed

- Neue Session: Die Verzeichnisauswahl ist aufgeraeumt. "Home", "New folder" und "Show hidden entries" stehen in einer Leiste ueber dem Baum, und jeder Ordner traegt ein Ordnerzeichen. Der Ordner, der im Feld steht, ist im Baum getoent; bisher war die Wahl nur im Feld zu sehen. Der Baum ist zehn Zeilen hoch (sieben in einem Fenster bis 720 px Hoehe, fuenf in der kompakten Ansicht) statt hoechstens 240 px: Die Knoepfe darunter wandern damit nicht mehr mit jeder aufgeklappten Ebene, und beim Oeffnen steht der gewaehlte Ordner in der Mitte statt am unteren Rand. In der kompakten Ansicht sind die Zeilen des Baums und der Liste "Recent" 40 px hoch statt 26, und "Home" zeigt dort nur sein Zeichen.
- Neue Session: Die Pfeiltasten rollen den Baum zeilenweise. Bisher sprang der Ausschnitt um einen halben Kasten, sobald der Fokus ueber seinen Rand lief.
- Datenschutzerklaerung: Unter "What the app sends, and to whom" stehen jetzt auch die Ordnerliste und das Anlegen eines Ordners.
- Repository: Neuer Text im Repository ist englisch (`CONTRIBUTING.md`, "Language" und "Comments"). `scripts/comment-only-diff.mjs` belegt, dass eine Umschreibung nur Kommentare aendert; die ersten drei Dateien sind umgestellt. An der App aendert das nichts.

### Fixed

- Neue Session: Schreibt die Shell eines Hosts Leerzeilen bei jedem SSH-Befehl (etwa ein `echo` in `~/.bashrc`), zeigte die Verzeichnisauswahl nur "Could not be read", ohne Grund. Leerzeilen vor der Antwort werden jetzt uebersprungen, auch bei "New folder". Text der Shell vor der Antwort bleibt unlesbar.

## [0.3.9] - 2026-12-06

Ein Sicherheits-Update mit kleinen Korrekturen: russh 0.66.0 und `curve25519-dalek` 5.1.0 beheben drei veroeffentlichte Luecken, von denen keine die App erreicht. "New session" legt an einem Host, dessen Shell Text auf die Standardausgabe schreibt, auch direkt nach dem Verbinden nichts mehr an; bestaetigt tmux das Oeffnen einer Session nicht, nennt die Meldung als haeufigen Grund eine Shell, die nur mit Terminal schreibt; und die Rueckfrage zu "Kill" bleibt bei ihrer Session.

### Changed

- Abhaengigkeiten: Tauri 2.12.7 statt 2.12.5 (`tauri-runtime-wry` 2.12.5, `tauri-utils` 2.10.4). Die Korrekturen betreffen Linux, macOS, den Entwicklungsmodus auf Telefonen, das Ereignis-Tracing, Bildschirmleser an rahmenlosen Fenstern und absolute Pfade zu Ressourcen und Zusatzprogrammen unter Windows sowie den MIME-Typ ausgelieferter Dateien, der jetzt nach der Endung geht. Die Dateien der App bekommen denselben Typ wie bisher; keine Korrektur aendert, was die App tut.
- CI: Vor dem Aendern des Release-Texts fragen beide Veroeffentlichungsschritte, welches Release die Marke "Latest" traegt. Ein Fehler dieser Abfrage galt bisher als "keines" und konnte dem aktuellen Release die Marke nehmen; jetzt heisst nur "HTTP 404" keines, jeder andere Fehler bricht den Schritt ab. `android.yml` baut, wie `packages.yml`, bei einem Push oder Pull Request nicht, der nur Prosa aendert; ein Tag baut immer.
- Terminal: Bestaetigt tmux das Oeffnen einer Session nicht, obwohl noch Zeit war, nennt die Meldung als haeufigen Grund eine Shell, die Text schreibt, sobald sie ein Terminal hat (etwa `[ -t 1 ]` in `~/.bashrc`). Host-Pruefung und Sessionliste bemerken eine solche Shell nicht; bisher hiess es nur, die Session sei vielleicht beendet.

### Fixed

- Sessionliste: "New session" an einem Host, dessen Shell Text auf die Standardausgabe schreibt, legte direkt nach dem Verbinden oder nach einem Listenfehler anderer Art doch eine Session an, die keine Liste zeigte; die Sperre hing nur an der letzten Liste. Jetzt fragt die App vor dem Anlegen selbst nach, legt nichts an und sperrt "New session" ab da.
- Sessionliste: Schreibt die Shell nur Leerzeilen, nannte jede Session als Grund eine ungemessene tmux-Version. Jetzt nennt sie die Shell, auch wenn die Leerzeilen nur auf der Fehlerausgabe stehen. Mit "Show tmux sessions" zeigt der tmux-Bereich eines solchen Hosts den Hinweis auf die Shell statt eines allgemeinen Ladefehlers.
- Sessionliste: Das Beenden der letzten Session meldete unter Last "Couldn't confirm that the session ... ended", wenn die Pruefliste den tmux-Server noch beim Herunterfahren erreichte. Die App fragt dann nach 250 ms einmal nach; es zaehlt nur diese zweite Antwort.
- Seitenleiste: Die Rueckfrage zu "Kill" erschien nach dem Neuverbinden von selbst wieder, wenn sie beim Abbruch der Verbindung offen stand, und sie galt nach einer frischen Liste einer neuen Session gleichen Namens. Jetzt verschwindet sie in beiden Faellen. "Kill" beendet die Session, die die Rueckfrage zeigte, auch wenn es hinter einer anderen Aenderung am selben Host wartete.

### Security

- SSH: russh 0.66.0 statt 0.65.4, mit denselben vier eigenen Aenderungen (`vendor/russh/AGENTBRIDGE-PATCH.md`). Es behebt die zwei am 04.12. gemeldeten Luecken; keine erreicht die App. GHSA-x27v-4rm5-89m6 (hoch): russh pruefte die Rolle eines OpenSSH-Zertifikats nicht, ein Client, der einer Zertifizierungsstelle vertraut, konnte ein Benutzerzertifikat als Hostschluessel annehmen; die App vertraut keiner Zertifizierungsstelle und lehnt jedes Hostzertifikat ab. GHSA-x28r-6p66-v6mv (niedrig) betrifft den Agent-Server, den die App nicht nutzt. Seit 0.66.0 baut russh die optionalen Verfahren nur auf Wunsch ein; die App waehlt genau die bisherigen, die neuen Post-Quanten-Verfahren nicht, und ein Test haelt die angebotenen Listen fest.
- `curve25519-dalek` 5.1.0 statt 5.0.0, ueber russh: behebt RUSTSEC-2026-0620 (falsche Ergebnisse beim Multiplizieren im AVX-512-Teil der Bibliothek). Die App erreicht es nicht: Dieser Teil wird nur gebaut, wenn der Bau die CPU-Merkmale `avx512ifma` und `avx512vl` fest einschaltet oder ihn ausdruecklich waehlt; die Bauten der App tun beides nicht.

## [0.3.8] - 2026-11-24

Die App sagt genauer, woran etwas scheitert: Eine Claude-Session nennt den Grund, wenn `claude agents --json` versagt, und an einem Host, dessen Shell Text auf die Standardausgabe schreibt, ist "New session" gesperrt, statt eine Session anzulegen, die keine Liste zeigt. Dazu drei Korrekturen: beim Speichern der Einstellungen unter Windows, bei einer beschaedigten Schluesseldatei und in `known_hosts`.

### Changed

- Status: Antwortet `claude agents --json` mit einem Exitcode ungleich 0 oder mit etwas, das kein Agenten-JSON ist, nennt eine Session, in deren aktiver Pane laut Programmpfad Claude laeuft und fuer die weder Titel noch Agentenzeile sprechen, diesen Grund statt "no agent source is attached yet": "claude was not found for SSH commands (exit 127)" (claude steht nicht im Suchpfad, den der Host fuer SSH-Befehle setzt), "claude agents --json failed (exit N)" oder "gave an answer the app cannot read". Andere Sessions behalten ihren Grund; ein fehlendes `claude` ist auf vielen Hosts normal.
- Sessionliste: Schreibt die Shell eines Hosts vor jedem SSH-Befehl Text auf die Standardausgabe, ist "New session" dort gesperrt und sagt warum, auch ueber Strg+Umschalt+N, das Schnelloeffnen und einen schon offenen Dialog. Bisher legte tmux die Session an, die App meldete einen Fehler, und keine Liste zeigte sie. Ist die Ausgabe entfernt, hebt "Reload sessions" die Sperre auf. Meldungen nur auf der Fehlerausgabe sperren nichts.
- Seitenleiste: In der Rueckfrage zu "Remove" (Host) halten die Pfeiltasten am ersten und letzten Knopf an, wie bei "Kill" und in der Liste. Bisher liefen sie in beiden Richtungen um: Pfeil links auf "Cancel", das beim Oeffnen den Fokus hat, sprang auf das rote "Remove".

### Fixed

- Anmeldung: Eine beschaedigte Schluesseldatei ohne Passphrase meldete "Wrong passphrase for this key." und fragte nach einer Passphrase, die es nicht gibt. Jetzt steht dort "Key file could not be read."
- Windows: Das Speichern von `settings.toml` scheiterte sofort, wenn ein anderer Prozess die frisch geschriebene Datei kurz offen hielt, wie es ein Virenscanner tut. Die App versucht es jetzt bis zu 310 ms lang erneut und prueft vor jedem Versuch, ob ein anderes Fenster der App inzwischen gespeichert hat; haelt die Sperre laenger, bleibt es bei der Fehlermeldung.
- `known_hosts`: Scheiterte das Lesen der Datei aus einem anderen Grund als ihrem Fehlen, konnte ein neuer Eintrag an die letzte Zeile anschliessen und beide unbrauchbar machen. Jetzt steht in diesem Fall ein Zeilenumbruch davor.

## [0.3.7] - 2026-11-23

Ein Sicherheits-Update: Die SSH-Bibliothek russh und drei weitere Abhaengigkeiten kommen in Versionen, die veroeffentlichte Luecken beheben. Fuer Nutzer aendert sich sonst nur, dass ein RSA-Schluessel mit ungleich langen Primfaktoren abgelehnt wird.

### Security

- SSH: russh 0.65.4 statt 0.65.1, mit denselben vier eigenen Aenderungen; die Antwort auf ein empfangenes Close mit noch ungesendeten Daten macht russh jetzt selbst (`vendor/russh/AGENTBRIDGE-PATCH.md`). Es behebt die sechs am 21.11. gemeldeten Luecken. Drei betreffen den Client: GHSA-ppq4-8rhp-9xrq (mittel; ein Server, dessen Hostschluessel die App angenommen hat, konnte mit Fehlermeldungen den Speicher wachsen lassen), GHSA-66vf-xq4p-pg7q (Hostschluessel und Signatur muessen zum ausgehandelten Verfahren passen) und GHSA-7qgr-cjxw-6vjf (Antworten auf das Oeffnen eines Kanals gelten nur fuer einen Kanal, der darauf wartet), beide niedrig. GHSA-m6v5-wqxv-mffh (mittel) betrifft den Server; denselben Weg im Client deckte die eigene Close-Aenderung schon seit 0.2.0 ab. Die zwei uebrigen betreffen den Agent-Server, den die App nicht nutzt.
- `rsa` 0.10.0 statt der Vorabversion 0.10.0-rc.18, mit `pkcs1` 0.8.0 und `ssh-key` 0.7.0-rc.12: behebt RUSTSEC-2023-0071, die die App bisher mit Begruendung hinnahm (`SECURITY.md`); der Audit-Workflow nimmt sie nicht mehr aus. `rsa` 0.10.0 prueft einen RSA-Schluessel strenger: Ist einer seiner zwei Primfaktoren laenger als die Haelfte des Moduls, lehnt die App ihn mit "invalid RSA key components" ab. `ssh-keygen` erzeugt die Faktoren gleich lang.
- `url` 2.5.9 und `cookie` 0.18.3, beide ueber Tauri: beheben RUSTSEC-2026-0592 (Stapelueberlauf in `Url::origin()` bei verschachtelten `blob:`-URLs) und RUSTSEC-2026-0594 (Nonces privater Cookies koennen sich in Prozessen wiederholen, die sich mit `fork` teilen).

## [0.3.6] - 2026-11-16

Der Erststart ist klarer, und die App sagt, wenn die Shell eines Hosts in die Antworten schreibt: Ein Host, dessen Shell vor jedem SSH-Befehl Text auf die Standardausgabe schreibt, zeigt keine Sessionliste mehr, bis die Ausgabe entfernt ist.

### Added

- Erststart: Ist die Host-Pruefung blockiert oder gescheitert, wiederholt "Check again" sie auf derselben Verbindung. Bisher blieb nur "Back", das die Verbindung trennt; wer auf dem Host tmux nachinstalliert hatte, musste neu verbinden und Passphrase oder Passwort neu eingeben.
- Erststart: Unter einem Vorschlag, der nicht verbindet, oeffnet "Edit details" das Formular mit seinen Werten, um Benutzer oder Port zu berichtigen. Bisher gab es nur "Retry" mit denselben Werten.
- Seitenleiste: Unter einer leeren Sessionliste eines verbundenen Hosts steht ein beschrifteter Knopf "New session", und ein eben gespeicherter Host steht aufgeklappt da. Auf dem Telefon verdeckte die Hostliste nach dem ersten Verbinden den Knopf des leeren Rasters; uebrig blieben drei Symbole ohne Wort.

### Changed

- Host-Pruefung und Sessionliste: Schreibt die Shell des Hosts vor jedem SSH-Befehl Text (etwa ein `echo` am Anfang der `~/.bashrc` oder in `~/.zshenv`), sagt die App das und nennt die erste Zeile. Steht der Text auf der Standardausgabe, haelt die Host-Pruefung an, und die Sessionliste wird nicht gezeigt. Ein solcher Host zeigte bisher eine Liste, in der die Zeilen der Shell als Sessions standen, und je nach Text nannte die Pruefung tmux zu alt; jetzt zeigt er keine Liste, bis die Ausgabe entfernt ist. Stehen nur Meldungen auf der Fehlerausgabe, bleibt die Liste nach Namen; der Status "Unknown" nennt dann die Shell als Grund statt einer ungemessenen tmux-Version, und der Standard-Socket wird nicht gelesen.
- Anmeldung: Nimmt der Host einen Schluessel nicht an, sagt die Meldung das und nennt, was zu pruefen ist: den Benutzernamen und den oeffentlichen Schluessel in `~/.ssh/authorized_keys`. Fuer ssh-agent und fuer ein Passwort, das der Server fuer das Konto nicht anbietet, gibt es je einen eigenen Satz. Bisher stand in allen drei Faellen "The server does not offer this authentication method.", auch wenn nur der Benutzername falsch war.
- Erststart: Die Host-Pruefung nennt ihr Ergebnis in der Ueberschrift ("build-box is ready" / "is not ready yet"), die Zeilen stehen in Worten ("tmux 3.0 or newer — found 3.4") mit tmux zuerst, und der Knopf danach heisst "Save host" statt "Continue". Die Zeile "Checking the host…" bleibt nach der Pruefung nicht mehr stehen. "What gets checked" sagt, wozu jede Voraussetzung da ist.
- Erststart: Ohne Vorschlaege heisst der Einstieg "Add your first host" und sagt in einem Satz, was ein Host ist; vorher stand "Suggested hosts … No hosts found" ueber einem Formular ohne Titel. Im Formular heisst das Feld "Name (optional)", "Hostname or IP" und "User" zeigen ein Beispiel, unter "Show tmux sessions" steht, was der Schalter tut, und ohne gefundenen Schluessel sagt der Hinweis das, statt "Found in …" ueber einer leeren Liste zu zeigen.
- Schluesselabfrage: Beim ersten Kontakt mit einem Host sagt ein Satz unter dem Fingerabdruck, dass die Frage dazugehoert und womit der Fingerabdruck zu vergleichen ist.
- Erststart: Das Feld unter einem Vorschlag ist passend beschriftet ("Passphrase for this key", "Or enter the password for …"). Vorher stand unter der Meldung "Enter the passphrase" die Beschriftung "only needed if the stored key has one".

### Fixed

- Neue Session: Ein Arbeitsordner, der auf `;` endet, wird abgelehnt, mit dem Grund am Feld. tmux liest ein solches Argument als Trenner und startete die Session ohne Meldung in einem anderen Ordner (gemessen auf tmux 3.3a und 3.6). Ein `;` im Namen bleibt erlaubt.
- Sessionliste: Ein Host mit vielen Sessions an einer langsamen Verbindung listete nie. Die Liste fragt den Host je Session zweimal, einen Befehl nach dem anderen, und hatte dafuer zusammen 15 Sekunden; bei 20 Sessions reichte das ab rund 350 ms je Befehl nicht, bei jedem Laden gleich. Jetzt hat jeder Befehl 15 Sekunden und die ganze Liste 60. Dasselbe gilt fuer die Pruefung nach dem Beenden einer Session.
- Erststart: In der Liste der Vorschlaege stiessen der Name und die Adresszeile darunter ineinander. Der Fehler stand seit 0.2.0 in der Liste, auch im Dialog "Add host".
- Erststart: Die Meldung einer gescheiterten Host-Pruefung endete auf zwei Punkte und stand ueber einer leeren Ueberschrift. Sie steht jetzt unter der Ueberschrift "Host check", ueber den Knoepfen.

## [0.3.5] - 2026-11-14

Die Seitenleiste in neuem Aussehen: eine Knopfleiste an jedem Host, eine ruhigere Statusanzeige, eine Symbolleiste beim Einklappen und vier weitere Hintergruende.

### Added

- Seitenleiste: Ein Knopf im Fuss klappt sie ein, derselbe Weg wie Strg+Umschalt+B. Eingeklappt bleibt eine schmale Symbolleiste stehen: oben die Zahl der wartenden Sessions (Klick springt zur naechsten), darunter je Host sein Kuerzel mit der Zustandsform und einer Raute, wenn dort eine Session wartet, unten Einstellungen, About und der Knopf zum Ausklappen. Ein Klick auf einen Host klappt die Seitenleiste aus und setzt den Fokus auf seine Zeile. Bisher verschwand die Seitenleiste ganz, und zurueck fuehrte nur das Kuerzel. Wer das behalten will, schaltet "Icon rail when collapsed" aus (Einstellungen, Appearance, Karte "Sidebar"); dann steht auch der Knopf im Fuss nicht da, weil ohne Symbolleiste nur das Kuerzel zurueckfuehrt; gespeichert als `sidebar_rail` unter `[ui]` in `settings.toml`, Standard an. Auf dem Telefon bleibt die Seitenleiste die Schublade der Kopfleiste (Spec vom 14.11.).
- Darstellung: vier weitere Hintergruende neben Graphite und Slate: Midnight (neutral, fast schwarz), Mocha (warmes Braungrau), Plum (violett getoent) und Pine (gruen getoent). Mit den sieben Akzentfarben sind es 42 Kombinationen statt 14; die Kontraste jeder Kombination prueft derselbe Test wie bisher. Ein aelterer Build kennt die neuen Namen nicht und zeigt dafuer Tuerkis auf Graphit mit einem Hinweis.

### Changed

- Seitenleiste: Jeder Host zeigt seine Knopfleiste (Connect oder Disconnect, "New session", "Reload sessions", das Menue), aufgeklappt wie zugeklappt. Bisher stand sie nur am aktiven Host; waren mehrere Hosts aufgeklappt, musste man erst eine Zeile des anderen Hosts anklicken, um dort etwas zu tun. Jede Hostkarte ist dadurch um 38 px hoeher, auch die zugeklappte. Gerahmt ist nur noch der Umschalter. An einem verbundenen Host traegt "Disconnect" Rand und Schrift im Gruen von "Online": leuchtet der Knopf, steht die Verbindung. Waehrend des Verbindens und als "Connect" bleibt er ruhig. Fuer die Tastatur bleibt es bei einem Tabstopp fuer die Leisten (Spec vom 14.11., Statusanzeige).
- Statusanzeige: ruhiger, laut ist nur noch, was den Nutzer braucht. Getoent sind nur "Waiting", "Ended" und "Failed"; "Online", "Offline", "Busy", "Idle" und "Unknown" stehen auf einer neutralen Flaeche, und nur ihr Zeichen traegt Farbe ("Connecting" bleibt, wie es war). Gruen heisst jetzt allein "verbunden", ein arbeitender Agent hat blaue Punkte, ein ruhender ein graues Zeichen (vorher waren "Online" und "Busy" beide gruen und "Idle" kraeftig blau). Woerter und Formen sind unveraendert. Eine Session ohne Kachel traegt einen kleinen Punkt statt des Rings von "Offline". Die Zeile der fokussierten Kachel zeigt das Zeichen ihres Status neben ihren Knoepfen; vorher verschwand der Status dort.
- Wartet-Spur: eine Karte mit getoentem Kopf "Waiting for you", der Zahl der Wartenden und dem Kuerzel Ctrl+Shift+A (vorher eine lose Zeile "Waiting · 2"). Die Zeilen tragen keine eigene Raute mehr, sie steht einmal im Kopf. Reihenfolge und Verhalten sind unveraendert.
- Seitenleiste: Im Fuss steht statt der Zeile "aidevbridge 0.3.4 (Commit)" die Marke: das Prompt-Zeichen im gewaehlten Akzent, der Name und die Versionsnummer. Ein Klick oeffnet die Einstellungen auf About. Die Commit-Kennung steht weiter unter About und in "Copy diagnostics".

## [0.3.4] - 2026-11-14

Klicks in der Seitenleiste gehen nicht mehr verloren, Browsertasten bleiben mit Bildschirmleser gesperrt, und auf Android fuehrt nach einem neuen Serverschluessel ein Weg in der App zurueck zum Host.

### Changed

- Android: Entfernt man einen Host, vergisst die App jetzt auch den Hostschluessel, den sie fuer dessen Namen und Port gespeichert hat; andere gespeicherte Hosts mit derselben Adresse fragen dann einmal neu. Bekam ein Server einen neuen Schluessel (neu aufgesetzt, VM neu angelegt), war er bisher unter seinem Namen nicht mehr erreichbar: Die Meldung verwies auf `ssh-keygen -R`, `known_hosts` liegt auf Android aber im privaten Speicher der App, und es blieb nur, die App-Daten samt erzeugter Schluessel zu loeschen oder den Host unter einem anderen Namen anzulegen. Jetzt fuehrt "Host entfernen und neu anlegen" zur Rueckfrage des Erstkontakts mit dem neuen Fingerabdruck; die Meldung und die Rueckfrage "Remove ...?" sagen das. Es fallen nur die Zeilen, die die App selbst schreibt; die Datei wird atomar ersetzt. Auf dem Desktop bleibt alles, wie es war: Dort haengt die App an die mit OpenSSH geteilte Datei nur an (Nachtrag vom 13.11. zur Android-Spec).

### Fixed

- Seitenleiste: Ein Klick auf eine Zeile ging verloren, wenn die Liste zwischen Druecken und Loslassen neu aufgebaut wurde, etwa weil sich gerade ein Agentstatus aenderte. Chromium schickt dann keinen Klick (gemessen mit Edge 157). Stand der Tastaturfokus in der Wartet-Spur, ging der erste Klick auf eine andere Zeile sogar jedes Mal verloren: Die Spur sortierte neu, sobald der Fokus sie verliess. Waehrend eines Drucks wartet das Neuzeichnen jetzt bis nach dem Klick, hoechstens 2 s.
- Terminal: Mit "Screen reader support" kann ein Bildschirmleser den Fokus auf eine Zeile des Terminals setzen. Dort liess die App die Browsertasten durch: Strg+R lud die App neu, und alle Terminals und Verbindungen waren weg; Strg+P, F, S und Alt+Pfeil oeffneten Funktionen einer Webseite. Nur xterms Eingabefeld gibt diese Tasten noch an das Programm weiter.

## [0.3.3] - 2026-11-11

Bildschirmleser koennen den Inhalt der Terminals lesen, viele Hosts verbinden zugleich ohne Fehler, und Dialoge lassen sich auf dem Telefon leichter bedienen. Dazu Werkzeuge fuer die Versionsstellen und die NDK-Belege im Release-Ablauf.

### Added

- Terminal: Neue Einstellung "Screen reader support" (Einstellungen, Terminal, Karte "Accessibility", aus). Sie legt den Text der Terminals fuer Bildschirmleser wie NVDA, Sprachausgabe, VoiceOver oder TalkBack in den DOM (`screenReaderMode` von xterm.js); bisher war der Inhalt fuer sie unsichtbar. Gespeichert als `screen_reader_mode` unter `[ui]` in `settings.toml`; sie gilt sofort fuer jede offene Kachel. Mit einem echten Bildschirmleser noch nicht geprueft.

### Changed

- Android: In der kompakten Ansicht sind auch Eingabefelder, Auswahllisten und Knoepfe in Dialogen (Host, Session, Einstellungen, Rueckfrage zum Hostschluessel) und auf dem Erststart 40 px hoch statt 32 px, wie die uebrigen Trefferflaechen seit 0.3.2. Gerendert geprueft, nicht an einem Geraet.
- Release: `npm run bump` setzt die Version des eigenen Pakets auch an ihren acht Stellen in der Windows-Lizenzauswahl; bisher geschah das von Hand. `scripts/release-version.mjs` listet jede Stelle, die die Version aus `package.json` noch nicht traegt (Versionsdateien, alle drei Auswahlen, Changelog, englische Kurzfassung, Store-Texte, Kopf von `docs/stand.md`, `SECURITY.md`), und sein Test laeuft bei jedem Push.
- Android-Lizenzauswahl: Jeder Lauf von `android.yml` liest nach dem Bau aus jeder gebauten `libaidevbridge_lib.so`, welche Bibliotheken sie braucht und ob libunwind und die CRT-Objekte des NDK darin stecken (`scripts/android-native-evidence.mjs`, Artefakt `android-native-evidence`), und scheitert, wenn das nicht mehr zu den gebundenen NDK-Belegen passt. `licenses:derive` liest dafuer keine lokale Bibliothek unter `target/` mehr, die bisher alte Werte oder `null` lieferte und von Hand zurueckgeholt werden musste: Es behaelt die gebundenen Belege oder nimmt mit `--native-evidence <Datei>` die eines Release-Laufs.

### Fixed

- Verbinden: Mehr als acht Hosts, die zugleich verbinden (etwa ein wiederhergestellter Arbeitsplatz oder das Aufwachen aus dem Standby), scheiterten ab dem neunten sofort mit "Too many key preparations are already pending" oder "Too many hostname resolutions are already pending". Jetzt wartet ein Versuch bis zu 5 s auf einen der acht Plaetze; Abbrechen und die Fristen des Versuchs beenden das Warten.
- Stabilitaet: Brach ein Befehl unter der Sperre eines der internen Register (Hosts, Terminals, offene Rueckfragen) mit einer Panik ab, scheiterte danach jeder weitere Befehl bis zum Neustart der App, auch Trennen und Schliessen. Die Register bleiben jetzt benutzbar.

## [0.3.2] - 2026-11-10

Befunde einer Durchsicht vom 10.11.: Ein kurzer Haenger im Netz kostet nicht mehr die Steuerverbindung, die Telefonansicht passt Einstellungen, Fehlerstreifen und Trefferflaechen an, unerwartete Fehler erreichen den Nutzer, und Verbindungsausgaenge werden angesagt. Dazu Schranken im Release-Ablauf und im Audit.

### Changed

- Steuerverbindung: Laeuft die Frist eines Befehls ab, waehrend sein Kanal geoeffnet wird, bleibt die Steuerverbindung zunaechst stehen. Kommt die Antwort binnen 2 s danach, schliesst die App den spaeten Kanal; erst ohne Antwort bricht sie die Verbindung ab. Bisher kostete ein kurzer Haenger im Netz unter einer Lesung mit 0,5 bis 1 s Frist die Steuerverbindung und bei Passwort-Hosts eine neue Anmeldung (UX-Spec §5.1, Nachtrag vom 10.11.). Endet die Verbindung danach doch, nennt die Meldung weiter die Ursache ("open, timeout").
- Android: Die kompakte Ansicht passt jetzt auch an, was ausserhalb der Spalten liegt. Die Einstellungen stellen ihre Bereiche als Zeile ueber das Panel (bisher blieben ihm auf 360 px Breite 128 px), der Fehlerstreifen reicht von Rand zu Rand, die Sessionaktionen "Close terminal" und "End session" stehen immer in der Zeile (ohne Zeiger gab es sie nur an der Zeile der fokussierten Kachel), und Zeilen und Knoepfe der Schublade, das Kreuz der Dialoge und die Reiter der Einstellungen sind 40 px hoch. Gerendert geprueft bei 360 x 800 und quer, nicht an einem Geraet.
- Bildschirmleser: Verbunden, gescheitert und Verbindung verloren werden ueber die bestehende Live-Region angesagt, einmal je Wechsel. Der Inhalt des Terminals bleibt fuer Bildschirmleser unsichtbar (`stand.md`, Punkt 15).
- Release: Ein Release wird nur aus einem Commit gebaut, der auf `main` liegt (`scripts/release-on-main.mjs`), und bekommt die Marke "Latest" erst, wenn alle sechs Dateien daran haengen (`scripts/release-latest.mjs`); bisher zeigte `/releases/latest` minutenlang nur die APK oder nur die Desktop-Pakete. Der Android-Bau prueft Paketname, versionName und versionCode der gebauten APK (`scripts/android-apk-identity.mjs`). Der Text eines GitHub-Release beginnt mit einer englischen Kurzfassung der Version unter "What's new" (`docs/release/notes/<Version>.md`, vom Test `scripts/release-notes.test.mjs` fuer die Version in `package.json` verlangt) und sagt, dass das Changelog deutsch ist. NSIS-Archiv und -Plugin sind zusaetzlich per SHA-256 gebunden, und die Release-Bauten lehnen weitere geerbte Variablen ab, die Compiler oder Profil aendern.
- Audit: `cargo audit` scheitert auch an Meldungen der Art unsound (die zu `glib`, das in keinem ausgelieferten Paket steckt, ist ausgenommen), ein zweiter `npm audit` prueft ab der Stufe high auch die Entwicklungspakete, und `scripts/audit-workflow.test.mjs` scheitert, wenn eine Ausnahme ihren Grund in `Cargo.lock` verloren hat. `scripts/vendored-russh.test.mjs` gleicht `vendor/russh` mit `UPSTREAM-SHA256SUMS` ab. Dependabot fasst die Action-Updates einer Woche in einem Pull Request zusammen; `.gitignore` deckt Signaturmaterial von Apple und den Schluessel eines Play-Dienstkontos ab.
- Doku: `SECURITY.md` nennt als vorerst hingenommene Grenze, dass ein bekannter Host mit einem Schluessel anderen Typs die Rueckfrage des Erstkontakts bekommt (OpenSSH lehnt ab; Kommentar und Grenzen-Anleitung behaupteten Gleichheit), und beschreibt genauer, wann die App mit einem RSA-Schluessel signiert. `CONTRIBUTING.md` nennt die zwei Variablen, die eine Entwicklungsinstanz von den echten Einstellungen und dem echten Socket trennen; die Host-Anleitung nennt die 60 s der Fingerabdruck-Frage.

### Fixed

- Unerwartete Fehler: Ein Start, der nach dem Laden der Hosts scheiterte, eine abgelehnte Zusage ohne Behandlung oder ein Wurf in einem Rueckruf liessen die Oberflaeche ohne Meldung stehen. Jetzt zeigt die App die Startfehler-Box oder den Fehlerstreifen, jeden Rohtext einmal je Lauf. Wo das WebView kein WebGL2 hergibt, laedt das Terminal den WebGL-Renderer gar nicht erst; sein Scheitern beim Oeffnen stuende sonst bei jedem Start als ein solcher Fehler da.
- Fehlerstreifen: Sein Grund war durchscheinend, die Schrift von Kachelkopf und Terminal stand in der Meldung. Er ist jetzt deckend.
- "New session" lehnte einen Namen ab, den es nur auf tmux' Standard-Socket gibt, obwohl die Session auf dem eigenen Socket der App entsteht.
- Verlor ein Host die Terminalverbindung, sperrte die App eine offene Session des Standard-Sockets ueber den Namen und traf eine gleichnamige geschlossene auf dem eigenen Socket.
- Host bearbeiten: Wer einen Host mit Schluesseldatei speicherte, bevor die Schluesselliste da war, ersetzte den gespeicherten Schluessel still durch ssh-agent.
- "Add host": Ein Host, der gespeichert wurde, waehrend der Dialog schloss, erschien erst nach einem Neustart. Eine gescheiterte Pruefung liess "Running checks" stehen, und ein Vorschlag ohne `User` wurde unter seinem Hostnamen statt unter seinem Alias gespeichert.
- Neue Session: Die spaete Antwort mit dem Heimatverzeichnis ueberschrieb einen Ordner, der inzwischen im Baum gewaehlt war.
- Tastatur: Kuerzel und Escape wirkten hinter der Frage zum Hostschluessel; Escape schloss einen Dialog auch waehrend einer IME-Komposition.
- Einstellungen: Ein Schalter, der zurueckgestellt wurde, waehrend sein Schreiben noch lief, blieb in der Datei auf dem ersten Wert. Deaktivierte Knoepfe hellten beim Zeigen auf.
- Schluesseldatei: Die App liest als Schluesseldatei nur noch eine regulaere Datei bis 64 KiB. Ein `IdentityFile` aus `~/.ssh/config`, das ein Geraet oder eine sehr grosse Datei nennt, fuellte bisher den Speicher oder hielt die Vorbereitung an. Unter Windows gilt das auch fuer den Pfad einer benannten Pipe (`\\.\pipe\...`).
- Einstellungen unter Unix: `settings.toml` und ein fehlender Ordner werden nur fuer den Nutzer angelegt (0600, 0700), bisher mit den Standardrechten. Das betrifft vor allem einen Bau aus den Quellen unter Linux.
- Android: Der Kommentar eines in der App erzeugten Schluessels darf keine Steuerzeichen enthalten; er steht woertlich in der Zeile fuer `authorized_keys`.

## [0.3.1] - 2026-11-09

Befunde einer Pruefung vom 09.11.: Unter Android fragt die App nicht mehr ein zweites Mal nach "Geraete in der Naehe", solange der Dialog offen ist, und ein vorgemerktes Strg oder Alt der Touch-Leiste veraendert keinen eingefuegten Text mehr; Hostvorschlaege aus `~/.ssh/config` schneiden Kommentare am Zeilenende ab. Dazu robustere Downloads in der CI, eine Pruefung der Play-Notiz vor dem Release und die Einordnung von `rsa` 0.10.0.

### Changed

- CI: Der apt-Schritt in `rust (ubuntu)` hat je Versuch eine eigene Frist und bis zu drei Versuche; zweimal hing er rund 25 Minuten, bis der Job an seine Grenze kam. Der Gradle-Wrapper wartet beim Download von Gradle 60 s statt 10 s und versucht es dreimal nach, Gradle selbst versucht einen gescheiterten Download einer Abhaengigkeit fuenfmal ab 2 s statt dreimal ab 1 s. Zweimal war der Android-Bau an der Frist des Wrappers und an Antworten 429 und 504 hinter Maven Central gescheitert.
- Release: `scripts/store-changelog.test.mjs` verlangt fuer die Version in `package.json` die Notiz `changelogs/<versionCode>.txt` jeder Sprache des Store-Eintrags, nicht leer und hoechstens 500 Zeichen; ohne sie zeigte Google Play "Erste Android-Version". `android.yml` warnt, wenn ein Tag ohne sie zu Google Play hochlaedt. Die Release-Schritte in `CONTRIBUTING.md` starten vor dem Tag auch den Audit-Lauf.
- Doku: `SECURITY.md` nennt `rsa` 0.10.0 vom 08.11. als erste Version, die RUSTSEC-2023-0071 behebt, und warum die App sie noch nicht nimmt: App und vendortes russh 0.65.1 pinnen die Vorabversion, die App verlangt das Feature `sha2`, das 0.10.0 nicht mehr hat, und braucht fuer PKCS#1-v1.5-Signaturen das neue Feature `pkcs1v15`; russh pinnt ausserdem `ssh-key` 0.7.0-rc.11, das ebenfalls `sha2` verlangt, und `pkcs1` 0.8.0-rc.4, waehrend `rsa` 0.10.0 `pkcs1` 0.8.0 braucht. Die Installationsanleitung sagt, dass macOS die App unter 12.4 nicht startet; die Grenzen-Anleitung nennt die nicht gelesene systemweite `/etc/ssh/ssh_known_hosts` und Broadcast-Adressen als lokales Netz; die Vorlage fuer Fehlerberichte fragt unter Android nach der Version der Webansicht. Die Kommentare in `src/styles.css` tragen keine Verweise auf private Arbeitsschritte mehr, und `src/source-hygiene.test.ts` prueft auch CSS.

### Fixed

- Android: Ein auf der Touch-Leiste vorgemerktes Strg oder Alt galt auch fuer eine Einfuegung und machte aus ihrem ersten Zeichen, schon nach dem Entfernen der Steuerzeichen, ein Steuerzeichen, etwa aus "m" ein Enter, wenn das Programm kein Bracketed Paste nutzt. Jetzt gilt es nur fuer die naechste Taste.
- Android: Blieb der Dialog fuer "Geraete in der Naehe" laenger als 120 s offen, fragte der naechste Host erneut. Eine zweite Anfrage bei offenem Dialog beantwortet Android sofort und leer; die App nahm das als Ablehnung, nannte sie als Grund des Fehlers und verband nicht mehr neu, auch nach "Erlauben". Jetzt fragt kein weiterer Host neu, solange der Dialog offen ist: Nur der Aufbau, der ihn oeffnete, wartet auf ihn, hoechstens 120 s, die anderen gehen danach ohne Antwort weiter. Eine Ablehnung, die kommt, waehrend niemand wartet, gilt ohne neuen Dialog.
- Hostvorschlaege aus `~/.ssh/config`: Ein `#` am Anfang eines Worts beginnt wie bei OpenSSH einen Kommentar bis zum Zeilenende. Bisher ergab `Host web # prod` drei Vorschlaege (`web`, `#`, `prod`) und `HostName h # lab` den Namen `h # lab`.

## [0.3.0] - 2026-11-07

Neue Mindeststaende (macOS 12.4 statt 11, unter Android eine Android System WebView ab 105), Android 17 als Ziel mit der Berechtigung fuer Hosts im lokalen Netz, eingefuegter Text ohne Steuerzeichen und die Befunde einer Pruefung vom 07.11.: Eine Kachel, die beim Oeffnen geschlossen wird, reisst die Steuerverbindung nicht mehr ab, Eingaben gehen der Reihe nach hinaus, und Hosts mit mehreren Adressen verbinden schneller. Dazu die Lizenzhinweise aus einem Scan aller Komponenten.

### Changed

- macOS: Die App braucht macOS 12.4 oder neuer statt 11; darunter verweigert macOS den Start selbst (`LSMinimumSystemVersion`). Die Oberflaeche nutzt CSS `:has()` und `:focus-visible` und das Attribut `inert`, die das WebKit von macOS 11 nicht kennt: Dort fehlten Fokusringe und die Knoepfe der Sessions, und Dialoge sperrten den Hintergrund nicht. Unter macOS 11 und 12 kommt das WebKit einer App nur mit den Updates von macOS, ein neueres Safari aendert daran nichts. 0.2.7 ist damit die letzte Version fuer macOS 11. Der schmale Kachelkopf unter 260 px folgt jetzt der Breite, die das Raster setzt, statt einer Container-Abfrage, die erst Safari 16 kennt.
- Android: Die App braucht Android System WebView 105 oder neuer (unter Android 7 bis 9 dient Chrome als Webansicht). Mit einer aelteren sagt sie es beim Start und bietet den Play Store an; sie laeuft trotzdem weiter. README, Installationsanleitung, Store-Text und Release-Text nennen die Voraussetzung, und `SECURITY.md` fuehrt die Webansicht auf Systemen ohne Updates als bekannte Grenze.
- Android: Ziel ist Android 17 (API 37). Android 17 sperrt fuer solche Apps das lokale Netz, bis der Nutzer "Geraete in der Naehe" erlaubt; die App fragt danach, solange die Berechtigung fehlt, vor einer Verbindung zu einem Host im lokalen Netz (private IPv4- und IPv6-Adressen, Link-local, Multicast und Broadcast, Namen unter `.local` und Namen, die auf eine solche Adresse aufloesen; nicht: Loopback, `100.64.0.0/10` (Carrier-NAT, auch Tailscale) und `fd7a:115c:a1e0::/48`). Wird die Berechtigung abgelehnt und antwortet der Host nicht, nennt die Meldung den Grund und den Weg in die Einstellungen statt einer Zeitueberschreitung; das automatische Neuverbinden haelt dann an. Antwortet der Host trotz Ablehnung, etwa ueber ein VPN, das Android nicht sperrt, fragt die App fuer ihn bis zu ihrem Ende nicht mehr, und spaetere Fehler bleiben, wie sie sind. Hosts im Internet brauchen keine Berechtigung. `PRIVACY.md`, die Installationsanleitung, die Grenzen-Anleitung und der Release-Text nennen die neue Berechtigung.
- Lizenzen: Die Ordner `licenses` aller drei Pakete fuehren die Herkunftszeilen aus dem Quelltext von crypto-bigint 0.7.10 (`crypto-bigint-0.7.10-SOURCE-NOTICES.txt`), Vermerke des Privacy Scaling Explorations Team, der Rust Project Developers und von Sam Kumar, dazu den BSD-Kopf von Dmitry Vyukov aus futures-channel 0.3.34 und den fdlibm-Vermerk von Sun Microsystems aus crypto-primes 0.7.2, deren Bedingungen verlangen, den Vermerk zu erhalten (`docs/release/license-source-notices-2026-11-06.json`). Ein Scan aller 405 Komponenten der drei Auswahlen nach Copyright-Zeilen im Quelltext ergaenzt die Lizenzordner um die W3C-Lizenz und den W3C-Hinweis der Tastaturnamen in tao, um die Vermerke von Oleg Andreev (curve25519-dalek), der Deno-Autoren (tauri, tauri-plugin-fs), der HPCrypt Contributors und von Thomas Pornin (polyval), der humantime Developers (der), der Serde Developers (toml), von Nikolai Vazquez (cookie) und von Tencent und Milo Yip (dtoa), auf Android dazu von Siyu Wang (is-wsl) und Eric Kidd (cesu8) (`docs/release/license-source-notices-2026-11-06-scan.json`). Die `manifest.json` der Android-Lizenztexte nennt Mindest- und Ziel-SDK aus `app/build.gradle.kts` statt fester Werte. Der Windows-Laufzeithinweis nennt kein festes MSVC-Toolset mehr; die Release-EXE, mit Visual Studio 2026 gebaut, linkt dieselben Teile der Microsoft-Laufzeit wie bisher (`docs/release/license-windows-runtime-2026-11-05.md`).
- CI: `packages.yml` bewahrt die PDB des Windows-Baus 90 Tage als Artefakt `windows-symbols` auf, fuer die Pruefung der gelinkten Microsoft-Laufzeit nach einem Werkzeugwechsel. Ins Release kommt sie nicht.
- Doku: `SECURITY.md` ordnet die Meldungen zu Jackson 2.15.3 ein, das Tauris Android-Bibliothek mitbringt, und fuehrt die Warnungen von `cargo audit` mit dem Stand von `Cargo.lock`. Die Release-Schritte in `CONTRIBUTING.md`, der Lizenzanleitung und der Android-Anleitung nennen das Neubinden von `Cargo.lock` und `package-lock.json` nach dem Erhoehen der Version und den Probelauf vor jedem Tag.
- Verbindung: Hat ein Host mehrere Adressen, startet der Versuch zur naechsten, sobald einer scheitert oder 250 ms ohne Antwort bleibt (Happy Eyeballs, RFC 8305); der erste, der verbindet, gewinnt. Bisher versuchte die App die Adressen nacheinander, und eine still verworfene erste Adresse (etwa kaputtes IPv6 oder eine VPN-Route) verbrauchte das ganze Netzbudget von 15 s, bevor die naechste an die Reihe kam.
- macOS: Mit tmux' `mouse on` markiert Option+Ziehen Text, wie Umschalt+Ziehen unter Windows; das Terminalmenue und die Einstellungen nennen auf dem Mac Option. Option+Pfeil links und rechts springt in Textfeldern wieder wortweise: Die Sperre fuer Zurueck und Vor des Browsers gilt nur noch ausserhalb von macOS. Die Meldung zu einem unerreichbaren ssh-agent nennt unter macOS und Linux `SSH_AUTH_SOCK` und `ssh-add -l` statt eines PowerShell-Befehls, das Hostformular `~/.ssh` statt `%USERPROFILE%\.ssh`.

### Fixed

- Terminal: Wer eine Kachel schloss, waehrend ein Befehl ihres Oeffnens auf der Steuerverbindung noch seinen Kanal oeffnete, riss die Steuerverbindung des ganzen Hosts ab. Sessionliste, Statuspunkte, neue Sessions und Beenden standen dann bis zur Reparatur, bei Anmeldung mit Passwort bis zur erneuten Eingabe. Jetzt schliesst die App den spaeten Kanal, sobald der Host ihn bestaetigt, und gibt die Verbindung nur auf, wenn binnen zwei Sekunden keine Antwort kommt. Laeuft die Frist eines Befehls beim Kanaloeffnen ab, bleibt es wie bisher.
- Eingabe: Tastendruecke und kleine Einfuegungen gehen je Terminal der Reihe nach hinaus, jede erst nach der Antwort auf die vorige; was dazwischen getippt wird, geht gesammelt hinterher. Bisher konnten sich zwei gleichzeitig unterwegs befindliche Eingaben im Backend ueberholen, etwa ein Enter die letzten Zeichen davor.
- Hinweisleiste: Ein getipptes Passwort oder eine Passphrase bleibt bis zum Verbindungsversuch stehen, auch wenn der Fokus schon auf "Retry" steht und ein anderer Host derweil seinen Zustand aendert. Bisher war das Feld danach leer, und der Versuch lief ohne Geheimnis. Enter im Feld versucht es wie "Retry".
- Sessionliste: Scheitert schon die Abfrage der tmux-Version, etwa ohne freien Befehlsplatz beim Start mit vielen Kacheln, scheitert die Liste mit diesem Grund, und die naechste liest erneut. Bisher zeigte sie die eigenen Sessions bis dahin ohne Bindung, Status und Verlauf, unter dem Grund "tmux version is not a measured …".
- tmux: Das Anhaengen ueber den Namen (Server ohne gemessene Version, etwa tmux 3.2a unter Ubuntu 22.04) laeuft wie die Abfragen mit `tmux -u`. Auf Hosts ohne UTF-8-Locale fuer nicht-interaktive SSH-Befehle zeigte tmux sonst jedes Nicht-ASCII-Zeichen als `_`, auch die Rahmen der Agenten.

### Security

- Einfuegen: Die App entfernt aus allem, was aus der Zwischenablage eingefuegt wird, die Steuerzeichen (C0 ausser TAB, LF und CR, dazu DEL und C1), ueber alle Wege von System und App: Strg+V, Strg+Umschalt+V, Umschalt+Einfg, Menue und Rechtsklick, unter Android auch "Einfuegen" im Systemmenue. Was eine Tastatur-App unter Android aus ihrer eigenen Zwischenablage einsetzt, kommt als getippte Eingabe an und bleibt ungefiltert. Bisher klammerte xterm eine Einfuegung nur per Bracketed Paste; ein `ESC [201~` im Text schloss die Klammer vorzeitig, und der Rest lief als getippte Eingabe. Solcher Text kann aus einer Webseite stammen, aus einer angezeigten Datei oder per OSC 52 von einem anderen Host. Gewoehnlicher Text bleibt unveraendert.
- `~/.ssh`: Fehlt der Ordner beim ersten bestaetigten Hostschluessel, legt die App ihn unter macOS nur fuer den Nutzer an (0700), wie OpenSSH. Bisher entstand er mit 0755, und andere Konten des Rechners konnten `known_hosts` und damit die Hosts lesen.

## [0.2.7] - 2026-11-05

russh 0.65.1, die Abhaengigkeitsstufen vom 05.11. (Vite 8, TypeScript 6, Gradle 9 mit Android-Gradle-Plugin 9 und Kotlin 2, `dirs`, `toml` und `sha2`), der naechste Agent-Schluessel nach einer verweigerten Signatur und Hostschluessel nach `known_hosts` geordnet; dazu die Befunde einer Pruefung vor dem Release.

### Added

- CI: Die Testinstallation unter macOS listet nach dem Start auf, was die App unter `~/Library` angelegt hat, und behaelt die Liste als Artefakt; ein Fehler beim Auflisten haelt das Release nicht auf. Die erste Messung auf Apple silicon und Intel bestaetigt `PRIVACY.md`: nur die Daten der Webansicht unter `~/Library/WebKit` und `~/Library/Caches`.

### Changed

- CI: Die Live-Tests, die sonst nur gegen einen Testhost liefen, laufen im Ubuntu-Job gegen einen SSH-Server auf dem Runner selbst, mit eigens erzeugten ed25519- und RSA-Schluesseln und eigenem tmux-Socket. Alle Workflows nennen feste Runner-Images (`windows-2025`, `macos-26`, `ubuntu-24.04`) statt `*-latest`; die Rust-Jobs heissen `rust (windows)`, `rust (ubuntu)` und `rust (macos)`.
- CI: `vendored.yml` fuehrt neben den Bibliothekstests auch die Integrationstests des eingebetteten russh aus; seit 0.65.1 kompilieren sie unveraendert.
- Icons: `lucide-static` 1.69.0 statt 1.41.0. Die 19 Icons der App haben dieselbe Geometrie, `src/icons.ts` bleibt gleich. Das Lizenzinventar vergleicht eingebettete Icons jetzt mit allen SVG-Dateien von lucide, auch mit Aliasnamen wie `triangle-alert`, die `icon-nodes.json` nicht mehr fuehrt.
- Windows-Release: Die statische Bindung der VC-Laufzeit steht als `build.windows.staticVCRuntime` in `tauri.release.windows.json`. Die Umgebungsvariable `STATIC_VCRUNTIME`, die `tauri-build` als veraltet meldet, setzt das Release-Skript nicht mehr und weist eine geerbte weiter ab.
- Rust-Abhaengigkeiten: `dirs` 7, `toml` 1 und `sha2` 0.11 statt 5, 0.8 und 0.10, dieselben Hauptversionen wie Tauri und russh. Damit fallen `dirs` 5, `toml` 0.8 samt `toml_edit` 0.20 und die `windows-sys`-0.48-Familie aus dem Windows-Paket. `settings.toml` wird Zeichen fuer Zeichen gleich geschrieben und bleibt fuer aeltere Versionen lesbar; eine kaputte Datei nennt dieselbe Stelle, nur mit anderem Wortlaut.
- Frontend-Pruefwerkzeuge: TypeScript 6.0, Vitest 5 und jsdom 30 statt 5.6, 4.1 und 29. Die gebaute Oberflaeche bleibt Byte fuer Byte gleich. Neu ist `npm run typecheck`, das auch die Vite-Konfigurationen und die Skripte unter `scripts/` prueft (`tsconfig.node.json`, mit `@types/node`); die CI fuehrt es aus. 22 Skripte sind dort noch ausgenommen, weil ihnen JSDoc-Typen fehlen.
- Frontend-Bau: Vite 8 statt 6. Vite 8 baut mit rolldown statt mit Rollup und esbuild; die Oberflaeche wird weiter fuer Safari 14 und Chrome 87 gebaut, wie mit Vite 6, und behaelt ihre Lizenzhinweise (die xterm-Header im JS, den xterm-Hinweis im CSS); `npm run build` prueft danach, dass sie im Bundle stehen. Die Pruefwerkzeuge verlangen Node.js 24.15 oder neuer, aber nicht 25 (`engines` in `package.json`). Statt der esbuild-Helfer enthaelt sie Babel-Helfer fuer private Klassenmitglieder, deren MIT-Texte `THIRD_PARTY_LICENSES.md` jetzt mitfuehrt, dazu den Text von rolldown.
- Android-Bau: Gradle 9.6, Android-Gradle-Plugin 9.3 und Kotlin 2.2 statt 8.14, 8.11 und 1.9, nach der Vorlage der Tauri-CLI 2.12.4; dazu webkit 1.18, appcompat 1.8, activity 1.13, material 1.14 und lifecycle 2.11. Das Ziel-SDK bleibt 36. Neu binden Locks die Versionen der Gradle-Plugins und `verification-metadata.xml` die Pruefsummen aller Artefakte, die Gradle laedt; die CI laesst Clippy auch fuer das Android-Ziel laufen. Die Lizenztexte im APK fuehren die neuen Bibliotheken und den BSD-Text von ThreeTen-Backport, aus dem `kotlin.time` der Kotlin-Standardbibliothek stammt. Die Lizenzableitung waehlt das Archiv einer Bibliothek jetzt wie Gradle ueber die Android-Laufzeitvariante der Modul-Metadaten, statt die erste Datei im Gradle-Cache zu nehmen.
- Hostschluessel: Wie OpenSSH bevorzugt die App beim Aushandeln die Schluesseltypen, unter denen ein Host schon in `known_hosts` steht. Ein Host, der dort nur mit seinem ECDSA- oder RSA-Schluessel steht, verbindet sich damit ohne Rueckfrage, auch wenn er zusaetzlich einen ed25519-Schluessel hat. Bisher handelte die App ed25519 aus und fragte nach. `ssh-rsa` mit SHA-1 bleibt der letzte Rueckfall. Hat sich der bekannte Schluessel geaendert, lehnt die App ihn wie OpenSSH als geaenderten Schluessel ab, statt einen anderen Typ auszuhandeln und nachzufragen.

### Fixed

- ssh-agent: Verweigert der Agent die Signatur fuer einen Schluessel, etwa nach einer abgelehnten Rueckfrage (`ssh-add -c`) oder bei einem Sicherheitsschluessel ohne Beruehrung, probiert die App wie OpenSSH den naechsten Schluessel des Agenten. Bisher brach die Anmeldung beim ersten ab. Erst wenn keiner passt, meldet sie einen Signaturfehler und versucht nicht mehr selbst, die Verbindung wiederherzustellen. Das gilt auch, wenn der Server die Sitzung nach der Verweigerung beendet (etwa nach `MaxAuthTries`); die App meldet dann nicht "Host nicht erreichbar".

### Security

- SSH: russh 0.65.1 statt 0.65.0, mit denselben vier eigenen Aenderungen (`vendor/russh/AGENTBRIDGE-PATCH.md`). Es behebt die zwei am 03.11. gemeldeten, niedrig eingestuften Luecken GHSA-9264-jvgf-6w2f und GHSA-736f-c93q-9fwx, die die App nicht betrafen; der Audit-Workflow fuehrt keine Meldung mehr als akzeptiert. Dazu nimmt russh ECDSA-Signaturen von Servern an, die die Werte mit Nullen auffuellen (etwa Huawei VRP), wie OpenSSH.

## [0.2.6] - 2026-11-03

Ergebnis eines Code-Reviews: Die SSH-Verbindung schaltet den Nagle-Algorithmus ab, zwei kleine Fehler in der Oberflaeche sind behoben, die Doku zu Zwischenablage, Datenschutz und Beitragen ist berichtigt, und die CI prueft auch das eingebettete russh.

### Added

- CI: Der Workflow `vendored.yml` fuehrt die Bibliothekstests des eingebetteten russh aus, bei jeder Aenderung an `vendor/russh/`, `Cargo.lock`, `Cargo.toml`, `src-tauri/Cargo.toml` oder `rust-toolchain.toml` und auf Knopfdruck. Bisher liefen sie in keiner CI. Ein Skripttest gleicht jede Stelle, die die Rust-Version nennt, mit `rust-toolchain.toml` ab, auch die gepinnten Commits von `dtolnay/rust-toolchain`; ein weiterer die Features des Workflows mit der russh-Zeile in `src-tauri/Cargo.toml`.
- Beitragen: eine Vorlage fuer Pull Requests mit den Regeln aus `CONTRIBUTING.md`. `CONTRIBUTING.md` sagt, dass die Rust-Pruefungen, die Frontendtests und der Build auch unter Linux laufen und was sie dort brauchen, und fasst auf Englisch zusammen, was ein Pull Request mit geaenderter Abhaengigkeit fuer die Lizenzpruefung braucht.

### Changed

- README und Anleitungen: Das README ist ein kurzer Einstieg mit neuen Bildern, die Einzelheiten stehen in englischen Anleitungen unter `docs/guide/`. `scripts/readme-images/render.mjs` rendert alle Bilder aus der echten Oberflaeche mit Beispieldaten, auch die Telefonbilder des Store-Eintrags. `SECURITY.md`, `CONTRIBUTING.md` und die Fehlervorlage nennen Android und den aktuellen Release-Ablauf. Unter der Download-Tabelle steht, dass es keine Pakete fuer Linux-Desktops und iOS gibt.
- Datenschutzerklaerung (`PRIVACY.md`): nennt alle Ablageorte unter Windows und macOS, auch `known_hosts` in `~/.ssh` und die Daten der Webansicht, und wie man sie loescht. Dazu kommen der WebView2-Bootstrapper, den Setup-EXE und MSI laden, wenn WebView2 fehlt, und die Webansicht des Systems mit ihrer eigenen Datenpraxis. Die Anleitung zu gespeicherten Daten (`docs/guide/data.md`) nennt auch, dass die App tmux' Standard-Socket der Hosts liest und sich beim Oeffnen einer solchen Session als weiterer Client anhaengt.
- Zwischenablage: Die Grenzen-Anleitung und `SECURITY.md` sagen jetzt richtig, dass `set-clipboard` aus der eigenen `~/.tmux.conf` entscheidet, ob Programme per OSC 52 in die lokale Zwischenablage schreiben, auch auf dem Socket der App: beim Standard `external` nicht, solange tmux' `allow-passthrough` aus ist (ab tmux 3.3; aeltere reichen solche Sequenzen immer durch), mit `on` schon. Bisher hiess es, solche Kopien wuerden immer verworfen. `SECURITY.md` fuehrt das als akzeptiertes Risiko mit Abhilfe; das Verhalten der App bleibt gleich.
- `known_hosts`: Die Grenzen-Anleitung sagt, dass die App einen beim ersten Kontakt bestaetigten Hostschluessel mit dem Hostnamen im Klartext anhaengt, auch bei `HashKnownHosts yes`, und dass `ssh-keygen -H` die Datei danach hasht.

### Fixed

- Ein Fehlerbanner bleibt stehen, bis man es schliesst, auch wenn ein neutraler Hinweis es verdeckt, etwa der Hinweis an der Grenze der Kacheln: Schliesst der Hinweis nach 6 s, beim naechsten Druck in eine Kachel oder mit "Dismiss", steht der Fehler wieder da. Bisher verschwand er mit dem Hinweis.
- Wird die Systemuhr zurueckgestellt, waehrend eine Statusabfrage laeuft, etwa von einer Zeitsynchronisation, kommt die naechste Abfrage dieses Hosts trotzdem nach hoechstens 2 s. Bisher wartete sie zusaetzlich um den Betrag der Umstellung, und Statuspunkte, Wartet-Spur und Fenstertitel standen so lange still.
- SSH: Die App schaltet auf jeder Verbindung den Nagle-Algorithmus ab (`TCP_NODELAY`), wie OpenSSH fuer interaktive Sitzungen. Tastendruecke und andere kleine Pakete warten nicht mehr auf die Bestaetigung des vorigen Pakets, was vor allem auf Verbindungen mit hoher Latenz bremste.

### Security

- russh 0.65.0: Zwei am 03.11. veroeffentlichte, niedrig eingestufte Meldungen betreffen die App nicht. GHSA-9264-jvgf-6w2f trifft nur Clients, die den Callback `kex_done` nutzen, den die App nicht implementiert; GHSA-736f-c93q-9fwx trifft den SSH-Agent-Server von russh, den die App nie ausfuehrt. `SECURITY.md` begruendet das, der Audit-Workflow fuehrt beide als akzeptiert, und das naechste Update auf russh 0.65.1 behebt sie.

## [0.2.5] - 2026-10-31

Sicherheitsrelease: russh 0.65.0 behebt drei Luecken im SSH-Client, die 0.2.4 und frueher betreffen (siehe Security). Dazu Tauri 2.12, NSIS 3.13 fuer den Windows-Installer und eine gehaertete CI.

### Added

- Lizenzen: `npm run licenses:status` listet alle Abweichungen der drei Lizenzauswahlen auf einmal, getrennt in eigene Quellen und Fremdcode; `licenses:rebind-own` bindet geaenderte, neue und geloeschte eigene Quellen neu, `licenses:check` prueft alle drei Plattformen, `licenses:derive` leitet macOS und Android ab. Der neue CI-Job `licenses` scheitert, sobald ein Pull Request Fremdcode aendert, ohne dessen Lizenzen nachzuziehen, und prueft sonst alle drei Plattformen; bisher fiel das erst im Release-Probelauf auf. Den Ablauf beschreibt `docs/lizenzen-pflegen.md`.

### Changed

- Abhaengigkeiten: Tauri 2.12 (`tauri` 2.12.5, wry 0.57.1, tao 0.37.2, `@tauri-apps/api` 2.12.4, `plugin-dialog` 2.8.4, `plugin-opener` 2.7.2) und alle semver-kompatiblen Rust-Krates (`cargo update`, unter anderem tokio 1.54.1). Die Lizenzauswahlen fuer Windows, macOS und Android sind auf die neuen Versionen umgezogen; jede geaenderte, neue oder entfallene Lizenzdatei ist in `docs/release/license-rust-update-2026-10-29.json` und `docs/release/license-frontend-tauri-2.12-2026-10-29.json` belegt. Neu ist `scripts/release-license-update-cargo.mjs`, das die Windows-Auswahl auf ein geaendertes `Cargo.lock` uebertraegt; die macOS-Ableitung laeuft jetzt auch unter Windows.
- Installer: Die Release-Bauten fuer Windows und macOS laufen mit dem Tauri-CLI 2.12.4. Die Setup-EXE baut es mit NSIS 3.13 statt 3.11, das MSI weiter mit WiX 3.14.1; `nsis_tauri_utils` 0.5.3 bleibt. Plugins, Wizard-Bild und die WiX-UI-Teile sind wie bisher die gepinnten Originale (an den neu gebauten Installern Byte fuer Byte nachgeprueft), die NSIS-Lizenztexte tragen nur ein neues Copyright-Jahr, und das mitgelieferte NSIS-Quellarchiv ist jetzt `v313` (`docs/release/windows-installer-nsis-3.13-2026-10-30.md`).
- CI: `ci.yml`, `packages.yml` und `audit.yml` laufen bei einem Push nur noch auf `main`; ein Branch laeuft ueber seinen Pull Request. Bisher lief jeder Commit eines Pull Requests doppelt, was die macOS-Runner belegte (Wartezeiten bis 111 Minuten, abgebrochene Installationstests). Ein neuer Commit im selben Pull Request bricht den CI-Lauf des vorigen ab.

### Security

- SSH: russh 0.65.0 statt 0.63.2, mit den vier eigenen Aenderungen (`vendor/russh/AGENTBRIDGE-PATCH.md`). Es behebt drei Luecken, die den SSH-Client von 0.2.4 und frueher treffen: GHSA-3hm4-p7h4-rvwp (hoch: ein Hostschluessel mit verschachtelten Zertifikaten laesst den Stack ueberlaufen, noch vor der Pruefung des Hostschluessels; auch ein Angreifer im Netz), GHSA-4p9f-7p9m-5vfg (wiederholte `EXT_INFO`-Nachrichten lassen den Speicher unbegrenzt wachsen) und GHSA-fw5c-8223-6h42 (eine maximale Paketgroesse von 0 laesst das Schreiben in einen Kanal haengen). Ein Server konnte die App damit abstuerzen lassen oder anhalten, aber keine Daten lesen oder aendern.
- Audit: Weder `cargo audit` noch Dependabot sehen das eingebettete russh, deshalb blieben diese Meldungen fuenf Tage unbemerkt. Der Audit-Workflow prueft eingebettete Crates jetzt eigens gegen die GitHub-Advisory-Datenbank und die Meldungen des Upstream-Repositorys (`scripts/check-vendored-advisories.mjs`), woechentlich und bei jeder Aenderung unter `vendor/`.
- Vite 6.4.5 (GHSA-8g5g-mxqh-grgj: `server.fs.deny` liess sich mit Query-Parametern umgehen, nur im Entwicklungsserver). Die gebaute App ist Byte fuer Byte dieselbe wie mit 6.4.4 (`docs/release/license-frontend-vite-6.4.5-2026-10-29.json`).
- Android-Build: Die Gradle-Distribution ist per `distributionSha256Sum` an die offizielle Pruefsumme gebunden, und `android.yml` prueft vor jedem Bau, dass `gradle-wrapper.jar` ein von Gradle veroeffentlichtes Jar ist (`gradle/actions/wrapper-validation`).
- Repository: Tags `v*` darf nur ein Admin anlegen, verschieben oder loeschen (Ruleset "Release tags v*"). Damit kommt kein Workflow und kein Token ohne Admin-Recht ueber einen eigenen Tag an den Android-Signaturschluessel.

## [0.2.4] - 2026-10-29

Erstes Release mit Android (APK am Release, App Bundle fuer Google Play) und mit den Korrekturen aus dem Review vom 26.10.

### Added

- Android: aidevbridge laeuft auf Telefonen und Tablets ab Android 7.0 (Spec `docs/specs/2026-10-27-android-design.md`). Bis 720 px Breite zeigt die App eine kompakte Ansicht: oben eine Leiste mit "Sessions" und der fokussierten Session, darunter genau ein Terminal; die Seitenleiste ist eine Schublade darueber, die Zurueck-Geste schliesst sie. Unter dem Raster steht eine Tastenleiste mit Esc, Tab, Ctrl, Alt, Pfeilen, Home/End, PgUp/PgDn und `| ~ / -`; Ctrl und Alt gelten fuer die naechste Taste, auch von der Bildschirmtastatur. Wischen rollt das Terminal und laeuft nach schnellem Loslassen aus; bei tmux mit `mouse on` geht es als Mausrad an tmux. Statt ssh-agent bietet das Anmeldungsmenue "Generate new key..." (ed25519 in der App, mit der Zeile fuer `authorized_keys` zum Kopieren) und uebernimmt mit "Choose file..." eine private Schluesseldatei in die App. Hosts, Schluessel und `known_hosts` liegen im privaten Speicher der App und gehen in keine Android-Sicherung. Der Desktop aendert sich nicht.
- CI: Der Workflow `android.yml` baut bei jedem Push auf `main` und jedem Pull Request eine unsignierte Vorschau-APK. Ein Tag `v*` baut App Bundle und APK fuer arm64, armv7 und x86_64, signiert sie in einem eigenen Job, der als einziger den Schluessel aus dem Environment `android-release` bekommt, haengt `aidevbridge-<version>-android.apk` mit Build-Provenienz an das Release und schreibt einen Abschnitt "Android" in dessen Text; mit dem Secret `PLAY_SERVICE_ACCOUNT_JSON` laedt er das App Bundle zu Google Play. Store-Texte und -Grafiken liegen unter `fastlane/metadata/android/`, die Datenschutzerklaerung in `PRIVACY.md`, die Anleitung fuer die Veroeffentlichung in `docs/android-veroeffentlichung.md`.
- Lizenzen: Die Android-App liefert die Lizenztexte ihrer Fremdsoftware als `assets/licenses/` mit, aus der neuen Auswahl `docs/release/license-selection.android-universal.json` (`scripts/release-license-select-android.mjs`): die Rust-Krates und die Rust-Standardbibliothek der drei Android-Ziele, die eingelinkten Teile des NDK (libunwind, compiler-rt, Bionic-Startobjekte) und jede Java- und Kotlin-Bibliothek der Gradle-Lockdatei samt der NOTICE-Dateien von Jackson, Kotlin und kotlinx. cssparser, selectors und dtoa-short stehen unter MPL-2.0 und sind auf Android Teil der App; ihr Eintrag nennt die unveraenderte Quelle. Der Release-Lauf von `android.yml` prueft jede Datei in APK und App Bundle. `THIRD_PARTY_LICENSES.md` beschreibt den Android-Satz neben denen fuer Windows und macOS.

- CI: Der Workflow `audit.yml` prueft `Cargo.lock` und `package-lock.json` woechentlich, bei jeder Aenderung eines Lockfiles und auf Knopfdruck auf bekannte Sicherheitsmeldungen. RUSTSEC-2023-0071 (`rsa`) ist mit Begruendung ausgenommen, siehe `SECURITY.md`.
- Releases: Die Dateien, die der Lauf eines Tags an das Release haengt, tragen eine Build-Provenienz von GitHub. `gh attestation verify <Datei> --repo ITBrain258/aidevbridge --signer-workflow ITBrain258/aidevbridge/.github/workflows/packages.yml --source-ref refs/tags/v<Version>` prueft sie samt Workflow und Tag (GitHub CLI 2.68 oder neuer); die Android-APK attestiert `android.yml`, dort steht dieser Workflow in `--signer-workflow`. Beim Push eines Tags nennt die Provenienz den gebauten Commit, auch wenn der Tag waehrend des Laufs verschoben wird. Fruehere Releases haben keine.

### Changed

- Android: Die native Bibliothek geht ohne Symboltabelle in die App (12,9 statt 19,8 MB fuer arm64, die APK ist rund ein Drittel kleiner); die Symboltabelle liegt im App Bundle, damit Google Play Abstuerze im Rust-Teil mit Funktionsnamen zeigt. Bisher behielt auch die Release-App die Symbole, weil `keepDebugSymbols` aus der Tauri-Vorlage fuer alle Build-Typen galt.
- Terminal: Der Scrollbalken rechts im Terminal entfaellt, auf dem Desktop wie auf Android. Gescrollt wird mit dem Mausrad, durch Wischen oder in tmux; jedes Terminal gewinnt die 14 px des Balkens, bei Schriftgroesse 13 knapp zwei Spalten.
- CI: Der Workflow `packages.yml` ersetzt `macos.yml` und baut bei einem Tag `v*` alle Installer: MSI, Setup-EXE und ZIP mit `npm run build:windows` auf Windows und das DMG auf macOS. Jedes Paket wird auf einem frischen Runner installiert und gestartet, bis das Fenster erscheint; danach haengt der Workflow alle an das Release des Tags und schreibt je einen Abschnitt fuer Windows und macOS in dessen Text (`scripts/release-notes.mjs`). Ein Handlauf mit einem bestehenden Tag haengt an, was dessen Release noch fehlt.
- CI: Alle Actions sind per Commit gepinnt, Dependabot haelt sie aktuell, ausser `dtolnay/rust-toolchain`, das von Hand gehoben wird, und Checkouts behalten keine Zugangsdaten. Das Veroeffentlichen ersetzt keine Datei mehr: Fehlt einer Plattform ein Teil ihrer Dateien und weicht eine schon angehaengte Datei vom neuen Bau ab oder hat keinen Digest, bricht der Lauf ab, bevor er etwas anhaengt. Hat eine Plattform schon alle Dateien mit genau den Bytes des Laufs, schreibt er ihren Abschnitt im Releasetext noch einmal, auch wenn nichts mehr hochzuladen ist; so fehlen ihre Hashes nicht, wenn ein frueherer Versuch nach dem Hochladen abbrach. Ein Handlauf, der einen Tag nennt, wartet auf den Lauf dieses Tags und umgekehrt.
- Hosts anlegen, aendern und entfernen und die Einstellungen der Oberflaeche speichern `settings.toml` nicht mehr auf dem Hauptthread: Das Fenster steht nicht still, waehrend die Datei auf die Platte geschrieben wird. Die Speichervorgaenge eines Fensters laufen weiter nacheinander.
- `SECURITY.md` fuehrt bekannte Grenzen und akzeptierte Risiken an einer Stelle, je mit Begruendung und Weg zur Loesung: den SHA-1-Rueckfall bei Servern, die nur `ssh-rsa` anbieten, die fehlende erneute Pruefung des Hostschluessels beim Rekey, RUSTSEC-2023-0071, den russh-Servercode, die unsignierten Pakete und mehrere Fenster zugleich. Sie beschreibt auch die macOS-Lieferung.

### Fixed

- Ein Terminal oeffnet auch dann, wenn auf demselben tmux-Server gerade eine andere Session entsteht oder endet, etwa bei zweimal "New session" kurz nacheinander. Bisher scheiterte das Oeffnen mit "attach identity changed"; jetzt liest die Bestaetigung nach dem Anhaengen erneut, hoechstens viermal. Aendert sich die gewaehlte Session selbst, scheitert es weiter sofort.
- Statusabfrage: Die App liest tmux' Standard-Socket neben dem eigenen Socket statt danach, und die naechste Abfrage beginnt 2 s nach dem Beginn der vorigen statt 2 s nach ihrem Ende, fruehestens 0,5 s danach. Unter vier ungebremst ausgebenden Kacheln zeigt die Seitenleiste einen wartenden Agenten wieder binnen 4 s (gemessen hoechstens 3,3 s statt bis 5,0 s).
- Tastendruecke zwischen dem Klick auf eine Session und dem Anhaengen gehen nicht mehr verloren, ebenso die Antworten des Terminals auf die Abfragen von tmux: Die Kachel puffert sie und sendet sie nach dem Anhaengen in derselben Reihenfolge. Scheitert das Oeffnen, wird die Kachel vorher geschlossen oder gesperrt oder bricht die Verbindung ab, verwirft sie den Puffer. Einfuegen wirkt weiter erst in der angehaengten Kachel: Vorher weiss sie nicht, ob das Programm Bracketed Paste nutzt, und mehrzeiliger Text liefe Zeile fuer Zeile.
- Ein Fehler in einem Teil der Oberflaeche haelt die uebrigen nicht mehr an. Scheitert das Lauschen auf Terminalereignisse, meldet die Kachel einen Oeffnungsfehler und gibt ihren Platz unter den Oeffnungen ihres Hosts frei, statt still zu warten.
- Meldungen setzen jeden Wert genau einmal ein: Ein Hostname oder Anzeigename wie `a{message}` steht woertlich in der Meldung, statt ein zweites Mal ersetzt zu werden.
- Ein Hostname, der nie einer sein kann, wird vor dem Verbinden und vor dem Speichern mit einer klaren Meldung abgewiesen: leer, mit Leerzeichen, Steuerzeichen oder einem der Zeichen `, * ? ! [ ] | @ # / \`, etwa `user@host`. `~/.ssh/known_hosts` bekommt so keine Zeile, die OpenSSH als Muster liest. IPv6-Adressen mit Zone, `_` und internationale Namen gehen weiter.
- Lehnt der ssh-agent eine Signatur ab (abgelehnte Bestaetigung bei `ssh-add -c`, FIDO-Schluessel ohne Beruehrung), meldet die App "Secure signing failed" statt "Host not reachable" und versucht es nicht mehr automatisch erneut.
- Laesst sich nach dem Beenden einer Session nicht pruefen, ob sie wirklich endete, meldet die App das und bittet, die Sessionliste neu zu laden, statt die Session als beendet zu zeigen. Die Meldung nennt die Ursache und die Bitte je genau einmal.
- Die Vorschlaege aus `~/.ssh/config` beim ersten Start lesen die Datei wie OpenSSH: `Match`-Bloecke, `Schluessel=Wert`, Werte in Anfuehrungszeichen (etwa ein `IdentityFile`-Pfad mit Leerzeichen) und mehrere Muster in einer `Host`-Zeile. Es gilt der erste Wert; ist er unbrauchbar, bleibt das Feld leer.
- `settings.toml` wird dauerhaft geschrieben, ueber eine eigene temporaere Datei, die vor dem Umbenennen auf die Platte gebracht wird. Jede Aenderung liest die Datei neu und fuehrt nur sich selbst aus; schrieb ein anderes Fenster der App dazwischen, wiederholt sie sich auf dem neuen Inhalt und meldet nach drei Versuchen den Konflikt, ohne zu schreiben. Hosts eines anderen Fensters gehen so nicht mehr verloren. Temporaere Dateien eines abgebrochenen Speicherns, die aelter als zehn Minuten sind, entfernt der naechste Start.

### Security

- Ein Startordner mit `#` (etwa `C#Project`) startet eine neue Session jetzt genau dort. tmux wertete `#` im Startordner als Format aus: Solche Ordner starteten still in `$HOME`, und ein Ordner namens `#(befehl)` fuehrte den Befehl auf dem Host aus.
- Abhaengigkeiten im SSH-Pfad aktualisiert: crypto-bigint 0.7.10, ctutils 0.4.6 und tokio 1.53.3 beheben RUSTSEC-2026-0387, RUSTSEC-2026-0385 und RUSTSEC-2026-0386. Lizenzen und Lizenztexte bleiben gleich (`docs/release/license-rust-crypto-tokio-2026-10-26.json`).
- Die WebView hat nur noch die Rechte, die das Frontend nutzt (Ereignisse, Fenstertitel, Aufmerksamkeit, Dateiauswahl), statt `core:default`. Die Content-Security-Policy erlaubt keine `blob:`-Worker und keine `data:`-Schriften mehr und setzt `base-uri`, `form-action` und `object-src` auf `'none'`.

## [0.2.3] - 2026-10-25

An der App selbst aendert sich nichts; neu ist die Lieferung fuer macOS.

### Added

- macOS: ein Disk-Image fuer macOS 11 und neuer, ein Universal-Binary fuer Apple silicon und Intel, vorerst nur ad-hoc signiert. `npm run build:macos` baut es und prueft Architekturen, gelinkte Systembibliotheken, Inhalt des Bundles, Signatur und Inhalt des DMG; die Lizenztexte liegen in der App unter `Contents/Resources/licenses`. Die App fragt unter macOS 15 einmal nach dem Zugriff auf das lokale Netz, wenn sie einen Host dort erreicht. Signatur mit Developer ID und Notarisierung schalten sich ein, sobald die Apple-Secrets im Repository liegen.
- CI: Der Workflow `macos.yml` baut bei jedem Push und Pull Request ein Vorschau-DMG, installiert es auf einem Apple-silicon- und einem Intel-Runner und startet die App, bis ihr Fenster erscheint. Ein Tag `v*` baut das Release-DMG und haengt es samt `.sha256` an das Release des Tags, ohne Release legt er es an. Die Rust-Pruefungen laufen auch auf macOS.
- Eigene Lizenzauswahl fuer macOS (`docs/release/license-selection.macos-universal.json`), abgeleitet aus der Windows-Auswahl; `release-licenses.mjs` und `release-license-rebind.mjs` kennen die Profile `windows-x64` und `macos-universal`.

## [0.2.2] - 2026-10-25

### Added

- Sessions auf tmux' Standard-Socket, also die von einem einfachen `tmux` oder `tmux new`: Sie stehen unter jedem Host unter den eigenen als Gruppe "tmux sessions" und tragen in Kachelkopf, Wartet-Spur und Schnelloeffnen das Kennzeichen "tmux". Oeffnen haengt die App als weiteren Client an, ueber denselben geprueften Waechter wie bei eigenen Sessions und mit `attach-session -E`, damit `SSH_AUTH_SOCK`, `DISPLAY` und die uebrigen Namen aus `update-environment` der Session bleiben. Die App setzt dort keine Option, keinen Hook und keine Umgebung und beendet keine Session; "End session…" gibt es fuer sie nicht. Bedient werden Server mit tmux 3.3a und 3.6; fuer einen anderen nennt die Seitenleiste die Version. Sessions einer Sitzungsgruppe (`tmux new -t`) stehen in der Liste, lassen sich aber nicht oeffnen. Neue Sessions des Standard-Sockets erscheinen nach der naechsten Statusabfrage, hoechstens alle 10 s je Host.
- Schalter "Show tmux sessions" im Host-Dialog, Vorgabe an, auch fuer bestehende Hosts (`show_default_socket` in `settings.toml`). Aus, liest die App den Standard-Socket dieses Hosts gar nicht.
- Haengt an einer Session des Standard-Sockets schon ein anderer Client, sagt ein neutraler Hinweis beim Oeffnen einmal je Lauf, dass tmux das Fenster jetzt nach der Kachel bemisst.
- Gespeicherte Kacheln von Sessions des Standard-Sockets kommen nach einem Neustart zurueck, sobald die Liste ihres Hosts da ist. 0.2.1 verwirft solche Kacheln beim Lesen.

### Changed

- Liste und Statusabfrage lesen beide Sockets getrennt: Ein Fehler des Standard-Sockets laesst die eigenen Sessions aktuell, und sein Status veraltet allein.
- Die Bestaetigung nach dem Anhaengen prueft nur noch die Zeile des eigenen Clients streng. Ein anderer Client am selben Server, etwa im Kontrollmodus oder an einer Konsole ohne `/dev/pts/N`, laesst das Oeffnen nicht mehr scheitern.

## [0.2.1] - 2026-10-25

### Changed

- Agentstatus gegen die aktuellen Agentversionen gemessen: Claude Code 2.1.309, Codex 0.163.0 und 0.164.0 (Grok nicht erneut). Es gibt keine feste Versionsliste: jede Version zaehlt, solange ihre Ausgabe die gemessene Form hat; eine andere Form ergibt weiterhin unbekannt.
- Claude Code: Der Wartegrund "goal proposal" (neu in 2.1.309, dort eine Freigabe) ergibt wartet statt unbekannt.
- Codex: Die App liest die `tui`-Schluessel aus `/etc/codex/config.toml` und `$CODEX_HOME/config.toml`, nur solange Codex laeuft und nur diese Schluessel. Mit `tui.animations` oder `tui.effects.progress` aus zaehlt nur noch wartet, sonst unbekannt; mit eigenen Titelelementen (`tui.terminal_title`) unbekannt. Bisher zeigte ein arbeitendes Codex mit solchen Einstellungen untaetig. Ein Titel mit "Action Required" oder dem Mikrofonzeichen "●" vorn ergibt nie untaetig.
- Titelquelle: Der Agent einer Pane gilt ueber die Programmdatei (`/proc/<pid>/exe`) statt ueber den Prozessnamen, den ein Programm selbst setzen kann; ein Skript namens `codex` ist kein Codex. Titel ueber 1024 Byte und Pfade ueber 4096 Byte werden nicht gelesen. agy, das sich beim Start selbst ersetzt und aus `agy.<Ziffern>.old` weiterlaeuft, gilt weiter als agy.

### Fixed

- Eine Kachel haengt sich nach dem Verlust ihres Kanals nicht mehr still an eine neue Session gleichen Namens: Wurde die Session beendet und unter demselben Namen neu angelegt, zeigt die Kachel "This session has ended on the host" ohne Reconnect. Bisher las die Probe nach dem Verlust die Liste neu, und die Kachel zeigte danach die fremde Session (gefunden im M1-Tor).
- Nach einem Neustart zeigt die wiederhergestellte Kachel einer beendeten Session nur noch die Sperrleiste mit "This session has ended on the host", ohne das Banner "Couldn't open …" daneben. Die Sessionliste meldet eine tote Pane jetzt wie die Statusabfrage als beendet; bisher meldete sie unbekannt, und ein Neuladen der Liste setzte einen schon beendeten Status bis zur naechsten Abfrage zurueck (gefunden im M1-Tor).
- Beim Start mit gespeicherten Kacheln mehrerer Hosts aendern die Kacheln des zuerst verbundenen Hosts nicht mehr ihre Groesse, wenn ein weiterer dazukommt; Codex verlor dabei seinen Verlauf. Die App legt die Kacheln jetzt erst an, wenn jeder Host, den sie selbst verbindet, seine Liste hat oder sein Versuch endete, hoechstens nach 5 s, und dann alle auf einmal. Oeffnet der Nutzer vorher selbst eine Session, kommen die schon gelisteten sofort, vor seiner Wahl. Ein Host, der spaeter kommt, reiht seine Kacheln wie bisher ein.
- Eine grosse Einfuegung haelt die Oberflaeche nicht mehr sekundenlang an. Eingabe ueber 64 KiB geht in Teilen hinaus, je Terminal der Reihe nach; was waehrenddessen getippt wird, reiht sich dahinter ein, und scheitert ein Teil, entfaellt der Rest mit einer Meldung. Bisher stand die Seite bei 8 MB rund 6 s still, und mit ihr Eingabe, Groessenaenderung und Schliessen aller anderen Terminals; jetzt sind es rund 2,6 s, die das Einfuegen selbst braucht.
- In einer Kachel unter 260 px Breite bleibt der Titel lesbar: Der Host weicht, die Statuspille zeigt nur ihren Punkt (das Wort steht im Tooltip und fuer Bildschirmleser), der Groessenchip nur die Groesse in Warnfarbe.
- Der neutrale Hinweis an einer Grenze schliesst sich nach 6 s selbst und beim naechsten Druck in eine Kachel; bei neun Kacheln verdeckte er sonst die Koepfe der ersten beiden. Fehlermeldungen bleiben stehen, bis man sie schliesst.
- Eine gesperrte Kachel, die nach dem Neuverbinden ihres Hosts ein frisches Terminal bekommt, misst dieses ohne die Sperrleiste und braucht kein zweites `resize_terminal` mehr.
- Ein Tipp per Touch oder Stift auf eine Session eines anderen Hosts in der Seitenleiste geht nicht mehr verloren; die Markierung haelt jetzt bis zu seinem Klick still, wie bei der Maus.
- Ein gespeichertes Fenster unter der Mindestgroesse von 1100 x 600, etwa bei 100 % gespeichert und bei 150 % gestartet, wird beim Start auf diese angehoben.

## [0.2.0] - 2026-10-22

Erste oeffentliche Version, jetzt unter dem Namen aidevbridge.

### Added

- Dynamisches Raster: bis zu neun Terminals, die sich nach ihrer Zahl selbst anordnen, hoechstens acht je Host. Je Host oeffnen hoechstens vier Terminals zugleich; die uebrigen warten und zeigen "Opening…". Maximieren verbirgt die anderen Kacheln nur: ihre Terminals bleiben verbunden, Zurueckholen oeffnet nur Kacheln neu, deren Terminal keinen lebenden Kanal mehr hat (etwa nach einem Neuverbinden des Hosts), und Maximieren oder Zurueckholen heben keine Sperre auf. Ein Klick auf eine Session fuegt eine Kachel hinzu oder zeigt die vorhandene, die kurz aufleuchtet; Ctrl+Klick und Ctrl+Enter im Schnelloeffnen ersetzen die fokussierte. Zug am Kachelkopf tauscht zwei Kacheln, Zug an der Luecke aendert ihre Groesse (Doppelklick setzt zurueck); Ctrl+Shift+PageUp/PageDown und das Terminalmenue schieben die fokussierte Kachel. An einer Grenze erscheint ein Hinweis, geschlossen wird nichts. Ein Klick, der eine Kachel hinzufuegen wuerde, prueft die Grenzen, bevor er einen getrennten Host verbindet; Ctrl+Klick verbindet zuerst und zeigt den Hinweis gegebenenfalls danach.
- Wartet-Spur oben in der Seitenleiste: wartende Sessions, die aelteste zuerst, mit Wartezeit und Grund; offene Sessions zeigen in Liste und Spur ihre Kachelnummer. Ctrl+Shift+A folgt der Reihenfolge der Spur. Ctrl+Shift+E springt weiterhin auf die erste Hostzeile; die Spur erreicht man per Tastatur mit Pfeil hoch oder Pos1.
- Kacheln unter 80 x 20 zeigen "narrow". Eine volle Kanalgrenze nennt "{host} has no free terminal channel right now. Close a terminal and try again." (Rohtext hinter "Copy details"); ist nur gerade kein Terminalkanal frei, wartet das Oeffnen zuerst bis zu 2 s, etwa bis beim Ersetzen an der Grenze der alte Kanal geschlossen ist. Scheitert das allererste Oeffnen einer neuen Kachel daran, geht sie wieder; jede andere Kachel bleibt mit ihrer Sperrleiste.
- Die Live-Region nennt die Kachel mit "Terminal {index}: {session}" bei jeder Sessionwahl, bei Ctrl+Shift+1-9 und Ctrl+Shift+Up/Down, wenn der Fokus per Klick auf den Kachelkopf in eine andere Kachel wechselt und wenn er nach dem Schliessen zur Nachbarkachel wandert; ein Tausch oder Verschieben nennt "{session} moved to position {index}".
- Terminal in den Einstellungen: "Copy on select" (aus), "Use Ctrl+C and Ctrl+V" (an) und "Right click" mit "Menu" (Terminalmenue mit Copy, Paste, Select all und Find…) oder "Copy/Paste" (kopiert mit Markierung, fuegt sonst ein). Jede Kopie zeigt im Kachelkopf kurz "Copied".
- Links: Ctrl+Klick oeffnet http- und https-Links im Standardbrowser, auch OSC-8-Links; ein Klick ohne Ctrl tut nichts.
- Suchleiste in der Kachel mit Trefferzaehler, vorigem und naechstem Treffer und Gross-/Kleinschreibung; Enter und Shift+Enter springen, Esc schliesst.
- Eine Schriftgroesse fuer alle Terminals, 10 bis 20 px (Standard 13): Ctrl+Mausrad ueber einem Terminal, Ctrl+= / Ctrl+- / Ctrl+0 oder in den Einstellungen unter Terminal.
- Verlauf beim Anhaengen: Oeffnen und Wiederanhaengen zeigen bis zu 5000 Zeilen Verlauf der tmux-Pane (tmux 3.3a, 3.4 und 3.6; nicht waehrend eines Vollbildprogramms).
- Selbstheilung fuer Hosts mit Schluesseldatei oder ssh-agent: Eine abgebrochene Steuerverbindung wird repariert, eine verlorene Terminalverbindung (Standby, Netzwechsel, VPN) neu aufgebaut, mit bis zu fuenf Versuchen nach 2, 5, 15, 30 und 60 s. Ein wartender Versuch startet sofort bei Fensterfokus, ein Neuverbinden auch bei wiederkehrendem Netz; danach haengen sich die Kacheln mit Verlauf wieder an. Hostschluessel- und Anmeldefehler beenden die Reihe, Passwort- und Passphrase-Hosts bleiben von Hand. Waehrenddessen steht unter der Hostzeile nur eine ruhige Zeile ("Reconnecting live updates…" bzw. "Reconnecting…"); die Kacheln eines neu verbindenden Hosts zeigen "Reconnecting…". Eine Kachel, deren Kanal allein abriss, haengt sich bis zu dreimal selbst wieder an.
- Arbeitsplatz: Kacheln, verbundene und aufgeklappte Hosts, Seitenleistenbreite und je Host die letzten Verzeichnisse bleiben ueber Neustarts erhalten. Beim Start verbinden sich Schluessel- und Agent-Hosts wieder (hoechstens drei zugleich) und belegen ihre Kacheln; Passwort-Hosts bleiben offline. Abschaltbar in den Einstellungen unter General. Ein Klick auf eine Session eines getrennten Hosts verbindet ihn und oeffnet die Session.
- Schnelloeffnen (Ctrl+Shift+P): Sessions (wartende zuerst), Hosts und Aktionen mit Filter. Ctrl+Shift+N legt die Session auf dem Host der fokussierten oder zuletzt fokussierten Kachel an, sonst auf dem aktiven oder einzigen verbundenen Host, sonst ueber das Schnelloeffnen. Ctrl+, oeffnet die Einstellungen.
- Neue Session: Namensvorschlag aus dem gewaehlten Ordner (hoechstens 40 Zeichen, bei Kollision `-2`, `-3` ...), Liste "Recent" mit den letzten fuenf Ordnern je Host; der Fokus startet im Namensfeld.
- Hosts haben einen optionalen Anzeigenamen. Aendert sich nur er, bleiben Verbindung und Kacheln; geaenderte Verbindungsangaben werden zuerst gespeichert, danach verbindet der Host einmal neu und behaelt seine Kacheln.
- Seitenleiste: Ein zugeklappter Host zeigt wartende Sessions als "N waiting", "Reload sessions" ist ein Knopf der Hostleiste, und die Breite laesst sich zwischen 208 und 480 px ziehen (Doppelklick: 240 px); die Kacheln folgen dem Ziehen, die Terminals passen sich beim Loslassen einmal an.
- Barrierefreiheit: Dialoge tragen ihre Ueberschrift als Namen, fehlerhafte Felder sind markiert, Windows-Kontrastdesigns zeigen Fokus (durchgezogen) und Auswahl (gestrichelt) in der Systemfarbe. Tooltips von Knoepfen nennen ihr Kuerzel aus der aktiven Belegung.
- Sessionliste mit numerischer tmux-Identitaet auf tmux 3.0, 3.3a, 3.4 und 3.6 (von 3.6 nur die gemessene Ausgabe `tmux 3.6`, Ubuntu 26.04.1 mit Paket `tmux 3.6a-2ubuntu0.1`); Beenden und Status sind daran gebunden. Auf 3.3a, 3.4 und 3.6 bestaetigt das Oeffnen den angehaengten tmux-Client und die Pane, bevor das Terminal Eingaben annimmt; 3.0 und andere Versionen oeffnen ueber den Namen.
- Agentstatus fuer Claude Code: Alle rund 2 s kombiniert ein Overlay mit fuenf kurzen Befehlen je Host (unabhaengig von der Zahl der Sessions; eine unbekannte Claude-Zeile trifft nur ihre Session) das tmux-Inventar (unbekannt/beendet) mit einem lesenden `claude agents --json` (arbeitet/wartet/untaetig), gebunden an den Pane-Prozess oder dessen direktes Kind. Auf dem Host wird nichts installiert oder geschrieben; zu Codex und Grok siehe den naechsten Punkt, agy, OpenCode und Gemini CLI zeigen unbekannt. Anzeige als farbige Pille mit eigener Form in Sessionzeile und Kachelkopf (Waiting, Busy, Idle, Ended, Unknown), Grund im Tooltip; das Kanalwort der Sessionzeile steht dann im Tooltip der Zeile. Nach gescheiterter Abfrage, gestoerter Kontrollverbindung oder Neuverbindung zeigt die Pille "As of hh:mm" statt des letzten Werts.
- Agentstatus fuer Codex und Grok aus dem Terminaltitel, den tmux je Pane haelt: ein zusaetzlicher lesender Befehl je Poll und Listenabruf liest den Titel der aktiven Panes und die Programmnamen unter der Pane-Shell aus `/proc` (keine Kommandozeilen). Der Titel zaehlt nur, solange der Agent dort laeuft, und nur in den gemessenen Formen (Codex 0.154.0, Grok 1.0.30; Groks Freigabetitel `⚠ Action Required` aus der Messung mit 1.0.13 ergibt wartet); jede andere Form ergibt unbekannt. Eine gebundene Claude-Zeile hat Vorrang. agy und OpenCode zeigen keinen Status im Titel und bleiben unbekannt; Gemini CLI ist nicht gemessen.
- Aufmerksamkeit: Zahl wartender Sessions im Fenstertitel, einmaliges Taskleisten-Blinken bei unfokussiertem Fenster, Ctrl+Shift+A springt zur naechsten wartenden Session. Hosts ohne aktuellen Status zaehlen nicht mit.
- Getrennte SSH-Verbindungen fuer Kontrollbefehle und Terminals, an denselben Hostschluessel gebunden. Ein reiner Kontrollausfall erhaelt nutzbare Terminals und die letzte Sessionliste.
- Sichtbare Listenaktualitaet: fehlgeschlagenes Laden und veraltete Listen zeigen Fehler sowie gegebenenfalls den letzten erfolgreichen Abruf; nie geladen und bestaetigt leer bleiben unterscheidbar.
- **Restore updates** in der Seitenleiste ersetzt nur die Kontrollverbindung mit frischer Anmeldung; Schluessel- und Agent-Hosts reparieren sie zuerst selbst (bis zu fuenf Versuche). Passwort oder Passphrase werden bei Bedarf erneut eingegeben; ein gespeicherter Credentialcache wird dafuer nicht verwendet.
- Einstellungen mit Navigation links und Inhalt in Karten, Bereiche General, Appearance, Terminal, Shortcuts und About; Pfeiltasten, Pos1 und Ende wechseln den Bereich. Shortcuts listet alle App-Kuerzel aus der aktuellen Belegung, jede Taste als eigener Chip; eigene Kuerzel sind vorbereitet, aber noch nicht belegbar. About zeigt Version, Commit, Lizenz und den Pfad der Einstellungsdatei, "Copy version info" kopiert `aidevbridge <Version> (<Commit>)`.
- Windows-Lieferlauf `npm run build:windows`: baut aus einem sauberen, committeten Checkout mit gepinnten Werkzeugen MSI, NSIS und ZIP aus einem nativen Build, legt die ausgewaehlten Lizenztexte und die Quellarchive der Installerwerkzeuge offline bei und prueft ZIP-Inhalt und Manifest; `node scripts/release-windows-artifacts.mjs verify` prueft einen Lauf nach. Unsigniert, ohne Installation und Veroeffentlichung.

### Changed

- Neuer Name aidevbridge: Fenstertitel, Programm `aidevbridge.exe`, Pakete `aidevbridge-<Version>-windows-x64.*` und die Kennung `io.github.itbrain258.aidevbridge` statt `dev.agentbridge.app`. Die Einstellungen liegen jetzt im Ordner der Kennung, `%APPDATA%\io.github.itbrain258.aidevbridge\settings.toml`, neben der Fensterlage; der NSIS-Deinstaller entfernt beide, wenn man das Loeschen der App-Daten waehlt. Zum Wechsel siehe Upgrade. Der tmux-Socket auf den Hosts heisst weiter `agentbridge`, laufende Sessions bleiben sichtbar.
- Die Schalter des Debug-Baus und die Live-Tests lesen `AIDEVBRIDGE_*` statt `AGENTBRIDGE_*`. Neu ist `AIDEVBRIDGE_LEGACY_SETTINGS_DIR`: Nur damit uebernimmt eine Testinstanz mit `AIDEVBRIDGE_SETTINGS_DIR` Einstellungen aus einem alten Testordner.
- Werkzeugleiste mit Umschalter 1/2/4 und Ctrl+Shift+G entfallen. Ctrl+Shift+1-9 fokussieren die Kachel an dieser Position, Ctrl+Shift+Up/Down die vorige oder naechste Kachel. "Reconnect" haengt die Kachel an ihrer Position neu an und montiert das frische Terminal gleich in Endgroesse.
- Ein Klick auf eine Session beendet das Maximieren einer anderen Kachel, statt deren Session zu ersetzen; Ctrl+Shift+1-9 und Ctrl+Shift+Up/Down beenden es ebenfalls.
- settings.toml: `[workspace]` speichert bis zu neun Kacheln und `tiles_version = 2`; `layout` wird abgeleitet geschrieben, damit 0.1.2 die ersten vier zeigt.
- Kuerzelregel: App-Kuerzel nutzen Ctrl+Shift. Ausnahmen sind Ctrl+C mit Markierung und Ctrl+V (in den Einstellungen unter Terminal abschaltbar) sowie Ctrl+, und Ctrl+= / Ctrl+- / Ctrl+0, fuer die xterm keine Terminaleingabe erzeugt.
- Fenster mindestens 1100x600 statt 1100x700, damit es bei 150 % Skalierung passt.
- Statusabfrage: Der naechste Poll eines Hosts beginnt fruehestens 2 s nach dem Ende des vorigen und setzt aus, solange die Sessionliste laedt; verzichtbare Lesungen starten nur mit genug Restzeit. Die Sessionliste laedt nur nach einer Reparatur der Steuerung neu, nicht bei jedem Zustandswechsel.
- `settings.toml` hat neue Felder unter `[ui]` und den Abschnitt `[workspace]`; die Dateiversion bleibt 1. Aeltere Builds lesen die Datei weiter, lassen die neuen Felder beim naechsten Speichern aber weg.
- Die App haengt ihre tmux-Option `terminal-overrides` an die Standardliste an, statt sie zu ersetzen; `mouse` und `set-clipboard` setzt sie weiterhin nicht.
- Keine tmux-Statuszeile mehr in den Kacheln: Derselbe tmux-Aufruf, der ein Terminal anhaengt, setzt vorher `set -g status off` auf dem Socket `agentbridge`. Sessionname, Host und Status stehen im Kachelkopf, und jede Kachel gewinnt eine Zeile. Das gilt fuer jede Session des Sockets ohne eigene `status`-Einstellung, auch fuer einen Client, der per Hand anhaengt.
- Fehlt tmux auf dem Host oder ist es zu alt, nennt die Preflight-Meldung den Weg ueber die Paketverwaltung. Die App installiert weiterhin nichts auf dem Host.
- Der Paaraufbau liest und decodiert einen Dateischluessel einmal und bereitet beide RSA-Anmeldungen vor dem ersten TCP-Aufbau vor. Das gesamte Paar teilt die Vier-Minuten-Frist; jede Verbindung hat 15 Sekunden fuer Netzwerkaufbau und eine Minute fuer Authentifizierung. Ein bestaetigungspflichtiger SSH-Agent kann zwei Freigaben verlangen.
- `russh` ist exakt auf 0.63.2 festgelegt, mit lokalen Patches fuer das Schliessen von SSH-Kanaelen, einen Beobachter fuer das Kanalende und ein manuelles Empfangsfenster fuer Terminalkanaele; Krypto-Code und Produktionsfeatures bleiben unveraendert. Herkunft, Umfang und Lizenz stehen in [vendor/russh/AGENTBRIDGE-PATCH.md](vendor/russh/AGENTBRIDGE-PATCH.md).
- Gezielte Dependency-Patches fuer Vitest, Nano ID, chacha20, event-listener und wnaf.
- Farbwahl statt zwei fester Themen: 7 Akzente (Tuerkis, Blau, Violett, Pink, Rot, Orange, Gruen) auf 2 dunklen Grundtoenen (Graphit, Schiefer), also 14 Varianten, unter Appearance. Die bisherigen Werte `turquoise` und `slate` in `settings.toml` bleiben gueltig und werden weiter so geschrieben, damit aeltere Builds sie lesen; ein unbekannter Wert faellt mit Hinweis auf Tuerkis zurueck. "Connecting" nutzt feste neutrale Farben, damit ein gruener Akzent nicht wie verbunden wirkt, und Gefahrknoepfe tragen ein Warnsymbol, damit sie bei rotem Akzent unterscheidbar bleiben.
- Bauen aus dem Quelltext verlangt Node.js 24 oder neuer.

### Fixed

- Endet die Verbindung waehrend der Anmeldung, etwa weil der Server nach zu vielen Versuchen trennt oder das Netz wegbricht, meldet die App einen Verbindungsfehler statt "The server does not offer this authentication method".
- Ctrl+Shift+B (Seitenleiste ausblenden) liess die Terminals auf zwei Spalten schrumpfen.
- Beim Entsorgen eines Terminals wird sein WebGL-Kontext freigegeben.
- Der erste Klick auf eine Session oder Hostzeile eines Hosts, dessen Hostleiste gerade verborgen ist, geht nicht mehr verloren: Die Leiste erscheint erst nach dem Klick. Ein Doppelklick wirkt nur einmal.
- Kopieren und Einfuegen unter Windows wie in Windows Terminal: Ctrl+C kopiert eine Markierung (ohne Markierung geht weiter ^C an das Programm), Ctrl+V, Ctrl+Shift+V und Shift+Insert fuegen nativ ein, ohne nach einer Erlaubnis zu fragen; Ctrl+Shift+C und Ctrl+Insert kopieren. Auf Hosts mit `set -g mouse on` markiert Ziehen in tmux, und die Kopie kommt per OSC 52 in der Windows-Zwischenablage an; Shift+Ziehen markiert lokal. Bisher brach Ctrl+C den Agent ab, Ctrl+V kam als ^V an, auf solchen Hosts markierte nur Shift+Ziehen, und Kopier- oder Einfuegefehler erschienen als "Could not open this terminal …".
- Keine falsche Verbindungsmeldung mehr in der Hostzeile, solange das Terminal laeuft: Nur ein verlorener Transport gilt als Ausfall der Steuerverbindung. Bisher machte eine langsame oder gescheiterte Statusabfrage die Steuerung verdaechtig ("Session updates need attention") und nach drei Fehlschlaegen in Folge unbrauchbar ("Control connection interrupted"), obwohl das Terminal ueber die zweite Verbindung weiterlief. Faellt die Quelle eines Status aus, springt er nicht mehr auf Unknown, sondern bleibt als "As of hh:mm" stehen; kehrt danach Waiting zurueck, blinkt die Taskleiste nicht erneut.
- Eine Kachel, deren Kanal bei minimiertem Fenster abriss, bleibt nicht mehr bei "Not attached" stehen, sondern haengt sich nach dem Wiederherstellen selbst wieder an.
- F5, Ctrl+R und andere Browsertasten laden die App nicht mehr neu; ausserhalb von Textfeldern und Terminal erscheint kein Browsermenue mehr. Im Terminal gehen diese Tasten weiter an das Programm, Browser-Medientasten wirken nirgends.
- In Textfeldern bleiben Ctrl+Shift+Links/Rechts, Pos1, Ende und Z sowie Ctrl+Shift+V beim Feld; ein Esc, das ein Feld oder die Suche schliesst, hebt keine Maximierung mehr auf.
- Das leere Raster nennt nur noch Kuerzel, die wirken.
- Meldungen sagen, was passiert ist und was zu tun ist. Rohtexte des Backends stehen hinter "Copy diagnostics" bzw. "Copy details", ausser sie sind selbst der Hinweis, was zu tun ist.
- Eine lange Hostliste in der Seitenleiste scrollt, statt abgeschnitten zu werden; Knoepfe der Hostleiste behalten beim Neuzeichnen den Fokus.
- Beim Start blitzt das Fenster nicht mehr weiss auf.
- Remote-Kommandos und Terminal-Attach haben jeweils eine vollstaendige 15-Sekunden-Frist ueber Kanalaufbau, Requests und Antworten. Folgepruefungen teilen dieselbe Command-Frist; Kanal-Cleanup verlaengert die Rueckgabe nicht.
- Abgebrochene oder ueberholte Terminal-Opens und verspaetete Terminalereignisse koennen keine neuere Kachel uebernehmen oder sperren; ein Attach-Timeout beendet keine anderen nutzbaren Terminals.
- Unbestaetigte Create-/Kill-Ausgaenge nach moeglichem Absenden werden als unklar gemeldet und nicht automatisch wiederholt. Die Meldung fordert zum Neuladen der Sessionliste auf; ein Timeout ist kein Remote-Rollback.
- Lokale RSA-Dateischluessel werden vor dem Verbindungsaufbau vorbereitet und mit Zufallsblinding signiert; Fehler der Zufallsquelle brechen die Anmeldung ohne ungeblendeten Rueckfall ab.
- Verschluesselte PKCS#8-Dateischluessel mit gueltiger PEM-/DER-Huelle loesen bei fehlender Passphrase die vorhandene Passphrasenabfrage aus.
- Gesperrte SSH-Hostschluessel (`@revoked`) bleiben auch dann abgelehnt, wenn ihr Hostfeld Muster enthaelt, die die App nicht auswertet; die konservative hostuebergreifende Regel ist im README erklaert.
- Erststart bindet Preflight und Speichern an den aktuellen Verbindungsversuch; verspaetete Antworten und Zurueck waehrend des Speicherns koennen keine falsche Verbindung uebergeben.
- Host-Bearbeitung aktualisiert den gespeicherten Eintrag atomar mit unveraenderter ID. Speicherfehler erhalten den Entwurf; fehlgeschlagenes Entfernen behaelt den getrennten Host sichtbar und meldet den Fehler.
- Tastaturfokus bleibt bei laufenden oder fehlgeschlagenen Host-Aenderungen auf erreichbaren Bedienelementen und kehrt beim Schliessen verlaesslich zurueck.
- Kachel-Reconnect baut ausgefallene Hostverbindungen wieder auf und fuehrt bei Bedarf zur Passwort-/Passphrasenabfrage; laufende Verbindungsversuche werden nicht verdoppelt.
- Verspaetete Sessionantworten nach Trennen, Entfernen oder Wiederverbinden ueberschreiben keine aktuelle Sessionliste mehr; Anlegen und Beenden werden je Verbindung geordnet verarbeitet.
- Fehlgeschlagene tmux-Abfragen gelten nicht mehr pauschal als leere Sessionliste; Beenden meldet bei gescheiterter Kontrollabfrage keinen Erfolg.
- tmux-Abfragen behalten Unicode-Namen trotz festgelegter Fehlermeldungssprache bei.
- SSH-Kommandos ohne Exitstatus oder Exit-Signal melden einen unbekannten Ausgang statt Erfolg.
- Fehlgeschlagene tmux-Servervorbereitung stellt `exit-empty` nach Moeglichkeit wieder her.
- Ctrl+Shift+1 bis 9 funktioniert auch mit den Shift-Zeichen deutscher und US-Tastaturlayouts.
- Endet der SSH-Kanal einer Kachel, sperrt die Kachel Eingabe und Groessenaenderung auch dann, wenn noch Ausgabe in der Warteschlange steht; bereits empfangene letzte Ausgabe bleibt erhalten.
- Auf einem Host ohne laufenden tmux-Server der App (frischer Host, Neustart der VM, letzte Session beendet) zeigt die Sessionliste wieder eine leere Liste statt eines Fehlers, und das Beenden der letzten Session meldet keinen Fehler mehr. Der Server gilt nur als abwesend, wenn tmux 3.3a, 3.4 oder 3.6 genau den vorhergesagten Socket-Pfad nennt; unter tmux 3.0 bleibt eine fehlgeschlagene Liste ein Fehler.
- Viel Ausgabe trennt ein Terminal nicht mehr: Bei `yes`, einem grossen `cat` oder einem Build mit viel Ausgabe riss der Terminalkanal schon mit einer Kachel nach gut einer Sekunde ab ("Reconnecting…"). Jetzt gibt jedes Terminal sein SSH-Fenster erst frei, wenn es die Ausgabe abgenommen hat; ist es langsamer als die Ausgabe, wartet der Host, und tmux ueberspringt fuer dieses Terminal Zwischenstaende und zeichnet neu.

### Security

- known_hosts: Steht ein Host nur gehasht darin (`|1|...`, etwa nach `HashKnownHosts yes`), gilt ein anderer Schluessel desselben Typs als Schluesselwechsel und wird ohne Rueckfrage abgewiesen, statt als Erstkontakt die Vertrauensfrage zu stellen; ein passender gehashter Eintrag gilt als bekannt.
- OSC-8-Links, deren sichtbarer Text nicht ihr Ziel zeigt, oeffnen nach Ctrl+Klick nicht sofort: am Zeiger stehen das volle Ziel und "Open link". Der Tooltip nennt das Ziel schon beim Ueberfahren.
- `pageant` 0.2.4 statt 0.2.1 (GHSA-g4mp-vgx3-xrvm). Die App spricht den Windows-OpenSSH-Agenten ueber dessen Pipe an und ruft Pageant nicht auf; der Code steckte trotzdem im Binary.
- [`SECURITY.md`](SECURITY.md): Meldeweg ueber GitHub Private Vulnerability Reporting, unterstuetzte Versionen, gespeicherte Daten, Begruendung zu RUSTSEC-2023-0071 und das Pruefen der SHA-256-Werte.

### Upgrade

- Von agentbridge: Liegt im Ordner der Kennung beim Start keine `settings.toml`, uebernimmt aidevbridge die aus `%APPDATA%\agentbridge\`; nur diese Datei geht mit, Hosts, Kacheln und Sessions bleiben erhalten. Der alte Ordner bleibt unveraendert und kann nach dem Wechsel geloescht werden; solange er liegt, holt ein Start ohne neue `settings.toml` ihn erneut.
- Fensterlage und -groesse sowie die WebView2-Daten haengen an der Kennung und beginnen neu: Das Fenster startet einmal in der Vorgabegroesse, `%APPDATA%\dev.agentbridge.app\` und `%LOCALAPPDATA%\dev.agentbridge.app\` bleiben als Reste liegen. Das Farbschema kommt aus `settings.toml` und bleibt.

## [0.1.2] - 2026-09-06

### Added
- Zwei Themen (Tuerkis auf Graphit, Blau auf Schiefer) im Einstellungsdialog (Zahnrad im Seitenleistenkopf); gespeichert in `settings.toml` unter `[ui]`.
- Erststart als Willkommensseite mit Vorschlaegen aus `~/.ssh/config`, Passwort-/Passphrasenabfrage in der Zeile, Pruefliste.
- Lucide-Icons (Lizenz in THIRD_PARTY_LICENSES.md).
- Fenstergroesse, -lage und maximierter Zustand bleiben ueber Neustarts erhalten.
- Eigenes App-Icon (Eingabeaufforderung auf Akzentflaeche) statt der Tauri-Vorlage.

### Changed
- Oberflaeche nach UI-v2-Spec: Seitenleiste mit Hostkarten und Kuerzeln, Kacheln als Panels mit Akzentkontur, gemeinsame Dialoghuelle, Fenster 1280x800 (mindestens 1100x700).
- Terminal-Scrollbalken bleibt sichtbar.
- Seitenleiste: Sessionaktionen als Icons in der Zeile, kurze Zustandspille (Online/Offline), Kuerzel bei IP-Adressen aus dem letzten Oktett; Leerzustand ohne verbundenen Host mit einem Satz; New session nur bei verbundenem Host.

## [0.1.1] - 2026-09-05

### Fixed
- Sperrleiste war an jeder Kachel dauerhaft sichtbar.
- Ausgabe gleichnamiger Sessions auf zwei Hosts landete in beiden Kacheln.
- RSA-Schluessel wurden nur mit SHA-1 angeboten und von OpenSSH ab 8.8 abgelehnt.
- Rotes Fehlerbanner bei jedem von aussen beendeten tmux.
- Unlesbare known_hosts galt als leer; Preflight pruefte TMPDIR statt TMUX_TMPDIR; anderer Schluesseltyp galt als Angriff.
- Relative Pfade und Steuerzeichen aus Hostdaten konnten den Aufruf haengen lassen.
- Passwort-Hosts liessen sich nach einem Neustart nicht mehr verbinden.
- TOFU-Rueckfrage war fuer Tastatur und Hilfstechnik nicht modal.

### Changed
- russh 0.63.
- Version und Commit stehen in der Seitenleiste und im Diagnosetext.
- Content-Security-Policy gesetzt.

### Upgrade
- Hosts, die vor 0.1.1 per Passwort angelegt wurden, tragen noch keine gespeicherte Anmeldeart. Die App zeigt fuer sie nach einem gescheiterten Versuch ein Passwortfeld in der Hinweisleiste; dauerhaft behebt es Bearbeiten des Hosts und Auswahl von Passwort.
