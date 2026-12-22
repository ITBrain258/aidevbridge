import css from "./styles.css?raw";
import { describe, expect, it } from "vitest";
import { DEFAULT_ACCENT } from "./theme";
import { SIDEBAR_WIDTH_DEFAULT } from "./views/sidebar-resize";

function ruleBody(selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`rule ${selector} is missing`);
  const end = css.indexOf("}", start);
  return css.slice(start, end);
}

describe("hidden gates (UI v2 spec §16.1) for elements switched through `.hidden`", () => {
  // The UA rule `[hidden] { display: none }` loses against ANY author rule
  // with `display`. The `[hidden]` rule with `!important` (tested below)
  // restores it everywhere; these gates stay as a second safeguard: `display`
  // stands only in the `:not([hidden])` variant (the same pattern as
  // `.global-error-banner:not([hidden])`).
  for (const selector of [
    ".tile-lock",
    ".tile-lock-chip",
    ".tile-quiet",
    ".tile-narrow",
    ".first-run-suggested-list",
  ]) {
    it(`${selector} sets display only without hidden`, () => {
      expect(ruleBody(selector)).not.toMatch(/display\s*:/);
      expect(ruleBody(`${selector}:not([hidden])`)).toMatch(/display:\s*flex/);
    });
  }
});

/** A version without comments for assertions over the whole file: comments
 * name selectors and properties literally (for example ":focus-visible" in
 * the comment before `.dir-tree-hidden input[type="checkbox"]`). `ruleBody()`
 * stays on `css`, because it looks for selectors at the start of a line. */
const code = css.replace(/\/\*[\s\S]*?\*\//g, "");

describe("[hidden] wins against every author rule", () => {
  it("sets display: none !important", () => {
    expect(ruleBody("[hidden]")).toMatch(/display:\s*none\s*!important/);
  });
});

// --- Reading tokens --------------------------------------------------------

/** All `--ab-*` declarations of a block as name -> raw value. */
function tokenBlock(selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of ruleBody(selector).matchAll(/(--ab-[a-z0-9-]+):\s*([^;]+);/g)) {
    out[m[1]] = m[2].trim();
  }
  return out;
}

/** Resolves `var(--x)` up to three levels deep. */
function resolveVar(tokens: Record<string, string>, value: string): string {
  let v = value;
  for (let i = 0; i < 3 && /var\(/.test(v); i++) {
    v = v.replace(/var\((--ab-[a-z0-9-]+)\)/g, (_, name: string) => {
      const t = tokens[name];
      if (t === undefined) throw new Error(`token ${name} is missing`);
      return t;
    });
  }
  return v;
}

type Rgb = { r: number; g: number; b: number };

function parseColor(value: string): { rgb: Rgb; alpha: number } {
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return { rgb: { r: n >> 16, g: (n >> 8) & 255, b: n & 255 }, alpha: 1 };
  }
  const fn = value.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (fn) {
    return {
      rgb: { r: Number(fn[1]), g: Number(fn[2]), b: Number(fn[3]) },
      alpha: fn[4] === undefined ? 1 : parseFloat(fn[4]),
    };
  }
  throw new Error(`colour not readable: ${value}`);
}

/** Blends a colour (translucent or not) over an opaque surface. */
function over(top: string, under: Rgb): Rgb {
  const { rgb, alpha } = parseColor(top);
  const mix = (a: number, b: number) => a * alpha + b * (1 - alpha);
  return { r: mix(rgb.r, under.r), g: mix(rgb.g, under.g), b: mix(rgb.b, under.b) };
}

function luminance({ r, g, b }: Rgb): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

type Tint = string | readonly string[] | null;

/** The tints in the order in which they lie on top of each other. */
function tintLayers(tint: Tint): readonly string[] {
  if (tint === null) return [];
  return typeof tint === "string" ? [tint] : tint;
}

/** The contrast of `fg` on `bg`, optionally with one or more tints over
 * `bg`. */
function contrastOf(tokens: Record<string, string>, fg: string, bg: string, tint: Tint): number {
  let surface = parseColor(resolveVar(tokens, tokens[bg])).rgb;
  for (const layer of tintLayers(tint)) surface = over(resolveVar(tokens, tokens[layer]), surface);
  return contrast(over(resolveVar(tokens, tokens[fg]), surface), surface);
}

// [foreground, surface, tint over the surface, minimum contrast], after UI v2
// spec §5.4
const CONTRAST_PAIRS: ReadonlyArray<readonly [string, string, Tint, number]> = [
  ["--ab-text-primary", "--ab-bg-panel", null, 4.5],
  ["--ab-text-primary", "--ab-bg-card", null, 4.5],
  ["--ab-text-primary", "--ab-bg-hover", null, 4.5],
  ["--ab-text-muted", "--ab-bg-hover", null, 4.5],
  ["--ab-text-secondary", "--ab-bg-card", null, 4.5],
  ["--ab-text-secondary", "--ab-bg-card", "--ab-accent-soft", 4.5],
  ["--ab-text-secondary", "--ab-bg-hover", null, 4.5],
  ["--ab-text-muted", "--ab-bg-card", null, 4.5],
  ["--ab-text-muted", "--ab-bg-panel", null, 4.5],
  ["--ab-accent-ink", "--ab-accent", null, 4.5],
  ["--ab-accent", "--ab-bg-card", null, 4.5],
  ["--ab-warn", "--ab-bg-card", "--ab-warn-bg", 4.5],
  ["--ab-danger", "--ab-bg-card", "--ab-danger-bg", 4.5],
  // Status pills (the M1.2 addendum of the UI v2 spec) in the focused tile
  // head too.
  ["--ab-warn", "--ab-bg-active", "--ab-warn-bg", 4.5],
  ["--ab-danger", "--ab-bg-active", "--ab-danger-bg", 4.5],
  // Quiet pills (status display spec 2026-11-14 §3.2): the word on the veil
  // `--ab-chip-bg` over every surface a pill stands on: card, panel and tile
  // head, the row under the pointer, the focused tile head. A muted word
  // would not hold 4.5:1 there, so no pill carries one.
  ["--ab-text-secondary", "--ab-bg-card", "--ab-chip-bg", 4.5],
  ["--ab-text-secondary", "--ab-bg-panel", "--ab-chip-bg", 4.5],
  ["--ab-text-secondary", "--ab-bg-hover", "--ab-chip-bg", 4.5],
  ["--ab-text-secondary", "--ab-bg-active", "--ab-chip-bg", 4.5],
  // The signs in them are graphics (3:1): the green dot of "Online", the blue
  // dots of "Busy", the grey diamond of "Idle" and the grey ring of
  // "Offline".
  ["--ab-text-muted", "--ab-bg-card", "--ab-chip-bg", 3.0],
  ["--ab-text-muted", "--ab-bg-panel", "--ab-chip-bg", 3.0],
  ["--ab-text-muted", "--ab-bg-hover", "--ab-chip-bg", 3.0],
  ["--ab-text-muted", "--ab-bg-active", "--ab-chip-bg", 3.0],
  ["--ab-ok", "--ab-bg-card", "--ab-chip-bg", 3.0],
  ["--ab-ok", "--ab-bg-hover", "--ab-chip-bg", 3.0],
  // "Disconnect" on a connected host (status display spec 2026-11-14 §2): the
  // word in the colour of "Online" on the card and on the surface under the
  // pointer.
  ["--ab-ok", "--ab-bg-card", null, 4.5],
  ["--ab-ok", "--ab-bg-hover", null, 4.5],
  ["--ab-busy", "--ab-bg-card", "--ab-chip-bg", 3.0],
  ["--ab-busy", "--ab-bg-panel", "--ab-chip-bg", 3.0],
  ["--ab-busy", "--ab-bg-hover", "--ab-chip-bg", 3.0],
  ["--ab-busy", "--ab-bg-active", "--ab-chip-bg", 3.0],
  // The chosen row lies in the accent tint, the pill above it. In the sidebar
  // the pill shows only its sign there (status display spec 2026-11-14 §3.4,
  // graphics 3:1) ...
  ["--ab-busy", "--ab-bg-card", ["--ab-accent-soft", "--ab-chip-bg"], 3.0],
  ["--ab-text-muted", "--ab-bg-card", ["--ab-accent-soft", "--ab-chip-bg"], 3.0],
  ["--ab-text-secondary", "--ab-bg-card", ["--ab-accent-soft", "--ab-chip-bg"], 3.0],
  ["--ab-warn", "--ab-bg-card", ["--ab-accent-soft", "--ab-warn-bg"], 3.0],
  ["--ab-danger", "--ab-bg-card", ["--ab-accent-soft", "--ab-danger-bg"], 3.0],
  // ... in quick open (panel) the whole pill with its word.
  ["--ab-text-muted", "--ab-bg-panel", ["--ab-accent-soft", "--ab-chip-bg"], 3.0],
  ["--ab-text-secondary", "--ab-bg-panel", ["--ab-accent-soft", "--ab-chip-bg"], 4.5],
  ["--ab-warn", "--ab-bg-panel", ["--ab-accent-soft", "--ab-warn-bg"], 4.5],
  ["--ab-danger", "--ab-bg-panel", ["--ab-accent-soft", "--ab-danger-bg"], 4.5],
  // The waiting lane as a card (status display spec 2026-11-14 §4): the count
  // on its badge in `--ab-warn`.
  ["--ab-warn-ink", "--ab-warn", null, 4.5],
  ["--ab-text-secondary", "--ab-bg-active", null, 4.5],
  ["--ab-text-secondary", "--ab-bg-card", "--ab-danger-bg", 4.5],
  ["--ab-text-secondary", "--ab-bg-panel", "--ab-warn-bg", 4.5],
  ["--ab-avatar-fg", "--ab-avatar-bg", null, 4.5],
  ["--ab-focus-ring", "--ab-bg-panel", null, 3.0],
  ["--ab-scrollbar", "--ab-bg-panel", null, 3.0],
  ["--ab-scrollbar", "--ab-term-bg", null, 3.0],
  // Settings (settings framework spec 2026-09-14 §9): the chosen tab, the
  // intro sentence, the focus on the panel.
  ["--ab-text-primary", "--ab-bg-panel", "--ab-accent-soft", 4.5],
  ["--ab-text-muted", "--ab-bg-canvas", null, 4.5],
  ["--ab-focus-ring", "--ab-bg-canvas", null, 3.0],
  // Quick open (UX spec §7.5): the host on the chosen row in the dialog.
  ["--ab-text-secondary", "--ab-bg-panel", "--ab-accent-soft", 4.5],
  // Directory tree (session dialog spec 2026-12-06 §3.2, §10.1): the chosen row
  // lies in the accent tint over the box. The text here is the name, the muted
  // state text at the end of the row ("Loading…") and the error there; the
  // triangle has the same muted colour. The folder icon is graphics (3:1).
  ["--ab-text-primary", "--ab-bg-canvas", "--ab-accent-soft", 4.5],
  ["--ab-text-muted", "--ab-bg-canvas", "--ab-accent-soft", 4.5],
  ["--ab-danger", "--ab-bg-canvas", "--ab-accent-soft", 4.5],
  ["--ab-accent", "--ab-bg-canvas", "--ab-accent-soft", 3.0],
  // The input row of "New folder": its message and its icon on the box.
  ["--ab-danger", "--ab-bg-canvas", null, 4.5],
  ["--ab-accent", "--ab-bg-canvas", null, 3.0],
];

// Colour choice spec 2026-09-14 §3: every variant is `:root` + a base block +
// an accent block. The default blocks carry `:root` in their selector.
const BASE_IDS = ["graphite", "slate", "midnight", "mocha", "plum", "pine"] as const;
const ACCENT_IDS = ["turquoise", "blue", "violet", "pink", "red", "orange", "green"] as const;
const baseBlock = (id: string) =>
  tokenBlock(id === "graphite" ? ':root, [data-base="graphite"]' : `[data-base="${id}"]`);
const accentBlock = (id: string) =>
  tokenBlock(id === "turquoise" ? ':root, [data-accent="turquoise"]' : `[data-accent="${id}"]`);
const variantTokens = (accent: string, base: string) => ({
  ...tokenBlock(":root"),
  ...baseBlock(base),
  ...accentBlock(accent),
});

// Connecting has fixed tokens of its own (colour choice spec 2026-09-14 §2,
// rule 2): the pill in the host row on the card and on the panel.
const CONNECTING_PAIRS: ReadonlyArray<readonly [string, string, Tint, number]> = [
  ["--ab-connecting", "--ab-bg-card", "--ab-connecting-bg", 4.5],
  ["--ab-connecting", "--ab-bg-panel", "--ab-connecting-bg", 4.5],
];

