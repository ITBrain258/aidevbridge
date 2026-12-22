// Reads the rendered page for the scenarios of `run.mjs`; runs in the page.
window.uiCheck = (() => {
  // A colour halfway through its transition belongs to neither state.
  document.addEventListener("DOMContentLoaded", () => {
    document.head.appendChild(document.createElement("style")).textContent = "*, ::before, ::after { transition: none !important; }";
  });

  /** A CSS colour as [r, g, b, alpha]; only the forms Chromium computes. */
  function parse(value) {
    const match = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(value);
    if (!match) throw new Error(`colour not readable: ${value}`);
    return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 1)];
  }

  const mix = (top, under, alpha) => under.map((value, i) => top[i] * alpha + value * (1 - alpha));

  function contrast(a, b) {
    const luminance = (color) => {
      const [r, g, b] = color.map((value) => {
        const s = value / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  }

  /** What is on screen for `color` drawn on the surface of `el`: every
   * background from the root down to `el`, with the opacity of each element
   * applied to it and to all it contains. */
  function paint(el, color) {
    const chain = [];
    for (let node = el; node; node = node.parentElement) chain.unshift(getComputedStyle(node));
    const draw = (i, backdrop) => {
      const style = chain[i];
      if (style.backgroundImage !== "none") throw new Error(`background image under ${el.className || el.tagName}`);
      const own = parse(style.backgroundColor);
      const surface = mix(own, backdrop, own[3]);
      const drawn = i + 1 < chain.length ? draw(i + 1, surface) : [mix(color, surface, color[3]), surface];
      return drawn.map((value) => mix(value, backdrop, Number(style.opacity)));
    };
    return draw(0, [255, 255, 255]);
  }

  /** On screen, not behind an open dialog, and not one of the texts only a
   * screen reader gets. */
  function shown(el) {
    if (el.closest("[inert]") || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const { width, height } = el.getBoundingClientRect();
    return width > 1 && height > 1;
  }

  /** WCAG 1.4.3 leaves out disabled controls. The terminal draws with a
   * palette of its own (src/terminal-palette.test.ts). */
  const EXEMPT = ":disabled, [aria-disabled='true'], .xterm";

  /** Every text on screen: the element, its words and the text node. */
  function texts() {
    const found = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const text = node.data.trim();
      if (text && shown(node.parentElement)) found.push({ el: node.parentElement, text, node });
    }
    return found;
  }

  const label = (el, text) => `"${text}" (.${el.className || el.tagName.toLowerCase()})`;

  /** The contrast of every text and every status sign on screen. */
  function contrasts() {
    const found = [];
    const add = (kind, name, color, surface) => {
      const [front, back] = paint(surface, color);
      found.push({ kind, name, ratio: contrast(front, back) });
    };
    for (const { el, text } of texts()) {
      if (!el.closest(EXEMPT)) add("text", label(el, text), parse(getComputedStyle(el).color), el);
    }
    for (const el of document.querySelectorAll("input:not([type=radio], [type=checkbox]), select")) {
      if (!shown(el) || el.closest(EXEMPT)) continue;
      const { color } = getComputedStyle(el, el.value === "" ? "::placeholder" : null);
      add("text", label(el, el.value || el.placeholder), parse(color), el);
    }
    for (const el of document.querySelectorAll(".ag, .ind")) {
      if (!shown(el)) continue;
      const style = getComputedStyle(el);
      // A sign is a filled shape or, without a fill, drawn by its border.
      const fill = parse(style.backgroundColor);
      const [r, g, b, alpha] = fill[3] > 0 ? fill : parse(style.borderBottomColor);
      add("sign", `.${el.className}`, [r, g, b, alpha * Number(style.opacity)], el.parentElement);
    }
    return found;
  }

  /** The themes and accents the stylesheet knows, by their attributes on
   * <html> (src/theme.ts). */
  function variants() {
    const css = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]).map((rule) => rule.cssText).join("");
    const values = (name) => [...new Set([...css.matchAll(new RegExp(`\\[data-${name}="(\\w+)"\\]`, "g"))].map((match) => match[1]))];
    return values("base").flatMap((base) => values("accent").map((accent) => ({ base, accent })));
  }

  const LEAST = { text: 4.5, sign: 3 };

  /** The texts and signs below their least contrast in some of these variants,
   * each with its worst case. */
  function lowContrasts(among) {
    const low = new Map();
    for (const variant of among) {
      Object.assign(document.documentElement.dataset, variant);
      for (const { kind, name, ratio } of contrasts()) {
        if (ratio >= LEAST[kind]) continue;
        const worst = low.get(name) ?? { kind, name, least: LEAST[kind], ratio, count: 0 };
        low.set(name, { ...worst, count: worst.count + 1, ...(ratio <= worst.ratio && { ratio, variant: `${variant.base}/${variant.accent}` }) });
      }
    }
    return [...low.values()];
  }

  /** Does no box around `el` cut off what is at this point? */
  function unclipped(el, x, y) {
    for (let node = el; node; node = node.parentElement) {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      if (getComputedStyle(node).overflow !== "visible" && (x < left || x > right || y < top || y > bottom)) return false;
    }
    return true;
  }

  /** Texts whose letters another element covers, at their top or at the
   * baseline. In contrast mode Chromium
   * draws every text on an opaque plate as high as its font, and the plate of
   * the line below can cut into the letters of the line above. */
  function coveredTexts() {
    const context = document.createElement("canvas").getContext("2d");
    const found = [];
    for (const { el, text, node } of texts()) {
      if (el.closest(EXEMPT)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      context.font = getComputedStyle(el).font;
      const { fontBoundingBoxDescent, actualBoundingBoxAscent } = context.measureText(text);
      const covers = [...range.getClientRects()].flatMap(({ left, width, bottom }) => {
        const x = left + Math.min(width, el.clientWidth || width) / 2;
        const baseline = bottom - fontBoundingBoxDescent;
        return [baseline - actualBoundingBoxAscent + 1, baseline - 1].flatMap((y) => {
          const top = unclipped(el, x, y) ? document.elementFromPoint(x, y) : null;
          return top && !top.contains(el) && !el.contains(top) && !top.closest("[role=menu]") ? [`.${top.className}`] : [];
        });
      });
      if (covers.length > 0) found.push(`${label(el, text)} under ${covers[0]}`);
    }
    return found;
  }

  /** Is all of the text of `el` inside `box`, and does a click on it reach
   * `el`? */
  function readable(el, box = el) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const text = range.getBoundingClientRect();
    const outer = box.getBoundingClientRect();
    const hit = document.elementFromPoint(text.x + text.width / 2, text.y + text.height / 2);
    return text.left >= outer.left && text.right <= outer.right && text.top >= outer.top && text.bottom <= outer.bottom &&
      el.scrollWidth <= el.clientWidth && el.contains(hit);
  }

  /** The value a system colour has now. */
  function systemColor(name) {
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.cssText = `forced-color-adjust: none; color: ${name}`;
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }

  /** Those with an outline in the colour of a selection. */
  function outlined(elements) {
    const highlight = systemColor("Highlight");
    return elements.filter((el) => {
      const { outlineStyle, outlineColor } = getComputedStyle(el);
      return outlineStyle !== "none" && outlineColor === highlight;
    });
  }

  const nameOf = (el) => (el.ariaLabel ?? el.textContent).trim();

  /** The button with this name on the card of a host. */
  function onCard(host, name) {
    const card = [...document.querySelectorAll(".sb-host-block")].find((el) => el.querySelector(".row-label").textContent === host);
    return [...card.querySelectorAll("button")].find((el) => nameOf(el) === name && shown(el));
  }

  /** The button with this name anywhere. */
  const named = (name) => [...document.querySelectorAll("button")].find((el) => nameOf(el) === name && shown(el));

  /** The middle of an element that a click there really reaches. */
  function target(el) {
    el.scrollIntoView({ block: "nearest" });
    const { x, y, width, height } = el.getBoundingClientRect();
    const middle = { x: x + width / 2, y: y + height / 2 };
    const hit = document.elementFromPoint(middle.x, middle.y);
    if (!el.contains(hit)) throw new Error(`"${nameOf(el)}" is covered by .${hit?.className}`);
    return middle;
  }

  return { coveredTexts, lowContrasts, named, nameOf, onCard, outlined, readable, systemColor, target, variants };
})();
