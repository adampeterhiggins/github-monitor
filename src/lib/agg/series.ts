import { DAY_SECONDS, WEEK_SECONDS, weekStart } from "./weeks";

/**
 * Reshaping a weekly series for the timeline views: rolling weeks up into larger
 * buckets, and turning per-period counts into a running total.
 *
 * Both are pure functions over the wide `{ week, [seriesKey]: value }` rows the
 * charts consume, and both are easy to get subtly wrong in ways that still draw a
 * plausible curve — a cumulative series that resets, or a roll-up that drops the
 * final partial month — so they live here rather than inline in a component.
 */

/**
 * `day` is the odd one out: a day cannot be rolled up from weeks, so a daily
 * series is read from its own source and arrives already bucketed. Its rows still
 * key the bucket start under `week`, so everything downstream reads them the same.
 */
export type Granularity = "day" | "week" | "month" | "quarter";

export type WideRow = Record<string, number>;

/** Bucket start (Unix seconds, UTC) that a week belongs to. */
export function bucketStart(week: number, granularity: Granularity): number {
  if (granularity === "day") return week;
  // A no-op on week-starts, but a daily row (PR-only counts are read per day)
  // has to land in the week that contains it.
  if (granularity === "week") return weekStart(week * 1000);
  const d = new Date(week * 1000);
  const month = d.getUTCMonth();
  const startMonth = granularity === "quarter" ? Math.floor(month / 3) * 3 : month;
  return Math.floor(Date.UTC(d.getUTCFullYear(), startMonth, 1) / 1000);
}

/** Exclusive end (Unix seconds, UTC) of the bucket starting at `start`. */
export function bucketNextStart(start: number, granularity: Granularity): number {
  if (granularity === "day") return start + DAY_SECONDS;
  if (granularity === "week") return start + WEEK_SECONDS;
  const d = new Date(start * 1000);
  const months = granularity === "quarter" ? 3 : 1;
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1) / 1000);
}

/**
 * Filter already-computed rows to the buckets overlapping `[fromMs, toMs]`.
 *
 * Used when the period narrows the x-axis without recalculating cumulative
 * totals, shares, or series rankings from scratch.
 */
export function sliceAxisRows(
  rows: readonly WideRow[],
  fromMs: number,
  toMs: number,
  granularity: Granularity,
): WideRow[] {
  return rows.filter(
    (row) => row.week * 1000 <= toMs && bucketNextStart(row.week, granularity) * 1000 > fromMs,
  );
}

/**
 * Roll weekly (or daily) rows up into larger buckets.
 *
 * A week is assigned to the bucket its *start* falls in, so a week spanning a
 * month boundary counts once rather than being split — GitHub's weekly totals
 * cannot be apportioned across days anyway, and double counting would be worse
 * than a slight edge effect.
 */
export function rollUp(rows: WideRow[], seriesKeys: string[], granularity: Granularity): WideRow[] {
  if (granularity === "day" || rows.length === 0) return rows;
  // Already weekly: nothing to merge. Daily rows still need folding into weeks.
  if (granularity === "week" && rows.every((r) => r.week === weekStart(r.week * 1000))) return rows;

  const buckets = new Map<number, WideRow>();
  for (const row of rows) {
    const key = bucketStart(row.week, granularity);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { week: key };
      for (const k of seriesKeys) bucket[k] = 0;
      buckets.set(key, bucket);
    }
    for (const k of seriesKeys) bucket[k] = (bucket[k] ?? 0) + (row[k] ?? 0);
  }

  return [...buckets.values()].sort((a, b) => a.week - b.week);
}

/**
 * Turn per-period values into a running total.
 *
 * Carries the previous value forward across buckets with no activity, so the line
 * plateaus rather than dropping to zero — a cumulative series that falls is simply
 * wrong, and it is the easiest mistake to make here.
 */
export function toCumulative(
  rows: WideRow[],
  seriesKeys: string[],
  /**
   * Running totals carried in from before the first row, for a chart that only
   * materialises the buckets it shows but still counts from the start of history.
   */
  start?: Readonly<Record<string, number>>,
): WideRow[] {
  const running: Record<string, number> = {};
  for (const k of seriesKeys) running[k] = start?.[k] ?? 0;

  return rows.map((row) => {
    const out: WideRow = { week: row.week };
    for (const k of seriesKeys) {
      running[k] += row[k] ?? 0;
      out[k] = running[k];
    }
    return out;
  });
}

