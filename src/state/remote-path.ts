// Paths on the remote host, for the folder tree and the session dialog.
//
// A POSIX host's paths start with `/`. A Windows host's start with a drive
// (`C:\`) or a share (`\\server\share`). Both hosts share the tree's root
// `/`: on a Windows host its entries are the drives, each as `C:/` (the
// backend's `winhost::path`), a name no POSIX folder can have. Every
// function here decides by the path itself, so a POSIX path takes exactly
// the way it took before Windows hosts came along.
//
// Known limit: Windows compares paths without regard to case, these
// functions do not. A path typed as `c:\users\u` opens in the tree only if
// it matches the names the host lists.

/** The tree's root on every host. The tree is ALWAYS rooted here, also when
 * it falls back to the home directory: `ancestry()` starts its chain at `/`
 * without exception, and `setChildren` drops every path that is not a child
 * of a known node. A tree rooted at `/home/u` would have its first
 * `setChildren("/")` dropped silently. The home directory decides what is
 * EXPANDED, not where the root is. */
export const ROOT = "/";

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
const WINDOWS_SHARE = /^\\\\[^\\/]+[\\/][^\\/]+/;

/** Whether `path` is an absolute Windows path: a drive or a share. */
export function isWindowsPath(path: string): boolean {
  return WINDOWS_DRIVE.test(path) || WINDOWS_SHARE.test(path);
}

/** The drive (`C:\`) or share (`\\server\share`) a Windows path starts
 * with. Expects a path from `plainPath`. */
function windowsHead(path: string): string {
  return WINDOWS_DRIVE.test(path) ? path.slice(0, 3) : (WINDOWS_SHARE.exec(path)?.[0] ?? path);
}

/** A drive as the root lists it on a Windows host, as the path `C:\`. */
function driveOf(name: string): string | null {
  return /^[A-Za-z]:\/$/.test(name) ? `${name[0]}:\\` : null;
}

/** The path of `name` in `parent`, as the backend computes it
 * (`remote::dirs::child_path`, `winhost::path::child`). */
export function joinPath(parent: string, name: string): string {
  if (parent === ROOT) {
    const drive = driveOf(name);
    if (drive !== null) return drive;
  }
  if (isWindowsPath(parent)) return parent.endsWith("\\") ? `${parent}${name}` : `${parent}\\${name}`;
  return parent.endsWith("/") ? `${parent}${name}` : `${parent}/${name}`;
}

/** A path as the tree names its nodes: without a trailing separator, the
 * root of a POSIX host and a drive excepted. `/home/u/` in the field means
 * the row `/home/u`. A Windows path gets `\` as its separator and an upper
 * case drive letter, as the host lists them. */
export function plainPath(path: string): string {
  if (isWindowsPath(path)) {
    let native = path.replace(/\//g, "\\");
    if (/^[a-z]:/.test(native)) native = native[0].toUpperCase() + native.slice(1);
    const head = windowsHead(native);
    return head + native.slice(head.length).replace(/\\+$/, "");
  }
  const cut = path.replace(/\/+$/, "");
  return cut === "" && path.startsWith("/") ? "/" : cut;
}

/** The path of the folder that holds `path`; `null` for the root. A drive
 * or a share lies in the root. */
export function parentPath(path: string): string | null {
  if (path === ROOT) return null;
  if (isWindowsPath(path)) {
    const head = windowsHead(path);
    if (path.length <= head.length) return ROOT;
    const cut = path.lastIndexOf("\\");
    return cut < head.length ? head : path.slice(0, cut);
  }
  const cut = path.lastIndexOf("/");
  return cut <= 0 ? ROOT : path.slice(0, cut);
}

/** The last segment of `path`: `C:` for a drive, empty for the root. */
export function nameOf(path: string): string {
  if (isWindowsPath(path)) {
    const head = windowsHead(path);
    if (path.length <= head.length) return head.replace(/\\$/, "");
    return path.slice(path.lastIndexOf("\\") + 1);
  }
  const cut = path.lastIndexOf("/");
  return cut < 0 ? path : path.slice(cut + 1);
}

/** The chain from the root to the path, both included. When the tree
 * opens, it expands along this chain (`openOn` in
 * `views/directory-tree.ts`), one call per segment. */
export function ancestry(path: string): string[] {
  const chain = [ROOT];
  if (isWindowsPath(path)) {
    const plain = plainPath(path);
    let current = windowsHead(plain);
    chain.push(current);
    for (const segment of plain.slice(current.length).split("\\")) {
      if (segment === "") continue;
      current = joinPath(current, segment);
      chain.push(current);
    }
    return chain;
  }
  let current = ROOT;
  for (const segment of path.split("/")) {
    if (segment === "") continue;
    current = joinPath(current, segment);
    chain.push(current);
  }
  return chain;
}

/** Whether a segment of `path` starts with a dot.
 *
 * Then the backend filters exactly this segment out of its parent's list
 * while `include_hidden` is false. The node would never come into being,
 * and the tree could not open on the path; `openOn` could only say so. A
 * saved working path with a dot segment is no exotic case: folders such as
 * `.git` are what the switch is for. */
export function hasHiddenSegment(path: string): boolean {
  return path.split(isWindowsPath(path) ? /[\\/]/ : "/").some((segment) => segment.startsWith("."));
}

/** Whether the field holds a path the app can send: absolute on a POSIX
 * host or on a Windows host. The host decides which of the two it accepts. */
export function isAbsoluteRemotePath(path: string): boolean {
  return path.startsWith("/") || isWindowsPath(path);
}

/** The segments of `path`, without the empty ones. */
export function segmentsOf(path: string): string[] {
  return path.split(isWindowsPath(path) ? /[\\/]/ : "/").filter((segment) => segment !== "");
}
