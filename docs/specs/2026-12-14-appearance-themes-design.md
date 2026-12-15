# Appearance: six themes with their own accent and terminal colours: design

**Date:** 2026-12-14
**Status:** Merged as PR #150 and shipped with 0.3.16. On 2026-12-14 the
maintainer asked for a cleaner Appearance section, "away from the two-tone
design", saw a mockup with six themes and asked to build it. The single
decisions of §2 were not asked one by one: they are the author's, and the
maintainer let the work merge and ship on the report of it.
**Builds on:**
- the [colour choice spec](2026-09-14-farbwahl-design.md): its rules (§2), its
  tokens (§3) and its ids (§4) stay; this spec replaces its page (§6)
- the [sidebar and base tones spec](2026-11-14-seitenleiste-und-grundtoene-design.md):
  the six base tones (§4) stay; this spec replaces their cards (§4.2)
- the [UI v2 spec](2026-09-05-ui-v2-design.md), §5.5: one terminal palette for
  every theme; this spec gives five of the six base tones a palette of their own
- the [settings framework spec](2026-09-14-einstellungen-geruest-design.md),
  §2: the height of the settings dialog (§5.4 here)

## 1. Goal

Until now Appearance offered two independent choices, seven accents and six
backgrounds, so 42 combinations. Most of them differ only in the colour of a
few buttons, and the terminal, which fills most of the window, looked the same
in all of them except for its background.

The page now offers what the user is looking for: a theme. A theme is a look
that was put together as a whole. It sets the surfaces, the terminal colours
and an accent. The accent stays a free second choice, so nobody loses a
combination they use.

## 2. Decisions

| No. | Decision | Reason |
| --- | --- | --- |
| 1 | The six base tones are the themes, and they are the first choice on the page. | One choice instead of two that have to be combined. |
| 2 | Each theme brings an accent (§3.2). The seven accents stay as a second choice. | A theme looks finished without a second step; all 42 stored values keep their meaning. |
| 3 | Pine brings turquoise, not green. | Green is next to indistinguishable from the colour of "Online" (§3.2). |
| 4 | The terminal colours follow the theme. There is no setting that keeps the old palette. | A setting for it would be a second colour choice again. Graphite, the default, keeps its palette, so most users see no change (§4.5). |
| 5 | No new stored field. `theme` keeps its 42 ids. | Rust, the answer of `ui_settings` and older builds stay as they are (§3.4). |
| 6 | The settings dialog grows from 540 to 580 px. | The page fits without scrolling (§5.4). |
| 7 | A light theme, following the system and settings for the terminal font or the cursor are not part of this. | Each is a topic of its own; the sidebar spec, §6, parks them. |

## 3. The model

### 3.1 What a theme is

A theme is a base tone (`BaseId` in `src/theme.ts`) together with
- its surfaces and text colours: the base tone block in `src/styles.css`,
  unchanged;
- its terminal palette: `src/terminal-palette.ts` (§4);
- its own accent: `DEFAULT_ACCENT` in `src/theme.ts`.

The state colours, the focus ring and "Connecting" stay fixed in every theme
(colour choice spec §2).

### 3.2 The accent of each theme

| Theme | Accent | Nearest state colour | Distance |
| --- | --- | --- | --- |
| Graphite | Turquoise | Online | 0.096 |
| Slate | Blue | Busy | 0.092 |
| Midnight | Violet | Busy | 0.129 |
| Mocha | Orange | Waiting | 0.100 |
| Plum | Pink | danger | 0.101 |
| Pine | Turquoise | Online | 0.096 |

The distance is the difference in OKLab between the accent and the state
colour (`--ab-ok`, `--ab-warn`, `--ab-danger`, `--ab-busy`), both as solid
colours. Graphite and Slate with their accents are the two themes of UI v2 and
have been in use since then, so the smaller of their two distances is the
measure: no theme brings an accent that sits closer to a state colour.
`src/styles.test.ts` checks it.

