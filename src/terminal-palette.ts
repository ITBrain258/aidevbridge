// The terminal colours of each theme (appearance spec 2026-12-14 §4): the
// default text, the text of a selection and the 16 ANSI colours. A theme is a
// base tone, so there is one palette per base. This file is their only
// source: `terminal.ts` hands them to xterm.js, and the theme cards in the
// settings paint their preview from them.
//
// A program that picks its colours from the 256-colour table or as RGB keeps
// them in every theme (spec §4.4). The palette reaches the default text, the
// 16 named colours and everything drawn with them.
//
// What every palette keeps (`terminal-palette.test.ts`): each of the twelve
// hues has at least 7:1 on the terminal surface of its base, bright black at
// least 4:1, and no two hues of a palette are closer to each other than the
// closest two of Graphite.
import type { BaseId } from "./theme";

export interface TerminalPalette {
  foreground: string;
  /** xterm.js draws ALL selected text in this colour, whatever colour it had. */
  selectionForeground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export const TERMINAL_PALETTES: Readonly<Record<BaseId, Readonly<TerminalPalette>>> = {
  // Neutral grey; §5.5 of the UI v2 spec sets these values.
  graphite: {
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
  },
  // Cool: blue-tinted greys, hues with a little less chroma.
  slate: {
    foreground: "#CBD1DB",
    selectionForeground: "#F0F3F7",
    black: "#13171D",
    red: "#F58696",
    green: "#75D78D",
    yellow: "#E5C576",
    blue: "#79ABFD",
    magenta: "#D2A4F7",
    cyan: "#6CD7E3",
    white: "#BAC1CD",
    brightBlack: "#6C7786",
    brightRed: "#FEA1AC",
    brightGreen: "#99E7A9",
    brightYellow: "#F4DA9A",
    brightBlue: "#99BFFD",
    brightMagenta: "#E0BDFE",
    brightCyan: "#94E8F1",
    brightWhite: "#F0F3F7",
  },
  // Almost black and neutral, so the hues carry the most chroma.
  midnight: {
    foreground: "#D7D9DC",
    selectionForeground: "#F2F3F4",
    black: "#161719",
    red: "#FD7C77",
    green: "#5BE56E",
    yellow: "#F4CD4B",
    blue: "#72AFFF",
    magenta: "#D797FD",
    cyan: "#44DEE6",
    white: "#BFC1C4",
    brightBlack: "#74767A",
    brightRed: "#FE9E98",
    brightGreen: "#8AF494",
    brightYellow: "#FBDC7A",
    brightBlue: "#95C2FF",
    brightMagenta: "#E2B4FE",
    brightCyan: "#7FEEF4",
    brightWhite: "#F2F3F4",
  },
  // Warm: brown-tinted greys, hues turned towards the warm side.
  mocha: {
    foreground: "#D9D1C8",
    selectionForeground: "#F6F2EE",
    black: "#1B1611",
    red: "#F48573",
    green: "#94C976",
    yellow: "#F6BE64",
    blue: "#7CB2EF",
    magenta: "#E09CD0",
    cyan: "#7DD4D1",
    white: "#C8BFB5",
    brightBlack: "#807465",
    brightRed: "#FD9F90",
    brightGreen: "#AEDA96",
    brightYellow: "#FFD595",
    brightBlue: "#98C5F8",
    brightMagenta: "#EDB4DF",
    brightCyan: "#9FE5E2",
    brightWhite: "#F6F2EE",
  },
  // Violet-tinted greys, hues turned towards violet.
  plum: {
    foreground: "#D5D0DD",
    selectionForeground: "#F4F2F7",
    black: "#18161D",
    red: "#F78495",
    green: "#77DDA5",
    yellow: "#EBCA80",
    blue: "#95AAFC",
    magenta: "#E797EC",
    cyan: "#79D5EF",
    white: "#C3BECC",
    brightBlack: "#797286",
    brightRed: "#FEA1AC",
    brightGreen: "#9CECBE",
    brightYellow: "#F6DB9F",
    brightBlue: "#AEC0FD",
    brightMagenta: "#F4B1F7",
    brightCyan: "#9DE6FC",
    brightWhite: "#F4F2F7",
  },
  // Green-tinted greys, quiet hues.
  pine: {
    foreground: "#CCD7D2",
    selectionForeground: "#EFF4F2",
    black: "#121916",
    red: "#F28979",
    green: "#73DC82",
    yellow: "#DACD6C",
    blue: "#76B3F1",
    magenta: "#E19ED2",
    cyan: "#77D5D4",
    white: "#B8C4BE",
    brightBlack: "#697B72",
    brightRed: "#FBA395",
    brightGreen: "#98ECA1",
    brightYellow: "#EBE193",
    brightBlue: "#94C6F9",
    brightMagenta: "#EEB6E1",
    brightCyan: "#9BE6E5",
    brightWhite: "#EFF4F2",
  },
};
