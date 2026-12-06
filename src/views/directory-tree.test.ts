// Gegenprobe fuer `directory-tree.ts` (Verzeichnisauswahl-Task 3). Neben acht
// Grundfaellen prueft sie drei verbindliche Auflagen eigens
// (Versteckt-Schalter, `errorKind` statt eigenem `switch`,
// Nebenlaeufigkeit) -- denn dieses Repository hat mehrfach protokolliert,
// dass eine richtig umgesetzte Anforderung ohne Zusicherung genauso
// verschwindet wie eine gar nicht umgesetzte.
//
// Die Attrappe fuer `@tauri-apps/api/core` folgt `host-form.test.ts`; sie
// loest allerdings NICHT von selbst auf, sondern reiht jede Anfrage in
// `pending` ein. Nur so lassen sich zwei Dinge pruefen, die eine sofort
// aufloesende Attrappe verdeckt: dass alle vier Ahnenanfragen abgesetzt
// sind, BEVOR die erste beantwortet ist, und dass die Antworten auch dann
// wurzelabwaerts angewandt werden, wenn sie verdreht eintreffen.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mountDirectoryTree, type DirectoryTreeHandle } from "./directory-tree";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invokeMock(...a) }));

/** Das Dateisystem der Attrappe. `.cache` liegt bewusst unter
 * `/home/u`: der Versteckt-Schalter braucht einen Punkt-Eintrag auf
 * einer Ebene, die der Baum von sich aus aufklappt. */
const FS: Record<string, string[]> = {
  "/": ["home", "root", "tmp"],
  "/home": ["u"],
  "/home/u": [".cache", "repo"],
  "/home/u/repo": ["src"],
  "/home/u/repo/src": [],
  "/home/u/.cache": [],
  "/root": ["secret"],
  "/root/secret": [],
  "/tmp": [],
};

/** Das Heimatverzeichnis des Anmeldebenutzers, das `list_directories` bei
 * leerem `path` aufloest (Spec §3.3). Bewusst NICHT `/`: der Baum wurzelt
 * immer bei `/` (die Ahnenkette beginnt dort, und `setChildren` verwirft
 * jeden Pfad, der kein Kind eines bekannten Knotens ist), und die
 * Zusicherung `row(el, "/")` im Rueckfall-Test unterscheidet nur dann etwas,
 * wenn das Heimatverzeichnis eben nicht selbst die Wurzel ist. */
const HOME = "/home/u";

interface Call {
  hostId: string;
  path: string;
  includeHidden: boolean;
}

interface Pending {
  path: string;
  settle: () => void;
}

let calls: Call[] = [];
let pending: Pending[] = [];
let order: "as-called" | "deepest-first" = "as-called";
/** Pfade der Zeilen, auf denen `scrollIntoView` gerufen wurde. jsdom kennt
 * die Methode NICHT (nachgemessen: `typeof … === "undefined"`), sie muss
 * hier also erst entstehen -- ohne diese Attrappe liefe die Zusicherung ins
 * Leere, weil der optionale Aufruf in `applyRoving` einfach nichts taete. */
let scrolled: string[] = [];

/** Eine Makrotask: leert die gesamte Mikrotask-Schlange, ohne dass sie
 * abgezaehlt werden muss (`await Promise.resolve()` je Kettenglied waere bei
 * vier nacheinander abgewarteten Antworten eine Rechnung, die bei jeder
 * Codeaenderung neu aufgeht). */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Beantwortet, was gerade offen ist -- und dann, was daraus neu entstand
 * (eine aufgeklappte Ebene kann die naechste ausloesen).
 *
 * Es wird bewusst nicht ueber eine KOPIE der Schlange gelaufen: eine
 * Umsetzung, die ihre Anfragen nacheinander absetzt, haette sonst nach dem
 * ersten Durchlauf niemanden mehr, der ihre zweite Anfrage beantwortet --
 * der Test liefe in den Zeitablauf statt in eine lesbare Zusicherung. */
async function flush(): Promise<void> {
  await tick();
  for (let guard = 0; guard < 50 && pending.length > 0; guard += 1) {
    const batch = pending;
    pending = [];
    if (order === "deepest-first") batch.sort((a, b) => b.path.length - a.path.length);
    for (const entry of batch) {
      entry.settle();
      await tick();
    }
  }
}

interface MountArgs {
  initialPath: string;
  onSelect?: (path: string) => void;
  denyFor?: string;
  notFoundFor?: string;
  /** Pfad -> rohe `Err(String)`, die NICHT eines der drei Kuerzel ist. */
  failFor?: { path: string; raw: string };
  resolveOrder?: "as-called" | "deepest-first";
  /** Was `create_directory` antwortet: `"OK"` (die Vorgabe) legt im
   * Dateisystem der Attrappe an, alles andere ist die rohe `Err(String)`. */
  createAnswer?: (parent: string, name: string) => string;
}

interface CreateCall {
  hostId: string;
  parent: string;
  name: string;
}

/** Die Aufrufe von `create_directory` und ihre noch offenen Antworten. Wie
 * `pending`: nichts loest von selbst auf, damit der Zustand WAEHREND des
 * Anlegens pruefbar ist. */
let creates: CreateCall[] = [];
let pendingCreates: Array<() => void> = [];

/** Beantwortet das offene Anlegen und danach alles, was daraus entsteht (das
 * Neulesen des Elternordners). */
async function settleCreate(): Promise<void> {
  const batch = pendingCreates;
  pendingCreates = [];
  for (const settle of batch) settle();
  await flush();
}

interface Parts {
  el: HTMLElement;
  calls: Call[];
  onSelect: (path: string) => void;
  handle: DirectoryTreeHandle;
}

beforeEach(() => {
  calls = [];
  pending = [];
  creates = [];
  pendingCreates = [];
  scrolled = [];
  order = "as-called";
  document.body.replaceChildren();
  invokeMock.mockReset();
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push((this as HTMLElement).dataset.path ?? "");
  };
});

/** Mountet, ohne zu warten -- fuer die Zusicherung ueber die
 * Nebenlaeufigkeit, die genau den Zustand VOR der ersten Antwort braucht. */
function open(args: MountArgs): Parts {
  order = args.resolveOrder ?? "as-called";
  const errors = new Map<string, string>();
  if (args.denyFor !== undefined) errors.set(args.denyFor, "denied");
  if (args.notFoundFor !== undefined) errors.set(args.notFoundFor, "notfound");
  if (args.failFor !== undefined) errors.set(args.failFor.path, args.failFor.raw);

  // Eine eigene Kopie je Baum: `create_directory` legt darin an, und der
  // naechste Fall soll davon nichts sehen.
  const fs: Record<string, string[]> = Object.fromEntries(
    Object.entries(FS).map(([path, entries]) => [path, [...entries]]),
  );

  invokeMock.mockImplementation((cmd: string, params: Record<string, unknown>) => {
    if (cmd === "create_directory") {
      const parent = params.parent as string;
      const name = params.name as string;
      creates.push({ hostId: params.hostId as string, parent, name });
      return new Promise((resolve, reject) => {
        pendingCreates.push(() => {
          const answer = args.createAnswer?.(parent, name) ?? "OK";
          if (answer !== "OK") {
            reject(answer);
            return;
          }
          const path = parent === "/" ? `/${name}` : `${parent}/${name}`;
          fs[parent] = [...(fs[parent] ?? []), name].sort();
          fs[path] = [];
          resolve({ path });
        });
      });
    }
    if (cmd !== "list_directories") return Promise.resolve(null);
    const path = params.path as string;
    const includeHidden = params.includeHidden as boolean;
    calls.push({ hostId: params.hostId as string, path, includeHidden });
    // Spec §3.3: der leere Pfad loest das Heimatverzeichnis auf, und der
    // Rueckgabewert sagt, welches es war.
    const resolved = path === "" ? HOME : path;
    // Der Stand BEIM ABSETZEN, wie auf einem Host: eine Liste, die vor dem
    // Anlegen gelesen wurde, kennt den neuen Ordner nicht, auch wenn ihre
    // Antwort erst danach eintrifft.
    const entries = [...(fs[resolved] ?? [])];
    return new Promise((resolve, reject) => {
      pending.push({
        path,
        settle: () => {
          const raw = errors.get(path);
          if (raw !== undefined) {
            reject(raw);
            return;
          }
          resolve({
            path: resolved,
            entries: includeHidden ? entries : entries.filter((n) => !n.startsWith(".")),
          });
        },
      });
    });
  });

  const el = document.createElement("div");
  document.body.appendChild(el);
  const onSelect = args.onSelect ?? vi.fn();
  const handle = mountDirectoryTree(el, { hostId: "h1", initialPath: args.initialPath, onSelect });
  return { el, calls, onSelect, handle };
}

