// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  ROOT,
  ancestry,
  hasHiddenSegment,
  isAbsoluteRemotePath,
  isWindowsPath,
  joinPath,
  nameOf,
  parentPath,
  plainPath,
  segmentsOf,
} from "./remote-path";

// The same cases as `winhost::path` in the backend where both compute a
// path; the POSIX cases pin that nothing changed for a POSIX host.

describe("POSIX paths", () => {
  it("keep their way through every function", () => {
    expect(joinPath("/", "home")).toBe("/home");
    expect(joinPath("/home", "u")).toBe("/home/u");
    expect(plainPath("/home/u/")).toBe("/home/u");
    expect(plainPath("/")).toBe("/");
    expect(parentPath("/home/u")).toBe("/home");
    expect(parentPath("/home")).toBe(ROOT);
    expect(parentPath(ROOT)).toBeNull();
    expect(nameOf("/home/u")).toBe("u");
    expect(nameOf("/")).toBe("");
    expect(ancestry("/home/u")).toEqual(["/", "/home", "/home/u"]);
    expect(hasHiddenSegment("/home/u/.git")).toBe(true);
    expect(hasHiddenSegment("/home/u")).toBe(false);
    expect(segmentsOf("/home/u/repo")).toEqual(["home", "u", "repo"]);
  });

  it("keep a backslash as part of a name", () => {
    expect(isWindowsPath("/home/a\\b")).toBe(false);
    expect(joinPath("/home", "a\\b")).toBe("/home/a\\b");
    expect(nameOf("/home/a\\b")).toBe("a\\b");
  });

  it("are not taken for drives at the root unless they carry a slash", () => {
    expect(joinPath("/", "C:")).toBe("/C:");
    expect(joinPath("/", "C:/")).toBe("C:\\");
  });
});

describe("Windows paths", () => {
  it("are a drive or a share", () => {
    for (const path of ["C:\\", "C:\\Users", "d:/src", "\\\\server\\share", "\\\\server\\share\\dir"]) {
      expect(isWindowsPath(path)).toBe(true);
      expect(isAbsoluteRemotePath(path)).toBe(true);
    }
    for (const path of ["C:", "C:work", "work", "\\\\server", "~/x", ""]) {
      expect(isWindowsPath(path)).toBe(false);
      expect(isAbsoluteRemotePath(path)).toBe(false);
    }
  });

  it("hang below the drives of the root", () => {
    expect(joinPath(ROOT, "C:/")).toBe("C:\\");
    expect(joinPath("C:\\", "Users")).toBe("C:\\Users");
    expect(joinPath("C:\\Users", "u")).toBe("C:\\Users\\u");
    expect(ancestry("C:\\Users\\u")).toEqual(["/", "C:\\", "C:\\Users", "C:\\Users\\u"]);
    expect(ancestry("C:\\")).toEqual(["/", "C:\\"]);
    expect(parentPath("C:\\Users\\u")).toBe("C:\\Users");
    expect(parentPath("C:\\Users")).toBe("C:\\");
    expect(parentPath("C:\\")).toBe(ROOT);
    expect(nameOf("C:\\Users\\u")).toBe("u");
    expect(nameOf("C:\\")).toBe("C:");
  });

  it("come out of the field with backslashes, an upper case drive and no trailing separator", () => {
    expect(plainPath("c:/Users/u/")).toBe("C:\\Users\\u");
    expect(plainPath("C:\\")).toBe("C:\\");
    expect(plainPath("C:/")).toBe("C:\\");
    expect(plainPath("\\\\server\\share\\")).toBe("\\\\server\\share");
    expect(ancestry("c:/Users/u")).toEqual(["/", "C:\\", "C:\\Users", "C:\\Users\\u"]);
  });

  it("keep a share as a root of its own", () => {
    expect(parentPath("\\\\server\\share\\dir")).toBe("\\\\server\\share");
    expect(parentPath("\\\\server\\share")).toBe(ROOT);
    expect(nameOf("\\\\server\\share")).toBe("\\\\server\\share");
    expect(ancestry("\\\\server\\share\\dir")).toEqual(["/", "\\\\server\\share", "\\\\server\\share\\dir"]);
  });

  it("split at both separators", () => {
    expect(segmentsOf("C:\\Users\\my repo")).toEqual(["C:", "Users", "my repo"]);
    expect(hasHiddenSegment("C:\\Users\\u\\.claude")).toBe(true);
    expect(hasHiddenSegment("C:\\Users\\u")).toBe(false);
  });
});