Green fails that measure by far: its distance from "Online" is 0.030. With
green as Pine's accent, "Add host", the pill "Online" and "Disconnect" would
all have had the same colour. Green can still be picked; the colour choice
spec names that nearness as accepted for a chosen accent (§2 there). So Pine
takes turquoise, and Graphite and Pine bring the same accent.

Red is no theme's accent either. It is the nearest to a danger button in what
it means, even though the warning triangle keeps the two apart.

### 3.3 Changing the theme

When the user picks another theme, the accent goes along while it follows the
theme, and an accent the user picked stays (`themeWithBase`):

| Before | Choice | After |
| --- | --- | --- |
| Graphite, Turquoise (its own) | Mocha | Mocha, Orange |
| Mocha, Violet (picked) | Pine | Pine, Violet |
| Graphite, Violet (picked) | Slate, Midnight, Mocha, one after the other | Mocha, Violet |
| Mocha, Violet (picked) | the swatch Orange, then Plum | Plum, Pink |

Whether the accent follows is held by the open page, not stored:
- When the page opens, it is read from the pair: the accent follows exactly
  when it equals `DEFAULT_ACCENT` of the base (`hasThemeAccent`).
- From then on the swatches set it: the theme's own swatch means "follow", any
  other one is a pick that stays.

The third row is why the page holds it. The arrow keys choose every theme on
the way, and Midnight brings Violet: read from the pair alone, the picked
Violet would count as Midnight's own there and be replaced by Orange one step
later.

What remains of having no stored flag: a picked accent that equals the own
accent of its theme follows the theme the next time the section opens. That
is also the case after a change to another section of the settings and back,
because the dialog builds a section anew each time. While the section stays
open on such a theme, the hint reads "Violet · theme default" (§5.3) and the
cards go on showing Violet. The swatch is the chosen one there, and a chosen
radio reports no change; a click on it, or the space key, still leads back to
"each theme brings its own".

### 3.4 Storage

Nothing changes. `[ui] theme` in `settings.toml` holds one of the 42 ids
`<accent>-<base>`, with `turquoise` and `slate` as the short forms of the two
UI v2 themes. Rust keeps the value as a free string. The page writes no id
that was not valid before, so a build that read a user's theme still reads it.

A user who updates keeps their theme id and therefore their accent. Their
accent counts as picked or as the theme's own by the rule of §3.3, whatever
they did before the update. That is a change for some: whoever had chosen
Blue on Slate, Violet on Midnight, Orange on Mocha, Pink on Plum or Turquoise
on Pine gets the new theme's accent at the next change of the theme, and so
does everyone on the default, Turquoise on Graphite. Before, a change of the
background never touched the accent.

## 4. Terminal palettes

### 4.1 What a palette holds

A palette holds the default text, the text of a selection and the 16 ANSI
colours: 18 values (`TerminalPalette`). `terminalTheme(id)` in
`src/terminal.ts` merges three parts:
- the palette of the base (`TERMINAL_PALETTES`);
- the surfaces of the base: background, inactive selection and scrollbar
  thumb, copies of tokens in `styles.css` that a test binds to them;
- cursor and selection of the accent, also bound copies.

`src/terminal-palette.ts` is the only source of the palettes. xterm.js reads
no CSS variables, so there is no token for them in `styles.css`; the theme
cards of the page read the same file (§5.2).

### 4.2 How they were made

Graphite keeps the palette of UI v2 spec §5.5 to the value. The other five were
set in OKLCH:
- The greys (text, white, black, bright black) take a little chroma in the hue
  of the base, so the text of Mocha is slightly warm and that of Slate slightly
  cool.
- The six hues are set per theme in lightness, chroma and hue: Midnight, almost
  black and neutral, carries the most chroma; Slate, Mocha, Plum and Pine are
  quieter and lean towards their base.