/**
 * The window of `weeks` that a brushed range of chart rows covers, as indices.
 *
 * A brush reports positions in whatever the chart drew, and those are only weeks
 * when the roll-up was weekly — reading a monthly position as a week would zoom
 * to the wrong dates, quietly, with a plausible-looking result. Every row knows
 * the bucket it starts, so the range is resolved through those times instead,
 * which also holds when `rows` cover a slice of `weeks` rather than all of them.
 *
 * Null when the range covers no week at all: an empty chart, or a stale index
 * left over from a chart that has since been redrawn.
 */
export function weekWindow(
  rows: WideRow[],
  weeks: number[],
  startIndex: number,
  endIndex: number,
): { start: number; end: number } | null {
  const from = rows[startIndex]?.week;
  if (from === undefined) return null;
  // The bucket after the last selected one begins where the window ends.
  const after = rows[endIndex + 1]?.week;
  const to = after === undefined ? Infinity : after - 1;

  let start = -1;
  let end = -1;
  for (let i = 0; i < weeks.length; i++) {
    if (weeks[i] < from || weeks[i] > to) continue;
    if (start === -1) start = i;
    end = i;
  }
  return start === -1 ? null : { start, end };
}

/**
 * One pair of y bounds covering several charts, so a set of small multiples can
 * share a scale.
 *
 * Stacking is the reason this is not just a max: a stacked band reaches the sum of
 * its series, while overlaid ones only need to clear the tallest. Signed values
 * make it the reason twice over — negatives stack downwards, so the two directions
 * are measured separately rather than summed against each other.
 *
 * The floor never rises above zero: a chart whose axis starts at its own minimum
 * exaggerates small variation into drama.
 */
export function chartBounds(
  charts: ReadonlyArray<{ keys: readonly string[]; data: readonly WideRow[] }>,
  stacked: boolean,
): { floor: number; ceiling: number } {
  let ceiling = 0;
  let floor = 0;

  for (const chart of charts) {
    for (const row of chart.data) {
      const values = chart.keys.map((k) => row[k] ?? 0);
      const up = values.filter((v) => v > 0);
      const down = values.filter((v) => v < 0);
      const top = stacked ? up.reduce((a, v) => a + v, 0) : Math.max(0, ...up);
      const bottom = stacked ? down.reduce((a, v) => a + v, 0) : Math.min(0, ...down);
      ceiling = Math.max(ceiling, top);
      floor = Math.min(floor, bottom);
    }
  }

  // A flat-zero set of charts still needs a scale to draw against.
  return { floor, ceiling: Math.max(1, ceiling) };
}

/**
 * Each series as its signed share of its row's total churn.
 *
 * The divisor is the sum of magnitudes, not the signed sum: with a metric that can
 * go either way, +300 and -400 in the same week sum to -100, and dividing by that
 * would report shares of 300% and -400%. Against the 700 of movement that actually
 * happened they are +43% and -57%, which is what the band should read.
 *
 * So the shares always fill one unit of axis, and their signs say which direction
 * each series pulled. A row with nothing in it stays at zero rather than dividing
 * by it.
 *
 * Recharts could do this itself with `stackOffset="expand"`, but that divides by
 * the signed sum and comes apart on exactly the mixed rows this exists for.
 */
export function toShares(rows: WideRow[], keys: readonly string[]): WideRow[] {
  return rows.map((row) => {
    const churn = keys.reduce((a, k) => a + Math.abs(row[k] ?? 0), 0);
    const out = { ...row };
    for (const k of keys) out[k] = churn === 0 ? 0 : (row[k] ?? 0) / churn;
    return out;
  });
}

/**
 * Thin a series to at most `maxPoints` rows, for a chart narrower than its data.
 *
 * A plot a few hundred pixels wide cannot show a thousand days, but it still pays
 * to lay out, stack and path every one of them. Every row kept is a real row, so
 * a tooltip still reports a real bucket and its true values:
 *
 * - `level` keeps the last row of each stretch. Right for running totals, which
 *   are exact at every point they are read and end on the final total.
 * - `peak` keeps the row with the most movement across all series. Right for
 *   per-period values, where taking every nth day would drop the spikes that are
 *   the point of the chart, and averaging would shrink them.
 */
