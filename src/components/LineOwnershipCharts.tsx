import { memo, Profiler, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { bucketLabel } from "../lib/agg/series";
import { formatDate } from "../lib/agg/weeks";
import {
  coarsenPlotRows, ownershipReadingRows, plotBudget, projectOwnershipHistory, rateKey, resolveOwnershipPeople,
  type OwnershipHistorySeries, type OwnershipHistorySplit, type OwnershipPeriod, type OwnershipSummary,
} from "../lib/lineOwnership";
import {
  AGGREGATIONS, isAggregation, isCumulative, isSignedReading, readingUnit, usesWindow, windowShort,
  type Aggregation,
} from "../lib/agg/reading";
import type { NormalizedRepoHistory } from "../lib/ownershipHistory";
import { selectOwnershipPeople, type OwnershipAccountIndex } from "../lib/ownershipIdentity";
import { measure, profileRender } from "../lib/perf";
import { HeatMatrix, RankedBars, TimelineArea, type TimelineShape } from "./charts";
import { BySwitch, useBy } from "./BySwitch";
import { useLegendSelection } from "./legendSelection";
import { ColorModeControl } from "./ColorModeControl";
import { OwnershipCards, useOwnershipCards } from "./OwnershipCards";
import { EntityColorScope } from "../lib/viz/useEntityColors";
import { Button, ChartCard, Checkbox, DataTable, FilterPopover, LabeledControl, Segmented, SeriesLimitSlider, Slider, Spinner, full, parseSeriesLimit } from "./ui";

type Summary = OwnershipSummary;
const percent = (value: number) => `${value.toFixed(1)}%`;
const share = (value: number) => percent(value * 100);
const shortRepo = (name: string) => name.slice(name.lastIndexOf("/") + 1);

const HISTORY_SHAPES: Array<{ value: TimelineShape; label: string }> = [
  { value: "bar", label: "Bars" },
  { value: "area", label: "Area" },
  { value: "line", label: "Line" },
];
const HISTORY_SPLITS: Array<{ value: OwnershipHistorySplit; label: string }> = [
  { value: "people", label: "People" },
  { value: "repository", label: "Repository" },
  { value: "total", label: "Total" },
];
const HISTORY_STACKS = [
  { value: "stacked" as const, label: "Stacked" },
  { value: "overlaid" as const, label: "Overlaid" },
];
const HISTORY_VALUES = [
  { value: "total" as const, label: "Totals" },
  { value: "share" as const, label: "Share" },
];
/** The shared readings, worded for a stock of lines rather than a count of events. */
const HISTORY_READINGS = AGGREGATIONS.map((o) => ({
  ...o,
  title: {
    cumulative: "Lines owned at the end of each period",
    period: "Lines gained or lost in each period",
    trend: "Average lines gained or lost per period over the trailing window",
    change: "How much that average moved over one window",
    growth: "Percent change in the lines gained on the previous period",
    withRate: "Lines owned, with the average gained per period underneath",
  }[o.value],
}));
const RATE_WINDOW = { min: 2, max: 26, initial: 8 };
/** Height of the trend drawn beneath the lines owned. */
const RATE_HEIGHT = 120;
const HISTORY_PERIODS: Array<{ value: OwnershipPeriod; label: string }> = [
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "quarter", label: "Quarter" },
];
const PERIOD_SPAN = { day: "day", week: "week", month: "month", quarter: "quarter" } as const;
const Y_AXES = [
  { value: "full" as const, label: "Full" },
  { value: "fit" as const, label: "Fit to data" },
];
const REPO_LABELS = [
  { value: "full" as const, label: "owner/name" },
  { value: "name" as const, label: "Name only" },
];

function historyCaption(reading: Aggregation, period: OwnershipPeriod, window: number): string {
  const span = PERIOD_SPAN[period];
  if (reading === "period") return `Each point is how many lines were gained or lost that ${span}.`;
  if (reading === "trend") return `Each point is the lines gained or lost per ${span}, averaged over the last ${window} ${span}s.`;
  if (reading === "change") return `Each point is how far the ${window}-${span} average of lines gained moved over ${window} ${span}s.`;
  if (reading === "growth") return `Each point is the percent change in lines gained on the previous ${span}.`;
  if (reading === "withRate") return `Lines owned at the end of each ${span}, with the ${window}-${span} average gained per ${span} beneath.`;
  if (period === "day") return "Each point is the lines owned that day. Days without commits keep the previous totals.";
  return `Each point is the lines owned on the last day of that ${span}.`;
}

/** The old menu stored the bucket size in the same key as cumulative. Those
 * choices were end-of-period levels, so they come back as cumulative. */