describe("contrast of all 42 colour variants (UI v2 spec §5.4, colour choice spec 2026-09-14 §3, sidebar spec 2026-11-14 §4)", () => {
  for (const base of BASE_IDS) {
    for (const accent of ACCENT_IDS) {
      const tokens = variantTokens(accent, base);
      for (const [fg, bg, tint, min] of [...CONTRAST_PAIRS, ...CONNECTING_PAIRS]) {
        it(`${accent}/${base}: ${[fg + " on " + bg, ...tintLayers(tint)].join(" + ")} ≥ ${min}`, () => {
          expect(contrastOf(tokens, fg, bg, tint)).toBeGreaterThanOrEqual(min);
        });
      }
    }
  }
  it("every base block names the same tokens, and so does every accent block", () => {
    const names = (block: Record<string, string>) => Object.keys(block).sort();
    for (const id of BASE_IDS) expect(names(baseBlock(id)), id).toEqual(names(baseBlock("graphite")));
    for (const id of ACCENT_IDS) expect(names(accentBlock(id)), id).toEqual(names(accentBlock("turquoise")));
  });
  it("base, accent and :root share no token", () => {
    const root = Object.keys(tokenBlock(":root"));
    const base = Object.keys(baseBlock("graphite"));
    const accent = Object.keys(accentBlock("turquoise"));
    expect(base.filter((name) => accent.includes(name) || root.includes(name))).toEqual([]);
    expect(accent.filter((name) => root.includes(name))).toEqual([]);
  });
  it("the focus ring is fixed and neutral", () => {
    expect(tokenBlock(":root")["--ab-focus-ring"]).toBe("#E6EAF0");
  });
});

// Appearance spec 2026-12-14 §3.2: the accent a theme brings along is what
// most users will see, so it keeps a distance from the colours that mean a
// state. The two pairs of UI v2 set the measure: turquoise next to "Online"
// on Graphite and blue next to "Busy" on Slate. Green, at a third of that
// distance from "Online", can still be picked, but no theme brings it.
describe("the accent a theme brings along keeps its distance from the state colours", () => {
  /** OKLab, in which equal distances look about equally large. */
  function oklab(value: string): [number, number, number] {
    const { rgb } = parseColor(value);
    const lin = (c: number) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const [r, g, b] = [lin(rgb.r), lin(rgb.g), lin(rgb.b)];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  }
  const distance = (a: string, b: string) => {
    const [x, y] = [oklab(a), oklab(b)];
    return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  };
  const STATES = ["--ab-ok", "--ab-warn", "--ab-danger", "--ab-busy"] as const;
  const root = tokenBlock(":root");
  /** The distance of an accent from the state colour nearest to it. */
  const nearestState = (accent: string) =>
    Math.min(...STATES.map((state) => distance(accentBlock(accent)["--ab-accent"], root[state])));
  const measure = Math.min(
    distance(accentBlock("turquoise")["--ab-accent"], root["--ab-ok"]),
    distance(accentBlock("blue")["--ab-accent"], root["--ab-busy"]),
  );

  for (const base of BASE_IDS) {
    it(`${base}: ${DEFAULT_ACCENT[base]} is no closer to a state colour than the pairs of UI v2`, () => {
      expect(nearestState(DEFAULT_ACCENT[base])).toBeGreaterThanOrEqual(measure);
    });
  }

  it("green fails that measure by far, which is why Pine does not bring it", () => {
    expect(nearestState("green")).toBeLessThan(measure / 2);
    expect(Object.values(DEFAULT_ACCENT)).not.toContain("green");
  });
});

describe("colour choice: state and danger without the accent (colour choice spec 2026-09-14 §2)", () => {
  it("Connecting uses the fixed tokens and the accent nowhere", () => {
    expect(ruleBody(".ind-connecting")).toMatch(/border:\s*1\.5px solid var\(--ab-connecting\)/);
    expect(ruleBody(".ind-connecting::after")).toMatch(/border-top-color:\s*var\(--ab-connecting\)/);
    expect(code).toMatch(
      /\.state-pill--connecting\s*\{\s*background-color:\s*var\(--ab-connecting-bg\);\s*color:\s*var\(--ab-connecting\);\s*\}/,
    );
    for (const m of code.matchAll(/([^{}]*connecting[^{}]*)\{([^}]*)\}/g)) {
      expect(m[2], m[1].trim()).not.toMatch(/--ab-accent/);
    }
  });
  it("danger buttons carry the warning triangle as a mask in currentColor", () => {
    const body = ruleBody(".btn--danger::before");
    expect(body).toMatch(/content:\s*""/);
    expect(body).toMatch(/background-color:\s*currentColor/);
    expect(body).toMatch(/\bmask:\s*url\("data:image\/svg\+xml,[^"]+"\)/);
  });
  it("native controls follow the accent", () => {
    expect(ruleBody(":root")).toMatch(/accent-color:\s*var\(--ab-accent\);/);
  });
});

