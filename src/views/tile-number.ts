// The tile number of an open session in the session list and the waiting
// lane (spec 2026-10-19 §7): the same digit as in the tile head
// (position + 1), 14 px, hollow; filled when focused, like the badge of the
// focused tile. For the eye only: in the session list, the row's state word
// ("Open") and `aria-current` tell screen readers the state.

export function buildTileNumber(tileNumber: number, focused: boolean): HTMLSpanElement {
  const chip = document.createElement("span");
  chip.className = focused ? "tile-number tile-number--focused" : "tile-number";
  chip.setAttribute("aria-hidden", "true");
  chip.textContent = String(tileNumber);
  return chip;
}