async function mount(args: MountArgs): Promise<Parts> {
  const parts = open(args);
  await flush();
  return parts;
}

/** Ueber die Eigenschaft verglichen statt per Attributselektor -- ein
 * Verzeichnisname darf jedes Zeichen tragen, ein Selektorstring muesste
 * dafuer maskiert werden (dasselbe Vorgehen wie in `sidebar.ts`). */
function row(el: HTMLElement, path: string): HTMLElement | null {
  return (
    Array.from(el.querySelectorAll<HTMLElement>("[data-path]")).find(
      (node) => node.dataset.path === path,
    ) ?? null
  );
}

function toggle(el: HTMLElement, path: string): void {
  row(el, path)!.click();
}

function press(el: HTMLElement, key: string): void {
  const active = document.activeElement;
  const target =
    active instanceof HTMLElement && el.contains(active)
      ? active
      : (el.querySelector('[tabindex="0"]') as HTMLElement);
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

/** Liest den ECHTEN Fokus, nicht die rollende Tabulatorstation: dass beide
 * zusammenlaufen, ist die eigentliche Behauptung. Die Zusicherung ueber
 * `tabindex` steht getrennt im Test "ist EINE Tabulatorstation". */
function focusedPath(el: HTMLElement): string | undefined {
  const active = document.activeElement;
  return active instanceof HTMLElement && el.contains(active) ? active.dataset.path : undefined;
}

function hiddenBox(el: HTMLElement): HTMLInputElement {
  return el.querySelector('input[type="checkbox"]') as HTMLInputElement;
}

function setHidden(el: HTMLElement, on: boolean): void {
  const box = hiddenBox(el);
  box.checked = on;
  box.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("mountDirectoryTree", () => {
  it("holt die Ahnenkette des Startpfads nebenlaeufig", async () => {
    // Spec §5: vier Ebenen, vier Aufrufe, eine Rundrufdauer.
    const { calls } = await mount({ initialPath: "/home/u/repo" });
    expect(calls.map((c) => c.path)).toEqual([
      "/", "/home", "/home/u", "/home/u/repo",
    ]);
  });

  it("setzt alle vier Anfragen ab, bevor die erste beantwortet ist", async () => {
    // Der Test darueber prueft die REIHENFOLGE der Aufrufe -- eine
    // Umsetzung, die jede Ebene erst nach der Antwort der vorigen anfordert,
    // besteht ihn. Spec §5 verlangt aber ausdruecklich EINE Rundrufdauer
    // statt vier; das ist hier die Zusicherung: nichts ist beantwortet, und
    // trotzdem stehen schon alle vier Anfragen an.
    open({ initialPath: "/home/u/repo" });
    await tick();
    expect(calls.map((c) => c.path)).toEqual([
      "/", "/home", "/home/u", "/home/u/repo",
    ]);
  });

  it("ruft beim zweiten Aufklappen NICHT erneut", async () => {
    const { el, calls } = await mount({ initialPath: "/" });
    const before = calls.length;
    toggle(el, "/home");          // aufklappen
    await flush();
    toggle(el, "/home");          // zuklappen
    toggle(el, "/home");          // wieder auf
    await flush();
    expect(calls.length).toBe(before + 1);
  });

  it("laesst den Baum bedienbar, wenn ein Knoten kein Leserecht hat", async () => {
    // Auf einer fremden VM ist das der Normalfall (Spec §6).
    const { el } = await mount({ initialPath: "/", denyFor: "/root" });
    toggle(el, "/root");
    await flush();
    expect(row(el, "/root")!.textContent).toContain("Permission denied");
    expect(row(el, "/home")).not.toBeNull();
  });

  it("ist EINE Tabulatorstation", async () => {
    const { el } = await mount({ initialPath: "/" });
    const tabbable = el.querySelectorAll('[tabindex="0"]');
    expect(tabbable).toHaveLength(1);
  });

  it("bewegt den Fokus mit den Pfeiltasten statt mit Tabulator", async () => {
    const { el } = await mount({ initialPath: "/" });
    press(el, "ArrowDown");
    expect(focusedPath(el)).toBe("/home");
    press(el, "ArrowRight");      // aufklappen
    await flush();
    press(el, "ArrowLeft");       // zuklappen
    press(el, "ArrowLeft");       // zum Elternknoten
    expect(focusedPath(el)).toBe("/");
  });

  it("waehlt mit Enter und meldet den Pfad", async () => {
    const onSelect = vi.fn();
    const { el } = await mount({ initialPath: "/", onSelect });
    press(el, "ArrowDown");
    press(el, "Enter");
    expect(onSelect).toHaveBeenCalledWith("/home");
  });

  it("faellt aufs Heimatverzeichnis zurueck, wenn der Startpfad fort ist", async () => {
    // Spec §5: ein Arbeitsverzeichnis, das zwischen zwei Sitzungen
    // verschwindet, ist kein Fehler des Nutzers -- der Baum darf deshalb
    // nicht leer dastehen, muss den Wechsel aber SAGEN.
    const { el } = await mount({ initialPath: "/weg", notFoundFor: "/weg" });
    expect(el.textContent).toContain("home directory");
    expect(row(el, "/")).not.toBeNull();
  });

  it("wendet die Ahnenkette wurzelabwaerts an, auch wenn die Antworten verdreht eintreffen", async () => {
    // Der Test oben prueft die REIHENFOLGE DER AUFRUFE. Diese hier prueft die
    // Reihenfolge der ANWENDUNG -- ein `Promise.all`, das jede Antwort beim
    // Eintreffen einspielt, besteht jenen und faellt durch diesen.
    //
    // Warum das zaehlt: `new DirTree("/")` kennt anfangs nur `/`. Knoten
    // entstehen ausschliesslich als Kinder ihres Elternteils, und
    // `setChildren` verwirft einen unbekannten Pfad WORTLOS (siehe den
    // Kommentar an `setChildren`). Trifft die Antwort fuer `/home/u`
    // vor der fuer `/home` ein und wird sofort angewandt, ist sie verloren,
    // der Baum oeffnet nicht auf dem Feldwert, und nichts meldet es.
    const { el } = await mount({
      initialPath: "/home/u/repo",
      resolveOrder: "deepest-first",
    });
    expect(row(el, "/home/u/repo")).not.toBeNull();
  });

  it("UI v2: Chevron als Icon im 16er-Kasten, wechselt mit dem Aufklappzustand", async () => {
    const { el } = await mount({ initialPath: "/home" });
    const before = row(el, "/home")!.querySelector<HTMLElement>(".chev")!;
    expect(before.classList.contains("icon-box")).toBe(true);
    expect(before.getAttribute("aria-hidden")).toBe("true");
    expect(before.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    const wasExpanded = row(el, "/home")!.getAttribute("aria-expanded") === "true";
    expect(before.dataset.icon).toBe(wasExpanded ? "chevron-down" : "chevron-right");
    toggle(el, "/home");
    await flush();
    expect(row(el, "/home")!.querySelector<HTMLElement>(".chev")!.dataset.icon).toBe(
      wasExpanded ? "chevron-right" : "chevron-down",
    );
  });
});

// Ab hier: die verbindlichen Auflagen. Punkt 1-3 sind Auflagen aus Task 3,
// Punkt 4-6 stehen in Spec §7 bzw. §4.
describe("mountDirectoryTree und der Versteckt-Schalter", () => {
  it("blendet die Punkt-Eintraege auf den offenen Ebenen ein und wieder aus", async () => {
    // Abnahmekriterium 3, unmittelbar. Nebenbei die Auflage aus Task 2:
    // `invalidate` darf die offenen Ebenen nicht zuklappen -- taete es das,
    // waere `.cache` nach dem Umschalten selbst dann nicht sichtbar, wenn es
    // korrekt nachgeladen wurde.
    const { el } = await mount({ initialPath: "/home/u" });
    expect(row(el, "/home/u/.cache")).toBeNull();

    setHidden(el, true);
    await flush();
    expect(row(el, "/home/u/.cache")).not.toBeNull();

    setHidden(el, false);
    await flush();
    expect(row(el, "/home/u/.cache")).toBeNull();
  });

  it("laedt beim Umschalten NUR die offenen Ebenen nach", async () => {
    // Alle entwerteten Ebenen sofort nachzuholen waere eine SSH-Runde je
    // zugeklappter Ebene -- gegen den Sinn des Zwischenspeichers (§4.2).
    const { el, calls } = await mount({ initialPath: "/" });
    toggle(el, "/home");
    await flush();
    toggle(el, "/home");          // geladen, aber wieder zugeklappt
    const before = calls.length;

    setHidden(el, true);
    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual(["/"]);
  });

  it("holt eine zugeklappte Ebene nach dem Umschalten frisch statt aus dem Speicher", async () => {
    // Die andere Haelfte derselben Auflage: entwertet wird JEDER geladene
    // Knoten, auch der zugeklappte. Ohne das meldete `expand()` fuer ihn
    // `false`, es wuerde nichts geholt, und er zeigte weiter den alten
    // Schalterstand (Abnahmekriterium 3).
    const { el, calls } = await mount({ initialPath: "/" });
    toggle(el, "/home");
    await flush();
    toggle(el, "/home");
    setHidden(el, true);
    await flush();
    const before = calls.length;

    toggle(el, "/home");
    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual(["/home"]);
    expect(calls[calls.length - 1].includeHidden).toBe(true);
  });
});

// Abschlussreview: der Baum fuehrt nirgends Buch darueber, WELCHER
// Filterstand die Kinder einer Ebene erzeugt hat. `request()` schliesst den
// aktuellen Wert beim Absetzen ein, danach weiss es niemand mehr. Befund 1
// ist das Lesen dieser fehlenden Invariante, Befund 2 der Wettlauf darauf.
describe("mountDirectoryTree und der Filterstand einer Ebene", () => {
  it("oeffnet auf einem Pfad mit Punkt-Glied und legt den Schalter sichtbar um", async () => {
    // Abschlussreview, Important 1. Der Entwurf nennt `.git` selbst als
    // Motiv fuer den Schalter -- ein gespeicherter Arbeitspfad mit einem
    // Punkt-Glied ist also kein Kuriosum. Mit `includeHidden: false` filtert
    // das Backend `.cache` aus der Liste von `/home/u`, der Knoten
    // entsteht nie, `setChildren` verwirft das gueltige Listing der naechsten
    // Ebene WORTLOS, und `openOn` meldet keinen Fehler -- die Anfrage ist ja
    // geglueckt. Vier SSH-Runden, und der Feldwert kommt im Baum nicht vor.
    const { el, calls } = await mount({ initialPath: "/home/u/.cache" });

    expect(row(el, "/home/u/.cache")).not.toBeNull();
    // Sichtbar umgelegt: der Nutzer hat den Pfad selbst gespeichert, dass er
    // ihn sehen will, ist keine Vermutung -- aber der Schalter muss es dann
    // auch sagen, sonst steht er auf "aus" und zeigt Verstecktes.
    expect(hiddenBox(el).checked).toBe(true);
    expect(calls.every((c) => c.includeHidden)).toBe(true);
  });

  it("sagt es, wenn der Baum auf dem Feldwert NICHT oeffnen kann", async () => {
    // Die Auffanglinie zu Important 1: gibt der Host ein Glied der Kette
    // nicht in der Liste seines Elternteils zurueck, entsteht der Knoten
    // nicht, und jedes `setChildren`/`setError` darauf verpufft. Wortlos
    // danebenstehen ist die eine Moeglichkeit, die ausscheidet.
    const { el } = await mount({ initialPath: "/home/ghost" });
    expect(el.textContent).toContain("/home/ghost");
    expect(row(el, "/home")).not.toBeNull();
  });

  it("laesst die AHNENKETTE nicht im alten Filterstand haengen, wenn waehrend ihrer Anfrage umgelegt wird", async () => {
    // Nachpruefung: dieselbe Luecke wie beim Nachladen einer Ebene, nur ueber
    // den Ahnenketten-Pfad. `openOn` setzt seine vier Anfragen direkt ueber
    // `request()` ab; ein Kettenglied ist waehrend seines Fluges nicht
    // `loaded` und wird von `setIncludeHidden` genau deshalb uebersprungen.
    // Ohne eigene Buchfuehrung landen die vier Antworten mit dem ALTEN Stand
    // und `expand()` meldet fuer sie ab da ewig `false`.
    const { el } = open({ initialPath: "/home/u/repo" });
    setHidden(el, true);          // umlegen, BEVOR eine Kettenantwort da ist
    await flush();

    expect(row(el, "/home/u/.cache")).not.toBeNull();

    // Auch hier raeumt der Zwischenspeicher es nicht auf.
    toggle(el, "/home/u");
    toggle(el, "/home/u");
    await flush();
    expect(row(el, "/home/u/.cache")).not.toBeNull();
  });

  it("sagt es auch, wenn das fehlende Kettenglied mit einem FEHLER antwortet", async () => {
    // Die Knotenpruefung stand hinter dem Fehlerzweig -- also unerreichbar
    // fuer genau den Fall, den sie abfangen soll: `setError` verwirft einen
    // Pfad ohne Knoten ebenso wortlos wie `setChildren`, und der Baum stand
    // stumm eine Ebene zu hoch.
    const { el } = await mount({ initialPath: "/home/ghost", denyFor: "/home/ghost" });
    expect(el.textContent).toContain("/home/ghost");
    expect(row(el, "/home")).not.toBeNull();
  });

  it("raeumt den Hinweis wieder weg, sobald eine Navigation glueckt", async () => {
    // Einmal gesetzt, ueberlebte er jede spaetere erfolgreiche Navigation:
    // der Nutzer haengelt sich von Hand zum richtigen Ordner, und darunter
    // steht weiter, der Baum habe es nicht gekonnt.
    const { el } = await mount({ initialPath: "/home/ghost" });
    expect(el.textContent).toContain("/home/ghost");

    toggle(el, "/home/u");
    await flush();

    expect(el.textContent).not.toContain("/home/ghost");
  });

  it("laesst eine Ebene nicht im alten Filterstand haengen, wenn waehrend ihrer Anfrage umgelegt wird", async () => {
    // Abschlussreview, Important 2. `onHiddenToggle` ueberspringt per
    // `!node.loaded` jeden Knoten mit offener Anfrage: weder entwertet noch
    // nachgeladen. Landet die Antwort, setzt `setChildren` `loaded = true`
    // mit den Kindern des ALTEN Filterstands.
    const { el } = await mount({ initialPath: "/home" });
    toggle(el, "/home/u");   // Anfrage laeuft mit includeHidden=false
    setHidden(el, true);          // umlegen, BEVOR sie beantwortet ist
    await flush();

    expect(row(el, "/home/u/.cache")).not.toBeNull();

    // Und der Zwischenspeicher raeumt es NICHT auf: `expand()` meldet fuer
    // die Ebene ab jetzt ewig `false`, zuklappen und wieder aufklappen holt
    // sie also nicht zurueck. Nur ein zweites Umlegen taete es.
    toggle(el, "/home/u");
    toggle(el, "/home/u");
    await flush();
    expect(row(el, "/home/u/.cache")).not.toBeNull();
  });
});

describe("mountDirectoryTree und der Fehlerkanal", () => {
  it("behauptet bei Prosa aus dem Transportkanal kein fehlendes Leserecht", async () => {
    // Verbindlich fuer diese Aufgabe: uebersetzt wird ausschliesslich
    // mit `errorKind`. Die Nadel ist mit Bedacht gewaehlt -- sie TRAEGT
    // "denied" in sich und ueberfuehrt jeden Vergleich per `includes`.
    const { el } = await mount({
      initialPath: "/",
      failFor: { path: "/tmp", raw: "Permission denied (publickey)." },
    });
    toggle(el, "/tmp");
    await flush();

    expect(row(el, "/tmp")!.textContent).toContain("Could not be read");
    expect(row(el, "/tmp")!.textContent).not.toContain("Permission denied");
  });
});

describe("mountDirectoryTree, Bedienung und Lebenszyklus", () => {
  it("waehlt auch per Mausklick und meldet den Pfad", async () => {
    // Abnahmekriterium 6 hat zwei Haelften; `Enter` deckt nur die eine ab.
    const onSelect = vi.fn();
    const { el } = await mount({ initialPath: "/", onSelect });
    toggle(el, "/home");
    expect(onSelect).toHaveBeenCalledWith("/home");
  });

  it("meldet Aufklappbarkeit nur, wo es etwas aufzuklappen gibt", async () => {
    // Review Runde 2, Minor: `/tmp` ist geladen und leer -- ein Blatt.
    // `aria-expanded="false"` daran schickte Hilfsmittel nach Kindern, die
    // es nicht gibt. `/home` ist noch ungeladen, dort ist das Gegenteil
    // unbekannt und das Merkmal bleibt.
    const { el } = await mount({ initialPath: "/" });
    expect(row(el, "/home")!.hasAttribute("aria-expanded")).toBe(true);

    toggle(el, "/tmp");
    await flush();

    expect(row(el, "/tmp")!.hasAttribute("aria-expanded")).toBe(false);
  });

  it("springt mit Home und End an die Enden der sichtbaren Liste", async () => {
    const { el } = await mount({ initialPath: "/" });
    press(el, "End");
    expect(focusedPath(el)).toBe("/tmp");
    press(el, "Home");
    expect(focusedPath(el)).toBe("/");
  });

  it("oeffnet bei leerem Startpfad auf dem Heimatverzeichnis", async () => {
    // Spec §3.3/§4: der leere Pfad ist der EINZIGE Weg dorthin -- dieses
    // Projekt loest Tilden nirgends auf.
    const { el, calls } = await mount({ initialPath: "" });
    expect(calls[0].path).toBe("");
    expect(row(el, HOME)).not.toBeNull();
    expect(row(el, "/")).not.toBeNull();
  });

  it("raeumt beim Entsorgen alles aus dem Behaelter", async () => {
    const { el, handle } = await mount({ initialPath: "/" });
    handle.dispose();
    expect(el.textContent).toBe("");
  });

  it("setzt nach dem Entsorgen keine einzige weitere Anfrage mehr ab", async () => {
    // Review Runde 2, Important 1. "Dialog auf, sofort Esc" ist kein
    // Randfall -- und der leere Startpfad ist der laengste Weg: die Antwort
    // auf `list_directories("")` steht noch aus, und aus ihr entsteht erst
    // die ganze Ahnenkette. Ohne Wache sind das drei SSH-Runden fuer einen
    // Dialog, den niemand mehr sieht.
    const { calls, handle } = open({ initialPath: "" });
    handle.dispose();
    const before = calls.length;

    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual([]);
  });

  it("laesst eine Ebene verfallen, deren Antwort erst nach dem Entsorgen eintrifft", async () => {
    // Review Runde 3: der EIGENE Bedienweg von `load()` -- Ordner
    // aufklappen, dann den Dialog schliessen, bevor die Antwort da ist.
    // Derselbe Normalfall wie "Dialog auf, sofort Esc", nur einen Klick
    // spaeter, und bis hierher von keinem Test beruehrt.
    //
    // WAS DIESER TEST NICHT LEISTET -- nachgemessen, nicht vermutet: er wird
    // NICHT rot, wenn man die beiden `disposed`-Wachen in `load()` entfernt
    // (Mutation per `git diff --stat` belegt, 22 gruen). Er haelt den
    // Bedienweg als GANZES fest -- eine Runde je Aufklappen, danach nichts
    // mehr, und der Behaelter ist leer --, nicht jene Wachen. Warum die
    // nicht pinnbar sind, steht am Aufruf von `load()` selbst.
    const { el, calls, handle } = await mount({ initialPath: "/" });
    toggle(el, "/home");
    const before = calls.length;

    handle.dispose();
    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual([]);
    expect(el.textContent).toBe("");
  });

  it("haelt den Tastaturfokus ueber das Umlegen des Versteckt-Schalters", async () => {
    // Review Runde 2, Important 2. Der Schalter laesst `visible()`
    // voruebergehend auf die Wurzel schrumpfen; wird die Erinnerung dabei
    // ueberschrieben, verliert ein Tastaturnutzer bei JEDEM Umlegen seine
    // Stelle (Abnahmekriterium 5).
    //
    // Die Ursache ist NICHT `invalidate`: jedes voruebergehende Schrumpfen
    // von `visible()` trifft dieselbe Zeile -- auch ein Knoten, der wirklich
    // vom entfernten Rechner verschwindet.
    const { el } = await mount({ initialPath: "/home/u/repo" });
    press(el, "Home");
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    expect(focusedPath(el)).toBe("/home/u/repo");

    setHidden(el, true);
    await flush();

    expect(focusedPath(el)).toBe("/home/u/repo");
  });

  it("holt die aufgeklappte Zeile ins Bild, ohne den Fokus an sich zu reissen", async () => {
    // Review Runde 2: Abnahmekriterium 2 waere sonst erfuellt UND unsichtbar
    // -- `.dir-tree-rows` fasst rund acht Zeilen, das Ziel steht bei
    // realistischem `/`-Inhalt darunter. Der Erstlauf nimmt bewusst keinen
    // Fokus (er wuerde ihn dem Textfeld daneben entreissen), scrollen muss
    // er trotzdem.
    const { el } = await mount({ initialPath: "/home/u/repo" });
    expect(scrolled[scrolled.length - 1]).toBe("/home/u/repo");
    expect(focusedPath(el)).toBeUndefined();
  });
});

// UX-Spec §7.6, Aufgabe 17: ein Klick in der Liste
// "Recent" waehlt wie ein Klick im Baum, und der Baum oeffnet dort.
describe("mountDirectoryTree: von aussen gewaehlt (reveal)", () => {
  it("klappt auf dem gewaehlten Pfad auf, ohne ihn zu melden und ohne den Fokus zu nehmen", async () => {
    const onSelect = vi.fn();
    const { el, calls, handle } = await mount({ initialPath: "/", onSelect });
    const before = calls.length;

    handle.reveal("/home/u/repo");
    await flush();

    expect(calls.slice(before).map((c) => c.path)).toEqual(["/", "/home", "/home/u", "/home/u/repo"]);
    expect(row(el, "/home/u/repo")).not.toBeNull();
    expect(el.querySelector<HTMLElement>('[tabindex="0"]')?.dataset.path).toBe("/home/u/repo");
    expect(scrolled[scrolled.length - 1]).toBe("/home/u/repo");
    // Wer von aussen waehlt, hat schon gewaehlt: keine zweite Meldung.
    expect(onSelect).not.toHaveBeenCalled();
    expect(focusedPath(el)).toBeUndefined();
  });

  it("gewinnt gegen ein Aufklappen, das noch unterwegs ist", async () => {
    const { el, handle } = open({ initialPath: "/home/u/repo" });
    handle.reveal("/tmp");
    await flush();

    // Die Antworten des Starts kommen nach der Wahl an und wirken nicht mehr.
    expect(row(el, "/home/u")).toBeNull();
    expect(el.querySelector<HTMLElement>('[tabindex="0"]')?.dataset.path).toBe("/tmp");
    expect(el.querySelector(".dir-row-note")).toBeNull();
  });

  it("legt bei einem Punkt-Glied den Versteckt-Schalter um", async () => {
    const { el, handle } = await mount({ initialPath: "/" });
    handle.reveal("/home/u/.cache");
    await flush();
    expect(hiddenBox(el).checked).toBe(true);
    expect(row(el, "/home/u/.cache")).not.toBeNull();
  });

  it("faellt aufs Heimatverzeichnis zurueck, wenn der Pfad fort ist", async () => {
    const { el, handle } = await mount({ initialPath: "/", notFoundFor: "/weg" });
    handle.reveal("/weg");
    await flush();
    expect(el.textContent).toContain("'/weg' no longer exists");
    expect(el.querySelector<HTMLElement>('[tabindex="0"]')?.dataset.path).toBe(HOME);
  });

  it("nimmt die Hinweise des vorigen Aufklappens weg", async () => {
    const gone = await mount({ initialPath: "/weg", notFoundFor: "/weg" });
    expect(gone.el.textContent).toContain("home directory");
    gone.handle.reveal("/tmp");
    await flush();
    expect(gone.el.querySelector<HTMLElement>(".dir-tree-notice")?.hidden).toBe(true);

    document.body.replaceChildren();
    const ghost = await mount({ initialPath: "/home/ghost" });
    expect(ghost.el.textContent).toContain("/home/ghost");
    ghost.handle.reveal("/tmp");
    await flush();
    expect(ghost.el.querySelector<HTMLElement>(".dir-tree-notice")?.hidden).toBe(true);
  });

  it("setzt nach dem Entsorgen keine Anfrage mehr ab", async () => {
    const { calls, handle } = await mount({ initialPath: "/" });
    handle.dispose();
    const before = calls.length;
    handle.reveal("/home/u/repo");
    await flush();
    expect(calls.slice(before)).toEqual([]);
  });
});

// ---------------------------------------------------------------------
// Leiste, Auswahlmarke und "New folder" (Spec 2026-12-06 §2 und §3.2).
// ---------------------------------------------------------------------

function homeButton(el: HTMLElement): HTMLButtonElement {
  return el.querySelector(".dir-tree-home") as HTMLButtonElement;
}

function newButton(el: HTMLElement): HTMLButtonElement {
  return el.querySelector(".dir-tree-new") as HTMLButtonElement;
}

function createRow(el: HTMLElement): HTMLElement | null {
  return el.querySelector<HTMLElement>(".dir-new");
}

function nameField(el: HTMLElement): HTMLInputElement {
  return el.querySelector('.dir-new input[type="text"]') as HTMLInputElement;
}

function createButton(el: HTMLElement): HTMLButtonElement {
  return el.querySelector(".dir-new-create") as HTMLButtonElement;
}

function cancelButton(el: HTMLElement): HTMLButtonElement {
  return el.querySelector(".dir-new-cancel") as HTMLButtonElement;
}

function createMessage(el: HTMLElement): HTMLElement {
  return el.querySelector(".dir-new-msg") as HTMLElement;
}

/** Tippt wie ein Nutzer: Wert und `input`-Ereignis. */
function type(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function key(target: HTMLElement, name: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

/** Die Pfade der Zeilen mit Auswahlmarke. */
function marked(el: HTMLElement): string[] {
  return Array.from(el.querySelectorAll<HTMLElement>('[data-path][aria-current="true"]')).map(
    (node) => node.dataset.path ?? "",
  );
}

/** Der Pfad der Zeile mit der Tabulatorstation. */
function station(el: HTMLElement): string | undefined {
  return el.querySelector<HTMLElement>('[data-path][tabindex="0"]')?.dataset.path;
}

function notice(el: HTMLElement): HTMLElement {
  return el.querySelector(".dir-tree-notice") as HTMLElement;
}

describe("mountDirectoryTree: Leiste und Auswahlmarke", () => {
  it("die Leiste traegt Home, New folder und den Schalter, in dieser Reihenfolge", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    const tools = el.querySelector(".dir-tree-tools") as HTMLElement;
    expect(Array.from(tools.children).map((child) => child.className)).toEqual([
      "btn btn--secondary btn--row dir-tree-tool dir-tree-home",
      "btn btn--secondary btn--row dir-tree-tool dir-tree-new",
      "dir-tree-hidden",
    ]);
    expect(homeButton(el).textContent).toBe("Home");
    // Der Name steht am Knopf: in der kompakten Ansicht ist das Wort fort.
    expect(homeButton(el).getAttribute("aria-label")).toBe("Home folder");
    expect(newButton(el).textContent).toBe("New folder");
    expect(newButton(el).hasAttribute("aria-label")).toBe(false);
    // Die Leiste steht ueber dem Hinweis und ueber den Zeilen.
    expect(Array.from((el.firstElementChild as HTMLElement).children).map((child) => child.className)).toEqual([
      "dir-tree-tools",
      "dir-tree-notice",
      "dir-tree-rows",
    ]);
  });

  it("kein Knopf des Baums kann ein Formular absenden", async () => {
    // Der Baum haengt im `<form>` des Sitzungsdialogs; ein `<button>` ohne
    // Typ ist dort ein Absendeknopf. Auch die Knoepfe der Eingabezeile.
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const buttons = Array.from(el.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(8);
    for (const button of buttons) expect(button.type, button.className).toBe("button");
  });

  it("jede Zeile traegt ein Ordnerzeichen hinter dem Dreieck", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    for (const node of el.querySelectorAll<HTMLElement>("[data-path]")) {
      expect(Array.from(node.children).slice(0, 3).map((child) => child.className)).toEqual([
        "chev icon-box",
        "dir-row-icon icon-box",
        "row-label",
      ]);
      expect(node.querySelector(".dir-row-icon")?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("die Zeile des Startpfads traegt die Marke, keine andere", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    expect(marked(el)).toEqual(["/home/u/repo"]);
  });

  it("ein Schraegstrich am Ende des Startpfads aendert die Marke nicht", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo/" });
    expect(marked(el)).toEqual(["/home/u/repo"]);
  });

  it("ein Klick setzt die Marke um", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    toggle(el, "/tmp");
    expect(marked(el)).toEqual(["/tmp"]);
  });

  it("Pfeiltasten bewegen die Station, nicht die Marke; Enter setzt die Marke nach", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    press(el, "ArrowUp");
    expect(station(el)).toBe("/home/u");
    expect(marked(el)).toEqual(["/home/u/repo"]);
    expect(onSelect).not.toHaveBeenCalled();

    press(el, "Enter");
    expect(marked(el)).toEqual(["/home/u"]);
    expect(onSelect).toHaveBeenLastCalledWith("/home/u");
  });

  it("der Fokus rollt nicht selbst: den Ausschnitt waehlt allein der zeilenweise Bildlauf", async () => {
    // Chromium stellt ein fokussiertes Element ausserhalb des Ausschnitts in
    // dessen Mitte. Eine Pfeiltaste ueber den Rand spraenge damit um einen
    // halben Kasten, statt um eine Zeile zu rollen (im Browser gemessen).
    const { el } = await mount({ initialPath: "/home/u/repo" });
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      scrolled = [];
      press(el, "ArrowDown");
      expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
      expect(scrolled).toEqual(["/home/u/repo/src"]);

      // Ebenso das Feld der Eingabezeile.
      focus.mockClear();
      scrolled = [];
      newButton(el).click();
      expect(focus.mock.instances[focus.mock.instances.length - 1]).toBe(nameField(el));
      expect(focus.mock.calls[focus.mock.calls.length - 1]).toEqual([{ preventScroll: true }]);
      expect(scrolled[scrolled.length - 1]).toBe("");
    } finally {
      focus.mockRestore();
    }
  });

  it("mark() setzt die Marke auf den Pfad des Felds, ohne Aufruf, Fokus oder Bildlauf", async () => {
    const { el, calls, handle } = await mount({ initialPath: "/home/u/repo" });
    const before = calls.length;
    const rowsBefore = Array.from(el.querySelectorAll("[data-path]"));
    scrolled = [];

    handle.mark("/home/u");
    expect(marked(el)).toEqual(["/home/u"]);
    // Das Feld darf einen Schraegstrich am Ende tragen.
    handle.mark("/home/");
    expect(marked(el)).toEqual(["/home"]);
    handle.mark("/");
    expect(marked(el)).toEqual(["/"]);

    // Was im Feld steht, muss es im Baum nicht geben: dann traegt keine
    // Zeile die Marke, statt dass sie auf der alten stehen bleibt.
    handle.mark("/home/u/rep");
    expect(marked(el)).toEqual([]);
    handle.mark("");
    expect(marked(el)).toEqual([]);

    expect(calls.length).toBe(before);
    expect(station(el)).toBe("/home/u/repo");
    expect(scrolled).toEqual([]);
    // Dieselben Elemente: `mark` laeuft bei jedem Tastendruck im Feld und
    // zeichnet nicht neu.
    expect(Array.from(el.querySelectorAll("[data-path]"))).toEqual(rowsBefore);
  });

  it("eine Marke ohne Zeile erscheint, sobald die Zeile entsteht", async () => {
    const { el, handle } = await mount({ initialPath: "/home/u/repo" });
    handle.mark("/root/secret");
    expect(marked(el)).toEqual([]);
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    expect(station(el)).toBe("/root");
    press(el, "ArrowRight");
    await flush();
    expect(marked(el)).toEqual(["/root/secret"]);
  });

  it("reveal() setzt die Marke auf sein Ziel", async () => {
    const { el, handle } = await mount({ initialPath: "/home/u/repo" });
    handle.reveal("/root/secret");
    await flush();
    expect(marked(el)).toEqual(["/root/secret"]);
    expect(station(el)).toBe("/root/secret");
  });

  it("nach dem Rueckfall aufs Heimatverzeichnis traegt keine Zeile die Marke", async () => {
    // Das Feld des Aufrufers nennt weiter den Pfad, den es nicht mehr gibt.
    // Die Station steht auf dem Heimatverzeichnis, die Marke nirgends: sie
    // behauptete sonst, das Feld nenne diesen Ordner.
    const { el } = await mount({ initialPath: "/home/u/weg", notFoundFor: "/home/u/weg" });
    expect(notice(el).hidden).toBe(false);
    expect(station(el)).toBe(HOME);
    expect(marked(el)).toEqual([]);
  });

  it("ein leerer Startpfad traegt keine Marke, bis der Aufrufer sie setzt", async () => {
    // `onInitialPath` ist ein Vorschlag; ob er im Feld landet, weiss nur der
    // Aufrufer (der Nutzer kann inzwischen getippt haben).
    const { el, handle } = await mount({ initialPath: "" });
    expect(station(el)).toBe(HOME);
    expect(marked(el)).toEqual([]);
    handle.mark(HOME);
    expect(marked(el)).toEqual([HOME]);
  });

  it("Home fragt das Heimatverzeichnis an, waehlt es und klappt darauf auf", async () => {
    const { el, calls, onSelect } = await mount({ initialPath: "/tmp" });
    const before = calls.length;
    homeButton(el).click();
    await flush();

    // Der leere Pfad ist der einzige Weg zum Heimatverzeichnis; danach die
    // Ahnenkette darauf.
    expect(calls.slice(before).map((c) => c.path)).toEqual(["", "/", "/home", HOME]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith(HOME);
    expect(marked(el)).toEqual([HOME]);
    expect(station(el)).toBe(HOME);
    expect(row(el, "/home/u/repo")).not.toBeNull();
    expect(notice(el).hidden).toBe(true);
  });

  it("scheitert Home, bleibt der Baum stehen und der Hinweis sagt es", async () => {
    const { el, onSelect } = await mount({
      initialPath: "/home/u/repo",
      failFor: { path: "", raw: "host not connected" },
    });
    const before = Array.from(el.querySelectorAll<HTMLElement>("[data-path]")).map((n) => n.dataset.path);
    homeButton(el).click();
    await flush();

    expect(notice(el).hidden).toBe(false);
    expect(notice(el).textContent).toBe(
      "The home folder could not be opened. Try again, or type the path into the field above.",
    );
    // Die Wurzel traegt keinen Fehler und bleibt offen: der Baum, den der
    // Nutzer vor sich hat, faellt nicht zusammen.
    expect(Array.from(el.querySelectorAll<HTMLElement>("[data-path]")).map((n) => n.dataset.path)).toEqual(before);
    expect(row(el, "/")!.querySelector(".dir-row-error")).toBeNull();
    expect(marked(el)).toEqual(["/home/u/repo"]);
    expect(onSelect).not.toHaveBeenCalled();

    // Die naechste Navigation loest den Hinweis ab.
    toggle(el, "/tmp");
    expect(notice(el).hidden).toBe(true);
  });

  it("ein Klick waehrend Home laeuft gewinnt: die spaete Antwort waehlt nichts mehr", async () => {
    const { el, onSelect } = await mount({ initialPath: "/tmp" });
    homeButton(el).click();
    // Die Antwort auf den leeren Pfad steht noch aus.
    toggle(el, "/root");
    await flush();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith("/root");
    expect(marked(el)).toEqual(["/root"]);
    expect(station(el)).toBe("/root");
  });
});

describe("mountDirectoryTree: New folder", () => {
  it("oeffnet die Eingabezeile unter der Zeile mit der Station, mit Fokus im Feld", async () => {
    const { el, calls } = await mount({ initialPath: "/home/u/repo" });
    const before = calls.length;
    newButton(el).click();

    const line = createRow(el)!;
    expect(line.previousElementSibling).toBe(row(el, "/home/u/repo"));
    // Erstes Kind: die vorhandenen Kinder stehen darunter.
    expect(line.nextElementSibling).toBe(row(el, "/home/u/repo/src"));
    // Eingerueckt wie die Kinder ihres Ordners.
    expect(line.style.getPropertyValue("--dir-depth")).toBe("4");

    const input = nameField(el);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-label")).toBe("Name of the new folder in /home/u/repo");
    expect(input.placeholder).toBe("Folder name");
    expect(createButton(el).textContent).toBe("Create");
    expect(createButton(el).disabled).toBe(true);
    expect(cancelButton(el).textContent).toBe("Cancel");
    expect(createMessage(el).getAttribute("role")).toBe("status");
    expect(createMessage(el).textContent).toBe("");
    // Ein schon offener, geladener Ordner kostet keinen Aufruf.
    expect(calls.length).toBe(before);
    // Die Zeile wird ins Bild geholt.
    expect(scrolled[scrolled.length - 1]).toBe("");
  });

  it("legt im Ordner mit der Station an, nicht in dem mit der Marke", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    press(el, "ArrowUp");
    expect(marked(el)).toEqual(["/home/u/repo"]);
    newButton(el).click();
    expect(createRow(el)!.previousElementSibling).toBe(row(el, "/home/u"));
    expect(nameField(el).getAttribute("aria-label")).toBe("Name of the new folder in /home/u");
  });

  it("klappt einen zugeklappten Ordner auf und laedt ihn", async () => {
    const { el, calls } = await mount({ initialPath: "/home/u/repo" });
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    expect(station(el)).toBe("/root");
    const before = calls.length;
    newButton(el).click();
    expect(calls.slice(before).map((c) => c.path)).toEqual(["/root"]);
    expect(row(el, "/root")!.getAttribute("aria-expanded")).toBe("true");
    await flush();
    expect(createRow(el)!.previousElementSibling).toBe(row(el, "/root"));
    expect(createRow(el)!.nextElementSibling).toBe(row(el, "/root/secret"));
  });

  it("steht auch unter einem Ordner, der sich nicht lesen laesst", async () => {
    // Leserecht und Schreibrecht sind zweierlei; ob das Anlegen geht, sagt
    // erst der Host.
    const { el } = await mount({ initialPath: "/home/u/repo", denyFor: "/root" });
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    newButton(el).click();
    await flush();
    expect(row(el, "/root")!.querySelector(".dir-row-error")?.textContent).toBe("Permission denied");
    expect(createRow(el)!.previousElementSibling).toBe(row(el, "/root"));
    expect(nameField(el).getAttribute("aria-label")).toBe("Name of the new folder in /root");
  });

  it("Create bleibt aus, solange der getrimmte Name leer ist", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "   ");
    expect(createButton(el).disabled).toBe(true);
    // Enter mit leerem Namen legt nichts an, haelt das Formular aber an.
    expect(key(nameField(el), "Enter").defaultPrevented).toBe(true);
    expect(creates).toEqual([]);
    type(nameField(el), " x ");
    expect(createButton(el).disabled).toBe(false);
  });

  it("Enter legt an; danach ist der neue Ordner gewaehlt wie nach einem Klick", async () => {
    const { el, calls, onSelect } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const input = nameField(el);
    type(input, "  neu  ");
    const before = calls.length;

    // Das Feld haengt im `<form>` des Dialogs: Enter darf es nicht absenden.
    expect(key(input, "Enter").defaultPrevented).toBe(true);
    // Getrimmt, mit dem Host des Baums.
    expect(creates).toEqual([{ hostId: "h1", parent: "/home/u/repo", name: "neu" }]);

    // Waehrend des Anlegens: nichts laesst sich aendern, kein zweiter Auftrag.
    expect(input.readOnly).toBe(true);
    expect(createButton(el).disabled).toBe(true);
    expect(cancelButton(el).disabled).toBe(true);
    expect(newButton(el).disabled).toBe(true);
    expect(createMessage(el).textContent).toBe("Creating…");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    key(input, "Enter");
    createButton(el).click();
    newButton(el).click();
    expect(creates).toHaveLength(1);
    expect(el.querySelectorAll(".dir-new")).toHaveLength(1);
    expect(onSelect).not.toHaveBeenCalled();

    await settleCreate();

    expect(createRow(el)).toBeNull();
    // Der Elternordner wurde neu gelesen, einmal.
    expect(calls.slice(before).map((c) => c.path)).toEqual(["/home/u/repo"]);
    const fresh = row(el, "/home/u/repo/neu")!;
    expect(marked(el)).toEqual(["/home/u/repo/neu"]);
    expect(station(el)).toBe("/home/u/repo/neu");
    expect(document.activeElement).toBe(fresh);
    // Nicht aufgeklappt, aber aufklappbar: sein Inhalt ist ungelesen.
    expect(fresh.getAttribute("aria-expanded")).toBe("false");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith("/home/u/repo/neu");
    expect(newButton(el).disabled).toBe(false);
  });

  it("der Knopf Create legt an wie Enter", async () => {
    const { el, onSelect } = await mount({ initialPath: "/tmp" });
    newButton(el).click();
    type(nameField(el), "projekt");
    createButton(el).click();
    expect(creates).toEqual([{ hostId: "h1", parent: "/tmp", name: "projekt" }]);
    await settleCreate();
    expect(onSelect).toHaveBeenLastCalledWith("/tmp/projekt");
    expect(marked(el)).toEqual(["/tmp/projekt"]);
  });

  it("unter der Wurzel entsteht kein doppelter Schraegstrich", async () => {
    const { el, onSelect } = await mount({ initialPath: "/" });
    newButton(el).click();
    type(nameField(el), "srv");
    key(nameField(el), "Enter");
    expect(creates).toEqual([{ hostId: "h1", parent: "/", name: "srv" }]);
    await settleCreate();
    expect(onSelect).toHaveBeenLastCalledWith("/srv");
    expect(marked(el)).toEqual(["/srv"]);
  });

  it.each([
    ["a/b", "A folder name can't contain a slash (/). Create nested folders one at a time."],
    [".", "'.' and '..' can't be used as a folder name. Pick another name."],
    ["..", "'.' and '..' can't be used as a folder name. Pick another name."],
    ["a\tb", "The name contains a character that can't be used here. Remove it."],
    ["x".repeat(256), "This name is too long. Shorten it."],
    [
      "x;",
      "The name must not end with a semicolon (;): tmux could not start a session in that folder. Pick another name.",
    ],
  ])("lehnt den Namen %j am Feld ab, ohne den Host zu fragen", async (name, text) => {
    const { el, calls } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const input = nameField(el);
    type(input, name);
    const before = calls.length;
    scrolled = [];
    key(input, "Enter");

    expect(creates).toEqual([]);
    expect(calls.length).toBe(before);
    expect(createMessage(el).textContent).toBe(text);
    // Mit der Meldung waechst die Zeile: sie wird wieder ins Bild geholt.
    expect(scrolled).toEqual([""]);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(createMessage(el).id);
    expect(createMessage(el).id).not.toBe("");
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(name);

    // Mit dem ersten getippten Zeichen gilt die Meldung nicht mehr.
    type(input, "neu");
    expect(createMessage(el).textContent).toBe("");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
  });

  it.each([
    ["exists", "'neu' already exists in /home/u/repo. Pick another name, or choose the existing folder."],
    ["denied", "You don't have permission to create a folder in /home/u/repo. Pick another place."],
    ["notfound", "/home/u/repo no longer exists on the host. Pick another folder."],
    ["notdir", "/home/u/repo is not a folder. Pick another place."],
    [
      "failed",
      "The host could not create 'neu' in /home/u/repo. Check the name and the free space, then try again.",
    ],
    [
      "outcome_unknown",
      "The app could not confirm that 'neu' was created. The list was reloaded; check it before trying again.",
    ],
    // Prosa (die Regel des Backends, ein Transportfehler) steht woertlich da.
    ["host not connected", "Could not create the folder: host not connected"],
  ])("zeigt die Antwort %j am Feld und liest den Elternordner neu", async (raw, text) => {
    const { el, calls, onSelect } = await mount({
      initialPath: "/home/u/repo",
      createAnswer: () => raw,
    });
    newButton(el).click();
    const input = nameField(el);
    type(input, "neu");
    const before = calls.length;
    key(input, "Enter");
    await settleCreate();

    expect(createMessage(el).textContent).toBe(text);
    // Die Zeile bleibt mit dem Namen stehen, und der Nutzer schreibt weiter.
    expect(createRow(el)).not.toBeNull();
    expect(input.value).toBe("neu");
    expect(input.readOnly).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(createMessage(el).id);
    expect(createButton(el).disabled).toBe(false);
    expect(cancelButton(el).disabled).toBe(false);
    expect(newButton(el).disabled).toBe(false);
    // Nach JEDER Antwort: die Liste zeigt, was auf dem Host gilt.
    expect(calls.slice(before).map((c) => c.path)).toEqual(["/home/u/repo"]);
    expect(onSelect).not.toHaveBeenCalled();
    expect(marked(el)).toEqual(["/home/u/repo"]);
    // Es ist ein `status` am Feld, keine zweite Alarmstelle.
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it("ein Punktname schaltet Show hidden entries ein, bevor neu gelesen wird", async () => {
    const { el, calls, onSelect } = await mount({ initialPath: "/home/u/repo" });
    expect(hiddenBox(el).checked).toBe(false);
    newButton(el).click();
    type(nameField(el), ".env");
    const before = calls.length;
    key(nameField(el), "Enter");
    await settleCreate();

    expect(hiddenBox(el).checked).toBe(true);
    const after = calls.slice(before);
    // Jede Ebene genau einmal, und alle mit Verstecktem: der Elternordner
    // wird nicht doppelt geholt (einmal vom Schalter, einmal vom Neulesen).
    expect(after.map((c) => c.path).sort()).toEqual(["/", "/home", "/home/u", "/home/u/repo"]);
    expect(after.every((c) => c.includeHidden)).toBe(true);
    expect(row(el, "/home/u/repo/.env")).not.toBeNull();
    expect(marked(el)).toEqual(["/home/u/repo/.env"]);
    expect(document.activeElement).toBe(row(el, "/home/u/repo/.env"));
    expect(onSelect).toHaveBeenLastCalledWith("/home/u/repo/.env");
  });

  it("Escape schliesst nur die Eingabezeile und gibt den Fokus an New folder zurueck", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    // Die Huelle des Dialogs hoert am `document` auf Escape und schloesse
    // den ganzen Dialog.
    const onDocument = vi.fn();
    document.addEventListener("keydown", onDocument);
    try {
      newButton(el).click();
      type(nameField(el), "halb");
      const escape = key(nameField(el), "Escape");
      expect(escape.defaultPrevented).toBe(true);
      expect(onDocument).not.toHaveBeenCalled();
      expect(createRow(el)).toBeNull();
      expect(document.activeElement).toBe(newButton(el));
      expect(creates).toEqual([]);

      // Auch von einem der beiden Knoepfe aus.
      newButton(el).click();
      cancelButton(el).focus();
      key(cancelButton(el), "Escape");
      expect(onDocument).not.toHaveBeenCalled();
      expect(createRow(el)).toBeNull();
    } finally {
      document.removeEventListener("keydown", onDocument);
    }
  });

  it("waehrend des Anlegens haelt Escape den Dialog offen und laesst die Zeile stehen", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    const onDocument = vi.fn();
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    // Erst jetzt gehorcht: Enter laeuft durch (nur seine Vorgabe ist
    // angehalten), Escape nicht.
    document.addEventListener("keydown", onDocument);
    try {
      const escape = key(nameField(el), "Escape");
      expect(escape.defaultPrevented).toBe(true);
      expect(onDocument).not.toHaveBeenCalled();
      expect(createRow(el)).not.toBeNull();
      await settleCreate();
      expect(row(el, "/home/u/repo/neu")).not.toBeNull();
    } finally {
      document.removeEventListener("keydown", onDocument);
    }
  });

  it("Cancel schliesst die Eingabezeile und gibt den Fokus zurueck", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "halb");
    cancelButton(el).click();
    expect(createRow(el)).toBeNull();
    expect(document.activeElement).toBe(newButton(el));
    expect(creates).toEqual([]);
  });

  it("waehrend einer IME-Komposition gehoeren Enter und Escape dem Feld", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "にほん");
    const enter = key(nameField(el), "Enter", { isComposing: true });
    const escape = key(nameField(el), "Escape", { isComposing: true });
    expect(enter.defaultPrevented).toBe(false);
    expect(escape.defaultPrevented).toBe(false);
    expect(creates).toEqual([]);
    expect(createRow(el)).not.toBeNull();
  });

  it("hoechstens eine Eingabezeile: ein Klick auf eine Zeile schliesst sie, New folder setzt sie neu", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "halb");
    toggle(el, "/tmp");
    expect(createRow(el)).toBeNull();

    newButton(el).click();
    expect(nameField(el).getAttribute("aria-label")).toBe("Name of the new folder in /tmp");
    type(nameField(el), "halb");
    newButton(el).click();
    expect(el.querySelectorAll(".dir-new")).toHaveLength(1);
    // Neu gesetzt: leer, mit Fokus.
    expect(nameField(el).value).toBe("");
    expect(document.activeElement).toBe(nameField(el));
  });

  it("Home und reveal() schliessen die Eingabezeile", async () => {
    const { el, handle } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    homeButton(el).click();
    expect(createRow(el)).toBeNull();
    await flush();

    newButton(el).click();
    handle.reveal("/tmp");
    expect(createRow(el)).toBeNull();
    await flush();
  });

  it("die Eingabezeile ueberlebt ein Neuzeichnen: dasselbe Feld, sein Wert, sein Fokus", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const input = nameField(el);
    type(input, "abc");

    // Der Schalter entwertet jede Ebene und laedt die offenen nach; der Baum
    // zeichnet dabei mehrfach neu, zwischendurch ohne die Zeile des Ordners.
    setHidden(el, true);
    expect(nameField(el)).toBe(input);
    expect(document.activeElement).toBe(input);
    await flush();

    expect(nameField(el)).toBe(input);
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe("abc");
    expect(document.activeElement).toBe(input);
    expect(createRow(el)!.previousElementSibling).toBe(row(el, "/home/u/repo"));
    // Die Station steht weiter auf genau einer Zeile.
    expect(el.querySelectorAll('[data-path][tabindex="0"]')).toHaveLength(1);
  });

  it("Tasten in der Eingabezeile bewegen weder die Station noch waehlen sie", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    const input = nameField(el);
    for (const name of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"]) {
      // Nicht angehalten: der Cursor im Feld soll sich bewegen.
      expect(key(input, name).defaultPrevented, name).toBe(false);
    }
    expect(station(el)).toBe("/home/u/repo");
    expect(document.activeElement).toBe(input);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("eine aeltere Liste ueberschreibt die neu gelesene nicht", async () => {
    // "New folder" auf einem zugeklappten Ordner setzt dessen erste Liste ab.
    // Wer schnell tippt, legt an, bevor sie da ist; das Neulesen ist dann
    // die zweite Anfrage auf denselben Pfad. Trifft die erste zuletzt ein,
    // kennt sie den neuen Ordner nicht.
    const { el } = await mount({ initialPath: "/home/u/repo" });
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");

    const answer = pendingCreates;
    pendingCreates = [];
    for (const settle of answer) settle();
    await tick();
    expect(pending.map((entry) => entry.path)).toEqual(["/root", "/root"]);
    const [stale, fresh] = pending;
    pending = [];
    fresh.settle();
    await tick();
    stale.settle();
    await tick();

    expect(row(el, "/root/neu")).not.toBeNull();
    expect(marked(el)).toEqual(["/root/neu"]);
    expect(row(el, "/root")!.querySelector(".dir-row-note")).toBeNull();
  });

  it("nach dem Entsorgen tut die spaete Antwort des Anlegens nichts mehr", async () => {
    const { el, calls, onSelect, handle } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    handle.dispose();
    const before = calls.length;
    await settleCreate();
    expect(calls.length).toBe(before);
    expect(onSelect).not.toHaveBeenCalled();
    expect(el.childElementCount).toBe(0);
  });

  it("a click on a row while the host answers wins over the new folder", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    toggle(el, "/tmp");
    await settleCreate();

    expect(createRow(el)).toBeNull();
    // The folder was created and is in the list, but the later choice stands.
    expect(row(el, "/home/u/repo/neu")).not.toBeNull();
    expect(marked(el)).toEqual(["/tmp"]);
    expect(station(el)).toBe("/tmp");
    expect(onSelect).not.toHaveBeenCalledWith("/home/u/repo/neu");
  });

  it("typing in the field while the host answers wins over the new folder", async () => {
    const { el, onSelect, handle } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    handle.mark("/tmp");
    await settleCreate();

    expect(row(el, "/home/u/repo/neu")).not.toBeNull();
    expect(marked(el)).toEqual(["/tmp"]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("the new folder is chosen, but the focus stays where the user moved it", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    elsewhere.focus();
    await settleCreate();

    expect(marked(el)).toEqual(["/home/u/repo/neu"]);
    expect(onSelect).toHaveBeenLastCalledWith("/home/u/repo/neu");
    expect(document.activeElement).toBe(elsewhere);
  });

  it("a failure leaves the focus where the user moved it", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo", createAnswer: () => "denied" });
    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    elsewhere.focus();
    await settleCreate();

    expect(createMessage(el).textContent).toContain("permission");
    expect(document.activeElement).toBe(elsewhere);
  });

  it.each(["exists", "outcome_unknown"])(
    "a dot name the host answers with %s turns Show hidden entries on, so the folder can be found",
    async (answer) => {
      const { el } = await mount({ initialPath: "/home/u/repo", createAnswer: () => answer });
      expect(hiddenBox(el).checked).toBe(false);
      newButton(el).click();
      type(nameField(el), ".venv");
      key(nameField(el), "Enter");
      await settleCreate();

      expect(hiddenBox(el).checked).toBe(true);
      expect(createRow(el)).not.toBeNull();
    },
  );

  it("a refused dot name that cannot exist leaves Show hidden entries off", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo", createAnswer: () => "denied" });
    newButton(el).click();
    type(nameField(el), ".venv");
    key(nameField(el), "Enter");
    await settleCreate();

    expect(hiddenBox(el).checked).toBe(false);
  });

  it("Enter on a row closes the input row, as a click does", async () => {
    const { el, onSelect } = await mount({ initialPath: "/home/u/repo" });
    newButton(el).click();
    type(nameField(el), "halb");
    row(el, "/home/u/repo")!.focus();
    press(el, "Enter");

    expect(createRow(el)).toBeNull();
    expect(onSelect).toHaveBeenLastCalledWith("/home/u/repo");
  });

  it("an unconfirmed create whose reload fails does not claim the list was reloaded", async () => {
    const { el } = await mount({
      initialPath: "/home/u/repo",
      denyFor: "/root",
      createAnswer: () => "outcome_unknown",
    });
    press(el, "ArrowDown");
    press(el, "ArrowDown");
    newButton(el).click();
    await flush();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    await settleCreate();

    expect(createMessage(el).textContent).toBe(
      "The app could not confirm that 'neu' was created, and /root could not be read again. Check the folder on the host before trying again.",
    );
  });

  it("an unconfirmed create whose reload works says the list was reloaded", async () => {
    const { el } = await mount({ initialPath: "/home/u/repo", createAnswer: () => "outcome_unknown" });
    newButton(el).click();
    type(nameField(el), "neu");
    key(nameField(el), "Enter");
    await settleCreate();

    expect(createMessage(el).textContent).toContain("The list was reloaded");
  });
});