describe("motion (UI v2 spec §14)", () => {
  const ALLOWED = new Set(["color", "background-color", "border-color", "outline-color", "opacity"]);
  it("transition only on allowed properties, at most 120 ms", () => {
    const decls = [...code.matchAll(/\btransition:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(decls.length).toBeGreaterThan(0);
    for (const decl of decls) {
      // `none !important` (on `#app` under reduced motion) means no transition
      // as well.
      if (/^none(\s*!important)?$/.test(decl)) continue;
      for (const part of decl.split(",")) {
        const m = part
          .trim()
          .match(/^([a-z-]+)\s+(var\(--ab-motion-fast\)|(\d+)ms)(?:\s+var\(--ab-motion-ease\))?$/);
        expect(m, part).not.toBeNull();
        expect(ALLOWED.has(m![1]), part).toBe(true);
        if (m![3] !== undefined) expect(Number(m![3]), part).toBeLessThanOrEqual(120);
      }
    }
    expect(code).not.toMatch(/\btransition-(property|delay|timing-function):/);
  });
  it("--ab-motion-fast is at most 120 ms", () => {
    expect(Number(tokenBlock(":root")["--ab-motion-fast"].replace("ms", ""))).toBeLessThanOrEqual(120);
  });
  it("the only animation is ab-sidebar-spin", () => {
    for (const m of code.matchAll(/\banimation(?:-name)?:\s*([^;]+);/g)) {
      expect(m[1].trim().split(/\s+/)[0]).toBe("ab-sidebar-spin");
    }
    expect([...code.matchAll(/@keyframes\s+([a-z-]+)/g)].map((m) => m[1])).toEqual(["ab-sidebar-spin"]);
  });
  // The reset under reduced motion gives every element a 1 ms transition over
  // `all`, `#app` and so the sidebar column included. The grid reads its area
  // synchronously (grid spec 2026-10-19 §4.5) and then lagged one step
  // behind. So `#app` opts out, with its ID and `!important`; otherwise the
  // reset wins.
  it("under reduced motion #app has no transition at all, not even the 1 ms reset", () => {
    const block = mediaBlock("(prefers-reduced-motion: reduce)");
    expect(block).toMatch(/transition-duration:\s*1ms\s*!important;/);
    expect(blockRule(block, "#app")).toMatch(/transition:\s*none\s*!important;/);
  });
});

describe("type scale (UI v2 spec §6, item 2)", () => {
  const SCALE: Record<string, string> = {
    "10px": "12px", "11px": "14px", "12px": "16px", "13px": "18px", "15px": "20px", "18px": "24px",
  };
  const root = tokenBlock(":root");
  const afterTokens = code.slice(code.indexOf("\n}", code.indexOf("\n:root {")));

  it("every token step is a pair from the step list", () => {
    for (const step of ["2xs", "xs", "sm", "md", "lg", "xl"]) {
      expect(SCALE[root[`--ab-fs-${step}`]], step).toBe(root[`--ab-lh-${step}`]);
    }
  });
  it("no loose font sizes or line heights in px/em/rem/% outside the token block", () => {
    expect(afterTokens.match(/font-size:\s*[\d.]+(px|em|rem|%)/g) ?? []).toEqual([]);
    expect(afterTokens.match(/line-height:\s*[\d.]+px/g) ?? []).toEqual([]);
    expect(afterTokens.match(/\bfont:\s*[\d.]+(px|em|rem|%)/g) ?? []).toEqual([]);
  });
  it("weights only through tokens; 700 only on the initials square", () => {
    // The lookahead directly after the colon, with `\s*` INSIDE it: otherwise
    // the engine backtracks to zero spaces and every declaration matches.
    expect(afterTokens.match(/font-weight:(?!\s*var\(--ab-fw-)[^;]+;/g) ?? []).toEqual([]);
    for (const m of afterTokens.matchAll(/\n([^{}]+)\{[^}]*var\(--ab-fw-bold\)/g)) {
      expect(m[1], m[1]).toMatch(/avatar/);
    }
  });
  it("every rule that sets font size AND line height takes both from the same step", () => {
    for (const m of afterTokens.matchAll(/\n([^{}]+)\{([^}]*)\}/g)) {
      const fs = m[2].match(/font-size:\s*var\(--ab-fs-([a-z0-9]+)\)/);
      const lh = m[2].match(/line-height:\s*var\(--ab-lh-([a-z0-9]+)\)/);
      if (fs && lh) expect(lh[1], m[1].trim()).toBe(fs[1]);
    }
  });
});

// --- Optical centre (UI v2 spec §6, item 4) ----------------------------------

/** A selector list split at top-level commas (`:where(a, b)` stays whole). */
function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth += 1;
    else if (list[i] === ")") depth -= 1;
    else if (list[i] === "," && depth === 0) {
      out.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(list.slice(start).trim());
  return out;
}

/** The element a selector means: its last compound after the last
 * combinator. */
function subjectOf(selector: string): string {
  let depth = 0;
  let last = 0;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (c === "(" || c === "[") depth += 1;
    else if (c === ")" || c === "]") depth -= 1;
    else if (depth === 0 && /[\s>+~]/.test(c)) last = i + 1;
  }
  return selector.slice(last);
}

/** Does `selector` mean the same element as an entry of the trim list? */
function targetsTrimmed(selector: string, trimmed: string): boolean {
  const norm = (s: string) => s.replace(/\s*([>+~])\s*/g, " $1 ").replace(/\s+/g, " ").trim();
  if (/[\s>+~]/.test(trimmed)) return norm(selector).endsWith(norm(trimmed));
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${trimmed.startsWith(".") ? "" : "^"}${escaped}(?![\\w-])`).test(subjectOf(selector));
}

describe("optical centre: trimmed labels show whole glyphs (UI v2 spec §6, item 4)", () => {
  const head = "@supports (text-box: trim-both cap alphabetic) {";
  /** The elements whose text box is trimmed to cap height and baseline. */
  function trimmed(): string[] {
    const start = code.indexOf(head);
    if (start < 0) throw new Error(`block ${head} is missing`);
    const list = code.slice(start + head.length, code.indexOf("{", start + head.length));
    return splitSelectors(list);
  }

  it("the trim list is read", () => {
    expect(trimmed()).toEqual(expect.arrayContaining([".row-label", ".tile-title", ".tile-host", "kbd", ".settings-row > dt"]));
  });

  it("the tile number in the list and the lane is in the trim list like the badge in the tile head", () => {
    expect(trimmed()).toEqual(expect.arrayContaining([".badge", ".tile-number"]));
  });

  it("the labels of the waiting lane are in the trim list; the reason is cut only horizontally (grid spec 2026-10-19 §7)", () => {
    expect(trimmed()).toEqual(
      expect.arrayContaining([".sb-lane-title", ".row-lane-time", ".row-lane-reason", ".row-lane-more"]),
    );
    const reason = ruleBody(".row-lane-reason");
    expect(reason).toMatch(/overflow-x:\s*clip;/);
    expect(reason).toMatch(/overflow-y:\s*visible;/);
    expect(reason).toMatch(/text-overflow:\s*ellipsis;/);
  });

  // The trimmed box ends at the baseline: whatever clips vertically cuts off
  // descenders and brackets ("(accept)" reads as "(accent)").
  it("no trimmed element clips vertically", () => {
    // Except the fallback for WebKit without `overflow: clip` (before Safari
    // 16): where it applies, there is no `text-box` either (only from Safari
    // 18.2 and Chromium 133 on), so there is no trimmed box.
    const fallbackHead = "@supports not (overflow: clip) {";
    const fallbackStart = code.indexOf(fallbackHead);
    const fallbackEnd = fallbackStart + fallbackHead.length + atRuleBlock(fallbackHead).length;
    const offenders: string[] = [];
    for (const match of code.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const [, list, body] = match;
      if (match.index > fallbackStart && match.index < fallbackEnd) continue;
      // `\w` after `\s*`: otherwise backtracking over the space would let
      // `overflow-y: visible` through as a match.
      const clips = /(?:^|[;\s])overflow\s*:\s*(?!visible\s*(?:;|$))\w/.test(body) ||
        /overflow-y\s*:\s*(?!visible\b)\w/.test(body);
      if (!clips) continue;
      for (const selector of splitSelectors(list)) {
        if (trimmed().some((entry) => targetsTrimmed(selector, entry))) offenders.push(selector);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the shortened labels clip only horizontally and keep the ellipsis", () => {
    for (const selector of [".row-label", ".tile-title", ".tile-host", ".first-run-suggestion-alias", ".first-run-suggestion-detail"]) {
      const body = ruleBody(selector);
      expect(body, selector).toMatch(/overflow-x:\s*clip;/);
      expect(body, selector).toMatch(/overflow-y:\s*visible;/);
      expect(body, selector).toMatch(/text-overflow:\s*ellipsis;/);
      expect(body, selector).toMatch(/white-space:\s*nowrap;/);
    }
  });

  // `clip` makes no scroll container: without `min-width: 0` the minimum
  // width of a flex item in the row would be its content, and the ellipsis
  // would never come.
  it("tile and row labels may shrink in their flex row", () => {
    for (const selector of [".row-label", ".tile-title", ".tile-host"]) {
      expect(ruleBody(selector), selector).toMatch(/min-width:\s*0;/);
    }
  });
});

describe("target line of the link confirmation", () => {
  it("shows the full target: wraps anywhere, at most 480 px wide, nothing cut off", () => {
    const body = ruleBody(".terminal-menu-heading");
    expect(body).toMatch(/overflow-wrap:\s*anywhere;/);
    expect(body).toMatch(/max-width:\s*480px;/);
    expect(body).not.toMatch(/white-space:\s*nowrap|text-overflow|overflow:\s*hidden/);
  });
});

describe("focus (UI v2 spec §6, item 9)", () => {
  it("no outline: none or outline: 0 anywhere", () => {
    expect(code).not.toMatch(/outline:\s*(none|0)\s*[;!]/);
  });
  it("every :focus-visible rule sets outline or outline-offset", () => {
    const rules = [...code.matchAll(/\n([^{}]*:focus-visible[^{]*)\{([^}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(0);
    for (const m of rules) expect(m[2], m[1]).toMatch(/\boutline(-color|-offset)?:/);
  });
});

// The terminal has no scrollbar (UI v2 spec §13.3, amended); the columns get
// its space (`terminal-fit.ts`).
describe("no xterm scrollbar in the terminal (fourth gate, UI v2 spec §13.3 and §16.1)", () => {
  it("hides the scrollbar and brings it back nowhere", () => {
    expect(ruleBody(".tile-terminal .xterm .xterm-scrollable-element > .scrollbar")).toMatch(/display:\s*none;/);
    expect(css).not.toMatch(/xterm-scrollable-element > \.(invisible|visible)/);
  });
});

describe("sidebar v2 (UI v2 spec §7)", () => {
  it("the host card is the card; the host row sticks with the card surface", () => {
    expect(ruleBody(".sb-host-block")).toMatch(/background-color:\s*var\(--ab-bg-card\)/);
    expect(ruleBody(".sb-host-block")).toMatch(/border-radius:\s*var\(--ab-radius-md\)/);
    // Sticky needs the scroll container .sb-list.
    expect(ruleBody(".sb-host-block")).not.toMatch(/overflow:/);
    const row = ruleBody(".row-host");
    expect(row).toMatch(/position:\s*sticky/);
    expect(row).toMatch(/background-color:\s*var\(--ab-bg-card\)/);
    expect(row).toMatch(/height:\s*var\(--ab-row-h-host\)/);
    expect(ruleBody(".sb-list")).toMatch(/padding:\s*0;/);
  });
  // Status display spec 2026-11-14 §2: every host card shows its host
  // toolbar, expanded or collapsed. No rule may hide it, not for the active
  // host or during a press either; otherwise the rows would move away under
  // the pointer.
  it("no rule hides the toolbar of a host", () => {
    // Every rule whose selector (or a part of a selector list) ends in
    // `.host-actions`.
    const hiding = [...code.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((m) => m[1].split(",").some((part) => /\.host-actions$/.test(part.trim())))
      .filter((m) => /display:\s*none|visibility:\s*hidden/.test(m[2]))
      .map((m) => m[1].trim());
    expect(hiding).toEqual([]);
  });
  it("session row: 26 px, indent 34 px, selection in the accent tint", () => {
    const row = ruleBody(".row-session");
    expect(row).toMatch(/height:\s*var\(--ab-row-h-session\)/);
    expect(row).toMatch(/padding-left:\s*34px/);
    expect(ruleBody('.row-session[aria-current="true"]')).toMatch(/background-color:\s*var\(--ab-accent-soft\)/);
  });
  it("the chosen session row stays in the primary colour (UI v2 spec §7.4); .sb-session-row sets no color of its own", () => {
    // With a color of its own, .sb-session-row .ab-row.row-session (0,3,0)
    // would beat .row-session[aria-current="true"] (0,2,0) and keep the
    // chosen row in the secondary colour. The secondary colour belongs only
    // to the base rule .row-session.
    expect(ruleBody(".sb-session-row .ab-row.row-session")).not.toMatch(/color:/);
    expect(ruleBody(".row-session")).toMatch(/color:\s*var\(--ab-text-secondary\)/);
    expect(ruleBody('.row-session[aria-current="true"]')).toMatch(/color:\s*var\(--ab-text-primary\)/);
  });
  // The session actions (at most two) lie as icon buttons on the right INSIDE
  // the row and appear only on selection, focus or hover, through
  // `visibility`, so that the row does not jump.
  it("session actions lie hidden in the row and appear on selection, focus or hover", () => {
    const acts = ruleBody(".session-acts");
    expect(acts).toMatch(/visibility:\s*hidden/);
    expect(acts).toMatch(/position:\s*absolute/);
    expect(
      ruleBody(
        '.sb-session-row:hover .session-acts,\n.sb-session-row:focus-within .session-acts,\n.sb-session-row:has(.row-session[aria-current="true"]) .session-acts',
      ),
    ).toMatch(/visibility:\s*visible/);
  });

  // Without action buttons (a closed session of a disconnected host, for
  // example) `.session-acts` is empty, but the three hover, focus and
  // selection rules would still hide `.row-meta`, and the state word would
  // vanish without a replacement. `:has(.session-acts button)` limits the
  // hiding to rows that have buttons.
  it("the state word of the session row stays visible when there are no action buttons", () => {
    expect(
      ruleBody(
        '.sb-session-row:hover:has(.session-acts button) .row-meta,\n.sb-session-row:focus-within:has(.session-acts button) .row-meta,\n.sb-session-row:has(.row-session[aria-current="true"]):has(.session-acts button) .row-meta',
      ),
    ).toMatch(/visibility:\s*hidden/);
  });

  // Long session names would run under the transparent action buttons,
  // because `.session-acts` is positioned absolutely and so takes no width
  // from `.row-label`: the ellipsis would be computed only against
  // `.row-meta`. The state word field reserves the width of the two 26 px
  // buttons here, and the ellipsis of the name ends before it.
  it("the state word field of the session row reserves the width of the action buttons", () => {
    const meta = ruleBody(".sb-session-row .row-meta");
    expect(meta).toMatch(/min-width:\s*calc\(2 \* var\(--ab-row-h-session\) \+ 2px\)/);
    expect(meta).toMatch(/justify-content:\s*flex-end/);
  });

  it("status pill (M1.2 addendum of the UI v2 spec): 18 px high, pill radius, step 11/14 semibold", () => {
    const pill = ruleBody(".st");
    expect(pill).toMatch(/height:\s*18px/);
    expect(pill).toMatch(/border-radius:\s*var\(--ab-radius-pill\)/);
    expect(pill).toMatch(/font-size:\s*var\(--ab-fs-xs\)/);
    expect(pill).toMatch(/font-weight:\s*var\(--ab-fw-semibold\)/);
  });

  it("inner focus ring on host and session rows (UI v2 spec §6, item 9)", () => {
    expect(ruleBody(".row-host:focus-visible,\n.row-session:focus-visible")).toMatch(/outline-offset:\s*-2px/);
  });
  it("waiting lane (grid spec 2026-10-19 §7): row 38 px, head and \"+n more\" as high as a session row, inner focus ring", () => {
    expect(tokenBlock(":root")["--ab-row-h-lane"]).toBe("38px");
    expect(ruleBody(".row-lane")).toMatch(/height:\s*var\(--ab-row-h-lane\)/);
    expect(ruleBody(".sb-lane-head")).toMatch(/height:\s*var\(--ab-row-h-session\)/);
    expect(ruleBody(".row-lane-more")).toMatch(/height:\s*var\(--ab-row-h-session\)/);
    expect(ruleBody(".row-lane:focus-visible,\n.row-lane-more:focus-visible")).toMatch(/outline-offset:\s*-2px/);
  });
  it("waiting lane: its divider lies one host card gap above the first card, not on its edge", () => {
    const cardGap = ruleBody(".sb-host-block").match(/margin:\s*0 0 (var\(--ab-space-\d+\));/)?.[1];
    const laneGap = ruleBody(".sb-lane").match(/margin-bottom:\s*(var\(--ab-space-\d+\));/)?.[1];
    expect(cardGap).toBeDefined();
    expect(laneGap).toBe(cardGap);
  });
  it("title, waiting time, reason and \"+n more\" of the waiting lane use the small UI font (UI v2 spec §6, item 1)", () => {
    const small = [...code.matchAll(/([^{}]+)\{\s*font-family:\s*var\(--ab-font-ui-small\);\s*\}/g)].flatMap((rule) =>
      splitSelectors(rule[1]),
    );
    expect(small).toEqual(
      expect.arrayContaining([".sb-lane-title", ".row-lane-time", ".row-lane-reason", ".row-lane-more"]),
    );
  });
  it("the field label in the notice bar is secondary, not muted (contrast on danger-bg)", () => {
    expect(ruleBody(".host-notice label,\n.host-notice .credential-field")).toMatch(/color:\s*var\(--ab-text-secondary\)/);
  });
  it("8 px scrollbars with the token thumb on the list, dialog body, tree, settings panel and first run", () => {
    expect(
      ruleBody(".sb-list::-webkit-scrollbar, .dialog-body::-webkit-scrollbar, .dir-tree-rows::-webkit-scrollbar, .settings-panel::-webkit-scrollbar,\n.first-run-view::-webkit-scrollbar"),
    ).toMatch(/width:\s*8px/);
    expect(
      ruleBody(".sb-list::-webkit-scrollbar-thumb, .dialog-body::-webkit-scrollbar-thumb, .dir-tree-rows::-webkit-scrollbar-thumb, .settings-panel::-webkit-scrollbar-thumb,\n.first-run-view::-webkit-scrollbar-thumb"),
    ).toMatch(/background-color:\s*var\(--ab-scrollbar\)/);
  });
  it("#app and .sidebar count their padding into the box size (there is no global reset in this file)", () => {
    // With content-box, #app at 100vh plus its padding would overflow the view,
    // and .sidebar at height 100% plus padding and border would be 10px taller
    // than its cell in #sidebar. This file has no global `box-sizing` reset, so
    // each rule sets it.
    expect(ruleBody("#app")).toMatch(/box-sizing:\s*border-box/);
    expect(ruleBody(".sidebar")).toMatch(/box-sizing:\s*border-box/);
  });
  it("#sidebar does not clip the card shadow (min-width holds the grid column, no overflow: hidden)", () => {
    expect(ruleBody("#sidebar")).toMatch(/min-width:\s*0/);
    expect(ruleBody("#sidebar")).not.toMatch(/overflow:/);
  });
  // Without `min-height: 0` the row of `#app` would grow with the content of
  // the list, `#app { overflow: hidden }` would cut off the rest, and
  // `.sb-list` would never scroll. The chain below holds: `.sidebar` takes the
  // full height, `.sb-list` fills the rest and scrolls.
  it("#sidebar holds the row of #app: min-height 0, so that the list scrolls", () => {
    expect(ruleBody("#sidebar")).toMatch(/min-height:\s*0;/);
    expect(ruleBody("#app")).toMatch(/height:\s*100vh;/);
    expect(ruleBody(".sidebar")).toMatch(/height:\s*100%;/);
    expect(ruleBody(".sidebar")).toMatch(/display:\s*flex;/);
    expect(ruleBody(".sidebar")).toMatch(/flex-direction:\s*column;/);
    expect(ruleBody(".sb-list")).toMatch(/flex:\s*1;/);
    expect(ruleBody(".sb-list")).toMatch(/overflow-y:\s*auto;/);
  });
});