export function downsampleRows<R extends object>(
  rows: R[],
  keys: readonly string[],
  maxPoints: number,
  mode: "level" | "peak",
): R[] {
  const target = Math.max(2, Math.floor(maxPoints));
  if (rows.length <= target) return rows;

  const step = rows.length / target;
  const out: R[] = [];
  for (let b = 0; b < target; b++) {
    const from = Math.floor(b * step);
    const to = Math.min(rows.length, Math.floor((b + 1) * step));
    if (to <= from) continue;
    if (mode === "level") {
      out.push(rows[to - 1]);
      continue;
    }
    let best = rows[from];
    let bestSize = -1;
    for (let i = from; i < to; i++) {
      let size = 0;
      const row = rows[i] as Record<string, unknown>;
      for (const k of keys) size += Math.abs(Number(row[k] ?? 0));
      if (size > bestSize) {
        best = rows[i];
        bestSize = size;
      }
    }
    out.push(best);
  }
  // Running totals keep their starting point too, so the line starts where the data does.
  if (mode === "level" && out[0] !== rows[0]) out.unshift(rows[0]);
  return out;
}

/** Label for a bucket, given the granularity it was built at. */
export function bucketLabel(week: number, granularity: Granularity): string {
  const d = new Date(week * 1000);
  if (granularity === "quarter") {
    return `Q${Math.floor(d.getUTCMonth() / 3) + 1} ${d.getUTCFullYear()}`;
  }
  if (granularity === "month") {
    return new Intl.DateTimeFormat("en-GB", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(d);
  }
  if (granularity === "day") {
    return new Intl.DateTimeFormat("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    }).format(d);
  }
  return `Week of ${new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(d)}`;
}

/** How many weeks a bucket nominally spans, for describing the axis. */
export function bucketWeeks(granularity: Granularity): number {
  if (granularity === "quarter") return 13;
  if (granularity === "month") return 4;
  if (granularity === "day") return 1 / 7;
  return 1;
}

export { WEEK_SECONDS };

/**
 * The trailing mean of each series over `window` buckets: how fast it is going,
 * with the week-to-week noise smoothed out. Rows must be one per bucket with no
 * gaps, which `rollUp` and the dense axes feeding it guarantee. The first
 * `window - 1` rows average over what history there is, so they read low.
 */
export function toRollingRate(rows: WideRow[], seriesKeys: string[], window: number): WideRow[] {
  const n = Math.max(1, Math.floor(window));
  const sums: Record<string, number> = {};
  for (const k of seriesKeys) sums[k] = 0;
  return rows.map((row, i) => {
    const out: WideRow = { week: row.week };
    for (const k of seriesKeys) {
      sums[k] += row[k] ?? 0;
      if (i >= n) sums[k] -= rows[i - n][k] ?? 0;
      out[k] = sums[k] / n;
    }
    return out;
  });
}

/**
 * How much the rolling rate moved over one window: positive when speeding up,
 * negative when slowing down. Zero until a full window of history exists.
 */
export function toRateChange(rows: WideRow[], seriesKeys: string[], window: number): WideRow[] {
  const n = Math.max(1, Math.floor(window));
  const rate = toRollingRate(rows, seriesKeys, n);
  return rate.map((row, i) => {
    const out: WideRow = { week: row.week };
    for (const k of seriesKeys) out[k] = i >= n ? row[k] - rate[i - n][k] : 0;
    return out;
  });
}

/**
 * Percent change on the previous bucket. Undefined growth (from zero) reads as
 * zero, which is one of the ways this view misleads.
 */
export function toGrowth(rows: WideRow[], seriesKeys: string[]): WideRow[] {
  return rows.map((row, i) => {
    const out: WideRow = { week: row.week };
    for (const k of seriesKeys) {
      const prev = i > 0 ? rows[i - 1][k] ?? 0 : 0;
      out[k] = prev === 0 ? 0 : (((row[k] ?? 0) - prev) / Math.abs(prev)) * 100;
    }
    return out;
  });
}
