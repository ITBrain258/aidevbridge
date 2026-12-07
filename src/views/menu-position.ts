// Whether a menu opens downward or upward: the host menu (sidebar.ts) and
// the terminal menu (terminal-menu.ts). A PURE function without the DOM on
// purpose: under jsdom (the test environment) `getBoundingClientRect()`
// returns only zeros, so a DOM test could never reach the "opens upward"
// branch -- and this one calculation is the one that can go wrong. The same
// approach as `state/tile-assignment.ts` and `layoutTiles` in
// `tile-layout.ts`, which sits outside `grid.ts` for the same reason (there:
// `clientWidth`/`clientHeight` are always 0).

export interface MenuAnchor {
  left: number;
  /** The anchor's top edge -- the bottom edge of a menu that opens UPWARD. */
  top: number;
  /** The anchor's bottom edge -- the top edge of a menu that opens DOWNWARD. */
  bottom: number;
}

export interface MenuPlacement {
  left: number;
  top: number;
  openUpward: boolean;
}

export function computeMenuPosition(
  anchor: MenuAnchor,
  menuHeight: number,
  viewportHeight: number,
): MenuPlacement {
  // `<=`, not `<`: if the menu fits EXACTLY down to the bottom edge, there is
  // no reason to open it upward.
  const fitsBelow = anchor.bottom + menuHeight <= viewportHeight;
  return {
    left: anchor.left,
    top: fitsBelow ? anchor.bottom : anchor.top - menuHeight,
    openUpward: !fitsBelow,
  };
}