describe("resize handle and width of the sidebar (UX spec §7.8)", () => {
  it("the column reads the token --ab-sidebar-w; its default is the handle's", () => {
    expect(tokenBlock(":root")["--ab-sidebar-w"]).toBe(`${SIDEBAR_WIDTH_DEFAULT}px`);
    expect(ruleBody("#app")).toMatch(/grid-template-columns:\s*var\(--ab-sidebar-w\) 1fr;/);
    // No second token beside it.
    expect(code).not.toMatch(/--ab-sidebar-width/);
  });
  it("handle: 6 px at the right edge of #sidebar, col-resize, no scrolling on touch", () => {
    const handle = ruleBody(".sb-resize");
    expect(handle).toMatch(/position:\s*absolute;/);
    expect(handle).toMatch(/left:\s*100%;/);
    // It fills exactly the gap between the sidebar and the grid, which is the
    // 6 px canvas gap.
    expect(handle).toMatch(/width:\s*var\(--ab-canvas-gap\);/);
    expect(tokenBlock(":root")["--ab-canvas-gap"]).toBe("6px");
    expect(handle).toMatch(/cursor:\s*col-resize;/);
    expect(handle).toMatch(/touch-action:\s*none;/);
    expect(ruleBody("#sidebar")).toMatch(/position:\s*relative;/);
  });
  it("collapsed, the handle disappears with #sidebar", () => {
    expect(ruleBody("#app.sidebar-collapsed #sidebar")).toMatch(/display:\s*none;/);
  });
  it("collapsed, #grid gets the full width (grid spec 2026-10-19 §8.5)", () => {
    // With `0 1fr`, #grid as the only grid item landed in the 0 px track by
    // auto-placement, and FitAddon clamped to 2 columns.
    const rule = ruleBody("#app.sidebar-collapsed");
    expect(rule).toMatch(/grid-template-columns:\s*1fr;/);
    expect(rule).not.toMatch(/grid-template-columns:\s*0\s+1fr/);
  });
  // Sidebar spec 2026-11-14 §2.2: the icon rail of the collapsed sidebar.
  it("with the icon rail #app gets two columns: the rail at its width, the grid the rest", () => {
    expect(tokenBlock(":root")["--ab-rail-w"]).toBe("46px");
    expect(ruleBody("#app.sidebar-rail")).toMatch(/grid-template-columns:\s*var\(--ab-rail-w\) 1fr;/);
    // At equal specificity the later rule wins: the icon rail's rule must
    // come after the single column of `sidebar-collapsed`.
    expect(css.indexOf("\n#app.sidebar-rail {")).toBeGreaterThan(css.indexOf("\n#app.sidebar-collapsed {"));
    // The sidebar itself stays out of the box tree while collapsed.
    expect(ruleBody("#app.sidebar-collapsed #sidebar")).toMatch(/display:\s*none;/);
  });
  it("the icon rail is a card like the sidebar; its hosts scroll without a scrollbar", () => {
    const rail = ruleBody(".sb-rail");
    expect(rail).toMatch(/display:\s*flex;/);
    expect(rail).toMatch(/flex-direction:\s*column;/);
    expect(rail).toMatch(/min-height:\s*0;/);
    expect(rail).toMatch(/background-color:\s*var\(--ab-bg-panel\);/);
    expect(rail).toMatch(/border-radius:\s*var\(--ab-radius-lg\);/);
    expect(rail).toMatch(/box-sizing:\s*border-box;/);
    const hosts = ruleBody(".sb-rail-hosts");
    expect(hosts).toMatch(/min-height:\s*0;/);
    expect(hosts).toMatch(/overflow-y:\s*auto;/);
    expect(hosts).toMatch(/scrollbar-width:\s*none;/);
    // WebKit before Safari 18.2 knows only the pseudo-element, and the app
    // supports macOS 12.4 and newer.
    expect(ruleBody(".sb-rail-hosts::-webkit-scrollbar")).toMatch(/display:\s*none;/);
  });
  it("the icon rail buttons are 32 px squares without a border; the outline lies inside", () => {
    const button = ruleBody(".sb-rail-btn,\n.sb-rail-host,\n.sb-rail-waiting");
    expect(button).toMatch(/width:\s*32px;/);
    expect(button).toMatch(/height:\s*32px;/);
    expect(button).toMatch(/border:\s*0;/);
    expect(button).toMatch(/position:\s*relative;/);
    // A 32 px button + 6 px padding and a 1 px border on each side = the
    // width of the rail.
    expect(ruleBody(".sb-rail")).toMatch(/padding:\s*var\(--ab-space-3\);/);
    expect(tokenBlock(":root")["--ab-space-3"]).toBe("6px");
    expect(
      ruleBody(".sb-rail-btn:focus-visible,\n.sb-rail-host:focus-visible,\n.sb-rail-waiting:focus-visible"),
    ).toMatch(/outline-offset:\s*-2px;/);
  });
  it("the state and the waiting flag sit on the right corners of the host button", () => {
    const badge = ruleBody(".sb-rail-state,\n.sb-rail-flag");
    expect(badge).toMatch(/position:\s*absolute;/);
    expect(badge).toMatch(/right:\s*0;/);
    expect(badge).toMatch(/width:\s*12px;/);
    expect(badge).toMatch(/height:\s*12px;/);
    // Their own rules, not the shared one above (for `.sb-rail-flag`,
    // `ruleBody` would find the shared rule's second line).
    expect(css).toMatch(/\n\.sb-rail-state \{\s*bottom:\s*0;\s*\}/);
    expect(css).toMatch(/\n\.sb-rail-flag \{\s*top:\s*0;\s*\}/);
  });
  it("with the touch keys bar the icon rail spans both rows, like the sidebar", () => {
    expect(ruleBody("#app.has-touch-keys #sidebar,\n#app.has-touch-keys .sb-rail")).toMatch(/grid-row:\s*1 \/ -1;/);
  });
  it("the compact view has no collapse button", () => {
    expect(ruleBody("#app.compact .sb-collapse")).toMatch(/display:\s*none;/);
  });
  // Without the icon rail only the keyboard brings the sidebar back, so there
  // is no button that takes it away with a click or a tap.
  it("without the icon rail the collapse button is not in the footer", () => {
    expect(ruleBody("#app.sidebar-no-rail .sb-collapse")).toMatch(/display:\s*none;/);
  });
  // Sidebar spec 2026-11-14 §3: the brand mark in the footer.
  it("the footer is one row below a hairline; the brand mark is a borderless button of row height", () => {
    const foot = ruleBody(".sb-foot");
    expect(foot).toMatch(/display:\s*flex;/);
    expect(foot).toMatch(/border-top:\s*var\(--ab-border-w\) solid var\(--ab-line\);/);
    const brand = ruleBody(".sb-brand");
    expect(brand).toMatch(/height:\s*var\(--ab-row-btn-h\);/);
    expect(brand).toMatch(/border:\s*0;/);
    expect(brand).toMatch(/min-width:\s*0;/);
    // The name gives way first; the logo and the version keep their width.
    const name = ruleBody(".sb-brand-name");
    expect(name).toMatch(/min-width:\s*0;/);
    expect(name).toMatch(/text-overflow:\s*ellipsis;/);
    expect(ruleBody(".sb-brand-mark")).toMatch(/flex:\s*none;/);
    expect(ruleBody(".sb-version")).toMatch(/flex:\s*none;/);
  });
  it("the logo of the brand mark carries the accent with its ink", () => {
    const mark = ruleBody(".sb-brand-mark");
    expect(mark).toMatch(/background-color:\s*var\(--ab-accent\);/);
    expect(mark).toMatch(/color:\s*var\(--ab-accent-ink\);/);
    expect(mark).toMatch(/width:\s*18px;/);
    expect(mark).toMatch(/height:\s*18px;/);
  });
  it("six theme cards stand in three columns of equal width, in two on a narrow phone", () => {
    expect(ruleBody(".theme-cards")).toMatch(/grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\);/);
    expect(css).toMatch(/html\.compact \.theme-cards \{\s*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\);/);
  });
  it("Reload sessions is a square row button of the toolbar", () => {
    const button = ruleBody(".host-icon-btn");
    expect(button).toMatch(/width:\s*var\(--ab-row-btn-h\);/);
    expect(button).toMatch(/padding:\s*0;/);
  });
  // A plain `.host-action-btn:hover` (0,2,0) beats `button:disabled` (0,1,1):
  // a disabled "New session" or "Reload sessions" would light up under the
  // pointer and get the hover surface.
  it("a disabled button of the host toolbar does not react to hover", () => {
    const hover = ruleBody(".host-action-btn:not(:disabled):hover");
    expect(hover).toMatch(/background-color:\s*var\(--ab-bg-hover\);/);
    expect(hover).toMatch(/color:\s*var\(--ab-text-primary\);/);
    expect(code).not.toMatch(/\.host-action-btn:(hover|active)\b/);
  });
  // `aria-disabled` keeps the button focusable; `button:disabled` and the
  // `:not(:disabled)` hover do not see it.
  it("a New session blocked through aria-disabled looks disabled and does not react to hover", () => {
    const selector = '.host-action-btn[aria-disabled="true"],\n.host-action-btn[aria-disabled="true"]:hover';
    const blocked = ruleBody(selector);
    expect(blocked).toMatch(/color:\s*var\(--ab-text-disabled\);/);
    expect(blocked).toMatch(/background-color:\s*transparent;/);
    // The same specificity as the hover rule, so it has to come after it.
    expect(css.indexOf(`\n${selector} {`)).toBeGreaterThan(css.indexOf("\n.host-action-btn:not(:disabled):hover {"));
  });
});

