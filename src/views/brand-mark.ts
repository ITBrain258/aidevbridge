// The brand mark in the sidebar footer and the icon rail (sidebar spec
// 2026-11-14 §2.2, §3): a small square in the accent colour with the prompt
// sign `>_` in it, the motif of the app icon. It follows the chosen accent and
// is decoration only: the button it sits in carries the name.
import { icon } from "../icons";

export function buildBrandMark(): HTMLSpanElement {
  const mark = document.createElement("span");
  mark.className = "sb-brand-mark";
  mark.setAttribute("aria-hidden", "true");
  mark.appendChild(icon("terminal", 12));
  return mark;
}
