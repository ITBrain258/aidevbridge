// The bookkeeping of the directory tree: which node is expanded, which is
// loaded, what its children are, why loading failed. On purpose WITHOUT
// `document` and without backend calls, like `tile-assignment.ts`. Each
// level of the tree costs an SSH round trip; whether one is needed is decided
// here, so it has to be testable without a window and without a host.

export interface DirNode {
  path: string;
  /** The last path segment. The root has none and carries its path. */
  name: string;
  depth: number;
  expanded: boolean;
  loaded: boolean;
  error: "notfound" | "notdir" | "denied" | "failed" | null;
  /** FULL paths -- not the bare names that `setChildren` accepts. `nodes` is
   * keyed by path, and `visible()` walks down into the map through exactly
   * this field; putting the names together a second time would mean building
   * the key in two places. */
  children: string[];
}

/** Turns the raw `Err(String)` of `list_directories` into an error kind.
 *
 * TWO channels come through this ONE return value: `remote::dirs::ListError`
 * gives the machine-readable codes `notfound`/`notdir`/`denied`, and
 * `failed` for an answer of the script it does not know; the same `Err` also
 * carries prose -- `"host not connected"`, any transport error. Only the three
 * codes are a known reason.
 *
 * Everything else becomes `"failed"`. That is NOT a fourth reason but the
 * admission of knowing none. The branch must not guess: a default branch to
 * `"denied"` would claim "no read permission" for every future answer -- the
 * most harmless of the diagnoses, and so the most misleading one. The Rust
 * side (`ListError::Failed`) avoids the same defect; it must not come back
 * here the other way round.
 *
 * The comparison is for equality, not containment: `"Permission denied
 * (publickey)."` is transport prose and contains `denied` only by chance. */
export function errorKind(raw: string): NonNullable<DirNode["error"]> {
  switch (raw) {
    case "notfound":
    case "notdir":
    case "denied":
      return raw;
    default:
      return "failed";
  }
}

export function joinPath(parent: string, name: string): string {
  return parent.endsWith("/") ? `${parent}${name}` : `${parent}/${name}`;
}

/** Why a folder of this name cannot be created. */
export type FolderNameProblem = "empty" | "slash" | "dots" | "control" | "long" | "semicolon";

/** The longest folder name in bytes, as `FOLDER_NAME_MAX_BYTES` in the backend. */
export const FOLDER_NAME_MAX_BYTES = 255;

/** Why `name` is not a folder name, or `null`. Expects the name already
 * trimmed.
 *
 * The rule of session-dialog spec 2026-12-06 §2.2, the same as
 * `remote::dirs::folder_name_problem` in the backend, in the same order, and
 * both sides check the same table of cases. Written twice so
 * that the message stands at the field before anything is sent to the host;
 * the backend checks anyway, because the frontend is no anchor of trust.
 *
 * Only what is not a single path segment or is known to fail is refused: a
 * `/`, the names `.` and `..`, control characters (`\p{Cc}`, so also
 * U+0080 to U+009F like `char::is_control` in Rust), more than 255 bytes, and
 * a `;` at the end. Such a folder could exist, but tmux reads a start
 * directory with this ending as a separator; the dialog would create a folder
 * it then cannot start a session in. */
export function folderNameProblem(name: string): FolderNameProblem | null {
  if (name === "") return "empty";
  if (name.includes("/")) return "slash";
  if (name === "." || name === "..") return "dots";
  if (/\p{Cc}/u.test(name)) return "control";
  if (new TextEncoder().encode(name).length > FOLDER_NAME_MAX_BYTES) return "long";
  if (name.endsWith(";")) return "semicolon";
  return null;
}

/** The answers of `create_directory` that are a code. */
export type CreateErrorKind = "exists" | "denied" | "notfound" | "notdir" | "failed" | "outcome_unknown";

/** Turns the raw `Err(String)` of `create_directory` into one of the six
 * codes of `remote::dirs::CreateError` (session-dialog spec 2026-12-06
 * §2.3, messages in §2.5), or `null` for prose (the backend's name rule,
 * "host not connected", a transport error).
 *
 * Compared for equality, like `errorKind`. Unlike there, prose gets no
 * catch-all reason: the dialog shows it word for word, because it names its
 * reason itself. */
export function createErrorKind(raw: string): CreateErrorKind | null {
  switch (raw) {
    case "exists":
    case "denied":
    case "notfound":
    case "notdir":
    case "failed":
    case "outcome_unknown":
      return raw;
    default:
      return null;
  }
}

/** The chain from the root to the path, both included. When the tree opens,
 * it expands along this chain (`openOn` in `views/directory-tree.ts`) -- one
 * call per segment. */
export function ancestry(path: string): string[] {
  const chain = ["/"];
  let current = "/";
  for (const segment of path.split("/")) {
    if (segment === "") continue;
    current = joinPath(current, segment);
    chain.push(current);
  }
  return chain;
}

function blankNode(path: string, depth: number): DirNode {
  const cut = path.lastIndexOf("/");
  const tail = cut < 0 ? path : path.slice(cut + 1);
  return {
    path,
    name: tail === "" ? path : tail,
    depth,
    expanded: false,
    loaded: false,
    error: null,
    children: [],
  };
}

export class DirTree {
  nodes: Map<string, DirNode> = new Map();
  private readonly rootPath: string;

