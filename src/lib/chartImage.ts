/**
 * A chart as a picture, drawn from the card that shows it.
 *
 * The card is copied, its controls are taken off, and the copy is drawn into a
 * canvas as an SVG that carries the app's own styles. So the picture is what is on
 * screen, legend and headings included, but whole when the card is scrolled partly
 * out of view, at twice the pixels, and without the window changing.
 */

/** Sharp on a Retina screen and in a slide. */
const SCALE = 2;
/** WebKit's canvas limits, with room to spare. A picture past them is drawn smaller. */
const MAX_SIDE = 16_384;
const MAX_PIXELS = 100_000_000;

export interface ChartImage {
  name: string;
  /** PNG, base64. */
  png: string;
  width: number;
  height: number;
}

/** The button that saves a chart, which is also what marks a card as one. */
export const CHART_MARK = "data-chart";

/** The card something is on. */
export const cardOf = (el: Element) => el.closest<HTMLElement>("section")!;

/** What a chart is called: the name its card was given, otherwise its heading. */
export function chartName(card: HTMLElement): string {
  const given = card.querySelector(`[${CHART_MARK}]`)?.getAttribute(CHART_MARK);
  return (given || card.querySelector("h2")?.textContent || "Chart").trim();
}

/** The cards on a page that can be saved, top to bottom. An expanded one is a second copy, so it is left out. */
export function chartCards(root: ParentNode): Array<{ name: string; card: HTMLElement }> {
  return [...root.querySelectorAll(`[${CHART_MARK}]`)]
    .filter((mark) => !mark.closest('[inert], [role="dialog"]'))
    .map((mark) => ({ name: chartName(cardOf(mark)), card: cardOf(mark) }));
}

/** Which of these names was meant: the whole name, or a part only one of them has. */
export function pickChart(names: readonly string[], wanted: string): number {
  const text = wanted.trim().toLowerCase();
  const exact = names.findIndex((name) => name.toLowerCase() === text);
  if (exact >= 0) return exact;
  const found = names.flatMap((name, i) => (text && name.toLowerCase().includes(text) ? [i] : []));
  if (found.length === 1) return found[0];
  if (found.length) throw new Error(`More than one chart matches "${wanted}": ${found.map((i) => names[i]).join("; ")}.`);
  throw new Error(names.length ? `No chart matches "${wanted}". Charts on this page: ${names.join("; ")}.` : "This page is showing no charts.");
}

/** A suggested file name: `commits-over-time-2026-01-31.png`. */
export function chartFileName(name: string, now = new Date()): string {
  const slug = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 50).replace(/^-+|-+$/g, "");
  return `${slug || "chart"}-${now.toISOString().slice(0, 10)}.png`;
}

/** Settle every media query now: inside a picture they would be asked about the picture's own size and theme. */
export function settleMedia(css: string, matches: (query: string) => boolean): string {
  return css.replace(/@media\s*([^{]+)\{/g, (_, query: string) => (matches(query.trim()) ? "@media all{" : "@media not all{"));
}

function pageStyles(): string {
  const css = [...document.styleSheets].flatMap((sheet) => {
    try {
      return [...sheet.cssRules].map((rule) => rule.cssText);
    } catch {
      return []; // Another origin's, which nothing in the app uses.
    }
  });
  return `${settleMedia(css.join("\n"), (query) => window.matchMedia(query).matches)}
    *,*::before,*::after{animation:none!important;transition:none!important}
    .recharts-surface{mask-image:none!important}`;
}

/**
 * An image, once it can be drawn. Not `decode()`: WebKit sometimes never settles it
 * for an image that is not on the page.
 */
function load(src: string, crossOrigin?: "anonymous"): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    if (crossOrigin) image.crossOrigin = crossOrigin;
    const timer = setTimeout(() => reject(new Error("The picture took too long to draw")), 10_000);
    image.onload = () => (clearTimeout(timer), resolve(image));
    image.onerror = () => (clearTimeout(timer), reject(new Error("The picture could not be drawn")));
    image.src = src;
  });
}

/** A gap left in the copy for an avatar. */
interface Gap {
  el: HTMLElement;
  image: HTMLImageElement;
}

/** The card without what only makes sense on screen. */
async function copyOf(card: HTMLElement): Promise<{ copy: HTMLElement; gaps: Gap[] }> {
  const copy = card.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[data-chrome], [role="dialog"], .fixed, .recharts-tooltip-wrapper, .recharts-tooltip-cursor, animate').forEach((el) => el.remove());
  // A figure written among a card's controls says something about the chart; the controls do not.
  for (const controls of copy.querySelectorAll("[data-controls]")) {
    for (const el of [...controls.children]) if (el.matches("button, input, select") || el.querySelector("button, input, select")) el.remove();
  }
  // Dimmed while it reloads, which a picture should not be.
  copy.querySelectorAll(".opacity-60").forEach((el) => el.classList.remove("opacity-60"));
  // Drawn onto the picture afterwards: WebKit leaves images out of an SVG it draws.
  const gaps: Gap[] = [];
  await Promise.all([...copy.querySelectorAll("img")].map(async (img) => {
    // Fetched so that the canvas it is drawn on can still be read.
    const image = await load(img.src, "anonymous").catch(() => null);
    const el = document.createElement("span");
    el.className = img.className;
    Object.assign(el.style, { display: "block", width: `${img.width}px`, height: `${img.height}px` });
    if (image) gaps.push({ el, image });
    else el.style.background = "var(--wash-strong)";
    img.replaceWith(el);
  }));
  return { copy, gaps };
}