describe("tiles, grid and button system (UI v2 spec §8, §10, §11)", () => {
  it("fixed boxes that may have a border count it into the box size (border-box); otherwise they render too high or too wide", () => {
    // Without border-box, .btn for example renders 34px high instead of 32px
    // (a 1px border x2). `.tile-btn` and the lock strip buttons
    // (`.tile-lock-reconnect`, `.tile-lock-close`) also carry `.btn` and
    // `.btn--*` and get `box-sizing` from there; they would only need pins of
    // their own if they did without the button classes.
    for (const s of [".btn", ".tile-lock", ".badge", ".tile-number", "kbd", ".tile"]) {
      expect(ruleBody(s)).toMatch(/box-sizing:\s*border-box/);
    }
  });

  it("the number chip stays secondary instead of muted on a locked, unfocused head (UI v2 spec §5.4)", () => {
    expect(ruleBody(".tile.locked .badge")).toMatch(/color:\s*var\(--ab-text-secondary\)/);
  });

  it("the tile number in the list and the lane is 14 px and filled when focused, like the badge in the tile head (grid spec 2026-10-19 §7)", () => {
    const plain = ruleBody(".tile-number");
    expect(plain).toMatch(/width:\s*14px;/);
    expect(plain).toMatch(/height:\s*14px;/);
    const focused = ruleBody(".tile-number--focused");
    expect(focused).toMatch(/background-color:\s*var\(--ab-accent\);/);
    expect(focused).toMatch(/color:\s*var\(--ab-accent-ink\);/);
  });

  it("disabled secondary and danger buttons stay recognizable as disabled (border colour AND text dimmed)", () => {
    const disabled = ruleBody(".btn:disabled");
    expect(disabled).toMatch(/color:\s*var\(--ab-text-disabled\)/);
    // The dimmed colours mark it, not an opacity.
    expect(disabled).not.toMatch(/opacity:/);
    expect(ruleBody(".btn--secondary:disabled,\n.btn--danger:disabled")).toMatch(
      /border-color:\s*var\(--ab-line\)/,
    );
  });

  // As a plain `:hover` (0,2,0) after `.btn:disabled` (0,2,0), the three
  // rules would win: a disabled "Back", "Reject" or "Copy diagnostics" would
  // light up under the pointer and get the hover surface.
  it("disabled secondary, danger and text buttons do not react to hover", () => {
    const secondary = ruleBody(".btn--secondary:not(:disabled):hover");
    expect(secondary).toMatch(/background-color:\s*var\(--ab-bg-hover\);/);
    expect(secondary).toMatch(/color:\s*var\(--ab-text-primary\);/);
    expect(ruleBody(".btn--danger:not(:disabled):hover")).toMatch(/background-color:\s*var\(--ab-danger-bg\);/);
    expect(ruleBody(".btn--text:not(:disabled):hover")).toMatch(/color:\s*var\(--ab-text-primary\);/);
    expect(code).not.toMatch(/\n\.btn--(secondary|danger|text):hover\b/);
    // The primary button is protected by the order: `:disabled` comes after
    // `:hover`, at equal specificity.
    expect(css.indexOf("\n.btn--primary:disabled {")).toBeGreaterThan(css.indexOf("\n.btn--primary:hover {"));
    expect(css.indexOf("\n.btn--primary:hover {")).toBeGreaterThan(0);
  });

  it("#grid and .tile-grid-view do not clip the card shadow and the focus outline", () => {
    for (const s of ["#grid", ".tile-grid-view"]) {
      expect(ruleBody(s)).not.toMatch(/overflow:/);
      expect(ruleBody(s)).toMatch(/min-height:\s*0/);
    }
  });

  it("the tile's focus outline is always there (transparent at rest); otherwise outline-color cannot transition", () => {
    expect(ruleBody(".tile")).toMatch(/outline:\s*2px solid transparent/);
    expect(ruleBody(".tile")).toMatch(/outline-offset:\s*-2px/);
    const focused = ruleBody(".tile.focused");
    expect(focused).toMatch(/outline-color:\s*var\(--ab-accent\)/);
    // Set on .tile already, not needed twice.
    expect(focused).not.toMatch(/outline-offset/);
  });

  it("tiles are positioned absolutely in the grid, their containing block (grid spec 2026-10-19 §4.3)", () => {
    expect(ruleBody(".grid")).toMatch(/position:\s*relative/);
    expect(ruleBody(".grid")).not.toMatch(/display:\s*grid/);
    expect(ruleBody(".tile")).toMatch(/position:\s*absolute/);
    expect(code).not.toMatch(/\.toolbar|\.seg\b|\.tile-empty/);
  });
});

// At 200 px of width with a visible status pill, the head needed 261 px, and
// Maximize and Close lay over the neighbouring tile. The order of giving way:
// title and host first, the chips last (with an ellipsis); the badge and the
// buttons never. Only the window checks the layout itself: jsdom computes no
// boxes.
describe("tile head in narrow tiles", () => {
  // Flex basis 0: title and host get only the space that stays free beside
  // everything else, at most their content. While they still have space
  // themselves, they take none from the button group.
  it("title and host grow from 0 up to their content and give way first", () => {
    for (const selector of [".tile-title", ".tile-host"]) {
      const body = ruleBody(selector);
      expect(body, selector).toMatch(/flex:\s*1 1 0;/);
      expect(body, selector).toMatch(/max-width:\s*max-content;/);
      expect(body, selector).toMatch(/min-width:\s*0;/);
    }
  });

  it("the button group shrinks only after that; the badge and the head buttons keep their size", () => {
    const acts = ruleBody(".tile-acts");
    expect(acts).toMatch(/flex:\s*0 1 auto;/);
    expect(acts).toMatch(/min-width:\s*0;/);
    expect(acts).not.toMatch(/flex:\s*none/);
    expect(ruleBody(".badge")).toMatch(/flex:\s*none;/);
    expect(ruleBody(".tile-btn")).toMatch(/flex:\s*none;/);
  });

  it("the head chips may shrink, and their text is cut with an ellipsis", () => {
    for (const selector of [".tile-narrow", ".tile-lock-chip", ".tile-quiet", ".tile-copied"]) {
      expect(ruleBody(selector), selector).toMatch(/min-width:\s*0;/);
    }
    const text = ruleBody(".tile-chip-text");
    expect(text).toMatch(/min-width:\s*0;/);
    expect(text).toMatch(/overflow-x:\s*clip;/);
    expect(text).toMatch(/overflow-y:\s*visible;/);
    expect(text).toMatch(/text-overflow:\s*ellipsis;/);
    expect(text).toMatch(/white-space:\s*nowrap;/);
  });

  // The last safety net sits on the head, not on the tile: clipping the tile
  // rounded off the corners of the terminal. The head buttons carry their
  // focus ring inside, so the clipping does not reach it.
  it("the head clips as the last safety net, the tile does not", () => {
    expect(ruleBody(".tile-head")).toMatch(/overflow:\s*clip;/);
    expect(ruleBody(".tile-head :where(button):focus-visible")).toMatch(/outline-offset:\s*-2px;/);
    expect(ruleBody(".tile")).not.toMatch(/overflow/);
  });
});

// In a tile 420 px wide, the message of the lock strip wrapped to four lines
// (56 px in 32 px), lay over the head and was cut off by the terminal.
describe("lock strip in narrow tiles", () => {
  it("the strip stays 32 px high and clips only horizontally; its buttons keep their size", () => {
    const strip = ruleBody(".tile-lock");
    expect(strip).toMatch(/height:\s*32px;/);
    expect(strip).toMatch(/overflow-x:\s*clip;/);
    // Not vertically: the focus ring of the buttons reaches 4 px outwards, and
    // only 2.5 px remain above and below the 26 px button.
    expect(strip).not.toMatch(/overflow(-y)?:\s*(clip|hidden)/);
    expect(ruleBody(".tile-lock-reconnect,\n.tile-lock-close")).toMatch(/flex:\s*none;/);
  });

  it("the message stays on one line and gives way first, with an ellipsis", () => {
    const message = ruleBody(".tile-lock-message");
    expect(message).toMatch(/min-width:\s*0;/);
    expect(message).toMatch(/overflow-x:\s*clip;/);
    expect(message).toMatch(/overflow-y:\s*visible;/);
    expect(message).toMatch(/text-overflow:\s*ellipsis;/);
    expect(message).toMatch(/white-space:\s*nowrap;/);
  });
});

