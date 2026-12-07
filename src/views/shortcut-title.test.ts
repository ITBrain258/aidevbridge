// Tooltips with a shortcut (UX spec §8.4): "{label} ({shortcut})", the
// shortcut from the keymap table, never as a literal in the code.
import { describe, expect, it } from "vitest";
import { DEFAULT_KEYMAP } from "../keymap";
import { titleWithShortcut } from "./shortcut-title";

describe("titleWithShortcut (UX spec §8.4)", () => {
  it("names the shortcut from the default table", () => {
    expect(titleWithShortcut("Maximize", "tile.maximize")).toBe("Maximize (Ctrl+Shift+M)");
    expect(titleWithShortcut("Settings", "settings.open")).toBe("Settings (Ctrl+,)");
    expect(titleWithShortcut("Close terminal", "session.close")).toBe("Close terminal (Ctrl+Shift+W)");
    expect(titleWithShortcut("Quick open", "quickOpen")).toBe("Quick open (Ctrl+Shift+P)");
  });

  it("follows a table passed in", () => {
    expect(titleWithShortcut("New session", "session.new", { ...DEFAULT_KEYMAP, "session.new": "Ctrl+Shift+J" })).toBe(
      "New session (Ctrl+Shift+J)",
    );
  });

  it("leaves curly braces in the label as they are", () => {
    expect(titleWithShortcut("{shortcut}", "tile.maximize")).toBe("{shortcut} (Ctrl+Shift+M)");
  });
});