function storedTimeline(): { reading: Aggregation; period: OwnershipPeriod } {
  const savedReading = localStorage.getItem("github-monitor.ownership.reading");
  const reading: Aggregation = isAggregation(savedReading) ? savedReading : "cumulative";
  const savedPeriod = localStorage.getItem("github-monitor.ownership.period");
  if (savedPeriod === "day" || savedPeriod === "week" || savedPeriod === "month" || savedPeriod === "quarter") {
    return { reading, period: savedPeriod };
  }
  const legacy = localStorage.getItem("github-monitor.ownership.timeline");
  const period: OwnershipPeriod = legacy === "week" || legacy === "month" || legacy === "quarter" ? legacy : "day";
  return { reading, period };
}

function storedChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const value = localStorage.getItem(key);
  return allowed.includes(value as T) ? value as T : fallback;
}

function remember<T>(key: string, value: T, set: (value: T) => void) {
  localStorage.setItem(key, String(value));
  set(value);
}

/** Width of an element, following resizes. */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(800);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** Past this many plotted marks, animating a change costs more than it shows. */
const MAX_ANIMATED_MARKS = 6000;
/** Recharts' default area and line animation is 1.5 s. */
const ANIMATION_WINDOW_MS = 1600;

/** The plotted series. Memoised so a control change can paint before Recharts
 * rebuilds the marks. */
const HistoryPlot = memo(function HistoryPlot({
  plotted, series, shape, stackMode, values, reading, span, labelOf, withBrush, onBrushChange, activeKeys, onToggleKey, animate, yFit, hideOther,
}: {
  plotted: Array<Record<string, number>>;
  series: OwnershipHistorySeries["series"];
  shape: TimelineShape;
  stackMode: "stacked" | "overlaid";
  values: "total" | "share";
  reading: Aggregation;
  /** The bucket size in words, for the rate readings' unit. */
  span: string;
  labelOf: (week: number) => string;
  withBrush: boolean;
  onBrushChange: (range: { startIndex: number; endIndex: number }) => void;
  activeKeys: Set<string>;
  onToggleKey: (key: string) => void;
  animate: boolean;
  yFit: boolean;
  hideOther: boolean;
}) {
  const unit = readingUnit(reading);
  const rateSeries = useMemo(
    () => reading === "withRate" ? series.map((item) => ({ ...item, key: rateKey(item.key) })) : null,
    [reading, series],
  );
  if (series.length === 0) return <p className="text-[12px] text-ink-muted">No surviving lines match these filters.</p>;
  const valueLabel = values === "share"
    ? (isCumulative(reading) ? "of credited lines" : "of that period's change")
    : unit === "rate" ? `lines per ${span}` : "lines";
  return <Profiler id="ownership-history" onRender={(id, phase, duration) => profileRender(id, phase, duration)}>
    <TimelineArea data={plotted} series={series} shape={shape} stackMode={stackMode} values={values} height={280} unit={unit}
      withBrush={withBrush} onBrushChange={onBrushChange} activeKeys={activeKeys} onToggleKey={onToggleKey} animate={animate} yFit={yFit} hideOther={hideOther}
      valueLabel={valueLabel} labelOf={labelOf} />
    {rateSeries ? (
      <div className="mt-2 border-t border-hairline pt-2">
        <p className="mb-1 text-[11px] text-ink-muted">Trend · average lines gained or lost per {span}</p>
        <TimelineArea data={plotted} series={rateSeries} shape="line" stackMode={stackMode} values={values} height={RATE_HEIGHT} unit="rate"
          activeKeys={activeKeys && new Set([...activeKeys].map(rateKey))} onToggleKey={(key) => onToggleKey(key.slice("rate:".length))}
          animate={animate} hideOther={hideOther} valueLabel={values === "share" ? "of that period's change" : `lines per ${span}`} labelOf={labelOf} />
      </div>
    ) : null}
  </Profiler>;
});

/**
 * Daily first-parent history: the chart across everything selected, then a card
 * per person or repository that follows its view and zoom. People are resolved to
 * GitHub accounts once per repository selection and account revision; the
 * contributor selection, split, period and shape reuse that work. The table always
 * holds exact periods; only the plot is coarsened to what its width can show.
 */
