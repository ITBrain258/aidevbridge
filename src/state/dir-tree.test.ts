// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  DirTree,
  FOLDER_NAME_MAX_BYTES,
  ancestry,
  createErrorKind,
  errorKind,
  folderNameProblem,
  joinPath,
} from "./dir-tree";

describe("joinPath", () => {
  it("does not double the slash at the root", () => {
    expect(joinPath("/", "home")).toBe("/home");
    expect(joinPath("/home", "u")).toBe("/home/u");
  });
});

describe("ancestry", () => {
  it("returns the chain from the root to the path", () => {
    expect(ancestry("/home/u/repo")).toEqual([
      "/", "/home", "/home/u", "/home/u/repo",
    ]);
  });

  it("returns only the root for the root", () => {
    expect(ancestry("/")).toEqual(["/"]);
  });
});

describe("DirTree", () => {
  it("shows only the root at first", () => {
    const t = new DirTree("/");
    expect(t.visible().map((n) => n.path)).toEqual(["/"]);
  });

  it("expand reports a need to load only the first time", () => {
    const t = new DirTree("/");
    expect(t.expand("/")).toBe(true);
    t.setChildren("/", ["home", "tmp"]);
    t.collapse("/");
    // The core of the cache: expanding again must NOT cause a second call.
    expect(t.expand("/")).toBe(false);
  });

  it("shows children only after expanding, and no longer after collapsing", () => {
    const t = new DirTree("/");
    t.expand("/");
    t.setChildren("/", ["home", "tmp"]);
    expect(t.visible().map((n) => n.name)).toEqual(["/", "home", "tmp"]);
    t.collapse("/");
    expect(t.visible().map((n) => n.name)).toEqual(["/"]);
  });

  it("hides grandchildren while the root is collapsed, although their parent is expanded", () => {
    const t = new DirTree("/");
    t.expand("/");
    t.setChildren("/", ["home"]);
    t.expand("/home");
    t.setChildren("/home", ["u"]);
    t.collapse("/");
    // Without this assertion, a tree that builds `visible()` as a flat pass
    // over all loaded nodes would pass this test too.
    expect(t.visible().map((n) => n.path)).toEqual(["/"]);
  });

  it("keeps an error at the node and collapses it", () => {
    const t = new DirTree("/");
    t.expand("/");
    t.setChildren("/", ["root"]);
    t.expand("/root");
    t.setError("/root", "denied");
    const node = t.nodes.get("/root")!;
    expect(node.error).toBe("denied");
    expect(node.expanded).toBe(false);
    // The rest of the tree stays usable.
    expect(t.visible().map((n) => n.path)).toEqual(["/", "/root"]);
  });
});

// The default branch to "failed" is binding, and a branch without a test is
// only a claim.
describe("errorKind", () => {
  it("passes the three known codes through", () => {
    expect(errorKind("notfound")).toBe("notfound");
    expect(errorKind("notdir")).toBe("notdir");
    expect(errorKind("denied")).toBe("denied");
  });

  it("claims no reason for prose from the other channel", () => {
    // The same `Err(String)` carries codes AND prose. The last case is the
    // dangerous one: it contains "denied" as a substring, so it catches a
    // comparison with `includes`.
    expect(errorKind("host not connected")).toBe("failed");
    expect(errorKind("")).toBe("failed");
    expect(errorKind("Permission denied (publickey).")).toBe("failed");
  });
});

describe("DirTree and the hidden-entries switch", () => {
  it("reports a need to load again after invalidate", () => {
    const t = new DirTree("/");
    t.expand("/");
    t.setChildren("/", ["a", ".x"]);
    // The cache holds -- the normal case.
    expect(t.expand("/")).toBe(false);
    // The switch reloads only the OPEN levels. A collapsed one would keep its
    // entries from the old state of the switch and show `.x` again although
    // the switch is off. `invalidate` is the way back.
    t.invalidate("/");
    expect(t.isLoaded("/")).toBe(false);
    expect(t.nodes.get("/")!.children).toEqual([]);
    expect(t.expand("/")).toBe(true);
  });

  it("leaves an open level open when invalidating it", () => {
    const t = new DirTree("/");
    t.expand("/");
    t.setChildren("/", ["a"]);
    t.invalidate("/");
    // The switch invalidates EVERY loaded node, the open ones too. If
    // `invalidate` collapsed them, the tree would fold up in front of the
    // user at every switch.
    //
    // Checked on `expanded` directly, not through `visible()`: `invalidate`
    // empties `children`, so `visible()` returns only the root afterwards
    // anyway -- expanded or collapsed. Through `visible()`, this assertion
    // would only tag along without claiming anything.
    expect(t.nodes.get("/")!.expanded).toBe(true);
  });
});