- Each bright hue is derived from its hue, lighter and with less chroma.

The inputs, as lightness, chroma and hue in OKLCH; for the greys, chroma `c`
and hue `h`:

| Theme | Greys c, h | Text L | Red | Green | Yellow | Blue | Magenta | Cyan |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Slate | 0.022, 258 | 0.86 | 0.745 0.135 12 | 0.80 0.14 150 | 0.835 0.105 88 | 0.74 0.135 260 | 0.79 0.125 309 | 0.82 0.10 205 |
| Midnight | 0.006, 262 | 0.885 | 0.735 0.185 24 | 0.82 0.20 146 | 0.86 0.15 92 | 0.745 0.15 256 | 0.775 0.165 312 | 0.825 0.125 200 |
| Mocha | 0.022, 72 | 0.865 | 0.735 0.14 30 | 0.78 0.125 135 | 0.835 0.125 78 | 0.75 0.105 252 | 0.775 0.105 335 | 0.815 0.085 192 |
| Plum | 0.026, 302 | 0.865 | 0.745 0.14 12 | 0.82 0.125 158 | 0.85 0.10 86 | 0.755 0.12 272 | 0.785 0.145 325 | 0.825 0.095 218 |
| Pine | 0.02, 165 | 0.87 | 0.74 0.13 30 | 0.81 0.16 147 | 0.84 0.12 102 | 0.75 0.11 250 | 0.78 0.105 335 | 0.815 0.09 195 |

From them:
- text: the lightness of the table with 0.7 c;
- the selection text and bright white: lightness 0.963 with 0.3 c;
- white: 0.81 with 0.8 c; bright black: 0.565 with 1.2 c; black: 0.205 with
  0.6 c;
- a bright hue: the lightness of its hue plus 0.06, at most 0.9, with 0.82 of
  its chroma.

A colour outside sRGB loses chroma in steps of 3 % until it is inside; then
each channel is rounded to 8 bits. The values in `src/terminal-palette.ts`
are the result.

### 4.3 What every palette keeps

| Rule | Bound |
| --- | --- |
| Text, white, bright white and each of the twelve hues on the terminal surface of the base | at least 7:1 |
| Bright black on that surface (comments, prompts) | at least 4:1, and below white |
| The two hues of a palette that lie closest together, measured in OKLab | no closer than the closest two of Graphite; the same among the bright hues |
| The selection text on the selection of each of the seven accents and on the inactive selection of the base | at least 7:1 |
| Each bright hue | lighter than its hue |

`src/terminal-palette.test.ts` checks every row. The values:

| Theme | Text | Weakest hue | Bright black | Closest hues | Closest bright hues |
| --- | --- | --- | --- | --- | --- |
| Graphite | 12.2 | red 7.5 | 4.1 | blue and cyan 0.110 | 0.089 |
| Slate | 12.3 | red 7.9 | 4.2 | blue and magenta 0.118 | 0.094 |
| Midnight | 13.9 | red 7.8 | 4.3 | blue and magenta 0.140 | 0.105 |
| Mocha | 12.7 | red 7.7 | 4.2 | green and cyan 0.113 | 0.094 |
| Plum | 12.7 | red 7.9 | 4.2 | green and cyan 0.114 | 0.093 |
| Pine | 12.9 | red 7.8 | 4.2 | blue and cyan 0.115 | 0.098 |

The selection text has at least 8.5:1 everywhere.

The third rule is there because a tinted palette pulls its hues together: the
first drafts of Mocha and Pine had blue and cyan at 0.07 and 0.08, closer than
anything in Graphite.

### 4.4 What a palette reaches

A palette recolours the default text and what a program draws with the 16
named colours. A program that picks a colour from the 256-colour table (indices
16 to 255) or as RGB keeps that colour in every theme.

Counted in the streams captured for the
[measurement of 2026-12-12](../messungen/messung-2026-12-12-umbrochene-links.md)
(the agent captures themselves are not in the repository):

