// Colour choice (colour spec `2026-09-14-farbwahl-design.md`, UI v2 spec
// §12.5): accent x base tone, 7 x 6 = 42 themes (spec 2026-11-14 on the
// sidebar and base tones, §4). A base tone is named with ONE word without a
// hyphen: `themeParts` splits the id at the hyphen. The attributes
// `data-accent` and `data-base` on <html> pick the token blocks in
// styles.css; `localStorage["ab.theme"]` only gives the first paint a head
// start -- the truth is in settings.toml (`ui_settings`, main.ts).

export const ACCENTS = ["turquoise", "blue", "violet", "pink", "red", "orange", "green"] as const;
export type AccentId = (typeof ACCENTS)[number];
export const BASES = ["graphite", "slate", "midnight", "mocha", "plum", "pine"] as const;
export type BaseId = (typeof BASES)[number];

/** The two combinations from UI v2 keep their names, also when written, so
 * that older builds still read them (colour spec §4). Their long forms are
 * therefore not valid ids. */
type LegacyLongForm = "turquoise-graphite" | "blue-slate";
export type ThemeId = "turquoise" | "slate" | Exclude<`${AccentId}-${BaseId}`, LegacyLongForm>;

export const DEFAULT_THEME: ThemeId = "turquoise";
export const THEME_STORAGE_KEY = "ab.theme";

export function themeIdOf(accent: AccentId, base: BaseId): ThemeId {
  if (accent === "turquoise" && base === "graphite") return "turquoise";
  if (accent === "blue" && base === "slate") return "slate";
  return `${accent}-${base}` as ThemeId;
}

export function themeParts(id: ThemeId): { accent: AccentId; base: BaseId } {
  if (id === "turquoise") return { accent: "turquoise", base: "graphite" };
  if (id === "slate") return { accent: "blue", base: "slate" };
  const [accent, base] = id.split("-") as [AccentId, BaseId];
  return { accent, base };
}

export const THEMES: readonly ThemeId[] = ACCENTS.flatMap((accent) =>
  BASES.map((base) => themeIdOf(accent, base)),
);

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && (THEMES as readonly string[]).includes(value);
}

/** A valid theme, or `turquoise`. Warns only for an unknown value that is
 * SET: `undefined`/`null`/`""` mean "no value" (first start, test mocks). */
export function normalizeTheme(raw: unknown): ThemeId {
  if (isThemeId(raw)) return raw;
  if (raw !== undefined && raw !== null && raw !== "") {
    console.warn(`[theme] unknown theme ${JSON.stringify(raw)}, using ${DEFAULT_THEME}`);
  }
  return DEFAULT_THEME;
}

let current: ThemeId = DEFAULT_THEME;
const listeners = new Set<(theme: ThemeId) => void>();

export function currentTheme(): ThemeId {
  return current;
}

export function onThemeApplied(fn: (theme: ThemeId) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function applyTheme(theme: ThemeId): void {
  current = theme;
  const { accent, base } = themeParts(theme);
  const root = document.documentElement;
  root.dataset.accent = accent;
  root.dataset.base = base;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage blocked or full: the value then lives only in settings.toml.
  }
  for (const fn of listeners) fn(theme);
}

export function readCachedTheme(): ThemeId {
  try {
    return normalizeTheme(localStorage.getItem(THEME_STORAGE_KEY) ?? undefined);
  } catch {
    return DEFAULT_THEME;
  }
}
