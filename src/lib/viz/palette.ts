/**
 * Series colors for charts.
 *
 * These are the validated reference-palette values. Both modes are *selected*,
 * not derived by flipping lightness: the dark column is the same eight hues
 * re-stepped for the dark surface.
 *
 * Validation (OKLab ΔE ×100, Machado-Oliveira-Fernandes @ 1.0), adjacent pairlist:
 *   light — worst CVD 9.1, worst normal-vision 19.6, all PASS; contrast WARN on
 *           aqua/yellow/magenta (sub-3:1) which obligates the relief channel:
 *           every chart here ships direct labels and a table view.
 *   dark  — worst CVD 8.4, worst normal-vision 19.3, contrast all >= 3:1, all PASS.
 *
 * Rules that must hold at call sites:
 *   - these eight are for fixed measures (opened and merged, views and clones),
 *     assigned in order 1..8 and never cycled
 *   - repositories, people and referrers take ENTITY_COLORS instead: color follows
 *     the entity, never its rank, so no filter or chart repaints one
 *   - scatter / small-multiple forms cap at THREE series (all-pairs is a harder
 *     gate that the full eight cannot clear)
 */

export type VizMode = "light" | "dark";

export interface VizPalette {
  mode: VizMode;
  /** Slots for fixed measures, in assignment order. */
  series: readonly string[];
  /** Single-hue magnitude ramp, light -> dark (sequential encoding). */
  sequential: readonly string[];
  /** Polarity around a baseline: two poles plus a neutral midpoint. */
  diverging: { positive: string; negative: string; mid: string };
  status: { good: string; warning: string; serious: string; critical: string };
  surface: string;
  plane: string;
  ink: string;
  inkSecondary: string;
  inkMuted: string;
  gridline: string;
  baseline: string;
  deltaUp: string;
  deltaDown: string;
}

const SERIES_LIGHT = [
  "#2a78d6", // 1 blue
  "#eb6834", // 2 orange
  "#1baf7a", // 3 aqua
  "#eda100", // 4 yellow
  "#e87ba4", // 5 magenta
  "#008300", // 6 green
  "#4a3aa7", // 7 violet
  "#e34948", // 8 red
] as const;

const SERIES_DARK = [
  "#3987e5",
  "#d95926",
  "#199e70",
  "#c98500",
  "#d55181",
  "#008300",
  "#9085e9",
  "#e66767",
] as const;

/**
 * The colors a repository, person or referrer can be given and then keeps.
 *
 * SERIES above is only validated between neighbours in its fixed order: its orange
 * and red are ΔE 7 apart. An entity keeps its color wherever it lands, so any two
 * of these can touch, and they were chosen on every pair instead, by maximising
 * the smallest distance across normal vision and simulated protanopia and
 * deuteranopia. Earlier slots are the further apart, and go to the busiest entities.
 *
 *   light — worst pair ΔE 11.8 normal, 5.5 CVD
 *   dark  — worst pair ΔE 10.3 normal, 4.7 CVD
 *
 * Twenty-four colors cannot all reach the CVD target of 8, so color is never the
 * only cue: the legend, the tooltip and the table view name every series.
 *
 * This is the palette the app comes with; the user can change it (see
 * `BUILT_IN_COLORS`). The position is what is stored in entity_colors, so append to
 * this list but never reorder it: that would repaint everything.
 */
export const ENTITY_COLORS: ReadonlyArray<{ name: string; light: string; dark: string }> = [
  { name: "Blue", light: "#2a78d6", dark: "#3987e5" },
  { name: "Amber", light: "#eb9a04", dark: "#f9b227" },
  { name: "Brick", light: "#86281d", dark: "#ad4b48" },
  { name: "Aqua", light: "#4bbaa7", dark: "#36d2ba" },
  { name: "Violet", light: "#6407af", dark: "#8b47c4" },
  { name: "Olive green", light: "#5a9313", dark: "#5a9313" },
  { name: "Orange", light: "#fb4c10", dark: "#fb4c10" },
  { name: "Lilac", light: "#b463fa", dark: "#d2aff7" },
  { name: "Plum", light: "#940672", dark: "#bb1891" },
  { name: "Green", light: "#48c24e", dark: "#92db78" },
  { name: "Pink", light: "#f985f0", dark: "#f579db" },
  { name: "Dark green", light: "#016f4b", dark: "#157853" },
  { name: "Teal", light: "#01948a", dark: "#269e8b" },
  { name: "Navy", light: "#254c85", dark: "#3e66a1" },
  { name: "Ochre", light: "#826000", dark: "#826000" },
  { name: "Salmon", light: "#f58a8f", dark: "#fda4af" },
  { name: "Crimson", light: "#c32851", dark: "#ed3575" },
  { name: "Magenta", light: "#b931b3", dark: "#c75ae7" },
  { name: "Mauve", light: "#7a5391", dark: "#9f6aa4" },
  { name: "Sky blue", light: "#62b5fb", dark: "#63ade0" },
  { name: "Indigo", light: "#3445d7", dark: "#5454ea" },
  { name: "Terracotta", light: "#c0715c", dark: "#e88761" },
  { name: "Periwinkle", light: "#8f87cf", dark: "#ab8efe" },
  { name: "Rose", light: "#d664a3", dark: "#ce7fa0" },
];

