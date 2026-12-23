import type { VizMode } from "./palette";

/**
 * The colour arithmetic behind the palette editor: how far apart two colours look,
 * with and without a colour vision deficiency, and what to suggest next.
 *
 * Distances are OKLab ×100, the scale the built-in palettes were checked on.
 */
type Triple = readonly [number, number, number];

/** `#abc`, `abc`, `#AABBCC` and `aabbcc` as `#aabbcc`, or null for anything else. */
export function parseHex(text: string): string | null {
  const raw = text.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{6}$/.test(raw)) return `#${raw}`;
  return /^[0-9a-f]{3}$/.test(raw) ? `#${[...raw].map((c) => c + c).join("")}` : null;
}

function toLinear(hex: string): Triple {
  const at = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return [at(1), at(3), at(5)];
}

function toHex(rgb: Triple): string {
  return `#${rgb
    .map((c) => {
      const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
      return Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0");
    })
    .join("")}`;
}

function toLab([r, g, b]: Triple): Triple {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function fromLab([L, a, b]: Triple): Triple {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

interface Lch {
  l: number;
  c: number;
  /** Radians. */
  h: number;
}

function lchOf(hex: string): Lch {
  const [l, a, b] = toLab(toLinear(hex));
  return { l, c: Math.hypot(a, b), h: Math.atan2(b, a) };
}

/** The colour at a lightness and hue, as vivid as asked for or as the screen allows. */
function fromLch({ l, c, h }: Lch): string {
  for (let chroma = c; ; chroma -= 0.005) {
    const rgb = fromLab([l, Math.max(0, chroma) * Math.cos(h), Math.max(0, chroma) * Math.sin(h)]);
    if (chroma <= 0 || rgb.every((v) => v >= -0.0005 && v <= 1.0005)) return toHex(rgb);
  }
}

/** Position on the colour wheel, for laying swatches out so one is easy to find. */
export function hueOf(hex: string): number {
  const { h } = lchOf(hex);
  return h < 0 ? h + 2 * Math.PI : h;
}

// Machado, Oliveira & Fernandes 2009, full severity.
const PROTAN = [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]];
const DEUTAN = [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]];

function simulate(matrix: number[][], [r, g, b]: Triple): Triple {
  const [x, y, z] = matrix.map((row) => Math.min(1, Math.max(0, row[0] * r + row[1] * g + row[2] * b)));
  return [x, y, z];
}

/** A colour as seen with normal vision, protanopia and deuteranopia. */
type Seen = readonly [Triple, Triple, Triple];

function seen(hex: string): Seen {
  const rgb = toLinear(hex);
  return [toLab(rgb), toLab(simulate(PROTAN, rgb)), toLab(simulate(DEUTAN, rgb))];
}

function apart(a: Seen, b: Seen): { normal: number; cvd: number } {
  const d = (i: number) => 100 * Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1], a[i][2] - b[i][2]);
  return { normal: d(0), cvd: Math.min(d(1), d(2)) };
}

export function colorDistance(a: string, b: string): { normal: number; cvd: number } {
  return apart(seen(a), seen(b));
}

/** Just under the closest pair of the built-in palette, so none of its own is flagged. */
export const MIN_DISTANCE = { normal: 10, cvd: 4.5 };

/** One number for both, 1 being as close as two colours should come. */
const separation = (d: { normal: number; cvd: number }) =>
  Math.min(d.normal / MIN_DISTANCE.normal, d.cvd / MIN_DISTANCE.cvd);

/** The colour `hex` is hardest to tell from, if it is too close to any. */
export function tooClose<T>(hex: string, others: readonly T[], hexOf: (item: T) => string): { item: T; onlyCvd: boolean } | null {
  const self = seen(hex);
  let worst: { item: T; onlyCvd: boolean; by: number } | null = null;
  for (const item of others) {
    const d = apart(self, seen(hexOf(item)));
    const by = separation(d);
    if (by < 1 && (!worst || by < worst.by)) worst = { item, onlyCvd: d.normal >= MIN_DISTANCE.normal, by };
  }
  return worst && { item: worst.item, onlyCvd: worst.onlyCvd };
}

/** WCAG contrast ratio, 1 to 21. */
export function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = toLinear(hex);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Lightness that stays clear of each background. */
const RANGE: Record<VizMode, { min: number; max: number }> = {
  light: { min: 0.38, max: 0.8 },
  dark: { min: 0.5, max: 0.88 },
};

/** The same hue for the other theme: a little lighter for dark, darker for light. */
export function counterpart(hex: string, to: VizMode): string {
  const { l, c, h } = lchOf(hex);
  const { min, max } = RANGE[to];
  return fromLch({ l: Math.min(max, Math.max(min, l + (to === "dark" ? 0.06 : -0.06))), c, h });
}

/** The colour furthest from all those given, in both themes at once. */
export function suggestColor(existing: ReadonlyArray<{ light: string; dark: string }>): { light: string; dark: string } {
  const taken = { light: existing.map((c) => seen(c.light)), dark: existing.map((c) => seen(c.dark)) };
  const room = (hex: string, mode: VizMode) => {
    const self = seen(hex);
    return Math.min(Infinity, ...taken[mode].map((t) => separation(apart(self, t))));
  };
  let best = { light: "#2a78d6", dark: "#3987e5" };
  let most = -1;
  for (let deg = 0; deg < 360; deg += 12) {
    for (const l of [0.45, 0.55, 0.65, 0.75]) {
      for (const c of [0.09, 0.15, 0.22]) {
        const light = fromLch({ l, c, h: (deg * Math.PI) / 180 });
        const inLight = room(light, "light");
        if (inLight <= most) continue;
        const dark = counterpart(light, "dark");
        const score = Math.min(inLight, room(dark, "dark"));
        if (score > most) {
          most = score;
          best = { light, dark };
        }
      }
    }
  }
  return best;
}
