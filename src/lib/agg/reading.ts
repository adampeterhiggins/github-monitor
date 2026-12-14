import { DAY_SECONDS } from "./weeks";
import { toCumulative, toGrowth, toRateChange, toRollingRate, type WideRow } from "./series";

/**
 * How a count-over-time chart reads its buckets: as they are, as a running
 * total, or as one of the rate-of-change readings worked out from them.
 *
 * Separate from the bucket size: a cumulative month and a cumulative week are
 * the same curve drawn at different densities, and that density is the choice.
 */
export type Aggregation = "cumulative" | "period" | "trend" | "change" | "growth" | "withRate";

/** What a reading needs besides the rows: the smoothing window, in buckets. */
export interface Reading {
  aggregation: Aggregation;
  window: number;
}

export const AGGREGATIONS: Array<{ value: Aggregation; label: string; title: string }> = [
  {
    value: "cumulative",
    label: "Cumulative",
    title: "Each point is the running total up to that day, week, month or quarter",
  },
  {
    value: "period",
    label: "Each period",
    title: "Each point is only what happened in that day, week, month or quarter",
  },
  { value: "trend", label: "Trend", title: "Average per period over the trailing window" },
  { value: "change", label: "Change", title: "How much the trend moved over one window" },
  { value: "growth", label: "Growth", title: "Percent change on the previous period" },
  { value: "withRate", label: "Both", title: "Running total with its trend underneath" },
];

export function isAggregation(value: unknown): value is Aggregation {
  return AGGREGATIONS.some((o) => o.value === value);
}

/** Running totals and the rate-of-change readings, all from per-bucket rows. */
export function applyReading(
  rows: WideRow[],
  keys: string[],
  reading: Reading,
  baseline?: Record<string, number>,
): WideRow[] {
  switch (reading.aggregation) {
    case "cumulative":
    case "withRate":
      return toCumulative(rows, keys, baseline);
    case "trend":
      return toRollingRate(rows, keys, reading.window);
    case "change":
      return toRateChange(rows, keys, reading.window);
    case "growth":
      return toGrowth(rows, keys);
    default:
      return rows;
  }
}

/** Whether the reading draws a running total (alone, or above its trend). */
export function isCumulative(aggregation: Aggregation): boolean {
  return aggregation === "cumulative" || aggregation === "withRate";
}

/**
 * Change and growth go both ways and do not add up across series — a stack of
 * growth rates, or a share of one, means nothing — so those readings always
 * overlay their series as totals.
 */
export function isSignedReading(aggregation: Aggregation): boolean {
  return aggregation === "change" || aggregation === "growth";
}

/** Whether the Window slider applies to the reading. */
export function usesWindow(aggregation: Aggregation): boolean {
  return aggregation === "trend" || aggregation === "change" || aggregation === "withRate";
}

/** What a value of the reading is, for formatting. See TimelineArea's `unit`. */
export function readingUnit(aggregation: Aggregation): "count" | "rate" | "percent" {
  if (aggregation === "growth") return "percent";
  return aggregation === "trend" || aggregation === "change" ? "rate" : "count";
}

/** The window as a slider shows it: `8w`, `7d`. */
export function windowShort(window: number, grain: string): string {
  return `${window}${{ day: "d", week: "w", month: "mo", quarter: "q" }[grain] ?? grain}`;
}

/** A sentence naming what the chart shows, for a subtitle or caption. */
export function describeReading(reading: Reading, grain: string, metric: string): string {
  const windowLabel = `${reading.window}-${grain} average`;
  return {
    cumulative: `Cumulative by ${grain}`,
    period: `Each ${grain}`,
    trend: `${metric} per ${grain}, ${windowLabel}`,
    change: `Change in the ${windowLabel} over ${reading.window} ${grain}s`,
    growth: `% change on the previous ${grain}`,
    withRate: `Cumulative by ${grain}, with the ${windowLabel} beneath`,
  }[reading.aggregation];
}

/**
 * Daily rows keyed by a `YYYY-MM-DD` string, as one row per day from `fromDay`
 * to `toDay` with a unix `week` key (the day's start) and zeros where nothing
 * happened. The readings need rows with no gaps: a missing quiet day would let a
 * trailing average skip it, and growth compare two days a week apart.
 *
 * Bounds default to the first and last day in the rows; days outside the bounds
 * are dropped.
 */
export function denseDays(
  rows: ReadonlyArray<Record<string, number | string>>,
  keys: readonly string[],
  fromDay?: string,
  toDay?: string,
): WideRow[] {
  const toUnix = (day: string) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);
  const byDay = new Map<number, Record<string, number | string>>();
  for (const row of rows) byDay.set(toUnix(String(row.day)), row);
  if (byDay.size === 0 && (fromDay == null || toDay == null)) return [];
  const known = [...byDay.keys()];
  const first = fromDay != null ? toUnix(fromDay) : Math.min(...known);
  const last = toDay != null ? toUnix(toDay) : Math.max(...known);
  const out: WideRow[] = [];
  for (let day = first; day <= last; day += DAY_SECONDS) {
    const row = byDay.get(day);
    const wide: WideRow = { week: day };
    for (const k of keys) wide[k] = Number(row?.[k] ?? 0);
    out.push(wide);
  }
  return out;
}

/**
 * Week rows filled out to every week on `axis`, with zeros where a week has no
 * row. The weekly counterpart of `denseDays`.
 */
export function denseWeeks(
  rows: ReadonlyArray<Record<string, number>>,
  keys: readonly string[],
  axis: readonly number[],
): WideRow[] {
  const byWeek = new Map(rows.map((r) => [r.week, r] as const));
  return axis.map((week) => {
    const row = byWeek.get(week);
    const wide: WideRow = { week };
    for (const k of keys) wide[k] = Number(row?.[k] ?? 0);
    return wide;
  });
}