// On a phone (360 px wide, measured in the rendered window) the settings left
// 128 px for the panel beside 200 px of navigation, the global banner shrank
// to 212 px, and without hover the session actions appeared only on the row of
// the focused tile. This section gives all of these, and the hit areas, their
// form for the compact view; the desktop sees none of it.
describe("compact view: hit areas, dialogs and banner", () => {
  /** This section of the file, without comments. Read only inside a case: if
   * it is missing, these cases fail, not the collection of the whole file. */
  function section(): string {
    const start = css.indexOf("/* ===== Compact view: hit areas, dialogs and banner");
    const end = css.indexOf("/* On Android a finger drag scrolls the terminal", start);
    if (start < 0 || end < 0) throw new Error("section of the compact view is missing");
    return css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, "");
  }

  it("every rule of the section applies only under #app.compact or html.compact", () => {
    const selectors = Array.from(section().matchAll(/([^{}]+)\{/g), (match) => match[1].trim()).filter(
      (selector) => !selector.startsWith("@media"),
    );
    expect(selectors.length).toBeGreaterThan(10);
    for (const selector of selectors.flatMap((list) => list.split(","))) {
      expect(selector.trim(), selector).toMatch(/^(#app\.compact|html\.compact) /);
    }
    // In the whole file the class appears only on these two ancestors.
    expect(code.match(/[^\s{},]*\.compact\b(?!-)/g)?.every((hit) => hit === "#app.compact" || hit === "html.compact")).toBe(true);
  });

  it("the settings stack navigation and panel, only when compact and narrow", () => {
    expect(section()).toMatch(
      /@media \(max-width: 720px\) \{\s*html\.compact \.settings-view \{\s*grid-template-columns:\s*minmax\(0, 1fr\);\s*grid-template-rows:\s*auto minmax\(0, 1fr\);\s*\}/,
    );
    expect(section()).toMatch(/html\.compact \.settings-nav \{\s*flex-direction:\s*row;\s*flex-wrap:\s*wrap;/);
    // Without the class the two columns stay.
    expect(ruleBody(".settings-view")).toMatch(/grid-template-columns:\s*200px minmax\(0, 1fr\)/);
    expect(ruleBody(".settings-nav")).toMatch(/flex-direction:\s*column;/);
  });

  it("in the compact view the banner reaches from edge to edge, and the sentence gets the first line", () => {
    const banner = ruleBody("html.compact .global-error-banner");
    expect(banner).toMatch(/left:\s*var\(--ab-space-4\);/);
    expect(banner).toMatch(/right:\s*var\(--ab-space-4\);/);
    expect(banner).toMatch(/transform:\s*none;/);
    expect(banner).toMatch(/flex-wrap:\s*wrap;/);
    // `display` stays only with `:not([hidden])`, as in the hidden gates at the
    // top of this file.
    expect(banner).not.toMatch(/display\s*:/);
    expect(ruleBody("html.compact .global-error-banner > span")).toMatch(/flex:\s*1 1 100%;/);
    const base = ruleBody(".global-error-banner");
    expect(base).toMatch(/left:\s*50%;/);
    expect(base).toMatch(/transform:\s*translateX\(-50%\);/);
    expect(base).toMatch(/max-width:\s*480px;/);
  });

  it("in the compact view the session actions are always in the row, after the state word", () => {
    const row = ruleBody("#app.compact .sb-session-row");
    expect(row).toMatch(/display:\s*flex;/);
    // The confirmation before ending a session (full width) wraps below.
    expect(row).toMatch(/flex-wrap:\s*wrap;/);
    const acts = ruleBody("#app.compact .sb-session-row .session-acts");
    expect(acts).toMatch(/position:\s*static;/);
    expect(acts).toMatch(/visibility:\s*visible;/);
    const meta = ruleBody("#app.compact .sb-session-row .row-meta");
    expect(meta).toMatch(/visibility:\s*visible;/);
    expect(meta).toMatch(/min-width:\s*0;/);
  });

  it("hit areas: 40 px in the drawer, the head bar, the dialog head, the settings and the banner; the tile head does not grow", () => {
    expect(tokenBlock(":root")["--ab-touch-target"]).toBe("40px");
    const drawer = ruleBody("#app.compact .sidebar");
    expect(drawer).toMatch(/--ab-row-h-session:\s*var\(--ab-touch-target\);/);
    expect(drawer).toMatch(/--ab-row-btn-h:\s*var\(--ab-touch-target\);/);
    expect(drawer).toMatch(/--ab-row-h-host:\s*var\(--ab-compact-bar-h\);/);
    for (const selector of ["#app.compact .sb-head-btn", "html.compact .dialog-close-btn"]) {
      expect(ruleBody(selector), selector).toMatch(/width:\s*var\(--ab-touch-target\);/);
      expect(ruleBody(selector), selector).toMatch(/height:\s*var\(--ab-touch-target\);/);
    }
    for (const selector of [
      "#app.compact .compact-bar-toggle",
      "html.compact .settings-tab",
      "html.compact .global-error-banner .btn--row",
    ]) {
      expect(ruleBody(selector), selector).toMatch(/height:\s*var\(--ab-touch-target\);/);
    }
    // Fields and buttons in dialogs and on the first run: through the token
    // their rules read; in the grid it stays at 32 px.
    expect(ruleBody("html.compact .dialog-panel,\nhtml.compact .first-run-card")).toMatch(
      /--ab-control-h:\s*var\(--ab-touch-target\);/,
    );
    expect(tokenBlock(":root")["--ab-control-h"]).toBe("32px");
    // Row buttons, the stepper and the segmented choice read another token.
    expect(
      ruleBody(
        "html.compact .dialog-panel .btn--row,\nhtml.compact .first-run-card .btn--row,\nhtml.compact .settings-stepper,\nhtml.compact .settings-seg",
      ),
    ).toMatch(/height:\s*var\(--ab-touch-target\);/);
    expect(ruleBody("html.compact .settings-stepper-btn")).toMatch(/width:\s*var\(--ab-touch-target\);/);
    // The accent swatches stay 24 px. The seven share the width of the card,
    // each at the height of the touch target; the focus ring moves inside,
    // away from the neighbouring swatch.
    expect(ruleBody(".accent-dot")).toMatch(/width:\s*24px;\s*height:\s*24px;/);
    const swatch = ruleBody("html.compact .accent-option");
    expect(swatch).toMatch(/padding:\s*calc\(\(var\(--ab-touch-target\) - 24px\) \/ 2\) 0;/);
    expect(swatch).toMatch(/flex:\s*1 1 0;/);
    // The swatch stands in the middle of its area: `justify-content` works
    // across it only in a row, and the global `label` rule sets a column.
    expect(swatch).toMatch(/justify-content:\s*center;/);
    expect(ruleBody(".accent-option")).toMatch(/flex-direction:\s*row;/);
    const swatches = ruleBody("html.compact .accent-swatches");
    expect(swatches).toMatch(/flex:\s*1 1 100%;/);
    expect(swatches).toMatch(/gap:\s*0;/);
    expect(ruleBody("html.compact .accent-option:has(input:focus-visible)")).toMatch(/outline-offset:\s*-2px;/);
    expect(ruleBody("html.compact .accent-row")).toMatch(/flex-wrap:\s*wrap;/);
    for (const selector of [".btn--row", ".settings-stepper", ".settings-seg"]) {
      expect(ruleBody(selector), selector).toMatch(/height:\s*var\(--ab-row-btn-h\);/);
    }
    for (const selector of [".btn", "button", 'input:not([type="checkbox"]):not([type="radio"]), select']) {
      expect(ruleBody(selector), selector).toMatch(/height:\s*var\(--ab-control-h\);/);
    }
    const tileButton = ruleBody("#app.compact .tile-btn");
    expect(tileButton).toMatch(/min-width:\s*var\(--ab-touch-target\);/);
    expect(tileButton).toMatch(/height:\s*var\(--ab-tile-head-h\);/);
    // The sizes for the pointer stay as they are.
    expect(tokenBlock(":root")["--ab-row-h-session"]).toBe("26px");
    expect(tokenBlock(":root")["--ab-row-btn-h"]).toBe("26px");
    expect(tokenBlock(":root")["--ab-row-h-host"]).toBe("32px");
    expect(ruleBody(".tile-btn")).toMatch(/height:\s*22px;/);
    expect(ruleBody(".sb-head-btn")).toMatch(/width:\s*26px;/);
    expect(ruleBody(".dialog-close-btn")).toMatch(/width:\s*26px;/);
  });
});

describe("no v1 aliases (UI v2 spec §5.6)", () => {
  const V1 = [
    "--ab-bg-chrome", "--ab-bg-raised", "--ab-bg-overlay", "--ab-border-subtle", "--ab-border-default",
    "--ab-border-strong", "--ab-accent-quiet", "--ab-neutral-off", "--ab-warn-border", "--ab-danger-border",
    "--ab-radius-tile", "--ab-tile-focus-w", "--ab-sidebar-min-w", "--ab-sidebar-max-w",
  ];
  for (const name of V1) {
    it(`${name} does not occur`, () => {
      expect(code.includes(name)).toBe(false);
    });
  }
});

describe("dialogs, fields, buttons (UI v2 spec §11)", () => {
  it("dialog shell: panel 480/520/440, head 44 px, no .primary", () => {
    expect(ruleBody(".dialog-panel")).toMatch(/width:\s*min\(480px/);
    expect(ruleBody(".dialog-panel--wide")).toMatch(/width:\s*min\(520px/);
    expect(ruleBody(".host-key-prompt")).toMatch(/width:\s*min\(440px/);
    expect(ruleBody(".dialog-head")).toMatch(/height:\s*var\(--ab-dialog-head-h\)/);
    expect(code).not.toMatch(/\n\.primary\s*\{/);
  });
  it("fields: 32 px, radius 7, canvas surface", () => {
    const field = ruleBody('input:not([type="checkbox"]):not([type="radio"]), select');
    expect(field).toMatch(/height:\s*var\(--ab-control-h\)/);
    expect(field).toMatch(/border-radius:\s*var\(--ab-radius-sm\)/);
    expect(field).toMatch(/background-color:\s*var\(--ab-bg-canvas\)/);
  });
  // `.host-form-actions` (the host form) shares the rule for the
  // right-aligned action row with the two dialog variants.
  it("action rows (host form, host key prompt, session dialog) are right-aligned", () => {
    expect(ruleBody(".host-key-prompt-actions,\n.session-dialog-actions,\n.host-form-actions")).toMatch(
      /justify-content:\s*flex-end/,
    );
  });
});

describe("settings (settings framework spec 2026-09-14 §2, §6.3)", () => {
  it("large dialog shell: 760 wide, a fixed 580 high, the body without padding and without scrolling of its own", () => {
    expect(ruleBody(".dialog-panel--large")).toMatch(/width:\s*min\(760px/);
    expect(ruleBody(".dialog-panel--large")).toMatch(/height:\s*min\(580px/);
    const body = ruleBody(".dialog-panel--large .dialog-body");
    expect(body).toMatch(/padding:\s*0;/);
    expect(body).toMatch(/overflow:\s*hidden;/);
  });
  it("navigation 200 px; the chosen tab looks like the chosen session; inner focus ring", () => {
    expect(ruleBody(".settings-view")).toMatch(/grid-template-columns:\s*200px minmax\(0, 1fr\)/);
    expect(ruleBody(".settings-view")).toMatch(/grid-template-rows:\s*minmax\(0, 1fr\)/);
    expect(ruleBody(".settings-tab")).toMatch(/height:\s*var\(--ab-control-h\)/);
    const chosen = ruleBody('.settings-tab[aria-selected="true"]');
    expect(chosen).toMatch(/background-color:\s*var\(--ab-accent-soft\)/);
    expect(chosen).toMatch(/color:\s*var\(--ab-text-primary\)/);
    expect(ruleBody(".settings-tab:focus-visible,\n.settings-panel:focus-visible")).toMatch(/outline-offset:\s*-2px/);
  });
  it("panel on the canvas and scrollable; cards on the card surface", () => {
    const panel = ruleBody(".settings-panel");
    expect(panel).toMatch(/background-color:\s*var\(--ab-bg-canvas\)/);
    expect(panel).toMatch(/overflow-y:\s*auto/);
    expect(ruleBody(".settings-card")).toMatch(/background-color:\s*var\(--ab-bg-card\)/);
    expect(ruleBody(".settings-card")).toMatch(/border-radius:\s*var\(--ab-radius-lg\)/);
  });
  it("key chip in the settings: 20 px, light background, bottom edge 2 px", () => {
    const chip = ruleBody(".settings-keys kbd");
    expect(chip).toMatch(/height:\s*20px/);
    expect(chip).toMatch(/min-width:\s*20px/);
    expect(chip).toMatch(/background-color:\s*var\(--ab-bg-hover\)/);
    expect(chip).toMatch(/border-bottom-width:\s*2px/);
  });
});

describe("settings with controls (UX spec §9.1)", () => {
  it("switch: a pill on the hover surface, when on in the accent with its ink; the thumb jumps without a transition", () => {
    const off = ruleBody(".ab-switch");
    expect(off).toMatch(/border-radius:\s*var\(--ab-radius-pill\)/);
    expect(off).toMatch(/background-color:\s*var\(--ab-bg-hover\)/);
    expect(ruleBody(".ab-switch-thumb")).toMatch(/background-color:\s*var\(--ab-text-muted\)/);
    // Only the colour changes smoothly; the thumb changes its position without
    // motion.
    expect(ruleBody(".ab-switch-thumb")).toMatch(/transition:\s*background-color /);
    expect(ruleBody('.ab-switch[aria-checked="true"]')).toMatch(/background-color:\s*var\(--ab-accent\)/);
    expect(ruleBody('.ab-switch[aria-checked="true"] .ab-switch-thumb')).toMatch(
      /background-color:\s*var\(--ab-accent-ink\)/,
    );
  });
  it("segmented choice: chosen in the accent with its ink and semibold; the focus ring sits on the segment", () => {
    const chosen = ruleBody(".settings-seg-option:has(input:checked)");
    expect(chosen).toMatch(/background-color:\s*var\(--ab-accent\)/);
    expect(chosen).toMatch(/color:\s*var\(--ab-accent-ink\)/);
    expect(chosen).toMatch(/font-weight:\s*var\(--ab-fw-semibold\)/);
    expect(ruleBody(".settings-seg-option:has(input:focus-visible)")).toMatch(/outline:\s*var\(--ab-focus-w\)/);
  });
  it("labels replace the global label rule: 13 px in the secondary colour", () => {
    const label = ruleBody(".settings-label");
    expect(label).toMatch(/display:\s*block/);
    expect(label).toMatch(/font-size:\s*var\(--ab-fs-md\)/);
    expect(label).toMatch(/color:\s*var\(--ab-text-secondary\)/);
  });
  it("the path of the settings file is selectable and wraps", () => {
    const path = ruleBody(".settings-value--path");
    expect(path).toMatch(/user-select:\s*text/);
    expect(path).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

describe("compact notices and quiet row (UX spec §5.7)", () => {
  it("the message takes at most two lines, all of it when expanded", () => {
    const message = ruleBody(".host-notice-message");
    expect(message).toMatch(/display:\s*-webkit-box;/);
    expect(message).toMatch(/-webkit-box-orient:\s*vertical;/);
    expect(message).toMatch(/-webkit-line-clamp:\s*2;/);
    expect(message).toMatch(/\bline-clamp:\s*2;/);
    expect(message).toMatch(/overflow:\s*hidden;/);
    const expanded = ruleBody(".host-notice--expanded .host-notice-message");
    expect(expanded).toMatch(/-webkit-line-clamp:\s*none;/);
    expect(expanded).toMatch(/overflow:\s*visible;/);
  });
  it("the button row of a notice wraps instead of overflowing the narrow sidebar", () => {
    const acts = ruleBody(".host-notice .acts");
    expect(acts).toMatch(/flex-wrap:\s*wrap;/);
    // A row gap and a column gap: wrapped buttons do not stick together.
    expect(acts).toMatch(/\bgap:\s*var\(--ab-space-2\)\s+var\(--ab-space-4\);/);
  });
  it("the quiet row is muted text without a border or a surface", () => {
    const quiet = ruleBody(".control-quiet");
    expect(quiet).toMatch(/color:\s*var\(--ab-text-muted\);/);
    expect(quiet).not.toMatch(/border|background/);
  });

  it("the reconnect row and the notice in the tile have the same form (UX spec §5.4, §5.5)", () => {
    // The sidebar's row shares the rule with the self-repair.
    expect(css).toMatch(/\n\.host-quiet,\n\.control-quiet \{/);
    const tile = ruleBody(".tile-quiet");
    expect(tile).toMatch(/color:\s*var\(--ab-text-muted\);/);
    expect(tile).not.toMatch(/border|background/);
  });
});

/** The content of an `@media` block with its nested rules (without the outer
 * braces), from the version without comments. */
function mediaBlock(query: string): string {
  return atRuleBlock(`@media ${query} {`);
}

/** The same for any group rule with the head `head` (such as `@supports`). */
function atRuleBlock(head: string): string {
  const start = code.indexOf(head);
  if (start < 0) throw new Error(`block ${head} is missing`);
  let depth = 1;
  let i = start + head.length;
  for (; i < code.length && depth > 0; i++) {
    if (code[i] === "{") depth += 1;
    else if (code[i] === "}") depth -= 1;
  }
  return code.slice(start + head.length, i - 1);
}

/** The declarations of the rule `selector` inside a block. */
function blockRule(block: string, selector: string): string {
  const start = block.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`rule ${selector} is missing in the block`);
  return block.slice(start, block.indexOf("}", start));
}

// WebKit knows `overflow: clip` only from Safari 16 on, and the app runs from
// macOS 12.4 (Safari 15.5) on. Every rule that sets clip needs `hidden` there.
describe("overflow: clip with a fallback for WebKit before Safari 16", () => {
  /** The selectors of every rule that sets `overflow` or `overflow-x` to
   * `clip`, without the condition of `@supports` itself. */
  function clippedSelectors(): string[] {
    const found: string[] = [];
    for (const match of code.matchAll(/(?<!\()overflow(?:-x)?:\s*clip\b/g)) {
      const open = code.lastIndexOf("{", match.index);
      const before = Math.max(code.lastIndexOf("}", open), code.lastIndexOf("{", open - 1));
      found.push(...code.slice(before + 1, open).split(",").map((selector) => selector.trim()));
    }
    return found;
  }

  it("every such rule gets overflow: hidden under @supports not (overflow: clip)", () => {
    const block = atRuleBlock("@supports not (overflow: clip) {");
    const head = block.slice(0, block.indexOf("{"));
    const covered = new Set(head.split(",").map((selector) => selector.trim()));
    const clipped = clippedSelectors();
    expect(clipped.length).toBeGreaterThanOrEqual(10);
    for (const selector of clipped) expect(covered, selector).toContain(selector);
    expect(block.slice(block.indexOf("{"))).toMatch(/overflow:\s*hidden/);
  });
});

// Below 260 px of width the host gives way, the pill shows only its dot, and
// the size chip only the size. grid.ts sets the class `tile--narrow` from the
// tile width: WKWebView knows container queries only from Safari 16 on, and
// the app runs from macOS 12.4 (Safari 15.5) on.
describe("narrow tile head (grid spec 2026-10-19 §8.4)", () => {
  it("under the class tile--narrow the host gives way, without a container query", () => {
    expect(ruleBody(".tile--narrow .tile-host")).toMatch(/display:\s*none/);
    expect(code).not.toMatch(/@container|\bcontainer(-type|-name)?\s*:/);
  });

  it("the word of the pill and the rest of the size chip stay in the tree for screen readers", () => {
    const rule = ruleBody(".tile--narrow .tile-narrow-rest");
    expect(code).toContain(".tile--narrow .tile-head .st-word,");
    // Standard-socket spec 2026-10-25 §7: of the tmux tag, the symbol stays.
    expect(code).toContain(".tile--narrow .tile-tmux-word,");
    expect(rule).toMatch(/position:\s*absolute/);
    expect(rule).toMatch(/clip:\s*rect\(0, 0, 0, 0\)/);
    expect(rule).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  });
});

describe("accessibility and look (UX spec §11)", () => {
  it("no dead tokens and no `.ab-seg-item`", () => {
    for (const name of ["--ab-space-0", "--ab-space-9", "--ab-space-10", "--ab-term-font-size", "--ab-term-line-height"]) {
      expect(code.includes(name), name).toBe(false);
    }
    expect(code.includes(".ab-seg-item")).toBe(false);
  });

  it("the global focus rule sets no radius", () => {
    const focus = ruleBody(":where(button, a, input, select, [tabindex], .ab-row):focus-visible");
    expect(focus).toMatch(/outline:\s*var\(--ab-focus-w\) solid var\(--ab-focus-ring\);/);
    expect(focus).not.toMatch(/border-radius/);
  });

  it("the theme card draws the selection as a box-shadow; the focus ring stays the outline", () => {
    const chosen = ruleBody(".theme-card:has(input:checked)");
    expect(chosen).toMatch(/box-shadow:\s*inset 0 0 0 1px var\(--ab-accent\);/);
    expect(chosen).toMatch(/border-color:\s*var\(--ab-accent\);/);
    expect(chosen).not.toMatch(/outline/);
    expect(ruleBody(".theme-card:has(input:focus-visible)")).toMatch(/outline:\s*var\(--ab-focus-w\)/);
  });

  // Appearance spec 2026-12-14 §5.2: the small window of a theme card takes
  // every surface from the tokens of ITS base and accent, so it has no colour
  // of its own in this file. The bars of its terminal get theirs from
  // `terminal-palette.ts` (`settings-appearance.test.ts`).
  it("the preview of a theme card is built from the tokens of its base and accent", () => {
    expect(ruleBody(".theme-card")).toMatch(/background-color:\s*var\(--ab-bg-card\);/);
    expect(ruleBody(".theme-preview")).toMatch(/background-color:\s*var\(--ab-bg-canvas\);/);
    expect(ruleBody(".theme-preview-side")).toMatch(/background-color:\s*var\(--ab-bg-panel\);/);
    expect(ruleBody(".theme-preview-row--current")).toMatch(/background-color:\s*var\(--ab-accent\);/);
    const tile = ruleBody(".theme-preview-tile");
    expect(tile).toMatch(/background-color:\s*var\(--ab-term-bg\);/);
    expect(tile).toMatch(/border:\s*var\(--ab-border-w\) solid var\(--ab-accent\);/);
    const start = css.indexOf("\n.theme-note {");
    const end = css.indexOf("\n.settings-hint {");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });

  // The swatch of the accent a theme brings along is the way back from a
  // picked accent. Its dot gives way to the tick once it is chosen.
  it("the theme's own accent carries a dot in its ink until it is chosen", () => {
    const dot = ruleBody(".accent-option--theme .accent-dot::before");
    expect(dot).toMatch(/content:\s*"";/);
    expect(dot).toMatch(/background-color:\s*currentColor;/);
    expect(ruleBody(".accent-dot")).toMatch(/color:\s*var\(--ab-accent-ink\);/);
    expect(ruleBody(".accent-option:has(input:checked) .accent-dot::before")).toMatch(/content:\s*none;/);
  });

  it("the first run centres with safe center, so that an overflow at the top stays reachable", () => {
    expect(ruleBody(".first-run-view")).toMatch(/justify-content:\s*safe center;/);
  });

  // UX spec §8.5: no white flash at start. The window sets `backgroundColor`
  // (tauri.conf.json), index.html sets `color-scheme: dark`, and `html` (=
  // `:root`) carries the surface through the token whose graphite value is
  // exactly the start value.
  it("html carries the start surface #15171C through the token", () => {
    expect(ruleBody(":root")).toMatch(/background-color:\s*var\(--ab-bg-canvas\);/);
    expect(baseBlock("graphite")["--ab-bg-canvas"]).toBe("#15171C");
  });

  it("only text that means something can be selected", () => {
    expect(ruleBody("html,\nbody")).toMatch(/user-select:\s*none;/);
    // `.host-form-hint` names the key folder (`%USERPROFILE%\.ssh` on
    // Windows), a path.
    const text = ruleBody(
      'input,\ntextarea,\n.tile-terminal,\n[role="alert"],\n.host-notice-message,\n.host-notice-detail,\n.first-run-followup-message,\n.host-key-prompt-fingerprint-value,\n.dir-tree-notice,\n.host-form-hint',
    );
    expect(text).toMatch(/user-select:\s*text;/);
    // The path of the settings file has a rule of its own (UX spec §9.1).
    expect(ruleBody(".settings-value--path")).toMatch(/user-select:\s*text;/);
  });

  it("a field with aria-invalid shows the danger border, against the field rule too", () => {
    const invalid = ruleBody(
      'input[aria-invalid="true"]:not([type="checkbox"]):not([type="radio"]),\nselect[aria-invalid="true"]',
    );
    expect(invalid).toMatch(/border-color:\s*var\(--ab-danger\);/);
  });

  describe("contrast mode", () => {
    // Read only inside a test: if the block is missing, the test fails, not
    // the loading.
    const block = () => mediaBlock("(forced-colors: active)");

    it("there is exactly one forced-colors block", () => {
      expect(code.split("@media (forced-colors: active)").length - 1).toBe(1);
    });

    // Here the browser draws the focus ring in Highlight and solid, too. Focus
    // and selection can be on different rows (the pointer of the list against
    // `aria-current`), so the selection is dashed.
    it("the selection of tab, session, icon rail host, quick open row, theme card and folder row as a dashed outline in Highlight", () => {
      const chosen = blockRule(
        block(),
        ':where(.settings-tab[aria-selected="true"], .row-session[aria-current="true"], .sb-rail-host[aria-current="true"], .quick-open-option[aria-selected="true"], .theme-card:has(input:checked), .dir-row[aria-current="true"])',
      );
      expect(chosen).toMatch(/outline:\s*var\(--ab-focus-w\) dashed Highlight;/);
      expect(chosen).toMatch(/outline-offset:\s*-2px;/);
    });

    it("swatches and theme previews keep their colours; the selection on the accent swatch is dashed in Highlight", () => {
      expect(blockRule(block(), ".accent-dot,\n  .theme-preview")).toMatch(/forced-color-adjust:\s*none;/);
      const dot = blockRule(block(), ".accent-option:has(input:checked) .accent-dot");
      expect(dot).toMatch(/outline-color:\s*Highlight;/);
      expect(dot).toMatch(/outline-style:\s*dashed;/);
    });

    it("the line of the resize handle stays visible", () => {
      expect(blockRule(block(), ".sb-resize:hover,\n  .sb-resize--dragging")).toMatch(/background-color:\s*Highlight;/);
    });

    // The browser gives GrayText only to a native `disabled` button, and
    // contrast mode replaces `--ab-text-disabled`: without this rule the
    // blocked "New session" (`aria-disabled`) would look usable.
    it("a New session blocked through aria-disabled is GrayText", () => {
      expect(blockRule(block(), '.host-action-btn[aria-disabled="true"]')).toMatch(/color:\s*GrayText;/);
    });

    it("system colours only in this block", () => {
      const outside = code.replace(block(), "");
      expect(outside).not.toMatch(/\b(Highlight|HighlightText|CanvasText|Canvas|ButtonText|ButtonFace|ButtonBorder|GrayText|LinkText|FieldText|SelectedItem|SelectedItemText|AccentColor|AccentColorText)\b/);
    });
  });
});

describe("error banner over the view", () => {
  // `--ab-danger-bg` is translucent, and the banner lies over the tile head
  // and the terminal text: without an opaque background beneath it, the text
  // of the view shows through the message.
  it("is opaque: the card tone lies under the danger tint", () => {
    const base = ruleBody(".global-error-banner");
    expect(base).toMatch(/background-color:\s*var\(--ab-bg-card\);/);
    expect(base).toMatch(/background-image:\s*linear-gradient\(var\(--ab-danger-bg\), var\(--ab-danger-bg\)\);/);
  });

  it("the neutral form carries no danger tint", () => {
    const neutral = ruleBody(".global-error-banner--neutral");
    expect(neutral).toMatch(/background-color:\s*var\(--ab-bg-card\);/);
    expect(neutral).toMatch(/background-image:\s*none;/);
  });
});

// Status display spec 2026-11-14: only what needs the user is loud.
describe("status display (status display spec 2026-11-14)", () => {
  const root = () => tokenBlock(":root");

  it("green belongs to the connection, blue to the working agent; `--ab-idle`, `--ab-idle-bg` and `--ab-ok-bg` do not occur", () => {
    expect(root()["--ab-busy"]).toBe("#93C5FD");
    expect(root()["--ab-chip-bg"]).toMatch(/^rgba\(255, 255, 255, 0\.0\d+\)$/);
    expect(code).not.toMatch(/--ab-idle\b|--ab-idle-bg|--ab-ok-bg/);
    // The dots of "Busy" are blue; no agent sign is green.
    expect(ruleBody(".ag-busy")).toMatch(/background-color:\s*var\(--ab-busy\);/);
    expect(ruleBody(".ag-busy")).toMatch(/box-shadow:\s*-4px 0 0 var\(--ab-busy\), 4px 0 0 var\(--ab-busy\);/);
    for (const shape of [".ag-waiting", ".ag-busy", ".ag-idle", ".ag-ended", ".ag-unknown"]) {
      expect(ruleBody(shape), shape).not.toMatch(/--ab-ok\b/);
    }
    expect(ruleBody(".ind-on")).toMatch(/background-color:\s*var\(--ab-ok\);/);
  });

  it("only Waiting and Ended are tinted; Busy, Idle, Unknown and stale stand on the veil", () => {
    expect(code).toMatch(/\.st-waiting\s*\{\s*background-color:\s*var\(--ab-warn-bg\);\s*color:\s*var\(--ab-warn\);\s*\}/);
    expect(code).toMatch(/\.st-ended\s*\{\s*background-color:\s*var\(--ab-danger-bg\);\s*color:\s*var\(--ab-danger\);\s*\}/);
    expect(code).toMatch(
      /\.st-busy,\s*\.st-idle,\s*\.st-unknown,\s*\.st-stale\s*\{\s*background-color:\s*var\(--ab-chip-bg\);\s*color:\s*var\(--ab-text-secondary\);\s*\}/,
    );
    // "Idle" steps back: a grey sign, the word not semibold. But not muted:
    // that would not hold 4.5:1 on the veil.
    expect(code).toMatch(/\.st-idle\s*\{\s*font-weight:\s*var\(--ab-fw-regular\);\s*\}/);
    expect(ruleBody(".ag-idle")).toMatch(/border:\s*1\.5px solid var\(--ab-text-muted\);/);
  });

  it("an out-of-date sign is grey in every shape, never dimmed, and its pill has a dashed edge", () => {
    const grey = tokenBlock(".ag-stale");
    // The pairs above hold 3:1 for this grey on every surface of a pill.
    for (const shape of [".ag-waiting", ".ag-busy", ".ag-idle"]) {
      const colors = [...ruleBody(shape).matchAll(/var\((--ab-[a-z-]+)\)/g)].map((m) => grey[m[1]] ?? m[0]);
      expect([...new Set(colors)], shape).toEqual(["var(--ab-text-muted)"]);
    }
    expect(ruleBody(".ag-stale")).not.toMatch(/opacity/);
    // Without the edge an out-of-date "Idle" would look like a current one
    // where the word is hidden.
    expect(ruleBody(".st-stale")).toMatch(/outline:\s*1px dashed var\(--ab-text-muted\);/);
  });

  it("host pills: Online and Offline quiet, Connecting and Failed tinted", () => {
    expect(code).toMatch(
      /\.state-pill--connected\s*\{\s*background-color:\s*var\(--ab-chip-bg\);\s*color:\s*var\(--ab-text-secondary\);\s*\}/,
    );
    expect(code).toMatch(
      /\.state-pill--disconnected\s*\{\s*background-color:\s*var\(--ab-chip-bg\);\s*color:\s*var\(--ab-text-secondary\);\s*font-weight:\s*var\(--ab-fw-regular\);\s*\}/,
    );
    expect(code).toMatch(/\.state-pill--disconnected \.ind-off\s*\{\s*border-color:\s*var\(--ab-text-muted\);\s*\}/);
    expect(code).toMatch(
      /\.state-pill--failed\s*\{\s*background-color:\s*var\(--ab-danger-bg\);\s*color:\s*var\(--ab-danger\);\s*\}/,
    );
  });

  // Both rules have the same specificity: if the grey one came before the
  // general one, `currentColor` would draw the ring in the colour of the word.
  it("the grey ring of Offline comes after the general ring rule of the pills", () => {
    const general = code.indexOf(".state-pill .ind-off {");
    const grey = code.indexOf(".state-pill--disconnected .ind-off {");
    expect(general).toBeGreaterThan(-1);
    expect(grey).toBeGreaterThan(general);
    expect(ruleBody(".state-pill .ind-off")).toMatch(/border-color:\s*currentColor;/);
  });

  // Status display spec 2026-11-14 §3.3: the ring of "Offline" would suggest
  // a disconnected host, though the session runs on a connected one.
  it("a session without a tile carries a small dot, not a ring", () => {
    // All border, no fill: so it stays visible in contrast mode.
    const closed = ruleBody(".ind-closed");
    expect(closed).toMatch(/width:\s*0;/);
    expect(closed).toMatch(/height:\s*0;/);
    expect(closed).toMatch(/border:\s*var\(--ab-space-1\) solid var\(--ab-text-muted\);/);
    expect(closed).toMatch(/border-radius:\s*50%;/);
    expect(closed).not.toMatch(/background/);
    expect(tokenBlock(":root")["--ab-space-1"]).toBe("2px");
  });

  it("the row of the focused tile keeps the sign of its status beside the buttons", () => {
    const current = '.sb-session-row:has(.row-session[aria-current="true"]):has(.session-acts button)';
    const meta = code.slice(code.lastIndexOf(`${current} .row-meta {`));
    expect(meta.slice(0, meta.indexOf("}"))).toMatch(/visibility:\s*visible;/);
    expect(meta.slice(0, meta.indexOf("}"))).toMatch(/padding-right:\s*calc\(var\(--ab-row-h-session\) \+ var\(--ab-space-1\)\);/);
    expect(ruleBody(`${current.replace("button)", "button:nth-child(2))")} .row-meta`)).toMatch(
      /padding-right:\s*calc\(2 \* var\(--ab-row-h-session\) \+ var\(--ab-space-2\)\);/,
    );
    // The word stays for the screen reader; only the eye does not see it.
    const word = ruleBody(`${current} .st-word`);
    expect(word).toMatch(/clip:\s*rect\(0, 0, 0, 0\);/);
    expect(word).not.toMatch(/display:\s*none/);
    // Under the pointer the space still belongs entirely to the buttons.
    expect(code).toMatch(/\.sb-session-row:hover:has\(\.session-acts button\) \.row-meta,[^{]*\{\s*visibility:\s*hidden;/);
  });

  // In the compact view the buttons come after the pill, so it keeps its word.
  it("in the compact view this row keeps the whole pill too", () => {
    expect(ruleBody("#app.compact .sb-session-row .row-meta")).toMatch(/padding-right:\s*0;/);
    const word = ruleBody("#app.compact .sb-session-row .st-word");
    expect(word).toMatch(/position:\s*static;/);
    expect(word).toMatch(/width:\s*auto;/);
    expect(word).toMatch(/clip:\s*auto;/);
    expect(ruleBody("#app.compact .sb-session-row .st")).toMatch(/padding:\s*0 var\(--ab-space-3\) 0 var\(--ab-space-1\);/);
  });

  it("the waiting lane is a card with a tinted head", () => {
    const lane = ruleBody(".sb-lane");
    expect(lane).toMatch(/background-color:\s*var\(--ab-bg-card\);/);
    expect(lane).toMatch(/border:\s*var\(--ab-border-w\) solid var\(--ab-line\);/);
    expect(lane).toMatch(/border-radius:\s*var\(--ab-radius-md\);/);
    // No overflow: the focus ring of the rows must not be clipped.
    expect(lane).not.toMatch(/overflow/);
    const head = ruleBody(".sb-lane-head");
    expect(head).toMatch(/background-color:\s*var\(--ab-warn-bg\);/);
    expect(head).toMatch(/color:\s*var\(--ab-warn\);/);
    expect(head).not.toMatch(/text-transform/);
    const count = ruleBody(".sb-lane-count");
    expect(count).toMatch(/background-color:\s*var\(--ab-warn\);/);
    expect(count).toMatch(/color:\s*var\(--ab-warn-ink\);/);
    expect(count).toMatch(/font-variant-numeric:\s*tabular-nums;/);
  });

  // In a narrow sidebar the shortcut drops out, not the title.
  it("in the head of the lane the shortcut wraps and is cut off; title and count stay", () => {
    const head = ruleBody(".sb-lane-head");
    expect(head).toMatch(/flex-wrap:\s*wrap;/);
    expect(head).toMatch(/align-content:\s*flex-start;/);
    expect(head).toMatch(/height:\s*var\(--ab-row-h-session\);/);
    expect(head).toMatch(/overflow:\s*hidden;/);
    expect(ruleBody(".sb-lane-head::before")).toMatch(/height:\s*var\(--ab-row-h-session\);/);
    expect(ruleBody(".sb-lane-title")).toMatch(/white-space:\s*nowrap;/);
    expect(ruleBody(".sb-lane-title")).toMatch(/flex:\s*none;/);
    expect(ruleBody(".sb-lane-head kbd")).toMatch(/margin-left:\s*auto;/);
  });

  it("in the host toolbar only the connection button has a border; when connected it shows the colour of Online", () => {
    expect(ruleBody(".host-icon-btn,\n.host-menu-btn")).toMatch(/border-color:\s*transparent;/);
    const connected = ruleBody(".host-action-btn--connected");
    expect(connected).toMatch(/border-color:\s*var\(--ab-ok\);/);
    expect(connected).toMatch(/color:\s*var\(--ab-ok\);/);
    // Under the pointer the word stays green and the surface is that of all
    // toolbar buttons: no filled green button that closes terminals.
    const hover = ruleBody(".host-action-btn--connected:not(:disabled):hover");
    expect(hover).toMatch(/color:\s*var\(--ab-ok\);/);
    expect(hover).not.toMatch(/background/);
    expect(ruleBody(".host-action-btn:not(:disabled):hover")).toMatch(/background-color:\s*var\(--ab-bg-hover\);/);
    // The accent carries no state (colour choice spec 2026-09-14 §2), and
    // "Connect" is quiet.
    const rules = [...code.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].includes(".host-action-btn"));
    for (const [, selector, body] of rules) expect(body, selector.trim()).not.toMatch(/--ab-accent/);
    expect(code).not.toMatch(/host-action-btn--connect\b(?!ed)/);
  });
});

describe("directory tree in the session dialog (session dialog spec 2026-12-06)", () => {
  it("the box has a fixed height of ten rows and scrolls itself", () => {
    // Fixed instead of `max-height`, so that the dialog does not jump when a
    // folder expands or collapses. The row height is that of the session row;
    // the centring in `directory-tree.ts` measures both and knows no number.
    const rows = ruleBody(".dir-tree-rows");
    expect(rows).toMatch(/--dir-rows:\s*10;/);
    expect(rows).toMatch(/[^-]height:\s*calc\(var\(--dir-rows\) \* var\(--ab-row-h-session\)\);/);
    expect(rows).not.toMatch(/max-height/);
    expect(rows).toMatch(/overflow-y:\s*auto;/);
    expect(ruleBody(".dir-row")).toMatch(/height:\s*var\(--ab-row-h-session\);/);
  });

  it("what the keyboard scrolls into view keeps the distance of the padding", () => {
    // As large as the padding: only then does scrolling after an arrow key end
    // on a row boundary.
    const rows = ruleBody(".dir-tree-rows");
    expect(rows).toMatch(/[^-]padding:\s*var\(--ab-space-2\) 0;/);
    expect(rows).toMatch(/scroll-padding:\s*var\(--ab-space-2\) 0;/);
  });

  it("in a low window the list shows seven rows", () => {
    const low = blockRule(atRuleBlock("@media (max-height: 720px) {"), ".dir-tree-rows");
    expect(low).toMatch(/--dir-rows:\s*7;/);
    expect(code.split("@media (max-height:").length - 1).toBe(1);
  });

  it("compact: five rows of hit area height; the rule beats the one for a low window", () => {
    // (0,2,1) against (0,1,0): a phone in landscape is low too.
    expect(ruleBody("html.compact .dir-tree-rows")).toMatch(/--dir-rows:\s*5;/);
    expect(ruleBody("html.compact .session-dialog-view")).toMatch(/--ab-row-h-session:\s*var\(--ab-touch-target\);/);
    expect(ruleBody("html.compact .dir-tree-tools .dir-tree-hidden")).toMatch(/min-height:\s*var\(--ab-touch-target\);/);
    expect(ruleBody('html.compact .dir-new input[type="text"]')).toMatch(/[^-]height:\s*var\(--ab-touch-target\);/);
  });

  it("compact, Home shows only its icon; the button carries the name", () => {
    // `directory-tree.test.ts` checks the `aria-label` of the button.
    expect(ruleBody("html.compact .dir-tree-home .dir-tree-tool-label")).toMatch(/display:\s*none;/);
  });

  it("the bar wraps; the \"Show hidden entries\" checkbox stands on the right", () => {
    const tools = ruleBody(".dir-tree-tools");
    expect(tools).toMatch(/display:\s*flex;/);
    expect(tools).toMatch(/flex-wrap:\s*wrap;/);
    expect(ruleBody(".dir-tree-tools .dir-tree-hidden")).toMatch(/margin-left:\s*auto;/);
  });

  it("the chosen row carries the tint of the chosen session row, and its folder icon the accent", () => {
    const chosen = ruleBody('.dir-row[aria-current="true"]');
    expect(chosen).toMatch(/background-color:\s*var\(--ab-accent-soft\);/);
    expect(chosen).toMatch(/[^-]color:\s*var\(--ab-text-primary\);/);
    expect(ruleBody('.dir-row[aria-current="true"] .dir-row-icon')).toMatch(/color:\s*var\(--ab-accent\);/);
    // The focus ring lies inside the row; otherwise the box would cut it off.
    expect(ruleBody(".dir-row:focus-visible")).toMatch(/outline-offset:\s*-2px;/);
  });

  it("the message of the input row takes no space when empty and stays there for screen readers", () => {
    // A `status` that drops out of the accessibility tree through `display:
    // none` is often not read out when it is filled.
    const empty = ruleBody(".dir-new-msg:empty");
    expect(empty).toMatch(/margin:\s*0;/);
    expect(empty).not.toMatch(/display|visibility/);
    expect(ruleBody(".dir-new-msg")).toMatch(/[^-]color:\s*var\(--ab-danger\);/);
    expect(ruleBody(".dir-new-msg--busy")).toMatch(/color:\s*var\(--ab-text-muted\);/);
  });
});