/**
 * Blue 100..700. The full range is for *sequential* encoding, where the
 * lightest step means "near zero" and is allowed to recede toward the surface.
 * For an ordinal ramp start no lighter than index 3 (`#86b6ef`) on light.
 */
const SEQUENTIAL = [
  "#cde2fb",
  "#b7d3f6",
  "#9ec5f4",
  "#86b6ef",
  "#6da7ec",
  "#5598e7",
  "#3987e5",
  "#2a78d6",
  "#256abf",
  "#1c5cab",
  "#184f95",
  "#104281",
  "#0d366b",
] as const;

const STATUS = {
  good: "#0ca30c",
  warning: "#fab219",
  serious: "#ec835a",
  critical: "#d03b3b",
} as const;

export const LIGHT_PALETTE: VizPalette = {
  mode: "light",
  series: SERIES_LIGHT,
  sequential: SEQUENTIAL,
  diverging: { positive: "#2a78d6", negative: "#e34948", mid: "#f0efec" },
  status: STATUS,
  surface: "#fcfcfb",
  plane: "#f9f9f7",
  ink: "#0b0b0b",
  inkSecondary: "#52514e",
  inkMuted: "#898781",
  gridline: "#e1e0d9",
  baseline: "#c3c2b7",
  deltaUp: "#006300",
  deltaDown: "#d03b3b",
};

export const DARK_PALETTE: VizPalette = {
  mode: "dark",
  series: SERIES_DARK,
  sequential: SEQUENTIAL,
  diverging: { positive: "#3987e5", negative: "#e66767", mid: "#383835" },
  status: STATUS,
  surface: "#1a1a19",
  plane: "#0d0d0d",
  ink: "#ffffff",
  inkSecondary: "#c3c2b7",
  inkMuted: "#898781",
  gridline: "#2c2c2a",
  baseline: "#383835",
  deltaUp: "#0ca30c",
  deltaDown: "#e66767",
};

export function paletteFor(mode: VizMode): VizPalette {
  return mode === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
}

/**
 * Categorical slot for a series index. Past the eighth slot we deliberately
 * return null rather than cycling — callers fold the tail into "Other".
 */
export function seriesColor(palette: VizPalette, index: number): string | null {
  return index < palette.series.length ? palette.series[index] : null;
}

/**
 * Slot colour with the hues reused past the eighth, for the parts of a whole that
 * are neither a repository nor a person: the languages, directories and files of a
 * treemap, where every cell is labelled. Anything with a colour of its own goes
 * through `useEntityColors` instead.
 */
export function seriesColorCycled(palette: VizPalette, index: number): string {
  return palette.series[index % palette.series.length];
}

export const OTHER_COLOR = { light: "#898781", dark: "#898781" } as const;

/** Max slots a scatter/small-multiple form may carry (all-pairs gate). */
export const ALL_PAIRS_SERIES_CAP = 3;

/**
 * Map a 0..1 magnitude onto the sequential ramp. `zeroIsEmpty` keeps true zeros
 * off the ramp entirely so "no activity" never reads as "a little activity".
 */
export function sequentialStep(
  palette: VizPalette,
  t: number,
  zeroIsEmpty = true,
): string | null {
  if (zeroIsEmpty && t <= 0) return null;
  const clamped = Math.max(0, Math.min(1, t));
  const idx = Math.round(clamped * (palette.sequential.length - 1));
  return palette.sequential[idx];
}