/** Cut the zoom slider off the bottom of a chart, closing up the room it took. */
function cropBrush(brush: Element) {
  const svg = brush.closest("svg");
  const top = Number(brush.querySelector("rect")?.getAttribute("y"));
  if (!svg || !top) return;
  const { width, height } = svg.getBoundingClientRect();
  // Found before any is resized, so that what also holds the legend is left to fit itself.
  const frames: HTMLElement[] = [];
  for (let el = svg.parentElement; el && el.getBoundingClientRect().height <= height + 1; el = el.parentElement) frames.push(el);
  for (const el of frames) Object.assign(el.style, { height: `${top}px`, minHeight: "0" });
  svg.setAttribute("height", String(top));
  svg.setAttribute("viewBox", `0 0 ${width} ${top}`);
  svg.style.height = `${top}px`;
  brush.remove();
}

interface Layout {
  width: number;
  height: number;
  background: string;
  avatars: Array<{ image: HTMLImageElement; x: number; y: number; width: number; height: number; round: boolean }>;
}

/** Lay the copy out where nobody sees it, scrolled parts opened up, and say how it came out. */
function layOut(copy: HTMLElement, width: number, gaps: Gap[]): Layout {
  const stage = document.createElement("div");
  stage.inert = true;
  stage.style.cssText = "position:fixed;left:0;top:0;visibility:hidden";
  Object.assign(copy.style, { width: `${width}px`, borderColor: "transparent", borderRadius: "0", boxShadow: "none" });
  stage.append(copy);
  document.body.append(stage);
  try {
    copy.querySelectorAll(".recharts-brush").forEach(cropBrush);
    let beyond = 0;
    for (const el of copy.querySelectorAll<HTMLElement>("[data-whole]")) {
      Object.assign(el.style, { height: "auto", maxHeight: "none" });
      beyond = Math.max(beyond, el.scrollWidth - el.clientWidth);
      el.style.overflow = "visible";
    }
    if (beyond) copy.style.width = `${width + beyond}px`;
    const box = copy.getBoundingClientRect();
    const avatars = gaps.map(({ el, image }) => {
      const at = el.getBoundingClientRect();
      const round = parseFloat(getComputedStyle(el).borderTopLeftRadius) > 0;
      return { image, x: at.left - box.left, y: at.top - box.top, width: at.width, height: at.height, round };
    });
    return { width: Math.ceil(box.width), height: Math.ceil(box.height), background: getComputedStyle(copy).backgroundColor, avatars };
  } finally {
    stage.remove();
  }
}

function asSvg(copy: HTMLElement, width: number, height: number): string {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.implementation.createDocument(ns, "svg").documentElement;
  // The theme is set on the page's root, which here is the SVG.
  for (const { name, value } of document.documentElement.attributes) if (name !== "lang") svg.setAttribute(name, value);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  const style = document.createElementNS(ns, "style");
  style.textContent = pageStyles();
  const frame = document.createElementNS(ns, "foreignObject");
  frame.setAttribute("width", "100%");
  frame.setAttribute("height", "100%");
  // Real html and body elements, for the type they set.
  const html = document.createElement("html");
  const body = document.createElement("body");
  html.style.height = body.style.height = "auto";
  body.append(copy);
  html.append(body);
  frame.append(html);
  svg.append(style, frame);
  // Characters XML has no way to write would make the whole picture unreadable.
  // eslint-disable-next-line no-control-regex
  return new XMLSerializer().serializeToString(svg).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "");
}

export async function captureChart(card: HTMLElement): Promise<ChartImage> {
  const name = chartName(card);
  const { width: shown } = card.getBoundingClientRect();
  const { copy, gaps } = await copyOf(card);
  const { width, height, background, avatars } = layOut(copy, shown, gaps);
  if (!width || !height) throw new Error(`${name} is not on screen`);
  // A data URL, not a blob: WebKit will not read a canvas back after drawing a blob.
  const image = await load(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(asSvg(copy, width, height))}`);
  const scale = Math.min(SCALE, MAX_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(width * scale);
  canvas.height = Math.floor(height * scale);
  const context = canvas.getContext("2d")!;
  // The card's height is rarely a whole number, so its last row would be see-through.
  context.fillStyle = background;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  context.scale(scale, scale);
  for (const { image: avatar, x, y, width: w, height: h, round } of avatars) {
    context.save();
    if (round) {
      context.beginPath();
      context.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      context.clip();
    }
    context.drawImage(avatar, x, y, w, h);
    context.restore();
  }
  const png = canvas.toDataURL("image/png").split(",")[1];
  if (!png) throw new Error(`${name} is too large to draw`);
  return { name, png, width: canvas.width, height: canvas.height };
}