describe("DirTree and the error channel", () => {
  it("clears the hint as soon as the next attempt succeeds", () => {
    const t = new DirTree("/");
    t.expand("/");
    t.setChildren("/", ["root"]);
    t.expand("/root");
    t.setError("/root", "denied");
    // A failed attempt does not make the node "loaded" -- otherwise the user
    // could never request it again (the rest of the tree stays usable, and so
    // does this node).
    expect(t.isLoaded("/root")).toBe(false);
    expect(t.expand("/root")).toBe(true);
    t.setChildren("/root", ["bin"]);
    // Otherwise "no read permission" would stand next to the children that
    // have just arrived.
    expect(t.nodes.get("/root")!.error).toBeNull();
  });

  it("a failed reload of a loaded level drops its children, so expanding fetches it again", () => {
    const t = new DirTree("/");
    t.expand("/");
    t.setChildren("/", ["home"]);
    t.expand("/home");
    t.setChildren("/home", ["u"]);
    t.setError("/home", "failed");
    expect(t.isLoaded("/home")).toBe(false);
    expect(t.expand("/home")).toBe(true);
    // The old child does not stand below the hint while the level loads.
    expect(t.visible().map((n) => n.path)).toEqual(["/", "/home"]);
  });
});

// The same table as `the_name_rule_refuses_what_is_not_one_component_or_fails`
// in `src-tauri/src/remote/dirs.rs`: what one side refuses, the other refuses
// too. A difference would mean that the dialog lets a name through that the
// backend then refuses with its own message, or refuses one the host would
// have created.
describe("folderNameProblem", () => {
  it.each([
    ["", "empty"],
    ["a/b", "slash"],
    ["/a", "slash"],
    ["a/", "slash"],
    [".", "dots"],
    ["..", "dots"],
    ["a\nb", "control"],
    ["a\tb", "control"],
    ["a\u0000b", "control"],
    ["a\u001bb", "control"],
    ["a\u007fb", "control"],
    // C1: `char::is_control` in Rust counts U+0080 to U+009F as well.
    ["a\u0085b", "control"],
    ["a\u009fb", "control"],
    ["x;", "semicolon"],
    [";", "semicolon"],
  ] as const)("refuses %j (%s)", (name, problem) => {
    expect(folderNameProblem(name)).toBe(problem);
  });

  it("counts bytes, not characters: 255 pass, 256 do not", () => {
    expect(folderNameProblem("x".repeat(255))).toBeNull();
    expect(folderNameProblem("x".repeat(256))).toBe("long");
    // U+00E4 needs two bytes in UTF-8.
    expect(folderNameProblem("ä".repeat(127))).toBeNull();
    expect(folderNameProblem("ä".repeat(128))).toBe("long");
    expect(FOLDER_NAME_MAX_BYTES).toBe(255);
  });

  it.each([
    "neu", "mit leer", "-rf", "--", ".venv", "...", "a;b", "a.b", "#1", "a$(id)", "~", "*", "Grün",
  ])("allows %j", (name) => {
    expect(folderNameProblem(name)).toBeNull();
  });
});

describe("createErrorKind", () => {
  it("knows exactly the six codes of the backend", () => {
    for (const kind of ["exists", "denied", "notfound", "notdir", "failed", "outcome_unknown"]) {
      expect(createErrorKind(kind)).toBe(kind);
    }
  });

  it("treats prose as prose, even when it contains a code", () => {
    expect(createErrorKind("host not connected")).toBeNull();
    expect(createErrorKind("Permission denied (publickey).")).toBeNull();
    expect(createErrorKind("folder name must not be empty")).toBeNull();
    expect(createErrorKind("")).toBeNull();
  });
});