  constructor(rootPath: string) {
    this.rootPath = rootPath;
    this.nodes.set(rootPath, blankNode(rootPath, 0));
  }

  /** The visible order, as it is drawn: recursively from the root, and ONLY
   * into expanded nodes. A flat pass over all loaded nodes of the map would
   * show grandchildren whose parent is collapsed -- the map keeps collapsed
   * levels on purpose (they are the cache), they are only not visible. */
  visible(): DirNode[] {
    const out: DirNode[] = [];
    this.collect(this.rootPath, out);
    return out;
  }

  private collect(path: string, out: DirNode[]): void {
    const node = this.nodes.get(path);
    if (node === undefined) return;
    out.push(node);
    if (!node.expanded) return;
    for (const child of node.children) this.collect(child, out);
  }

  setChildren(path: string, names: string[]): void {
    const node = this.nodes.get(path);
    // A path that `nodes` does not know yet is dropped SILENTLY: nodes come
    // into being only as children of their parent (further down); the
    // interface has no way to create one on its own.
    //
    // A DUTY OF THE CALLER: the view fetches the ancestor chain concurrently
    // (`openOn` in `views/directory-tree.ts`). The calls may RUN
    // concurrently, but their results must be applied from the ROOT DOWN. If
    // the answer for `/home/u` arrives before the one for `/home` and is
    // applied at once, it is lost -- without a message, and the tree does not
    // open on the value of the field. Nobody would see why.
    if (node === undefined) return;
    node.loaded = true;
    // A successful attempt clears the hint of the previous one -- otherwise
    // "no read permission" would stand next to the children that have just
    // arrived. The case is reachable: the hidden-entries switch reloads open
    // levels, and expanding again repeats the call.
    node.error = null;
    node.children = names.map((name) => joinPath(path, name));
    for (const childPath of node.children) {
      // Existing child nodes stay: when a level is reloaded, a child that is
      // already expanded should stay expanded.
      if (!this.nodes.has(childPath)) {
        this.nodes.set(childPath, blankNode(childPath, node.depth + 1));
      }
    }
  }

  setError(path: string, error: NonNullable<DirNode["error"]>): void {
    const node = this.nodes.get(path);
    // The same silent drop as in `setChildren` -- and the same DUTY OF THE
    // CALLER, because the case is reachable: if a segment of the ancestor
    // chain fails that its parent did not list at all (because the filter left
    // it out, or it is gone), there is no node the hint could hang on -- it
    // vanishes, and no row says anything. Whoever reports an error here must
    // know first that the path is in `nodes`, or needs a channel of its own
    // for the message.
    if (node === undefined) return;
    // Through `errorKind` here as well, although the signature is narrow
    // already: the union does not exist at run time. A raw string from the
    // backend, passed on with a type assertion, would otherwise end up in the
    // node unchecked, and the tree would show a Rust message as an error kind.
    node.error = errorKind(error);
    // A node that may not be read should not stand expanded and empty:
    // collapsed with a hint, and the rest of the tree stays usable. A failed
    // level is not loaded, also when an earlier list of it was (the reload
    // after "New folder", say): its old children are no longer the truth, and
    // the next `expand()` has to request it again instead of showing them
    // beside the hint.
    node.expanded = false;
    node.loaded = false;
    node.children = [];
  }

  /** `true` = the caller has to fetch the level.
   *
   * The cache contract hangs on this return value alone: children once
   * fetched stay while the dialog is open (unless a reload of the level
   * fails, see `setError`), so collapsing and expanding again costs no call.
   * A wrong `true` would be an SSH round trip per click. */
  expand(path: string): boolean {
    const node = this.nodes.get(path);
    // An unknown path reports "nothing to load". That has the SAME SHAPE as
    // a `_ => PermissionDenied`, which the Rust side avoids: a state the
    // return value cannot express falls back silently to the reassuring
    // answer. It stays
    // because the interface has no way to create a node, and a node made up
    // here would know neither its depth nor its parent -- but the caller has
    // to know that `false` can mean TWO things here: "already loaded" and
    // "this path is not in the tree at all".
    if (node === undefined) return false;
    node.expanded = true;
    // `error` is NOT cleared: until the answer is there, nothing new is
    // known. Every write to `error` matches an actual message from the
    // backend.
    return !node.loaded;
  }

  collapse(path: string): void {
    const node = this.nodes.get(path);
    if (node !== undefined) node.expanded = false;
  }

  /** Drops the fetched level, so that `expand()` reports a need to load
   * again.
   *
   * Without it, `loaded` is only ever set to `true`, and the hidden-entries
   * switch leaves a gap: switch ON, expand `/a`, collapse `/a`, switch OFF.
   * The switch reloads only the OPEN levels, so not `/a` -- on the next
   * expand, `expand()` would report `false`, nothing would be fetched, and a
   * hidden entry such as `.x` would show again although the switch is off.
   *
   * It belongs here and not in the caller: otherwise the view would have to
   * reach into the public `nodes` map to reset `loaded`. `expanded` stays as
   * it is -- an open level should stay open while it reloads. */
  invalidate(path: string): void {
    const node = this.nodes.get(path);
    if (node === undefined) return;
    node.loaded = false;
    node.children = [];
  }

  isLoaded(path: string): boolean {
    return this.nodes.get(path)?.loaded ?? false;
  }
}