export function OwnershipHistoryChart({ histories, selectedLogins, repositories, accounts, loading, window, avatars, onInspect }: {
  histories: readonly NormalizedRepoHistory[];
  selectedLogins: readonly string[];
  repositories: Array<{ id: number; name: string }>;
  accounts?: OwnershipAccountIndex;
  loading?: boolean;
  /** The page's period. Null shows all history. */
  window?: { fromMs: number; toMs: number } | null;
  /** Lowercased login to avatar, for the person cards. */
  avatars?: ReadonlyMap<string, string>;
  /** Opens a repository's files, languages and ages. */
  onInspect?: (repoId: number) => void;
}) {
  const [shape, setShape] = useState<TimelineShape>(() => storedChoice("github-monitor.ownership.shape", ["bar", "area", "line"], "area"));
  const [split, setSplit] = useState<OwnershipHistorySplit>(() => storedChoice("github-monitor.ownership.split", ["people", "repository", "total"], "people"));
  const [seriesLimit, setSeriesLimit] = useState(() => parseSeriesLimit(localStorage.getItem("github-monitor.ownership.seriesLimit")));
  const [stackMode, setStackMode] = useState<"stacked" | "overlaid">(() => storedChoice("github-monitor.ownership.stackMode", ["stacked", "overlaid"], "stacked"));
  const [values, setValues] = useState<"total" | "share">(() => storedChoice("github-monitor.ownership.valueMode", ["total", "share"], "total"));
  const [hideOther, setHideOther] = useState(() => storedChoice("github-monitor.ownership.hideOther", ["true", "false"], "false") === "true");
  const [yAxis, setYAxis] = useState<"full" | "fit">(() => storedChoice("github-monitor.ownership.yAxis", ["full", "fit"], "full"));
  const [repoLabel, setRepoLabel] = useState<"full" | "name">(() => storedChoice("github-monitor.ownership.repoLabel", ["full", "name"], "full"));
  const [reading, setReading] = useState<Aggregation>(() => storedTimeline().reading);
  const [rateWindow, setRateWindow] = useState(() => {
    const n = Number(localStorage.getItem("github-monitor.ownership.rateWindow"));
    return Number.isInteger(n) && n >= RATE_WINDOW.min && n <= RATE_WINDOW.max ? n : RATE_WINDOW.initial;
  });
  const [period, setPeriod] = useState<OwnershipPeriod>(() => storedTimeline().period);
  const [zoom, setZoom] = useState<{ from: number; to: number } | null>(null);
  const [plotRef, width] = useWidth<HTMLDivElement>();
  const chooseReading = useCallback((value: Aggregation) => remember("github-monitor.ownership.reading", value, setReading), []);
  const choosePeriod = useCallback((value: OwnershipPeriod) => { setZoom(null); remember("github-monitor.ownership.period", value, setPeriod); }, []);
  const deferredSplit = useDeferredValue(split);
  const deferredLimit = useDeferredValue(seriesLimit);
  const deferredReading = useDeferredValue(reading);
  const deferredWindow = useDeferredValue(rateWindow);
  const deferredPeriod = useDeferredValue(period);
  const deferredShape = useDeferredValue(shape);
  const deferredStack = useDeferredValue(stackMode);
  const deferredValues = useDeferredValue(values);
  const repoNames = useMemo(
    () => new Map(repositories.map((repo) => [repo.id, repoLabel === "name" ? shortRepo(repo.name) : repo.name])),
    [repositories, repoLabel],
  );
  // Rebuilt only when the repositories or account mappings change.
  const identity = useMemo(() => measure("ownership:identity", () => resolveOwnershipPeople(histories, accounts)), [histories, accounts]);
  const selection = useMemo(() => measure("ownership:selection", () => selectOwnershipPeople(identity.index, selectedLogins)), [identity, selectedLogins]);
  const { data, series } = useMemo(
    () => measure("ownership:sweep", () => projectOwnershipHistory(histories, identity, selection, {
      split: deferredSplit,
      limit: deferredLimit === "all" ? Number.POSITIVE_INFINITY : Number(deferredLimit),
      repoNames,
    })),
    [histories, identity, selection, deferredSplit, deferredLimit, repoNames],
  );
  const keys = useMemo(() => series.map((item) => item.key), [series]);
  const { activeKeys, toggleKey } = useLegendSelection(series);
  // Exact periods for the table, export and lookup. Worked out over all history
  // and cut to the page's period afterwards, so a trend starts already warmed up.
  const fullRows = useMemo(
    () => measure("ownership:buckets", () => ownershipReadingRows(data, keys, deferredPeriod, { aggregation: deferredReading, window: deferredWindow })),
    [data, keys, deferredPeriod, deferredReading, deferredWindow],
  );
  /** The trend under "Both" rides in the same rows, so coarsening has to carry it. */
  const plotKeys = useMemo(
    () => deferredReading === "withRate" ? [...keys, ...keys.map(rateKey)] : keys,
    [keys, deferredReading],
  );
  // The page period, applied after bucketing so a per-period reading keeps each
  // period's real change instead of measuring the first one from zero.
  const fromMs = window?.fromMs ?? null;
  const toMs = window?.toMs ?? null;
  const periodRows = useMemo(() => {
    if (fromMs == null || toMs == null) return fullRows;
    // Keep the bucket that contains the start as well as those that begin inside.
    let first = 0;
    for (let i = 0; i < fullRows.length; i++) if (fullRows[i].week * 1000 <= fromMs) first = i;
    return fullRows.slice(first).filter((row) => row.week * 1000 <= toMs);
  }, [fullRows, fromMs, toMs]);
  // A zoom belongs to the period it was made in.
  useEffect(() => { setZoom(null); }, [fromMs, toMs]);
  const visibleRows = useMemo(
    () => zoom ? periodRows.filter((row) => row.week >= zoom.from && row.week <= zoom.to) : periodRows,
    [periodRows, zoom],
  );
  /** What is on screen, by its first and last bucket. The cards draw and count the same stretch. */
  const visibleFrom = visibleRows[0]?.week ?? null;
  const visibleTo = visibleRows[visibleRows.length - 1]?.week ?? null;
  const budget = plotBudget(width, deferredShape);
  const plot = useMemo(
    // Changes sum across a coarse point; levels and averages keep the last value.
    () => measure("ownership:plot", () => coarsenPlotRows(visibleRows, plotKeys, budget, deferredReading === "period" ? "period" : "cumulative")),
    [visibleRows, plotKeys, budget, deferredReading],
  );
  const plotStale = deferredSplit !== split || deferredLimit !== seriesLimit || deferredReading !== reading || deferredWindow !== rateWindow
    || deferredPeriod !== period || deferredShape !== shape || deferredStack !== stackMode || deferredValues !== values;
  const singleSeries = split === "total";
  /** Change and growth go both ways and do not add up across series, so they overlay as totals. */
  const signedReading = isSignedReading(reading);
  const drawStack = isSignedReading(deferredReading) ? "overlaid" : deferredStack;
  const drawValues = isSignedReading(deferredReading) ? "total" : deferredValues;
  const cardView = useMemo(() => ({
    period: deferredPeriod, reading: deferredReading, rateWindow: deferredWindow, shape: deferredShape,
    stackMode: drawStack, values: drawValues, limit: deferredLimit === "all" ? Number.POSITIVE_INFINITY : Number(deferredLimit),
    yFit: yAxis === "fit", hideOther,
  }), [deferredPeriod, deferredReading, deferredWindow, deferredShape, drawStack, drawValues, deferredLimit, yAxis, hideOther]);
  const cards = useOwnershipCards({ histories, identity, selection, repoNames, from: visibleFrom, to: visibleTo, view: cardView });
  const colorRefs = useMemo(() => [...series.flatMap((s) => s.entity ?? []), ...cards.colorRefs], [series, cards.colorRefs]);
  const unit = readingUnit(reading);
  const cellText = (n: number) =>
    unit === "percent" ? `${n > 0 ? "+" : ""}${full(Math.round(n))}%` : unit === "rate" ? (Math.round(n * 10) / 10).toLocaleString() : full(n);
  const waiting = histories.every((h) => h.days.length === 0);
  const changed = hideOther || yAxis !== "full" || repoLabel !== "full" || shape !== "area" || split !== "people" || seriesLimit !== "8" || stackMode !== "stacked" || values !== "total" || reading !== "cumulative" || period !== "day";
  const periodLabel = useCallback((week: number) => deferredPeriod === "day" ? formatDate(week * 1000) : bucketLabel(week, deferredPeriod), [deferredPeriod]);
  const plotLabel = useCallback((week: number) => {
    const end = plot.ends.get(week);
    return end != null && end !== week ? `${periodLabel(week)} – ${periodLabel(end)}` : periodLabel(week);
  }, [plot, periodLabel]);
  // Dragging the brush zooms once it settles; the zoomed plot restores detail.
  const brushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onBrushChange = useCallback(({ startIndex, endIndex }: { startIndex: number; endIndex: number }) => {
    if (brushTimer.current) clearTimeout(brushTimer.current);
    brushTimer.current = setTimeout(() => {
      const rows = plot.rows;
      if (startIndex <= 0 && endIndex >= rows.length - 1) return;
      const from = rows[Math.max(0, startIndex)]?.week;
      const last = rows[Math.min(rows.length - 1, endIndex)]?.week;
      if (from != null && last != null) setZoom({ from, to: plot.ends.get(last) ?? last });
    }, 450);
  }, [plot]);
  useEffect(() => () => { if (brushTimer.current) clearTimeout(brushTimer.current); }, []);
  const span = PERIOD_SPAN[deferredPeriod];
  const partial = histories.filter((h) => h.partial).length;
  // Animate when the chart appears and when the reader changes what it shows.
  // Days saved in the background during a sync redraw in place: animating each
  // refresh would replay the transition over and over. Dense plots never animate.
  const viewKey = [
    waiting || series.length === 0 ? "empty" : "ready", deferredShape, deferredSplit, deferredLimit, deferredStack,
    deferredValues, deferredReading, deferredWindow, deferredPeriod, zoom?.from, zoom?.to, fromMs, toMs, yAxis, hideOther, selectedLogins.join("\0"),
    repositories.map((r) => r.id).join(","),
  ].join("|");
  // Held for the length of Recharts' animation, so a re-render moments after the
  // change (a loading flag clearing) does not cut the transition short.
  const viewChanged = useRef<{ key: string | null; at: number }>({ key: null, at: 0 });
  if (viewChanged.current.key !== viewKey) viewChanged.current = { key: viewKey, at: Date.now() };
  const animate = Date.now() - viewChanged.current.at < ANIMATION_WINDOW_MS
    && plot.rows.length * Math.max(1, series.length) <= MAX_ANIMATED_MARKS;
  /** Shared with an expanded card, which follows the same view. */
  const timelineControls = (
    <>
      <LabeledControl label="Reading">
        <Segmented ariaLabel="Ownership reading" variant="bare" stretch value={reading} options={HISTORY_READINGS} onChange={chooseReading} />
      </LabeledControl>
      {usesWindow(reading) ? (
        <LabeledControl label="Window">
          <Slider ariaLabel="Trend window" min={RATE_WINDOW.min} max={RATE_WINDOW.max} value={rateWindow}
            format={(n) => windowShort(n, period)}
            onChange={(value) => remember("github-monitor.ownership.rateWindow", value, setRateWindow)} />
        </LabeledControl>
      ) : null}
      <LabeledControl label="Period">
        <Segmented ariaLabel="Aggregation period" variant="bare" stretch value={period} options={HISTORY_PERIODS} onChange={choosePeriod} />
      </LabeledControl>
      <Segmented ariaLabel="Chart shape" stretch value={shape} options={HISTORY_SHAPES} onChange={(value) => remember("github-monitor.ownership.shape", value, setShape)} />
    </>
  );
  const yAxisControl = (
    <LabeledControl label="Y axis">
      <Segmented ariaLabel="Y axis range" variant="bare" stretch value={yAxis} options={Y_AXES} onChange={(value) => remember("github-monitor.ownership.yAxis", value, setYAxis)} />
    </LabeledControl>
  );
  const seriesControls = (unsplit: boolean) => (
    <>
      <LabeledControl label="Show">
        <SeriesLimitSlider value={seriesLimit} disabled={unsplit} onChange={(value) => remember("github-monitor.ownership.seriesLimit", value, setSeriesLimit)} />
      </LabeledControl>
      <ColorModeControl disabled={unsplit} />
      <Checkbox checked={hideOther} disabled={unsplit || seriesLimit === "all"}
        onChange={(value) => remember("github-monitor.ownership.hideOther", value, setHideOther)}
        label={<span className="text-ink-secondary" title="Other stays in every share and total; it is only not drawn">Hide Other</span>} />
      <Segmented ariaLabel="Stacking" stretch value={signedReading ? "overlaid" : stackMode} options={HISTORY_STACKS} disabled={unsplit || signedReading} onChange={(value) => remember("github-monitor.ownership.stackMode", value, setStackMode)} />
      <Segmented ariaLabel="Values" stretch value={signedReading ? "total" : values} options={HISTORY_VALUES} disabled={unsplit || signedReading} onChange={(value) => remember("github-monitor.ownership.valueMode", value, setValues)} />
    </>
  );
  return (
    <EntityColorScope refs={colorRefs}>
    <ChartCard title="Ownership over time" loading={loading || plotStale || waiting}
      subtitle={`Credited lines on the default branch. ${historyCaption(reading, period, rateWindow)} Co-authors who are different people each receive full credit, so stacked people can exceed surviving lines.`}
      titleAfter={
        <FilterPopover active={changed} width={356}>
        {timelineControls}
        <LabeledControl label="Split by">
          <Segmented ariaLabel="Split ownership" variant="bare" stretch value={split} options={HISTORY_SPLITS} onChange={(value) => remember("github-monitor.ownership.split", value, setSplit)} />
        </LabeledControl>
        {yAxisControl}
        <LabeledControl label="Repository names">
          <Segmented ariaLabel="Repository names" variant="bare" stretch value={repoLabel} options={REPO_LABELS} onChange={(value) => remember("github-monitor.ownership.repoLabel", value, setRepoLabel)} />
        </LabeledControl>
        {seriesControls(singleSeries)}
        </FilterPopover>
      }
      table={series.length ? <DataTable rows={periodRows} rowKey={(row) => String(row.week)} maxHeight={420} initialSort={{ key: "day", dir: "asc" }} columns={[
        { key: "day", header: "Period", render: (row) => periodLabel(row.week), sortValue: (row) => row.week },
        ...series.map((item) => ({
          key: item.key,
          header: item.label,
          align: "right" as const,
          render: (row: Record<string, number>) => cellText(row[item.key] ?? 0),
          sortValue: (row: Record<string, number>) => row[item.key] ?? 0,
        })),
      ]} /> : undefined}>
      <div ref={plotRef}>
        {waiting ? (
          <div className="flex h-[280px] items-center justify-center gap-2 text-[12px] text-ink-muted" role="status">
            <Spinner /> Calculating ownership history…
          </div>
        ) : (
          <HistoryPlot plotted={plot.rows} series={series} shape={deferredShape} stackMode={drawStack} values={drawValues}
            reading={deferredReading} span={span} labelOf={plotLabel} withBrush={plot.rows.length > 1} onBrushChange={onBrushChange}
            activeKeys={activeKeys} onToggleKey={toggleKey} animate={animate} yFit={yAxis === "fit"} hideOther={hideOther} />
        )}
      </div>
      {(plot.factor > 1 || zoom || partial > 0) && <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
        {plot.factor > 1 && <span role="note">Plotted at {plot.factor}-{span} resolution{deferredReading === "period" ? ", each point the change across its range" : isCumulative(deferredReading) ? ", each point the level at the end of its range" : ", each point the value at the end of its range"}. Drag the handles below the chart to zoom in for {span} detail. The table lists every {span}.</span>}
        {zoom && <><span>Showing {periodLabel(zoom.from)} – {periodLabel(zoom.to)}.</span><Button variant="ghost" onClick={() => setZoom(null)}>Reset zoom</Button></>}
        {partial > 0 && <span>History for {full(partial)} {partial === 1 ? "repository is" : "repositories are"} still being recorded, so the latest day may change.</span>}
      </div>}
    </ChartCard>
    {waiting ? null : (
      <OwnershipCards state={cards} zoomed={zoom != null} loading={loading || plotStale} avatars={avatars} onInspect={onInspect}
        viewChanged={shape !== "area" || reading !== "cumulative" || period !== "day" || yAxis !== "full" || hideOther || seriesLimit !== "8"}
        timelineControls={timelineControls} yAxisControl={yAxisControl} seriesControls={seriesControls} periodLabel={periodLabel} />
    )}
    </EntityColorScope>
  );
}

