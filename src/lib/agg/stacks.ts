/**
 * Turn long rows (entity × week × value) into the wide shape a stacked chart wants.
 *
 * The top entities by total are drawn on their own and everything else is summed
 * into a single "Other" band, which is honest about being an aggregate rather than
 * pretending to be a category.
 *
 * Rank decides only which entities are drawn and in what order, never their colour:
 * a series names the entity it stands for, and the chart looks that entity's own
 * colour up. So a filter or a different period can reorder the stack without
 * repainting it.
 */
import type { EntityKind, EntityRef } from "../viz/entityColors";

export interface StackSeries {
  /** Stable identity, used as the data key. */
  key: string;
  label: string;
  /** Rank, from 0, or null for the folded "Other" band. */
  slot: number | null;
  /** Whose colour the band wears, when `entity` was given. */
  entity?: EntityRef;
  total: number;
}

export interface StackResult {
  /** One row per week: `{ week, [seriesKey]: value }`. */
  data: Array<Record<string, number>>;
  series: StackSeries[];
  /** How many entities were folded into "Other". */
  foldedCount: number;
  /**
   * Per series key, the sum of every row before `baselineBefore`. Empty without
   * it. A cumulative chart starts from these instead of materialising history it
   * does not show.
   */
  baseline: Record<string, number>;
}

export const OTHER_KEY = "__other__";

export interface StackInput<T> {
  rows: readonly T[];
  /** Weeks to emit, in order. Weeks with no data still appear, as zeroes. */
  weeks: readonly number[];
  weekOf: (row: T) => number;
  keyOf: (row: T) => string;
  labelOf: (row: T) => string;
  valueOf: (row: T) => number;
  /** What the keys identify, so each series can wear its entity's colour. */
  entity?: EntityKind;
  /** Series drawn on their own before folding. Defaults to eight. */
  maxSeries?: number;
  /**
   * How a total earns a slot. Defaults to the total itself, which is right while
   * values only go up. For a signed metric pass `Math.abs`: under net lines, the
   * repository that deleted the most is as much worth seeing as the one that added
   * the most, and ranking by the signed total would fold it into "Other".
   */
  rankBy?: (total: number) => number;
  /**
   * Rows before this bucket still count towards ranking, and are summed into
   * `baseline` rather than emitted. Lets `weeks` cover only the window on screen.
   */
  baselineBefore?: number;
  /**
   * Rank by the rows from `from` up to `to` only, and leave out entities with
   * nothing there: the chart shows just that stretch, so they would be a legend
   * entry with nothing behind it. See `drawnSpan`. Every row still counts towards
   * the data, so readings that look back beyond the window stay right.
   */
  rankWithin?: { from: number; to: number };
  /**
   * Entities with nothing in `rankWithin` but something in here are folded into
   * "Other" rather than left out. For a running total that hides whoever was quiet
   * in the period: their past is still part of its height.
   */
  foldWithin?: { from: number; to: number };
}

export function buildStacks<T>({
  rows,
  weeks,
  weekOf,
  keyOf,
  labelOf,
  valueOf,
  maxSeries = 8,
  rankBy = (total) => total,
  baselineBefore,
  entity,
  rankWithin,
  foldWithin,
}: StackInput<T>): StackResult {
  const totals = new Map<string, { label: string; total: number; seen: boolean; quiet: boolean }>();
  // key -> week -> value
  const byKey = new Map<string, Map<number, number>>();

  for (const row of rows) {
    const key = keyOf(row);
    const value = valueOf(row);
    if (value === 0) continue;

    const at = weekOf(row);
    const counts = rankWithin == null || (at >= rankWithin.from && at < rankWithin.to);
    let entry = totals.get(key);
    if (!entry) {
      entry = { label: labelOf(row), total: 0, seen: false, quiet: false };
      totals.set(key, entry);
    }
    if (counts) {
      entry.total += value;
      // Kept apart from the total: additions and deletions can cancel to nothing
      // over a window that was anything but quiet.
      entry.seen = true;
    } else if (foldWithin && at >= foldWithin.from && at < foldWithin.to) {
      entry.quiet = true;
    }

    let weekMap = byKey.get(key);
    if (!weekMap) {
      weekMap = new Map();
      byKey.set(key, weekMap);
    }
    weekMap.set(at, (weekMap.get(at) ?? 0) + value);
  }

  const ranked = [...totals.entries()]
    .filter(([, v]) => v.seen)
    .map(([key, v]) => ({ key, label: v.label, total: v.total }))
    // Ties broken by key so the ordering is stable rather than dependent on
    // insertion order, which would make bands swap places between renders.
    .sort((a, b) => rankBy(b.total) - rankBy(a.total) || a.key.localeCompare(b.key));

  const top = ranked.slice(0, maxSeries);
  const folded = [
    ...ranked.slice(maxSeries),
    ...[...totals].filter(([, v]) => !v.seen && v.quiet).map(([key, v]) => ({ key, label: v.label, total: v.total })),
  ];

  const series: StackSeries[] = top.map((entry, index) => ({
    key: entry.key,
    label: entry.label,
    slot: index,
    total: entry.total,
    ...(entity ? { entity: { kind: entity, key: entry.key } } : {}),
  }));

  if (folded.length > 0) {
    series.push({
      key: OTHER_KEY,
      label: `Other (${folded.length})`,
      slot: null,
      total: folded.reduce((a, f) => a + f.total, 0),
    });
  }

  const data = weeks.map((week) => {
    const row: Record<string, number> = { week };
    for (const s of top) row[s.key] = byKey.get(s.key)?.get(week) ?? 0;
    if (folded.length > 0) {
      let other = 0;
      for (const f of folded) other += byKey.get(f.key)?.get(week) ?? 0;
      row[OTHER_KEY] = other;
    }
    return row;
  });

  const baseline: Record<string, number> = {};
  if (baselineBefore != null) {
    const before = (key: string) => {
      let sum = 0;
      for (const [week, value] of byKey.get(key) ?? []) if (week < baselineBefore) sum += value;
      return sum;
    };
    for (const s of top) baseline[s.key] = before(s.key);
    if (folded.length > 0) baseline[OTHER_KEY] = folded.reduce((a, f) => a + before(f.key), 0);
  }

  return { data, series, foldedCount: folded.length, baseline };
}