| Program | 16 named colours | 256-colour table | RGB |
| --- | --- | --- | --- |
| Claude Code 2.1.346, four captures of short sessions | 2 to 13 codes, all of them 94 (bright blue, the links) | 86 to 150 codes: 246, 174, 231, 216, 244 as text, 16 and 237 as background | 0 |
| Codex 0.93, one capture of its prompt only | 21 codes: 36, 33, 31 | 1 code | 0 |

So in a Claude Code session a theme changes the default text, the links and
the surface, and Claude Code's own colours stay. Shell output, and Codex as far
as that one capture shows, follow the palette completely. The numbers hold for
these versions only.

### 4.5 Who sees a change after the update

- Graphite with any accent: nothing changes.
- Another base tone: the terminal text and the 16 colours change to that
  theme's palette. The surfaces, the accent and the id stay.

### 4.6 Limits

- Default text on one of the 16 colours as a background has little contrast,
  because the hues are light. That is the same in Graphite since UI v2 and is
  not changed here.
- `black` lies next to the terminal surface in every palette, as in UI v2:
  text in plain black is close to invisible, and a black background does not
  stand out.

## 5. The page

### 5.1 Structure

1. Card "Theme": its title is the legend of the theme group. Below it a note
   in one sentence, then the six theme cards, then, set off by a hairline, the
   row "Accent color".
2. Card "Sidebar" with the switch "Icon rail when collapsed", unchanged.
3. The hint about an unknown stored value, unchanged except for its last
   words (§5.7).

Theme and accent stand in one card, because the accent belongs to the theme.

### 5.2 Theme cards

Six cards in three columns, each a `<label>` around a native radio (group
`base`). A card carries `data-base` and `data-accent`, so its surfaces and its
accent come from the token blocks of `styles.css`.

Each card shows a small window: a strip of the sidebar on the panel surface
with the chosen session in the accent, and one focused tile on the terminal
surface with the accent as its frame. The lines in the tile are bars in the
colours of the theme's palette: green and the default text, blue, magenta and
yellow, bright black, cyan and red. The window is decoration
(`aria-hidden`); the name of a card is the name of its theme.

`data-accent` of a card is the accent a click on that card gives (§3.3): while
the accent follows the theme, every card shows its own accent, and with a
picked accent every card shows that accent.

Choosing a theme can therefore change the accent, and only the hidden window
shows it. So each theme radio is described (`aria-describedby`) by a line
that names that accent, "Accent color: Orange". The six lines stand in the
group, outside the cards and not shown; a screen reader reads the line after
the name of the theme.

The chosen card has the accent as its border, 2 px together with an inset
shadow, its name in semibold and a tick. A card under the pointer shows a
lighter border.

### 5.3 The accent row

A settings row: the label "Accent color" with a hint below it on the left, the
seven round swatches on the right (a `radiogroup` named by the label and
described by the hint, native radios in the group `accent`).

- The hint names the chosen accent and the theme's own: "Orange · theme
  default", or "Violet · theme default is Orange" for a picked accent.
- The swatch of the theme's own accent carries a small dot in its ink while
  another accent is chosen. Its name, as tooltip and for screen readers, is
  "Orange (theme default)". A click on it is the way back to the theme's
  accent, also where it is the chosen one already (§3.3).

### 5.4 Sizes

The page is 490 px high in the default window, 35 px more than the 540 px
dialog had room for. The dialog is therefore 580 px high (`.dialog-panel--large`),
for every section; it still shrinks with a low window, and then the panel
scrolls as before. Measured in a browser at the sizes the app sets for its
window: at the default, 1280 by 800, the page fits; at the minimum, 1100 by
600, it scrolls by 23 px.

In the compact view on a narrow screen the theme cards stand in two columns.
The swatches wrap below their label and share the width of the card: each gets
its seventh as the hit area, 40 px high (36 px wide on a 360 px screen), and the
focus ring is drawn inside it.