/** All views use the same globally resolved identities and surviving-line base. */
export function LineOwnershipCharts({ summary, repositories, loading }: {
  summary: Summary;
  /** Same order as the reports passed to aggregateOwnership. */
  repositories: Array<{ id: number; name: string }>;
  loading?: boolean;
}) {
  const [measure, setMeasure] = useState<"share" | "lines">("share");
  const [limit, setLimit] = useState<"12" | "24" | "all">("12");
  const repoRows = useMemo(() => repositories.map((repo, i) => {
    const data = summary.byRepository[i];
    return { ...repo, ...data, topAuthor: data.authors[0]?.author ?? "—", topShare: data.authors[0]?.share ?? 0 };
  }).sort((a, b) => b.topShare - a.topShare || b.totalLines - a.totalLines || a.name.localeCompare(b.name)), [summary, repositories]);
  const [ownersBy, setOwnersBy] = useBy("line-owners", "people");
  const [concentrationBy, setConcentrationBy] = useBy("line-concentration", "repos");
  const topAuthors = summary.authors.slice(0, 12);
  const topRepos = repoRows.filter((r) => r.totalLines > 0).slice(0, 12);
  /** Repositories by how much of everything selected they hold, the other reading of "Top owners". */
  const reposBySize = useMemo(() => repoRows.filter((r) => r.totalLines > 0)
    .map((r) => ({ ...r, share: summary.totalLines ? r.totalLines / summary.totalLines : 0 }))
    .sort((a, b) => b.totalLines - a.totalLines || a.name.localeCompare(b.name)), [repoRows, summary.totalLines]);
  /** Each person's largest repository, as a share of all the lines they are credited with. */
  const peopleRows = useMemo(() => {
    const largest = new Map<string, { repo: string; lines: number; repos: number }>();
    for (const repo of repoRows) {
      for (const a of repo.authors) {
        if (a.lines <= 0) continue;
        const seen = largest.get(a.key);
        if (!seen) largest.set(a.key, { repo: repo.name, lines: a.lines, repos: 1 });
        else {
          seen.repos += 1;
          if (a.lines > seen.lines) Object.assign(seen, { repo: repo.name, lines: a.lines });
        }
      }
    }
    return summary.authors.filter((a) => a.lines > 0).map((a) => {
      const top = largest.get(a.key);
      return { key: a.key, name: a.author, lines: a.lines, repos: top?.repos ?? 0, topRepo: top?.repo ?? "—", topShare: (top?.lines ?? 0) / a.lines };
    }).sort((a, b) => b.topShare - a.topShare || b.lines - a.lines || a.name.localeCompare(b.name));
  }, [summary.authors, repoRows]);
  /**
   * Charted for the largest owners only. Ranked by share alone, the top is always
   * people whose few lines are all in one place, a wall of 100% bars.
   */
  const topPeople = useMemo(() => {
    const largest = new Set([...peopleRows].sort((a, b) => b.lines - a.lines).slice(0, 12).map((r) => r.key));
    return peopleRows.filter((r) => largest.has(r.key));
  }, [peopleRows]);
  const matrix = useMemo(() => {
    const count = limit === "all" ? Infinity : Number(limit);
    const people = summary.authors.slice(0, count);
    const repos = [...repoRows].filter((r) => r.totalLines > 0)
      .sort((a, b) => b.totalLines - a.totalLines || a.name.localeCompare(b.name)).slice(0, count);
    const byRepo = repos.map((repo) => new Map(repo.authors.map((a) => [a.key, a])));
    const cellAt = (row: number, col: number) => byRepo[col].get(people[row].key);
    const values = people.map((_, row) => repos.map((__, col) => cellAt(row, col)?.[measure] ?? 0));
    return { people, repos, cellAt, values };
  }, [summary, repoRows, limit, measure]);
  const cells = useMemo(() => repoRows.flatMap((repo) => repo.authors.map((author) => ({
    ...author, repoId: repo.id, repository: repo.name,
  }))), [repoRows]);

  return <>
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <ChartCard title={ownersBy === "people" ? "Top owners" : "Largest repositories"} loading={loading}
        actions={<BySwitch label="Surviving lines by" value={ownersBy} onChange={setOwnersBy} />}
        subtitle={ownersBy === "repos" ? `${topRepos.length < reposBySize.length ? `Top ${topRepos.length} of ${full(reposBySize.length)} repositories` : "Every repository with lines"} · share of surviving lines` : `${topAuthors.length < summary.authors.length ? `Top ${topAuthors.length} of ${full(summary.authors.length)} identities` : "Every credited identity"} · share of surviving lines`}
        table={ownersBy === "repos" ? <DataTable rows={reposBySize} rowKey={(r) => r.id} maxHeight={400} initialSort={{ key: "lines", dir: "desc" }} empty="No surviving lines match these filters." columns={[
          { key: "repo", header: "Repository", render: (r) => r.name, sortValue: (r) => r.name },
          { key: "lines", header: "Lines", align: "right", render: (r) => full(r.totalLines), sortValue: (r) => r.totalLines },
          { key: "share", header: "Share", align: "right", render: (r) => share(r.share), sortValue: (r) => r.share },
          { key: "people", header: "People", align: "right", render: (r) => full(r.authors.length), sortValue: (r) => r.authors.length },
        ]} /> : <DataTable rows={summary.authors} rowKey={(a) => a.key} maxHeight={400} initialSort={{ key: "lines", dir: "desc" }} empty="No surviving lines match these filters." columns={[
          { key: "author", header: "Author", render: (a) => a.author, sortValue: (a) => a.author },
          { key: "lines", header: "Lines", align: "right", render: (a) => full(a.lines), sortValue: (a) => a.lines },
          { key: "share", header: "Share", align: "right", render: (a) => share(a.share), sortValue: (a) => a.share },
          { key: "account", header: "Account", render: (a) => a.matched == null ? "—" : a.matched
            ? <span title={a.githubId ? `GitHub ID ${a.githubId}` : "Login from a noreply address; no account ID yet"}>@{a.login}{a.sources.includes("manual") ? " · Manual" : " · GitHub"}</span>
            : <span className="text-ink-muted">Unmatched Git identity</span>, sortValue: (a) => a.login ?? "" },
          { key: "aliases", header: "Names / emails", render: (a) => <span className="whitespace-normal break-all text-ink-secondary">{[...a.names, ...a.emails].join(" · ")}</span> },
        ]} />}>
        <RankedBars data={ownersBy === "people" ? topAuthors.map((a) => ({ name: a.author, value: a.share * 100 })) : reposBySize.slice(0, 12).map((r) => ({ name: r.name, value: r.share * 100 }))} height={360}
          domain={[0, 100]} showAxis labelWidth={160} truncateLabels valueLabel="of surviving lines" valueFormatter={percent} />
      </ChartCard>
      <ChartCard title={concentrationBy === "repos" ? "Repository concentration" : "Personal concentration"} loading={loading}
        actions={<BySwitch label="Concentration per" value={concentrationBy} onChange={setConcentrationBy} />}
        subtitle={concentrationBy === "repos"
          ? "Highest top-owner shares · all repositories are available in the table"
          : `${topPeople.length < peopleRows.length ? `The ${topPeople.length} largest owners` : "Every owner"} · share of their lines in one repository`}
        table={concentrationBy === "people" ? <DataTable rows={peopleRows} rowKey={(r) => r.key} maxHeight={400} initialSort={{ key: "share", dir: "desc" }} empty="No surviving lines match these filters." columns={[
          { key: "author", header: "Author", render: (r) => r.name, sortValue: (r) => r.name },
          { key: "repo", header: "Top repository", render: (r) => r.topRepo, sortValue: (r) => r.topRepo },
          { key: "share", header: "Top-repository share", align: "right", render: (r) => share(r.topShare), sortValue: (r) => r.topShare },
          { key: "lines", header: "Surviving lines", align: "right", render: (r) => full(r.lines), sortValue: (r) => r.lines },
          { key: "repos", header: "Repositories", align: "right", render: (r) => full(r.repos), sortValue: (r) => r.repos },
        ]} /> : <DataTable rows={repoRows} rowKey={(r) => r.id} maxHeight={400} initialSort={{ key: "share", dir: "desc" }} columns={[
          { key: "repo", header: "Repository", render: (r) => r.name, sortValue: (r) => r.name },
          { key: "owner", header: "Top owner", render: (r) => r.topAuthor },
          { key: "share", header: "Top-owner share", align: "right", render: (r) => r.totalLines ? share(r.topShare) : "—", sortValue: (r) => r.topShare },
          { key: "lines", header: "Surviving lines", align: "right", render: (r) => full(r.totalLines), sortValue: (r) => r.totalLines },
          { key: "people", header: "People", align: "right", render: (r) => full(r.authors.length), sortValue: (r) => r.authors.length },
        ]} />}>
        <RankedBars data={(concentrationBy === "repos" ? topRepos : topPeople).map((r) => ({ name: r.name, value: r.topShare * 100 }))} height={360}
          domain={[0, 100]} showAxis labelWidth={160} truncateLabels valueLabel={concentrationBy === "repos" ? "credited to the top owner" : "of their lines in one repository"} valueFormatter={percent} />
      </ChartCard>
    </div>
    <p className="text-[12px] text-ink-muted">Co-authors each receive full credit, so author shares can add up to more than 100%. Repository concentration shows one person’s share of that repository’s surviving lines; personal concentration shows one repository’s share of that person’s.</p>
    <ChartCard title="People × repositories" loading={loading}
      subtitle={`${full(matrix.people.length)} of ${full(summary.authors.length)} identities · ${full(matrix.repos.length)} of ${full(repoRows.filter((r) => r.totalLines > 0).length)} repositories with lines · ${measure === "share" ? "colour shows share within each repository" : "colour shows credited lines"}`}
      titleAfter={<div className="flex flex-wrap gap-2">
        <Segmented ariaLabel="Heatmap measure" value={measure} onChange={setMeasure} options={[{ value: "share", label: "Share" }, { value: "lines", label: "Lines" }]} />
        <select aria-label="Heatmap size" value={limit} onChange={(e) => setLimit(e.target.value as typeof limit)} className="h-7 rounded-md border border-hairline bg-surface px-2 text-[11px] text-ink">
          <option value="12">Top 12</option><option value="24">Top 24</option><option value="all">All</option>
        </select>
      </div>}
      table={<DataTable rows={cells} rowKey={(r) => `${r.repoId}:${r.key}`} maxHeight={420} initialSort={{ key: "lines", dir: "desc" }} empty="No surviving lines match these filters." columns={[
        { key: "author", header: "Author", render: (r) => r.author, sortValue: (r) => r.author },
        { key: "repo", header: "Repository", render: (r) => r.repository, sortValue: (r) => r.repository },
        { key: "lines", header: "Lines", align: "right", render: (r) => full(r.lines), sortValue: (r) => r.lines },
        { key: "share", header: "Repository share", align: "right", render: (r) => share(r.share), sortValue: (r) => r.share },
      ]} />}>
      <HeatMatrix rowLabels={matrix.people.map((p) => p.author)} columnLabels={matrix.repos.map((r) => shortRepo(r.name))}
        values={matrix.values} cellSize={28} cellWidth={96} gap={3} maxHeight={480}
        scaleMax={measure === "share" ? 1 : undefined} legendFormatter={measure === "share" ? share : full}
        headerTooltip={(axis, index) => axis === "row" ? {
          heading: matrix.people[index].author,
          rows: [{ label: "lines across selected repositories", value: full(matrix.people[index].lines) }],
        } : {
          heading: matrix.repos[index].name,
          rows: [{ label: "surviving lines", value: full(matrix.repos[index].totalLines) }, { label: "top owner", value: matrix.repos[index].topAuthor }],
        }}
        cellTooltip={(_, row, col) => ({
          heading: `${matrix.people[row].author} · ${matrix.repos[col].name}`,
          rows: [{ label: "credited lines", value: full(matrix.cellAt(row, col)?.lines ?? 0) }, { label: "of this repository", value: share(matrix.cellAt(row, col)?.share ?? 0) }],
        })} />
    </ChartCard>
  </>;
}
