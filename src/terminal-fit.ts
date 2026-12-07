// The terminal has no scrollbar (this overrides the design system §9, rule 9,
// and UI v2 spec §13.3): it scrolls with the mouse wheel, by swiping
// (`touch-scroll.ts`) or in tmux. `styles.css` hides the bar. That alone frees
// no room: whenever there is scrollback, `FitAddon` subtracts the bar's width,
// visible or not -- the overview ruler's width, or 14 px without one (there
// is no overview ruler here). Only `scrollback: 0` turns that off. So this
// subclass computes the columns over the full width; the rows stay as the
// addon computes them.

import { FitAddon, type ITerminalDimensions } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

/** The cell size in CSS pixels, read from xterm the way `FitAddon` reads it.
 * Not public API: if it is missing, the addon's result stands. */
interface RenderDimensions {
  _core?: { _renderService?: { dimensions?: { css?: { cell?: { width?: number } } } } };
}

export class FitWithoutScrollbar extends FitAddon {
  private terminal: Terminal | undefined;

  override activate(terminal: Terminal): void {
    super.activate(terminal);
    this.terminal = terminal;
  }

  override proposeDimensions(): ITerminalDimensions | undefined {
    const proposed = super.proposeDimensions();
    const element = this.terminal?.element;
    const parent = element?.parentElement;
    const cellWidth = (this.terminal as RenderDimensions | undefined)?._core?._renderService?.dimensions?.css?.cell
      ?.width;
    if (!proposed || !element || !parent || !cellWidth) return proposed;
    const own = getComputedStyle(element);
    const width =
      Math.max(0, parseInt(getComputedStyle(parent).getPropertyValue("width"))) -
      (parseInt(own.getPropertyValue("padding-left")) || 0) -
      (parseInt(own.getPropertyValue("padding-right")) || 0);
    if (!Number.isFinite(width)) return proposed;
    return { cols: Math.max(2, Math.floor(width / cellWidth)), rows: proposed.rows };
  }
}
