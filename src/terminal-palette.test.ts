import { appCss as css } from "./test-support/app-css";
import { describe, expect, it } from "vitest";
import { TERMINAL_PALETTES, type TerminalPalette } from "./terminal-palette";
import { ACCENTS, BASES, type AccentId, type BaseId } from "./theme";

// --- Reading the surfaces a palette stands on --------------------------------

/** One token of a rule that starts at the beginning of a line, the same
 * method as in `styles.test.ts`. */
function token(selector: string, name: string): string {
  const start = css.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`rule ${selector} is missing`);
  const body = css.slice(start, css.indexOf("}", start));
  const match = body.match(new RegExp(`${name}:\\s*(#[0-9A-Fa-f]{6});`));
  if (!match) throw new Error(`${selector} has no ${name}`);
  return match[1];
}

const baseToken = (base: BaseId, name: string) =>
  token(base === "graphite" ? ':root, [data-base="graphite"]' : `[data-base="${base}"]`, name);
const accentToken = (accent: AccentId, name: string) =>
  token(accent === "turquoise" ? ':root, [data-accent="turquoise"]' : `[data-accent="${accent}"]`, name);

// --- Colour arithmetic --------------------------------------------------------

function linear(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return [lin(n >> 16), lin((n >> 8) & 255), lin(n & 255)];
}

function luminance(hex: string): number {
  const [r, g, b] = linear(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The WCAG contrast of two opaque colours. */
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** OKLab, in which equal distances look about equally large. */
function oklab(hex: string): [number, number, number] {
  const [r, g, b] = linear(hex);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function distance(a: string, b: string): number {
  const [x, y] = [oklab(a), oklab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/** The distance of the two colours of `keys` that lie closest together. */
function closestPair(palette: Readonly<TerminalPalette>, keys: readonly (keyof TerminalPalette)[]): number {
  let closest = Infinity;
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      closest = Math.min(closest, distance(palette[keys[i]], palette[keys[j]]));
    }
  }
  return closest;
}

const HUES = ["red", "green", "yellow", "blue", "magenta", "cyan"] as const;
const BRIGHT_HUES = [
  "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan",
] as const;
const KEYS: readonly (keyof TerminalPalette)[] = [
  "foreground", "selectionForeground",
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
];

describe("terminal palettes of the themes (appearance spec 2026-12-14 §4)", () => {
  it("there is one palette per base, each with the text, the selection text and the 16 ANSI colours as #RRGGBB", () => {
    expect(Object.keys(TERMINAL_PALETTES)).toEqual([...BASES]);
    for (const base of BASES) {
      expect(Object.keys(TERMINAL_PALETTES[base]), base).toEqual(KEYS);
      // xterm.js and the search addon take other notations too, but a short
      // or translucent colour would not pass the arithmetic below.
      for (const key of KEYS) expect(TERMINAL_PALETTES[base][key], `${base} ${key}`).toMatch(/^#[0-9A-F]{6}$/);
    }
  });

  // Whoever stays on Graphite, the default, sees the colours of UI v2.
  it("Graphite keeps the palette of UI v2 spec §5.5", () => {
    expect(TERMINAL_PALETTES.graphite).toEqual({
      foreground: "#C9D1D9",
      selectionForeground: "#F0F3F6",
      black: "#15181D",
      red: "#FF7B72",
      green: "#56D364",
      yellow: "#E3B341",
      blue: "#6CB0FF",
      magenta: "#D2A8FF",
      cyan: "#39C5CF",
      white: "#B9C2CC",
      brightBlack: "#6B7683",
      brightRed: "#FFA198",
      brightGreen: "#7EE787",
      brightYellow: "#F2CC60",
      brightBlue: "#9BCBFF",
      brightMagenta: "#E2C5FF",
      brightCyan: "#56D4DD",
      brightWhite: "#F0F3F6",
    });
  });

  for (const base of BASES) {
    const palette = TERMINAL_PALETTES[base];
    const surface = baseToken(base, "--ab-term-bg");

    it(`${base}: text, white and the twelve hues keep 7:1 on the terminal surface, bright black 4:1`, () => {
      for (const key of ["foreground", "white", "brightWhite", ...HUES, ...BRIGHT_HUES] as const) {
        expect(contrast(palette[key], surface), key).toBeGreaterThanOrEqual(7);
      }
      // The grey of comments and prompts: readable, and still clearly behind
      // the text.
      expect(contrast(palette.brightBlack, surface)).toBeGreaterThanOrEqual(4);
      expect(contrast(palette.brightBlack, surface)).toBeLessThan(contrast(palette.white, surface));
    });

    // A tinted palette pulls its hues together. Graphite, in use since UI v2,
    // is the yardstick for how close two of them may come.
    it(`${base}: no two hues are closer to each other than the closest two of Graphite`, () => {
      expect(closestPair(palette, HUES)).toBeGreaterThanOrEqual(closestPair(TERMINAL_PALETTES.graphite, HUES));
      expect(closestPair(palette, BRIGHT_HUES)).toBeGreaterThanOrEqual(
        closestPair(TERMINAL_PALETTES.graphite, BRIGHT_HUES),
      );
    });

    it(`${base}: each bright hue is lighter than its hue, and black lies below bright black`, () => {
      HUES.forEach((hue, index) => {
        expect(luminance(palette[BRIGHT_HUES[index]]), hue).toBeGreaterThan(luminance(palette[hue]));
      });
      expect(luminance(palette.black)).toBeLessThan(luminance(palette.brightBlack));
    });

    // xterm.js draws all selected text in `selectionForeground`. The selection
    // takes its surface from the accent, and from the base while the terminal
    // has no focus.
    it(`${base}: the selection text keeps 7:1 on the selection of every accent and on the inactive one`, () => {
      for (const accent of ACCENTS) {
        const selection = accentToken(accent, "--ab-term-selection");
        expect(contrast(palette.selectionForeground, selection), accent).toBeGreaterThanOrEqual(7);
      }
      const inactive = baseToken(base, "--ab-term-selection-inactive");
      expect(contrast(palette.selectionForeground, inactive)).toBeGreaterThanOrEqual(7);
    });
  }
});
