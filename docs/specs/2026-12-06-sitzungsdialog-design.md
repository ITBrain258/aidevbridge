# Sitzungsdialog: Ordner anlegen und Verzeichnisauswahl

**Datum:** 06.12.2026
**Stand:** Der Maintainer hat am 06.12. Variante A gewählt, nur für diesen Dialog. Teil 1 (§2) und Variante A (§3.1, §3.2) sind zusammen gebaut, wie das [Mockup](2026-12-06-sitzungsdialog-mockup.html) sie unter „Variante A“ zeigt; der Maintainer hat den gebauten Dialog am selben Tag in einer Vorschau im Browser abgenommen. Eingereicht ist beides als PR #79; ausgeliefert ist nichts davon. Was dabei über den Entwurf hinaus festgelegt wurde, was geprüft ist und was offen bleibt, steht in §10. Variante B (§3.3) ist nicht gebaut.
**Baut auf:** [UX-Überarbeitung](2026-10-11-ux-ueberarbeitung-design.md) §7.6 (Neue Session), §10 (Texte) und §11 (Barrierefreiheit und Optik), [UI v2](2026-09-05-ui-v2-design.md) §13.1 (Iconsatz), [Android](2026-10-27-android-design.md) §5.1 (kompakte Ansicht).

## 1. Anlass und Vorgehen

Der Maintainer meldete am 06.12. aus dem eigenen Gebrauch zwei Wünsche an den Dialog „New session“: Er soll aufgeräumter und leichter zu bedienen sein, und man soll darin einen neuen Ordner auf dem Host anlegen können, um eine Session in einem frischen Projekt zu starten. Ein dritter Wunsch, einen Schlüssel auf dem Host abzulegen, gehört nicht hierher (§7).

