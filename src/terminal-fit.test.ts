// The terminal without a scrollbar: `FitWithoutScrollbar` computes the columns
// over the full width, while the real `FitAddon` subtracts 14 px for the bar.
// Tested against the real addon with a fake terminal that has only what the
// addon reads; jsdom knows sizes only from `style`.

import { afterEach, describe, expect, it, vi } from "vitest";
import { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { FitWithoutScrollbar } from "./terminal-fit";

interface FakeTerminal {
  element: HTMLElement;
  options: { scrollback: number };
  cols: number;
  rows: number;
  resize: ReturnType<typeof vi.fn>;
  _core: { _renderService: { dimensions: { css: { cell: { width: number; height: number } } }; clear(): void } };
}

/** A 400 x 300 px container with 8 x 17 px cells. */
function fakeTerminal(cell = { width: 8, height: 17 }, padding = "0px"): FakeTerminal {
  const parent = document.createElement("div");
  parent.style.width = "400px";
  parent.style.height = "300px";
  const element = document.createElement("div");
  element.style.padding = padding;
  parent.appendChild(element);
  document.body.appendChild(parent);
  return {
    element,
    options: { scrollback: 5000 },
    cols: 80,
    rows: 24,
    resize: vi.fn(),
    _core: { _renderService: { dimensions: { css: { cell } }, clear: () => undefined } },
  };
}

function load<T extends FitAddon>(addon: T, term: FakeTerminal): T {
  addon.activate(term as unknown as Terminal);
  return addon;
}

describe("FitWithoutScrollbar", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("gives the scrollbar's 14 px to the columns: 50 instead of 48 at 400 px and 8 px per cell", () => {
    const term = fakeTerminal();

    expect(load(new FitAddon(), term).proposeDimensions()).toEqual({ cols: 48, rows: 17 });
    expect(load(new FitWithoutScrollbar(), term).proposeDimensions()).toEqual({ cols: 50, rows: 17 });
  });

  it("subtracts the terminal's padding as the addon does", () => {
    const term = fakeTerminal({ width: 8, height: 17 }, "0px 4px");

    expect(load(new FitWithoutScrollbar(), term).proposeDimensions()).toEqual({ cols: 49, rows: 17 });
  });

  it("proposes nothing while xterm knows no cell size", () => {
    const term = fakeTerminal({ width: 0, height: 0 });

    expect(load(new FitWithoutScrollbar(), term).proposeDimensions()).toBeUndefined();
  });

  it("fit() resizes the terminal to the full width", () => {
    const term = fakeTerminal();

    load(new FitWithoutScrollbar(), term).fit();

    expect(term.resize).toHaveBeenCalledWith(50, 17);
  });
});