### 5.5 Keyboard

Two tab stops, one per group, each on its chosen radio; the arrow keys move
within a group and choose at once, as native radios do. Moving through the
themes takes the accent along by the rule of §3.3, so the tab stop of the
accent group moves with it; a picked accent stays on the whole way.

As before, a choice applies at once and is written 150 ms after the last
change, at the latest when the section or the dialog closes.

### 5.6 Contrast mode

In a forced-colours mode the theme previews and the swatches keep their
colours (`forced-color-adjust: none`), the chosen card gets a dashed outline in
`Highlight`, like every other selection, and the chosen swatch a dashed ring.

### 5.7 Texts

| Key | Text |
| --- | --- |
| `settings.theme` | Theme |
| `settings.theme.note` | A theme sets the surfaces, the terminal colors and an accent color of its own. |
| `settings.theme.<base>` | Graphite, Slate, Midnight, Mocha, Plum, Pine (the names the backgrounds had) |
| `settings.theme.accentOf` | Accent color: {name} (read by screen readers only) |
| `settings.accent` | Accent color (unchanged) |
| `settings.accent.themeDefault` | {name} · theme default |
| `settings.accent.custom` | {name} · theme default is {default} |
| `settings.accent.optionDefault` | {name} (theme default) |
| `settings.themeUnknown` | … Using the Graphite theme. (was: Using Turquoise on Graphite.) |

The keys `settings.background` and `settings.background.<base>` are gone.

## 6. Code

| File | What |
| --- | --- |
| `src/theme.ts` | `DEFAULT_ACCENT`, `hasThemeAccent`, `themeWithBase`; ids and storage unchanged |
| `src/terminal-palette.ts` | new: `TerminalPalette`, `TERMINAL_PALETTES` |
| `src/terminal.ts` | `terminalTheme` takes the palette of the base; the fixed `TERMINAL_ANSI` is gone |
| `src/views/settings-appearance.ts` | the page of §5 |
| `src/styles.css` | theme cards, preview, accent row; the dialog height; the compact view and the forced-colours block follow |
| `src/i18n/en.json` | the texts of §5.7 |
| `scripts/readme-images/render.mjs` | the crop of `docs/images/themes.png` follows the new structure |

Nothing changes in `src-tauri`.

## 7. What was checked, and what was not

Checked on 2026-12-14:
- `npm run typecheck`, `npm test`, `npm run test:scripts` and `npm run build`.
- The real frontend in a headless browser, with the sample data and the
  stand-in backend of `scripts/readme-images`: the page and a terminal in all
  six themes. The terminal printed the 16 colours as text, bold, dim, inverse
  and as background, with samples from the 256-colour table and RGB; xterm.js
  drew each theme's palette and left the 256-colour and RGB samples alone.
- In the same setup: the changes of §3.3 by click and with the arrow keys,
  among them a picked accent on the way through the theme that brings it and
  the way back from there by click and by the space key, an
  open terminal taking the palette of the theme chosen in the dialog, the
  stored id after the delay and after closing, a card under the pointer, an
  unknown stored value, a forced-colours emulation, and the compact view at
  484 and 360 px.

Not checked:
- The app window itself: WebView2 on Windows, WKWebView on macOS, the WebView on
  Android.
- A screen reader, and a real Windows contrast theme.
- Real agents on a host in the five new palettes.
- The Rust checks were not run locally, because no Rust file changed; CI runs
  them.

Release 0.3.16 rendered `docs/images/themes.png` again and rewrote the README
sentence next to it.

## 8. Not part of this

- A light theme and a mode that follows the system: the app is dark only (UI v2
  spec §2), and the title bar is forced dark (§15 there).
- The terminal font, the cursor shape and the density (sidebar spec, §6).
- Themes of the user's own making, or importing a terminal colour scheme.