Angesehen wurde der Dialog im Headless-Browser gegen Beispieldaten, auf dem Stand `890d1e1` (0.3.8 mit PR #76), im Standardthema, auf dem Desktop und in der Telefonansicht. Dazu gelesen: `session-dialog.ts`, `directory-tree.ts`, `state/dir-tree.ts`, `dialog.ts`, die Regeln des Dialogs in `styles.css`, `remote/dirs.rs`, `commands/inventory.rs` und der Weg eines schreibenden Befehls in `connection.rs`. Die Liste „Recent“ war in den Beispieldaten leer.

Die Befunde, in der Reihenfolge ihres Gewichts:

| Rang | Befund | Abschnitt |
| --- | --- | --- |
| 1 | Es gibt keinen Weg, einen Ordner anzulegen. Wer ein neues Projekt beginnt, braucht vorher ein Terminal auf dem Host. | §2 |
| 2 | Der Baum wurzelt bei `/` und klappt die ganze Ahnenkette des Startordners auf. Jeder Vorfahr zeigt alle seine Unterordner: über dem gewählten Ordner stehen die Systemordner von `/` (auf einem üblichen Ubuntu rund 20) und die Geschwister jedes Vorfahren. | §3 |
| 3 | Der gewählte Ordner hat im Baum keinen eigenen Zustand. Die Zeile trägt nur die Tabulatorstation (`buildRow` setzt kein `aria-current`); zu sehen ist die Wahl nur im Feld darüber. | §3.2 |
| 4 | Der Baum ist höchstens 240 px hoch (`.dir-tree-rows`): gut neun Zeilen von 26 px. Stehen über dem Startordner mehr Zeilen, als hineinpassen, landet er am unteren Rand des Ausschnitts (`applyRoving`, `block: "nearest"`), und seine Unterordner liegen darunter. | §3.1, §3.2 |
| 5 | Telefon: Die Zeilen des Baums und der Liste „Recent“ bleiben 26 px hoch. Die Trefferfläche von 40 px gilt für die Zeilen der Seitenleiste (`#app.compact .sidebar`) und für Felder und Knöpfe der Dialoge, nicht für diese Zeilen. | §3.1 |
| 6 | „Show hidden entries“ steht als eigene Formularzeile zwischen Feld und Baum; Ordner tragen kein Symbol. | §3.1 |

Teil 1 bringt einen neuen Befehl im Backend. Teil 2 ändert nur die Oberfläche. Alle Texte der Oberfläche bleiben englisch und folgen dem Muster der UX-Spec §10: Was ist passiert. Was tun.

## 2. Teil 1: Ordner anlegen

### 2.1 Bedienung

- In der Zeile des Schalters „Show hidden entries“ steht rechts ein Knopf **„New folder“** (`.btn--row`, sekundär, Symbol `folder-plus`).
- Angelegt wird in dem Ordner, auf dem der Baum steht: der Zeile mit der Tabulatorstation (`focusPath`). Beim Öffnen ist das der Startordner, nach einem Klick der geklickte Ordner; die Pfeiltasten verschieben sie, ohne zu wählen. Ein getippter Pfad im Feld ändert das Ziel nicht; der Baum folgt dem Tippen auch sonst nicht.
- Wohin angelegt wird, steht immer da: Die Eingabezeile erscheint direkt unter dieser Zeile, wird ins Bild geholt und nennt den Ordner im `aria-label`.
- Lässt sich der Ordner nicht lesen, erscheint die Eingabezeile trotzdem; ob sich dort anlegen lässt, sagt der Host.
- Der Knopf klappt diese Zeile auf, lädt sie bei Bedarf und setzt als erstes Kind eine Eingabezeile: Ordnersymbol, Textfeld (Platzhalter „Folder name“, `aria-label` „Name of the new folder in {parent}“), **„Create“** (primär) und **„Cancel“** (Textknopf). Der Fokus steht im Feld.
- **Enter** im Feld oder „Create“ legt an. **Escape** oder „Cancel“ nimmt die Zeile weg und gibt den Fokus an „New folder“ zurück.
- Beide Tasten bleiben in der Zeile: Enter sendet das Formular nicht ab (`preventDefault`), und Escape schließt den Dialog nicht. Die Hülle hört am `document` (`dialog.ts`, `onDialogKeydown`); das Feld hält Escape deshalb mit `stopPropagation` an. Während einer IME-Komposition gehören beide Tasten dem Feld.
- „Create“ ist gesperrt, solange das Feld nach dem Kürzen der Ränder leer ist.
- Während des Anlegens sind die Knöpfe gesperrt, das Feld ist schreibgeschützt, und an der Zeile steht „Creating…“. Ein zweiter Auftrag wird nicht angenommen. Das Feld ist schreibgeschützt und nicht gesperrt, weil ein gesperrtes Feld den Fokus verlöre: Nach einer Absage schreibt der Nutzer dort weiter.
- Es gibt höchstens eine Eingabezeile. Ein Klick auf eine Baumzeile oder ein zweites „New folder“ nimmt die offene weg.
- Nach dem Anlegen liest der Dialog den Elternordner neu, und der neue Ordner ist gewählt wie nach einem Klick: `onSelect` trägt ihn ins Feld und schlägt den Sessionnamen vor (UX-Spec §7.6). Der Fokus steht auf der neuen Zeile. Aufgeklappt wird sie nicht, sie ist leer.

### 2.2 Regeln für den Namen

Geprüft wird zweimal: im Dialog, damit die Meldung am Feld steht, und im Backend an der Command-Grenze, weil das Frontend kein Vertrauensanker ist (derselbe Grundsatz wie beim Sessionnamen in `create_session_impl`).

- Leerzeichen an den Rändern fallen weg, wie beim Sessionnamen. Danach darf der Name nicht leer sein.
- Genau ein Glied: kein `/`.
- Nicht `.` und nicht `..`.
- Kein Steuerzeichen, wie bei `is_acceptable_remote_path`.
- Höchstens 255 Bytes in UTF-8.
- Kein `;` am Ende. Ein solcher Ordner bestünde die Regel für Startordner nicht (`start_directory_ends_in_separator`); der Dialog legte sonst einen Ordner an, den er im nächsten Schritt ablehnt.

Alles andere bleibt erlaubt: Leerzeichen, Umlaute, ein führendes `-` oder `.`, `#`. Kein Zeichen wird ersetzt: Angelegt wird der Name, der dasteht, oder nichts.

Beginnt der Name mit `.`, während „Show hidden entries“ aus ist, schaltet der Dialog den Schalter ein, bevor er den Elternordner neu liest. Sonst verschwände der eben angelegte Ordner aus der Ansicht.

Die Grenze für `##` direkt vor `[` unter tmux 3.0a ([Grenzen](../guide/limits.md), „Working directory of a new session“) bleibt, wie sie ist; sie hängt an tmux, nicht am Anlegen.

### 2.3 Befehl `create_directory`

`create_directory(host_id, parent, name)` steht in `commands/inventory.rs` neben `list_directories` und liefert `DirectoryCreatedDto { path }` oder `Err(String)`.

- **Reihenfolge:** Name und Pfad werden vor dem Host-Lookup geprüft, wie in `list_directories_impl`; der Fehlerzweig bleibt damit ohne Verbindung testbar. `parent` muss `is_acceptable_remote_path` bestehen. Ein leerer `parent` ist nicht erlaubt, anders als bei der Liste: Der Dialog kennt den aufgelösten Pfad.
- **Aufruf:** `ready_host`, dann `transport.command(deadline)` und `remote::build(&["sh", "-c", <Skript>, "sh", parent, name])`. Beide Werte reisen base64-kodiert als Positionsargumente und stehen nie in der Kommandozeile.
- **Schreibender Befehl:** Er läuft über `exec_mutation`, nicht über `exec`. Kein Wiederholen.
- **Rückgabe:** Den Pfad setzt Rust aus `parent` und `name` zusammen, nach der Regel von `joinPath` in `state/dir-tree.ts` (`/` und der Name unter der Wurzel, sonst `parent`, `/` und der Name). Der Host meldet nur `OK`. Der Baum führt seine Knoten nach genau dieser Rechnung; ein vom Host aufgelöster Pfad könnte davon abweichen.
- **Fehler:** Kürzel im selben `Err(String)` wie bei `ListError`, damit der Dialog sie von der Prosa eines Transportfehlers trennen kann:

  | Kürzel | Bedeutung |
  | --- | --- |
  | `exists` | Unter dem Namen gibt es schon etwas, auch einen Verweis ins Leere. |
  | `denied` | Der Elternordner lässt sich nicht betreten oder nicht beschreiben. |
  | `notfound` | Den Elternordner gibt es nicht mehr. |
  | `notdir` | Der Elternpfad ist kein Ordner. |
  | `failed` | `mkdir` scheiterte aus einem anderen Grund. |
  | `outcome_unknown` | Der Befehl ging vielleicht hinaus, seine Antwort kam nicht an (`Submission::PossiblySubmitted`), oder die Antwort ist weder `OK` noch `ERR` mit einem bekannten Kürzel. In beiden Fällen weiß die App nicht, ob der Ordner entstand. Dasselbe Wort führt `operation_error` schon. |

- **Neu lesen:** Nach jeder Antwort des Hosts und nach jedem Transportfehler liest der Dialog den Elternordner neu. Das kostet eine Runde und zeigt, was wirklich da ist. Jeder Befehl bekommt seinen eigenen `CommandTransport`; die Sperre nach einem unbestätigten Schreiben (`unknown_mutation`) gilt deshalb nicht für das Neulesen.
- **Shell mit Ausgabe:** Schreibt die Shell des Hosts auf die Standardausgabe, ist die Antwort nicht zu lesen, auch wenn `mkdir` gelang: Das ergibt `outcome_unknown`. Der Dialog öffnet für einen solchen Host zwar nicht (`shellBlocksNewSession`), die Sperre hängt aber an der letzten Sessionliste. `create_session_impl` fragt deshalb vor dem Anlegen selbst nach, weil dort jeder weitere Versuch noch eine Session anlegte. Hier braucht es das nicht: Ein zweites `mkdir` legt nichts Zweites an, es meldet `exists`.
- **Sicherheit:** Der Befehl gibt einer übernommenen Webansicht nichts, was sie nicht schon hat: Sie kann heute Sessions starten und in sie tippen.

### 2.4 Fernskript

Das Skript steht in `remote/dirs.rs` neben dem der Liste. `$1` ist der Elternordner, `$2` der Name. Wie dort stehen beide ausschließlich geklammert (`${p}`, `${n}`), und ein Test besteht darauf.

```sh
p=$1
n=$2
if [ ! -e "${p}" ]; then printf 'ERR notfound\n'; exit 0; fi
if [ ! -d "${p}" ]; then printf 'ERR notdir\n'; exit 0; fi
cd -- "${p}" 2>/dev/null || { printf 'ERR denied\n'; exit 0; }
if [ -e "./${n}" ] || [ -L "./${n}" ]; then printf 'ERR exists\n'; exit 0; fi
if [ ! -w . ]; then printf 'ERR denied\n'; exit 0; fi
if mkdir -- "./${n}" 2>/dev/null; then printf 'OK\n'; exit 0; fi
if [ -e "./${n}" ]; then printf 'ERR exists\n'; else printf 'ERR failed\n'; fi
```

- **Eine Ebene:** `mkdir` ohne `-p`. „Gibt es schon“ bekommt so seine eigene Antwort, und ein Tippfehler legt keine Kette von Ordnern an.
- **Rechte:** Es gilt die `umask` des Kontos, wie bei einem `mkdir` im Terminal. Das Skript setzt keine.
- **Namen mit `-`:** `./` vor dem Namen und `--` halten einen führenden Strich davon ab, als Option gelesen zu werden.
- **Status 0 in jedem Zweig**, wie im Skript der Liste: Die Antwort steht in der Zeile, nicht im Status. `exec_mutation` merkt sich bei Status 0 ein abgeschlossenes Schreiben (`mutation_completed`), also auch nach `ERR exists`. Das bleibt ohne Folge: Der Befehl führt nur diesen einen Aufruf aus und wertet das Merkmal nicht aus; `outcome_unknown` entsteht aus `Submission::PossiblySubmitted` und aus einer unlesbaren Antwort.
- **Sonst nichts:** Das Skript schreibt genau diesen einen Ordner.

Der Entwurf lief lokal mit der `sh` von Git für Windows gegen Testordner: `OK` beim ersten Anlegen und `ERR exists` beim zweiten; die Namen `-rf`, `mit leer`, `a;b$(id)` und `.hidden` entstanden wörtlich; ein fehlender Elternordner ergab `ERR notfound`, eine Datei als Elternpfad `ERR notdir`, der Name `a/b` (den §2.2 vorher ablehnt) `ERR failed`. **Nicht gezeigt ist `denied`:** Unter Git Bash sperrt `chmod` das Schreiben nicht, der Lauf gegen einen Ordner ohne Schreibrecht ergab dort `OK`. Der Zweig braucht einen Lauf unter Linux (§6).

### 2.5 Meldungen

Die Meldung steht unter der Eingabezeile. Das Feld trägt `aria-invalid` und zeigt per `aria-describedby` auf sie. Der Knoten ist `role="status"`, nicht `alert`: Der Dialog führt genau einen `alert`-Knoten (`session-dialog.ts`), und der Baum steht im DOM vor ihm. Wer den Namen ändert, hat die Meldung beantwortet; sie verschwindet beim ersten Zeichen.

| Fall | Text |
| --- | --- |
| `/` im Namen | A folder name can't contain a slash (/). Create nested folders one at a time. |
| `.` oder `..` | '.' and '..' can't be used as a folder name. Pick another name. |
| Steuerzeichen | The name contains a character that can't be used here. Remove it. |
| länger als 255 Bytes | This name is too long. Shorten it. |
| `;` am Ende | The name must not end with a semicolon (;): tmux could not start a session in that folder. Pick another name. |
| `exists` | '{name}' already exists in {parent}. Pick another name, or choose the existing folder. |
| `denied` | You don't have permission to create a folder in {parent}. Pick another place. |
| `notfound` | {parent} no longer exists on the host. Pick another folder. |
| `notdir` | {parent} is not a folder. Pick another place. |
| `failed` | The host could not create '{name}' in {parent}. Check the name and the free space, then try again. |
| `outcome_unknown` | The app could not confirm that '{name}' was created. The list was reloaded; check it before trying again. |
| anderer Fehler | Could not create the folder: {message} |

Nach jedem Fehler bleibt die Eingabezeile mit dem Namen stehen. Lässt sich der Elternordner beim Neulesen nicht mehr lesen, zeigt seine Zeile dazu ihren eigenen Zustand (`dirTree.error.*`).

### 2.6 Was die Doku dazu sagt

- **`guide/data.md`:** Der Absatz „On your hosts“ bekommt einen Satz: „New folder“ legt genau den genannten Ordner mit `mkdir` an, sonst keine Datei. Sein Schlusssatz „It installs nothing and changes no configuration.“ trifft danach weiter zu; ob er so stehen bleibt, entscheidet der Maintainer (§9).
- **`guide/hosts.md`:** „Host requirements“ beginnt mit derselben Aussage („aidevbridge installs nothing on a host and changes no configuration there.“). Sie gehört zur selben Entscheidung. Der Satz „The app changes nothing on that server“ weiter unten meint den tmux-Server des Standard-Sockets und ist nicht berührt.
- **README:** Schritt 3 der Kurzanleitung („pick a working directory“) bekommt einen Halbsatz zum neuen Ordner.
- **`guide/limits.md`:** Der Punkt „Unconfirmed changes“ nennt heute das Anlegen und Beenden einer Session; das Anlegen eines Ordners kommt dazu. Die Grenze `;` am Namensende steht dort schon.
- **`PRIVACY.md`:** Der Satz zu dem, was zwischen Gerät und Host läuft, zählt auf: die Anmeldung, den Terminalinhalt, die Befehle für Sessionliste und Agentenstatus. Das Anlegen eines Ordners nennt er nicht. Ob er ergänzt wird, gehört zur selben Entscheidung (§9).

Gesucht wurde in README, `PRIVACY.md` und `docs/guide/` nach Aussagen wie „read-only“, „installs nothing“, „changes nothing“ und „creates nothing“. Die übrigen Treffer meinen den Agentenstatus oder das Anlegen einer Session und sind nicht berührt.

## 3. Teil 2: Verzeichnisauswahl (Vorschlag)

Das [Mockup](2026-12-06-sitzungsdialog-mockup.html) zeigt vier Stände zum Durchklicken, in Desktop- und Telefonbreite: den heutigen Dialog als Nachbau, Teil 1 allein (der heutige Dialog mit „New folder“), Variante A und Variante B. In A und B ist „New folder“ eingebaut. Die Pixelwerte dort sind Entwurfswerte; verbindlich ist diese Spec.

### 3.1 In beiden Varianten

- **Leiste:** Über der Auswahl steht eine Zeile mit „Home“ links (Symbol `house`; springt ins Heimatverzeichnis, ein `list_directories` mit leerem Pfad), „New folder“ daneben und dem Schalter „Show hidden entries“ rechts. Der Schalter bleibt ein Kästchen mit Text. Auf dem Telefon zeigt „Home“ nur sein Symbol, der Name steht im `aria-label`: So bleibt die Zeile bei 360 px Breite einzeilig. Darunter bricht sie um.
- **Symbole:** Jeder Ordner trägt das Symbol `folder` vor dem Namen.
- **Feste Höhe:** Der Bereich ist zehn Zeilen hoch, auf dem Telefon fünf, statt „höchstens 240 px“. Die Knöpfe darunter stehen damit immer an derselben Stelle, auch bei einem leeren Ordner. In einem Fenster bis 720 px Höhe sind es sieben Zeilen (§10).
- **Telefon:** Die Zeilen der Auswahl und der Liste „Recent“ sind 40 px hoch (`--ab-touch-target`), wie Felder und Knöpfe der Dialoge seit 0.3.3.
- **Breite:** Der Dialog bleibt 520 px breit (`wide`).
- **Höhe des Dialogs:** Er wird höher. Im Mockup gemessen, mit drei Einträgen unter „Recent“:

  | Stand | Desktop | Telefon (360 px breit) |
  | --- | --- | --- |
  | Heute (Nachbau) | 636 px | 660 px |
  | Teil 1 allein | 646 px | 684 px |
  | Variante A | 674 px | 694 px |
  | Variante B | 678 px | 698 px |

  Reicht die Höhe nicht, scrollt der Dialog in seinem Körper, wie heute (`.dialog-panel`: höchstens Fensterhöhe minus 48 px). Das Fenster ist mindestens 600 px hoch (`tauri.conf.json`); dort scrollt schon der heutige Dialog, sobald „Recent“ Einträge hat. Auf dem Telefon kosten die Zeilen von 40 px die Höhe: Deshalb sind es dort fünf Zeilen und nicht mehr.

### 3.2 Variante A: der Baum bleibt

- Baum, Zustandsschicht (`DirTree`) und Tastatur bleiben, wie sie sind.
- Die gewählte Zeile trägt `aria-current="true"` und die Tönung der gewählten Sessionzeile (`--ab-accent-soft`, Schrift in `--ab-text-primary`). Gewählt heißt: Es ist der Ordner, der im Feld steht (§10).
- Beim Öffnen steht die gewählte Zeile in der Mitte des Bereichs: vier Zeilen über ihr (Telefon: zwei), ihre Unterordner unter ihr, und der Ausschnitt beginnt an einer Zeilengrenze. Danach gilt weiter `nearest`.
- „New folder“ zielt weiter auf die Zeile mit der Tabulatorstation (§2.1), nicht auf die getönte. Beide fallen zusammen, außer nach einer Pfeiltaste: Wer mit den Pfeiltasten zu einem Ordner geht und „New folder“ wählt, legt dort an, und die Eingabezeile steht dort. Die Tönung wandert erst mit dem Anlegen auf den neuen Ordner.
- **Behebt** die Befunde 3 bis 6. **Befund 2 bleibt:** Der Weg von `/` bis zum Ziel ist weiter aufgeklappt, nur der Ausschnitt ist besser gewählt.
- **Aufwand:** klein. `buildRow`, `applyRoving` und Regeln in `styles.css`; `DirTree` bleibt.

### 3.3 Variante B: Pfadleiste und Liste

- Der Bereich zeigt genau einen Ordner. Oben steht die **Pfadleiste**, jedes Glied ein Knopf (`/`, `home`, `dev`, `src`); darunter stehen die Unterordner dieses Ordners als flache Liste.
- **Der gezeigte Ordner ist der gewählte.** Er steht im Feld und trägt den Namensvorschlag. Ein Klick auf einen Unterordner geht hinein und wählt ihn; ein Klick auf ein Glied der Pfadleiste geht dorthin zurück. Aufklappen gibt es nicht mehr, und damit keine Zeile, die zugleich aufklappt und wählt.
- **Erste Zeile:** „..“ mit dem Namen „Up to {parent}“, außer in `/`.
- **Langer Pfad:** Die Pfadleiste scrollt waagerecht und zeigt ihr Ende.
- **Leerer Ordner:** eine Textzeile „No subfolders“. „New folder“ in der Leiste ist der nächste Schritt.
- **Fehler:** Bei `denied` steht statt der Liste „Permission denied“; die Pfadleiste bleibt bedienbar. Gibt es den Startordner nicht mehr, fällt die Auswahl aufs Heimatverzeichnis zurück und sagt es mit dem vorhandenen Hinweis (`dirTree.fallbackToHome`).
- **Laden:** Jede Ebene kostet ein `list_directories`, wie heute ein Aufklappen. Bis die Antwort da ist, bleibt die alte Liste gedämpft stehen (`aria-busy`); die Pfadleiste zeigt schon das Ziel. Besuchte Ordner bleiben für die Dauer des Dialogs im Speicher, der Weg zurück kostet keine Runde. Der Schalter und „New folder“ entwerten den Speicher.
- **Tastatur:** Die Liste ist eine rollende Tabulatorstation: Pfeil auf und ab, Pos1 und Ende; Enter oder Pfeil rechts geht hinein, Pfeil links oder die Rücktaste eine Ebene hinauf. Die Pfadleiste ist eine zweite Station mit Pfeil links und rechts zwischen den Gliedern.
- **Neuer Ordner:** Die Eingabezeile aus §2.1 steht oben in der Liste, unter „..“. Nach dem Anlegen zeigt der Bereich den neuen Ordner.
- **Behebt** alle Befunde. Die Systemordner von `/` erscheinen nur noch, wenn man dorthin geht, und jede Zeile hat die volle Breite.
- **Was verloren geht:** zwei Ebenen zugleich zu sehen. Die Geschwister des gewählten Ordners sieht man erst nach „..“.
- **Aufwand:** mittel. Die Ansicht in `directory-tree.ts` wird neu geschrieben, `DirTree` schrumpft auf einen Speicher je Pfad, und die 35 Tests der Ansicht entstehen neu. Die Schnittstelle zum Sitzungsdialog bleibt (`initialPath`, `onInitialPath`, `onSelect`, `reveal`, `dispose`); `session-dialog.ts` ändert sich nicht.

### 3.4 Empfehlung

Variante B. Auf einem echten Host hat `/` rund 20 Unterordner, und der heutige Baum klappt sie alle über dem Ziel auf; A wählt dafür nur den besseren Ausschnitt. B braucht auf dem Telefon keine Einrückung und kennt nur eine Geste. Wer den Baum behalten will, bekommt mit A vier der fünf Gestaltungsbefunde für wenig Aufwand.

Teil 1 hängt an keiner der beiden: Es lässt sich zuerst im heutigen Dialog bauen und zieht später mit um.

## 4. Was diese Spec ersetzt

- **UX-Spec §7.6:** bleibt. Hinzu kommt: Ein eben angelegter Ordner ist gewählt wie nach einem Klick.
- **Höhe des Baums:** `.dir-tree-rows` hat „höchstens 240 px“, damit der Schalter darüber und die Knöpfe darunter nicht wandern. Die feste Höhe aus §3.1 erfüllt denselben Zweck ganz.
- **Nur mit Variante A:** Die Baumzeile bekommt `aria-current`.
- **Nur mit Variante B** fallen zwei Festlegungen der Verzeichnisauswahl aus `directory-tree.ts`: Der Baum wurzelt immer bei `/` (`ROOT`), und ein Klick klappt auf und wählt (`activate`).
- **Tabulatorreihenfolge:** Das Modul belegt heute zwei Stellen, Schalter und Baum (Kopf von `directory-tree.ts`). Mit Teil 1 kommt „New folder“ dazu, mit Teil 2 „Home“, mit Variante B die Pfadleiste. Derselbe Kopf nennt das Modul den einzigen Ort, der `list_directories` ruft; `create_directory` kommt dort dazu.
- **Symbole:** Die Liste aus UI v2 §13.1 wächst mit Teil 1 um `folder-plus`, mit Teil 2 um `folder` und `house`, mit Variante B auch um `corner-left-up`. Sie kommen wie die übrigen über `scripts/gen-icons.mjs` aus `lucide-static`.
- **`guide/data.md`:** siehe §2.6.

Bewusst nicht angefasst: Das Feld bleibt der erste Weg zum Pfad, und die Auswahl folgt dem Tippen nicht (jedes Zeichen kostete sonst eine SSH-Runde). Der Name steht weiter über dem Verzeichnis, und der Fokus startet im Namensfeld. Die Liste „Recent“ bleibt zwischen Feld und Auswahl.

## 5. Betroffene Dateien

**Teil 1**

- `src-tauri/src/remote/dirs.rs`: Skript, Auswertung, Namensregel.
- `src-tauri/src/commands/inventory.rs`: Befehl und DTO.
- `src-tauri/src/lib.rs`, `src-tauri/build.rs`, `src-tauri/capabilities/default.json` (`allow-create-directory`): der Befehl in `generate_handler!`, in der Befehlsliste der ACL und in der Capability.
- `src-tauri/tests/acl_runtime.rs`, `src-tauri/tests/capabilities_acl.rs`, `src-tauri/tests/acceptance_vm.rs`.
- `src/views/directory-tree.ts`, `src/i18n/en.json`, `src/styles.css`.
- `scripts/gen-icons.mjs`, daraus `src/icons.ts`; `src/icons.test.ts` nennt heute genau 21 Namen.
- `src/ipc.contract.test.ts` prüft den neuen Aufruf von selbst gegen die Rust-Quelle.
- Doku: `docs/guide/data.md`, `docs/guide/hosts.md`, `docs/guide/limits.md`, README, CHANGELOG und die Kurzfassung des Release.

**Teil 2**

- Variante A: `src/views/directory-tree.ts`, `src/styles.css`.
- Variante B: dazu `src/state/dir-tree.ts` und beide Testdateien des Baums.

Eine neue Abhängigkeit gibt es nicht. Alles geht über einen Pull Request: Es ist Code, `src/icons.ts` ist erzeugt, und die eigenen Quellen sind in den Lizenzauswahlen gebunden (`licenses:rebind-own` vor dem nächsten Release).

## 6. Tests

- **`remote/dirs.rs`:** die Auswertung jeder Antwort; eine unbekannte oder eine mit Text davor ergibt `outcome_unknown`; das Skript nennt `$1` und `$2` und nie `$p` oder `$n` ungeklammert; ein echter Lauf durch `sh` wie bei der Liste: `OK`, `exists`, `notfound`, `notdir`, `failed`, und die Namen mit `-`, Leerzeichen, `;` und `$(…)` entstehen wörtlich. `denied` läuft nur unter `cfg(unix)`; unter Windows meldet der Test sichtbar, dass er den Zweig überspringt.
- **Namensregel:** dieselbe Tabelle von Fällen in Rust und in TypeScript.
- **`commands/tests.rs`:** Die Prüfung greift vor dem Host-Lookup; der zusammengesetzte Pfad stimmt auch unter `/`; `outcome_unknown` bei einem vielleicht abgeschickten Befehl; der Aufruf geht über `exec_mutation`.
- **`directory-tree.test.ts`:** Eingabezeile öffnen und schließen; Enter sendet das Formular nicht ab; Escape erreicht das `document` nicht; Erfolg wählt den Ordner und ruft `onSelect`; Neulesen nach jeder Antwort; der Schalter geht bei einem Namen mit `.` an; kein zweiter Auftrag während des ersten; Entsorgen während des Anlegens.
- **`session-dialog.test.ts`:** Der Namensvorschlag folgt dem neuen Ordner; im Dialog gibt es weiter genau einen `alert`-Knoten.
- **ACL und Vertrag:** `acl_runtime.rs`, `capabilities_acl.rs`, `ipc.contract.test.ts`.
- **Echter Host:** in einem Wegwerfordner: anlegen, noch einmal anlegen (`exists`), in einem Ordner ohne Schreibrecht (`denied`). Der Test steht in `tests/integration_commands.rs` und läuft im Ubuntu-Job der CI gegen deren eigenen sshd; `acceptance_vm.rs` läuft nur von Hand und kennt den Befehl in seiner Handlerliste (§10). Ein Lauf an den beiden Test-VMs, mit einer Session im neuen Ordner, steht aus.

## 7. Nicht in diesem Zuschnitt

1. **Schlüssel auf dem Host ablegen**, der dritte Wunsch vom 06.12. Er braucht eine eigene Spec: Er ändert eine Konfiguration auf dem Host und berührt `guide/data.md` und die Android-Spec §5.3. Vorher zu entscheiden ist dort unter anderem, ob die App das Ablegen anbietet oder von selbst tut und ob auch der Desktop Schlüssel erzeugt.
2. **Umbenennen, Löschen, Verschieben.** Der Dialog wird kein Dateimanager.
3. **Ordner beim Absenden anlegen**, wenn der getippte Pfad fehlt. Ungeprüft ist, was „Create session“ heute mit einem fehlenden Ordner tut; das wäre zuerst zu messen.
4. **Mehrere Ebenen auf einmal** (`mkdir -p`).
5. **Die übrigen Dialoge.** Im Dialog „Connect to a new host“ steht eine Karte in der Karte, fünf Felder und ein Schalter stehen untereinander, und der Fuß hat anders als hier kein „Cancel“ (gesehen in derselben Ansicht gegen Beispieldaten). Das ist eine eigene Runde.
6. **SFTP.** `russh-sftp` steht nicht in `Cargo.lock`; es wäre eine neue Abhängigkeit in allen drei Lizenzauswahlen.

## 8. Geprüft und nicht geprüft

Geprüft:

- Der Code der genannten Dateien auf dem Stand `890d1e1`, gelesen.
- Der Skriptentwurf aus §2.4, lokal ausgeführt, mit den dort genannten Fällen.
- Das Mockup im Headless-Browser (Microsoft Edge), gesteuert mit echten Maus- und Tastenereignissen, in beiden Breiten: jeder der vier Stände; der Weg durch „New folder“; die Meldungen zu `/`, `..`, `;` am Ende, Steuerzeichen, Überlänge, `exists` und `denied`; Escape und Enter in der Eingabezeile; das Ziel von „New folder“ nach einer Pfeiltaste; die Tastatur in Baum und Liste; „Home“, „Recent“ und der Schalter. 91 Prüfungen, keine schlug fehl, die Seite warf keinen Fehler.

Nicht geprüft:

- Ein echter Host: `denied`, ein Ordner auf einem Dateisystem mit eigenen Namensregeln, eine Shell, die auf die Standardausgabe schreibt.
- Das echte Fenster, ein Android-Gerät, ein Bildschirmleser, die übrigen Farbthemen.
- Der heutige Dialog mit gefüllter Liste „Recent“ und mit einem `/` voller Systemordner: Die Beispieldaten der Ansicht hatten in `/` drei Ordner. Befund 2 und Befund 4 folgen dort aus dem Code (`openOn`, `applyRoving`) und sind nur im Nachbau gesehen. Die 26 px der Zeilen von „Recent“ auf dem Telefon (Befund 5) sind aus `styles.css` gelesen (`.session-dialog-recent-row`), nicht gerendert.
- Der Stand „Heute“ im Mockup ist ein Nachbau nach `styles.css` und `directory-tree.ts`, nicht die App. Die Höhen in §3.1 stammen aus dem Mockup.
- Die Meldungen zu `notfound`, `notdir`, `failed` und `outcome_unknown` stellt das Mockup nicht nach.

## 9. Offene Entscheidungen

1. **Variante A oder B?** Empfehlung: B (§3.4). **Entschieden am 06.12.: Variante A.**
2. **Reihenfolge:** Teil 1 zuerst und allein, im heutigen Dialog, oder zusammen mit Teil 2? Empfehlung: zuerst allein, als kleiner Pull Request. **Gebaut ist beides zusammen:** Der Auftrag vom 06.12. nannte Variante A, wie das Mockup sie zeigt, und dort gehört „New folder“ dazu. **Entschieden am 06.12.:** Der Maintainer hat den Dialog mit „New folder“ in der Vorschau gesehen und so abgenommen; beides geht zusammen in einen Pull Request.
3. **Doku:** Bleibt die Aussage „installs nothing and changes no configuration“ in `guide/data.md` und `guide/hosts.md` neben dem neuen Satz stehen, und nennt `PRIVACY.md` das Anlegen eines Ordners (§2.6)? **Offen.** Gebaut ist die Vorgabe aus §2.6: je ein Satz in `guide/data.md` und `guide/limits.md`, ein Halbsatz im README; die beiden Aussagen und `PRIVACY.md` sind unverändert.
4. **Einordnung:** Der [Fahrplan](../plans/2026-11-23-fahrplan.md) kennt beide Teile nicht. Vorschlag: nicht in 0.3.9, dessen Inhalt seit der Entscheidung vom 28.11. feststeht ([Stand-Archiv](../plans/2026-12-08-stand-archiv.md)); Teil 1 als kleines Paket danach, Teil 2 unter Zug 4 (größere Funktionen, je mit eigener Spec). Die Reihenfolge gegen Zug 2 und Zug 3 legt der Maintainer fest. **Zum Teil erledigt:** 0.3.9 ist am 06.12. ohne diese Änderung erschienen; ihr Eintrag steht im Changelog unter „Unreleased“. In welches Release sie geht und wie sie sich zu Zug 2 und Zug 3 ordnet, ist offen.
5. **Name mit `.`:** Soll der Dialog „Show hidden entries“ von selbst einschalten (§2.2), oder einen solchen Namen mit einer Meldung ablehnen? Gebaut ist die Vorgabe aus §2.2: Der Schalter geht von selbst an. So war es in der Vorschau zu sehen, die der Maintainer am 06.12. abgenommen hat; eigens besprochen ist der Punkt nicht.

## 10. Umsetzung (06.12.2026)

Gebaut sind Teil 1 und Variante A; geprüft ist der Stand auf `main` nach dem Release 0.3.9 (`8995dc1`). Danach kamen auf `main` nur Commits an der Doku dazu. Beim Bauen kam Folgendes dazu oder wurde genauer gefasst, als §2 und §3 es sagen.

### 10.1 Über den Entwurf hinaus festgelegt

1. **Die getönte Zeile ist der Ordner, der im Feld steht.** Der Baum bekommt dafür `mark(path)`; der Dialog ruft es bei jeder Eingabe im Feld und wenn er das Heimatverzeichnis ins leere Feld übernimmt. Das kostet keinen Aufruf zum Host und bewegt weder Fokus noch Bildlauf. Nennt das Feld einen Ordner, den der Baum nicht zeigt, trägt keine Zeile die Tönung. Dasselbe gilt nach dem Rückfall aufs Heimatverzeichnis, wenn es den Startordner nicht mehr gibt: Das Feld nennt ihn weiter, die Tabulatorstation steht auf dem Heimatverzeichnis, getönt ist nichts.
2. **„Home“ wählt wie ein Klick:** Das Heimatverzeichnis steht danach im Feld, ist getönt und steht in der Mitte des Bereichs. Scheitert die Anfrage, bleibt der Baum, wie er ist, und der Hinweis über ihm sagt „The home folder could not be opened. Try again, or type the path into the field above.“ Wählt der Nutzer etwas, während die Antwort aussteht, gilt seine Wahl.
3. **Eine ältere Liste überschreibt keine neuere.** „New folder“ auf einem zugeklappten Ordner setzt dessen erste Liste ab; wer schnell tippt, legt an, bevor sie da ist, und das Neulesen ist die zweite Anfrage auf denselben Pfad. Der Baum zählt die Anfragen je Pfad und nimmt nur die Antwort der letzten.
4. **Niedriges Fenster:** Bis 720 px Fensterhöhe zeigt der Bereich sieben Zeilen statt zehn. Mit zehn Zeilen und drei Einträgen unter „Recent“ ist der Dialog 675 px hoch und passt ab 721 px Fensterhöhe (gemessen); mit sieben passt er rechnerisch ab 643 px, gemessen ist es bei 650 px. Im kleinsten Fenster (600 px) scrollt sein Körper um 43 px (gemessen); mit der alten Höchsthöhe von 240 px waren es dort rechnerisch rund 85 px. Die kompakte Ansicht behält ihre fünf Zeilen.
5. **Bildlauf:** Die Tastatur rollt zeilenweise. Der Fokus rollt dafür nicht mehr selbst (`preventScroll`): Chromium stellte eine Zeile außerhalb des Ausschnitts sonst in dessen Mitte, sodass eine Pfeiltaste über den Rand um einen halben Bereich sprang (im Browser vor dieser Änderung gemessen; `main` hat an der Stelle denselben Code). Was ins Bild geholt wird, hält den Abstand des Polsters (`scroll-padding`): Der Ausschnitt endet auf einer Zeilengrenze, und der Fokusring der Eingabezeile bleibt am Rand des Bereichs ganz sichtbar. Eine Meldung unter dem Feld holt die Eingabezeile wieder ins Bild, weil die Zeile mit ihr wächst.
6. **Kontrastmodus:** Die gewählte Ordnerzeile steht im einen `forced-colors`-Block bei den übrigen Auswahlen (gestrichelte Kontur in `Highlight`); die Tönung allein verschwände dort.
7. **Kontrast:** Die Paare der getönten Zeile über dem Kasten (`--ab-bg-canvas` mit `--ab-accent-soft`) und die der Eingabezeile stehen in der Kontrasttabelle von `styles.test.ts` und halten in allen 42 Farbvarianten: Name, gedämpfter Zustandstext und Fehler mindestens 4,5:1, das Ordnerzeichen 3:1.
8. **Meldung für Bildschirmleser:** Der Knoten der Meldung (`role="status"`, §2.5) bleibt auch leer im Baum der Bedienhilfen und nimmt dann nur keinen Platz. Ein `status`, der erst mit seinem Text entsteht, wird oft nicht vorgelesen, und der Fokus bleibt im Feld, wenn die Meldung kommt.
9. **Telefon:** Auch der Schalter „Show hidden entries“ ist 40 px hoch. In der Eingabezeile bekommt das Feld die erste Zeile, „Create“ und „Cancel“ stehen rechts darunter.
10. **Test am Host:** Er steht in `tests/integration_commands.rs` statt in `acceptance_vm.rs` (§6), weil die CI nur diese Datei gegen einen sshd fährt. Der Name `~` wird dort geprüft und nicht im lokalen Lauf durch `sh`: Die Laufzeit von Git für Windows ersetzt ein alleinstehendes `~` in den Argumenten durch das Heimatverzeichnis, bevor das Skript es sieht.

### 10.2 Geprüft

- **Rust:** `cargo fmt --check` und Clippy über alle Ziele mit `-D warnings` auf dem Stand `8995dc1`. `cargo test --all` lief vollständig einen Stand davor (`e1acf7d`, nach PR #77): 739 Bibliothekstests und alle Integrationstests grün. Auf `8995dc1` wurde der Testlauf lokal beim Übersetzen abgebrochen und nicht wiederholt; zwischen beiden Ständen ändert sich unter `src-tauri/` nur die Versionsnummer. Vollständig lief er auf dem eingereichten Stand in der CI von PR #79 unter Windows, Ubuntu und macOS, überall grün. Neu sind elf Tests in `remote/dirs.rs` (Auswertung, Namensregel, das Skript durch eine echte `sh`; ein zwölfter zum Verweis ins Leere läuft nur unter Unix), und fünf in `commands/tests.rs` gegen einen nachgestellten Transport (Prüfung vor dem Host-Lookup, ein einziger Aufruf über `exec_mutation`, Pfad unter `/`, jedes Kürzel, `outcome_unknown`).
- **Am Host in der CI:** Der Test in `integration_commands.rs` kehrt lokal ohne Host sofort zurück. Sein Rumpf lief zum ersten Mal im Ubuntu-Job von PR #79 gegen den sshd des Runners und war grün, mit dem Zweig `denied` (unter Windows übersprungen) und dem Weg des Befehls über SSH.
- **Frontend:** Typprüfung, 5300 Vitest-Tests, `npm run build`, 254 Skripttests, `licenses:status --ci` (keine Abweichung bei fremden Komponenten; die eigenen Quellen werden vor dem nächsten Release neu gebunden).
- **Gegenprobe:** 16 gezielte Eingriffe in `directory-tree.ts`, die je ein Stück Verhalten herausnehmen (die Eingabezeile übersteht das Neuzeichnen nicht, Escape läuft zum `document` durch, kein Neulesen nach einer Absage, die ältere Liste gilt und andere). Jeder machte mindestens einen Test rot.
- **Im Browser:** das echte Frontend über Vite in Microsoft Edge ohne Fenster, mit dem Backend-Ersatz der README-Bilder und einem nachgestellten Dateisystem, gesteuert mit echten Maus- und Tastenereignissen. Desktop 1280 × 800, niedrige Fenster mit 600, 650, 720 und 721 px Höhe, Telefon 360 × 780. 86 Prüfungen, keine schlug fehl, die Seite warf keinen Fehler: Maße und Zentrierung, zeilenweiser Bildlauf mit den Pfeiltasten in beide Richtungen, Tabulatorreihenfolge, Enter und Escape gegen die echte Hülle (`dialog.ts`), der Weg durch „New folder“ mit Erfolg, Absage, Namensregel und Punktname, die Marke beim Tippen, „Home“, „Recent“.

### 10.3 Nicht geprüft

- **Ein echter Host außerhalb der CI.** Gelaufen ist der Befehl nur gegen den sshd des CI-Runners (§10.2). Ein Lauf an den beiden Test-VMs steht aus.
- **Das echte Fenster** (Tauri mit WebView2), macOS, ein Android-Gerät, ein Bildschirmleser. Auf dem Telefon ungeprüft ist besonders die Eingabezeile unter der Bildschirmtastatur.
- **Der Kontrastmodus:** Die Regel steht im Block und ein Test hält sie fest; gerendert ist sie nicht.
- **Die übrigen Farbvarianten:** Ihr Kontrast ist gerechnet (Punkt 7), gesehen ist nur Turquoise auf Graphite.
