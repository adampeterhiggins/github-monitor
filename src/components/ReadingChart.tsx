import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  AGGREGATIONS,
  applyReading,
  describeReading,
  isAggregation,
  isCumulative,
  readingUnit,
  usesWindow,
  windowShort,
  type Aggregation,
  type Reading,
} from "../lib/agg/reading";
import { toRollingRate, type WideRow } from "../lib/agg/series";
import { formatDate } from "../lib/agg/weeks";
import { TimelineArea, type StackSeriesSpec } from "./charts";
import { ChartHeight, FilterPopover, LabeledControl, Segmented, Slider, useChartHeight } from "./ui";

/**
 * The same readings the Contributors timeline offers — running totals, trailing
 * averages, their change and period-on-period growth — for any other chart of
 * counts over time.
 *
 * Each chart keeps its own choice, so smoothing traffic does not also smooth
 * commits. "Each period" is the default and draws the chart's own native form.
 */

export type ReadingGrain = "day" | "week";

/** Window bounds per bucket size: a week of days, or two months of weeks. */
const WINDOWS: Record<ReadingGrain, { min: number; max: number; initial: number }> = {
  day: { min: 2, max: 60, initial: 7 },
  week: { min: 2, max: 26, initial: 8 },
};

export interface ReadingState {
  reading: Reading;
  grain: ReadingGrain;
  /** The readings this chart offers, in the order shown. */
  options: Aggregation[];
  setAggregation: (value: Aggregation) => void;
  setWindow: (value: number) => void;
}

const EVERY_READING = AGGREGATIONS.map((o) => o.value);

/**
 * A chart's reading, persisted under `id`. `options` narrows the choice for a
 * chart where some readings mean nothing, such as a running total of a share.
 */
export function useReading(id: string, grain: ReadingGrain, options: Aggregation[] = EVERY_READING): ReadingState {
  const readingKey = `github-monitor.reading.${id}`;
  const windowKey = `github-monitor.rateWindow.${id}`;
  const bounds = WINDOWS[grain];
  const [aggregation, setAggregationState] = useState<Aggregation>(() => {
    const stored = localStorage.getItem(readingKey);
    return isAggregation(stored) && options.includes(stored) ? stored : "period";
  });
  const [size, setSizeState] = useState(() => {
    const n = Number(localStorage.getItem(windowKey));
    return Number.isInteger(n) && n >= bounds.min && n <= bounds.max ? n : bounds.initial;
  });
  const setAggregation = useCallback(
    (value: Aggregation) => {
      localStorage.setItem(readingKey, value);
      setAggregationState(value);
    },
    [readingKey],
  );
  const setWindow = useCallback(
    (value: number) => {
      localStorage.setItem(windowKey, String(value));
      setSizeState(value);
    },
    [windowKey],
  );
  const reading = useMemo(() => ({ aggregation, window: size }), [aggregation, size]);
  return { reading, grain, options, setAggregation, setWindow };
}

/** The Reading and Window rows, behind the card's options button. */
export function ReadingOptions({ state, labels }: {
  state: ReadingState;
  /** Wording for this chart, where the shared label would mislead. */
  labels?: Partial<Record<Aggregation, { label?: string; title?: string }>>;
}) {
  const { reading, grain, options, setAggregation, setWindow } = state;
  const choices = AGGREGATIONS.filter((o) => options.includes(o.value)).map((o) => ({ ...o, ...labels?.[o.value] }));
  const bounds = WINDOWS[grain];
  return (
    <FilterPopover active={reading.aggregation !== "period"} label="Reading" align="right" width={choices.length > 3 ? 380 : 300}>
      <div className="flex flex-col gap-2 p-2">
        <LabeledControl label="Reading">
          <Segmented<Aggregation>
            ariaLabel="Reading"
            variant="bare"
            stretch
            value={reading.aggregation}
            onChange={setAggregation}
            options={choices}
          />
        </LabeledControl>
        {usesWindow(reading.aggregation) ? (
          <LabeledControl label="Window">
            <Slider
              ariaLabel="Trend window"
              min={bounds.min}
              max={bounds.max}
              value={reading.window}
              format={(n) => windowShort(n, grain)}
              onChange={setWindow}
            />
          </LabeledControl>
        ) : null}
      </div>
    </FilterPopover>
  );
}

/** Height kept for the trend drawn beneath a running total. */
const RATE_HEIGHT = 120;
/** The caption line above the chart, taken off an expanded chart's height. */
const CAPTION = 24;

/**
 * Draws `children` — the chart's own form — for "Each period", and otherwise the
 * reading worked out from `rows` as lines over time.
 *
 * `rows` must be one per bucket with no gaps (see `denseDays` and `denseWeeks`),
 * keyed by the bucket's start in unix seconds under `week`. The series are drawn
 * overlaid: they are separate measures here, not parts of a whole, so neither
 * stacking nor a summed tooltip heading would mean anything.
 */
export function ReadingChart({
  state,
  rows,
  series,
  valueLabel,
  metricLabel,
  height,
  withBrush,
  children,
}: {
  state: ReadingState;
  rows: WideRow[];
  series: StackSeriesSpec[];
  /** Lower-case unit for the tooltip, such as "commits". */
  valueLabel: string;
  /** Capitalised name for the caption, such as "Commits". */
  metricLabel: string;
  height: number;
  withBrush?: boolean;
  children: ReactNode;
}) {
  const { reading, grain } = state;
  const keys = useMemo(() => series.map((s) => s.key), [series]);
  const data = useMemo(
    () => (reading.aggregation === "period" ? rows : applyReading(rows, keys, reading)),
    [rows, keys, reading],
  );
  const rate = useMemo(
    () => (reading.aggregation === "withRate" ? toRollingRate(rows, keys, reading.window) : null),
    [rows, keys, reading],
  );
  const expanded = useChartHeight();

  if (reading.aggregation === "period") return <>{children}</>;

  const unit = readingUnit(reading.aggregation);
  const perGrain = `${valueLabel} per ${grain}`;
  const labelOf = (start: number) =>
    grain === "day" ? formatDate(start * 1000) : `Week of ${formatDate(start * 1000)}`;
  const main = (
    <TimelineArea
      data={data}
      series={series}
      shape={isCumulative(reading.aggregation) ? "area" : "line"}
      stackMode="overlaid"
      showTotal={false}
      unit={unit}
      height={height}
      valueLabel={unit === "rate" ? perGrain : valueLabel}
      labelOf={labelOf}
      withBrush={withBrush && !rate}
    />
  );

  return (
    <div>
      <p className="mb-1 text-[11px] text-ink-muted">{describeReading(reading, grain, metricLabel)}</p>
      {rate ? (
        <>
          {/* Expanded, the running total takes the room the trend does not. */}
          {expanded != null ? <ChartHeight value={Math.max(160, expanded - CAPTION - RATE_HEIGHT - 72)}>{main}</ChartHeight> : main}
          <div className="mt-2 border-t border-hairline pt-2">
            <p className="mb-1 text-[11px] text-ink-muted">
              Trend · {reading.window}-{grain} average per {grain}
            </p>
            <ChartHeight value={RATE_HEIGHT}>
              <TimelineArea
                data={rate}
                series={series}
                shape="line"
                stackMode="overlaid"
                showTotal={false}
                unit="rate"
                height={RATE_HEIGHT}
                valueLabel={perGrain}
                labelOf={labelOf}
              />
            </ChartHeight>
          </div>
        </>
      ) : expanded != null ? (
        <ChartHeight value={Math.max(160, expanded - CAPTION)}>{main}</ChartHeight>
      ) : (
        main
      )}
    </div>
  );
}
