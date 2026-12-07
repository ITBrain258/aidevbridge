import { describe, expect, it } from "vitest";
import { hostInitials } from "./initials";

describe("hostInitials (UI v2 spec §7.3)", () => {
  it("(a) word parts and a last part of digits: first letter of the last word part plus the last digit", () => {
    expect(hostInitials("vm-build-01", "192.0.2.20")).toBe("B1");
    expect(hostInitials("vm-agents-02", "192.0.2.21")).toBe("A2");
  });
  it("(b) two or more word parts: the first letters of the first two", () => {
    expect(hostInitials("dev-box", "x")).toBe("DB");
    expect(hostInitials("my_dev box.local", "x")).toBe("MD");
  });
  it("(c) exactly one word part: its first two characters", () => {
    expect(hostInitials("dev", "x")).toBe("DE");
    expect(hostInitials("a", "x")).toBe("A");
  });
  // Two hosts in the same network differ only at the end: by their first two
  // characters, "192.0.2.20" and "192.0.2.21" would both get "19".
  it("an IPv4 address as alias: the last octet", () => {
    expect(hostInitials("192.0.2.20", "192.0.2.20")).toBe("20");
    expect(hostInitials("192.0.2.254", "x")).toBe("254");
  });
  it("(d) no word parts and no IPv4 address: the first two characters of the alias", () => {
    expect(hostInitials("2024", "x")).toBe("20");
  });
  it("without an alias: the first two characters of the hostname", () => {
    expect(hostInitials("", "build.example.org")).toBe("BU");
    expect(hostInitials("   ", "192.0.2.20")).toBe("19");
  });
  // Only letters and digits make up the initials; brackets, dashes and
  // punctuation are skipped.
  it("skips characters that are neither letter nor digit", () => {
    expect(hostInitials("VM 20 (accept)", "192.0.2.20")).toBe("VA");
    expect(hostInitials("'staging' box", "x")).toBe("SB");
    expect(hostInitials("x'y", "x")).toBe("XY");
    expect(hostInitials("Büro (Ost)", "x")).toBe("BO");
  });
  it("a part without letters and digits does not count as a word part", () => {
    expect(hostInitials("dev — box", "x")).toBe("DB");
    expect(hostInitials("vm (20)", "x")).toBe("V0");
    expect(hostInitials("(2024)", "x")).toBe("20");
  });
  it("an alias without any letter or digit counts as no alias", () => {
    expect(hostInitials("—", "build.example.org")).toBe("BU");
    expect(hostInitials("", "a.example.org")).toBe("AE");
  });
});
