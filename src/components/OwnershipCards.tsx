import { createContext, memo, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { chartBounds, type WideRow } from "../lib/agg/series";
import { isCumulative, readingUnit, type Aggregation } from "../lib/agg/reading";
import type { OwnershipPeriod } from "../lib/lineOwnership";
import {
  indexOwnershipCards, ownershipCardChart, summarizeOwnershipCards,
  type OwnershipCardChart, type OwnershipCardSummary,
} from "../lib/ownershipCards";
import type { HistoryIdentity, NormalizedRepoHistory } from "../lib/ownershipHistory";
import { measure } from "../lib/perf";
import { useApp } from "../lib/state/app";
import { BySwitch, RepoMark, useBy, type By } from "./BySwitch";
import { TimelineArea, type TimelineShape } from "./charts";
import { useLegendSelection } from "./legendSelection";
import {
  Button, Card, ChartHeight, DataTable, DropdownRow, EmptyState, ExpandButton, FilterPopover, LabeledControl, MenuButton, Modal, SaveChartButton, Segmented,
  Spinner, WhenVisible, full, type Column,
} from "./ui";

/** Cards drawn before "Show more". */
const PAGE = 24;
const CARD_HEIGHT = 110;

type CardSplit = "none" | "split";
const CARD_SPLITS: Record<By, Array<{ value: CardSplit; label: string }>> = {
  people: [{ value: "none", label: "Total" }, { value: "split", label: "By repository" }],
  repos: [{ value: "none", label: "Total" }, { value: "split", label: "By person" }],
};
const SCALES = [{ value: "shared" as const, label: "Shared scale" }, { value: "own" as const, label: "Own scale" }];
const SCALES_SHORT = [{ value: "shared" as const, label: "Shared" }, { value: "own" as const, label: "Own" }];
const SPLIT_KEY = "github-monitor.ownership.cardSplit";
const SCALE_KEY = "github-monitor.ownership.cardScale";

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;

/** The headline chart's view, which the cards follow. */
export interface OwnershipCardView {
  period: OwnershipPeriod;
  reading: Aggregation;
  rateWindow: number;
  shape: TimelineShape;
  stackMode: "stacked" | "overlaid";
  values: "total" | "share";
  /** Series a split card draws before folding the rest into Other. */
  limit: number;
  yFit: boolean;
  hideOther: boolean;
}

/** An even whole-number span, so the ticks between the bounds are whole too. */
function wholeBounds({ floor, ceiling }: { floor: number; ceiling: number }) {
  const low = Math.floor(floor);
  let high = Math.ceil(ceiling);
  if ((high - low) % 2 !== 0 && low !== 0) high += 1;
  return { floor: low, ceiling: high };
}

/**
 * Everything the cards draw, worked out above them so that the headline chart
 * and the cards can settle their colours together.
 */
export function useOwnershipCards({ histories, identity, selection, repoNames, from, to, view }: {
  histories: readonly NormalizedRepoHistory[];
  identity: HistoryIdentity;
  selection: ReadonlySet<number> | null;
  repoNames: ReadonlyMap<number, string>;
  /** First and last bucket on screen; null when nothing is. */
  from: number | null;
  to: number | null;
  view: OwnershipCardView;
}) {
  const [by, setBy] = useBy("line-cards", "people");
  const [split, setSplitState] = useState<CardSplit>(() => (localStorage.getItem(SPLIT_KEY) === "split" ? "split" : "none"));
  // Own by default: the reading starts as lines owned, where one large holding
  // would flatten every other card against a shared ceiling.
  const [scale, setScaleState] = useState<"shared" | "own">(() => (localStorage.getItem(SCALE_KEY) === "shared" ? "shared" : "own"));
  const [limit, setLimit] = useState(PAGE);
  const setSplit = useCallback((value: CardSplit) => { localStorage.setItem(SPLIT_KEY, value); setSplitState(value); }, []);
  const setScale = useCallback((value: "shared" | "own") => { localStorage.setItem(SCALE_KEY, value); setScaleState(value); }, []);

  const index = useMemo(
    () => measure("ownership:cards-index", () => indexOwnershipCards(histories, identity, selection, by, repoNames)),
    [histories, identity, selection, by, repoNames],
  );
  const window = useMemo(() => (from == null || to == null ? null : { from, to }), [from, to]);
  const summaries = useMemo(
    () => (window ? measure("ownership:cards-summary", () => summarizeOwnershipCards(index, window, view.period)) : []),
    [index, window, view.period],
  );
  const shown = useMemo(() => summaries.slice(0, limit), [summaries, limit]);

  const { period, reading, rateWindow, limit: seriesLimit, stackMode } = view;
  const charts = useMemo(() => measure("ownership:cards-charts", () => {
    if (!window) return [];
    const draw = (parts: boolean) => shown.map(({ source }) => ownershipCardChart(source, index, window, {
      period, reading: { aggregation: reading, window: rateWindow }, split: parts, limit: seriesLimit,
    }));
    if (split === "none") return draw(false);
    const built = draw(true);
    // One person (or repository) behind every card leaves nothing to split: each would
    // be that one's colour with no legend to say whose. They draw as totals instead.
    return new Set(built.flatMap((chart) => chart.keys)).size > 1 ? built : draw(false);
  }), [shown, index, window, period, reading, rateWindow, seriesLimit, split]);

  const bounds = useMemo(
    () => (scale === "shared" ? wholeBounds(chartBounds(charts, stackMode === "stacked")) : null),
    [charts, scale, stackMode],
  );
  const colorRefs = useMemo(() => charts.flatMap((chart) => chart.series.flatMap((s) => s.entity ?? [])), [charts]);
  /** Before the first commit everything is zero, so a change since then only repeats the total. */
  const fromStart = window == null || window.from <= index.firstDay;
  return { by, setBy, split, setSplit, scale, setScale, limit, setLimit, summaries, shown, charts, bounds, colorRefs, fromStart, view };
}

/**
 * The controls an expanded card shows. Through context rather than a prop: they
 * are rebuilt on every render, and only the open card should notice.
 */
const ControlsContext = createContext<ReactNode>(null);
function CardControls() {
  return <>{useContext(ControlsContext)}</>;
}

/** A signed change, carrying its direction in the sign as well as the colour. */
function Change({ value }: { value: number }) {
  if (value === 0) return <span className="text-ink-muted">0</span>;
  return <span style={{ color: value > 0 ? "var(--delta-up)" : "var(--delta-down)" }}>{value > 0 ? "+" : "−"}{full(Math.abs(value))}</span>;
}

export function OwnershipCards({ state, zoomed, loading, viewChanged, avatars, onInspect, timelineControls, yAxisControl, seriesControls, periodLabel }: {
  state: ReturnType<typeof useOwnershipCards>;
  zoomed: boolean;
  loading?: boolean;
  /** Whether the headline chart's shared options are off their defaults. */
  viewChanged: boolean;
  avatars?: ReadonlyMap<string, string>;
  onInspect?: (repoId: number) => void;
  /** The headline chart's own controls, which set the cards too. */
  timelineControls: ReactNode;
  yAxisControl: ReactNode;
  seriesControls: (unsplit: boolean) => ReactNode;
  periodLabel: (week: number) => string;
}) {
  const { by, setBy, split, setSplit, scale, setScale, limit, setLimit, summaries, shown, charts, bounds, fromStart, view } = state;
  const [showNumbers, setShowNumbers] = useState(false);
  const byRepos = by === "repos";
  const things = (n: number) => (byRepos ? (n === 1 ? "repository" : "repositories") : n === 1 ? "person" : "people");

  const controls = (
    <FilterPopover active={viewChanged || split !== "none" || scale !== "own"} width={356}>
      {timelineControls}
      <LabeledControl label="Split by">
        <Segmented ariaLabel="Split card charts" variant="bare" stretch value={split} options={CARD_SPLITS[by]} onChange={setSplit} />
      </LabeledControl>
      <LabeledControl label="Scale">
        <Segmented ariaLabel="Card y-axis scale" variant="bare" stretch value={scale} options={SCALES_SHORT} onChange={setScale} />
      </LabeledControl>
      {yAxisControl}
      {seriesControls(split === "none")}
    </FilterPopover>
  );

  const columns: Array<Column<OwnershipCardSummary>> = [
    { key: "name", header: byRepos ? "Repository" : "Person", render: (r) => r.source.name, sortValue: (r) => r.source.name },
    { key: "lines", header: "Lines", align: "right", render: (r) => full(r.lines), sortValue: (r) => r.lines },
    { key: "share", header: "Share", align: "right", render: (r) => percent(r.share), sortValue: (r) => r.share },
    ...(fromStart ? [] : [
      { key: "before", header: "At the start", align: "right" as const, render: (r: OwnershipCardSummary) => full(r.before), sortValue: (r: OwnershipCardSummary) => r.before },
      { key: "change", header: "Change", align: "right" as const, render: (r: OwnershipCardSummary) => <Change value={r.change} />, sortValue: (r: OwnershipCardSummary) => r.change },
    ]),
    { key: "held", header: byRepos ? "People" : "Repositories", align: "right", render: (r) => full(r.held), sortValue: (r) => r.held },
    {
      key: "largest", header: byRepos ? "Top owner" : "Largest repository",
      render: (r) => (r.held > 0 ? `${r.parts[0].label} · ${percent(r.lines ? r.parts[0].lines / r.lines : 0)}` : "—"),
      sortValue: (r) => (r.held > 0 ? r.parts[0].label : ""),
    },
  ];

  return <>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <BySwitch label="Ownership cards show" value={by} onChange={setBy} />
        <p className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
          {fromStart
            ? `Lines owned at the end of ${zoomed ? "the selection" : "the period"}.`
            : `Lines owned at the end of ${zoomed ? "the selection" : "the period"}, and the change since it began.`}
          {" "}Cards follow the chart above.
          {loading ? <Spinner /> : null}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Segmented ariaLabel="Card y-axis scale" value={scale} options={SCALES} onChange={setScale} />
        <Segmented ariaLabel="Split card charts" value={split} options={CARD_SPLITS[by]} onChange={setSplit} />
        <Button variant={showNumbers ? "primary" : "default"} onClick={() => setShowNumbers((v) => !v)}
          title={`Show the ${byRepos ? "people" : "repository"} breakdown under every chart`}>
          {showNumbers ? "Hide numbers" : "Numbers"}
        </Button>
      </div>
    </div>
    {summaries.length === 0 ? (
      <EmptyState title="No lines owned in this period" body="Try a longer period, or widen the repository or contributor selection." />
    ) : <>
      <ControlsContext.Provider value={controls}>
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {shown.map((summary, i) => (
            <OwnershipCard key={`${by}:${summary.source.id}`} summary={summary} rank={i + 1} chart={charts[i]} view={view}
              yMin={bounds?.floor} yMax={bounds?.ceiling} fromStart={fromStart} showNumbers={showNumbers}
              avatar={summary.source.login ? avatars?.get(summary.source.login.toLowerCase()) : undefined}
              onInspect={onInspect} periodLabel={periodLabel} />
          ))}
        </div>
      </ControlsContext.Provider>
      {summaries.length > limit ? (
        <div className="flex items-center justify-center gap-3">
          <span className="text-[12px] text-ink-secondary">Showing {full(limit)} of {full(summaries.length)} {things(summaries.length)}</span>
          <Button onClick={() => setLimit((n) => n + PAGE)}>Show more</Button>
          <Button variant="ghost" onClick={() => setLimit(summaries.length)}>Show all</Button>
        </div>
      ) : null}
      <Card>
        <h2 className="mb-2 text-[15px] font-semibold text-ink">{byRepos ? "All repositories" : "All owners"}</h2>
        {/* Keyed by side, so a sort on one does not carry to a column the other lacks. */}
        <DataTable key={by} rows={summaries} rowKey={(r) => r.source.id} maxHeight={420} initialSort={{ key: "lines", dir: "desc" }} columns={columns} />
      </Card>
    </>}
  </>;
}

const VALUE_LABELS: Record<Aggregation, (span: string) => string> = {
  cumulative: () => "lines",
  withRate: () => "lines",
  period: () => "lines",
  trend: (span) => `lines per ${span}`,
  change: (span) => `lines per ${span}`,
  growth: () => "lines",
};

/** Memoised: two dozen charts should not redraw because the page did. */
const OwnershipCard = memo(function OwnershipCard({ summary, rank, chart, view, yMin, yMax, fromStart, showNumbers, avatar, onInspect, periodLabel }: {
  summary: OwnershipCardSummary;
  rank: number;
  chart: OwnershipCardChart;
  view: OwnershipCardView;
  /** A scale shared by every card, or undefined to fit this one. */
  yMin?: number;
  yMax?: number;
  fromStart: boolean;
  showNumbers: boolean;
  avatar?: string;
  onInspect?: (repoId: number) => void;
  periodLabel: (week: number) => string;
}) {
  const { source, lines, change, share, parts, held } = summary;
  const isRepo = source.kind === "repos";
  const [expanded, setExpanded] = useState(false);
  const setSelectedRepos = useApp((s) => s.setSelectedRepos);
  const setSelectedLogins = useApp((s) => s.setSelectedLogins);
  const htmlUrl = useApp((s) => (isRepo ? s.repos.find((r) => String(r.id) === source.id)?.html_url : null))
    ?? (source.login ? `https://github.com/${encodeURIComponent(source.login)}` : undefined);
  const holding = parts.filter((part) => part.lines > 0);
  const { activeKeys, toggleKey } = useLegendSelection(chart.series);

  const graph = useMemo(() => (
    <TimelineArea
      data={chart.data as WideRow[]}
      series={chart.series}
      shape={view.shape}
      stackMode={view.stackMode}
      // A share of one series is always 100%.
      values={chart.split ? view.values : "total"}
      height={CARD_HEIGHT}
      unit={readingUnit(view.reading)}
      valueLabel={view.values === "share" && chart.split ? "of credited lines" : VALUE_LABELS[view.reading](view.period)}
      labelOf={periodLabel}
      activeKeys={activeKeys}
      onToggleKey={toggleKey}
      yMin={yMin}
      yMax={yMax}
      yFit={view.yFit && yMax == null}
      hideOther={view.hideOther}
      downsample={isCumulative(view.reading) || view.reading === "trend" ? "level" : "peak"}
    />
  ), [chart, view, periodLabel, activeKeys, toggleKey, yMin, yMax]);

  const menu = (
    <MenuButton label={`Options for ${source.name}`} width={268}>
      {(close) => (
        <div className="py-1">
          {isRepo && onInspect ? (
            <DropdownRow onClick={() => { onInspect(Number(source.id)); setExpanded(false); close(); }}>
              <span className="block truncate">Inspect this repository</span>
              <span className="block truncate text-[11px] text-ink-muted">Files, languages and line ages</span>
            </DropdownRow>
          ) : null}
          <DropdownRow
            disabled={holding.length === 0}
            onClick={() => {
              if (isRepo) setSelectedLogins(holding.map((part) => source.parts.find((p) => p.key === part.key)!.entity.key));
              else void setSelectedRepos(holding.map((part) => Number(part.key.slice("repo:".length))));
              close();
            }}
          >
            <span className="block truncate">{isRepo ? "Select everyone who owns lines in it" : "Select the repositories they own lines in"}</span>
            <span className="block truncate text-[11px] text-ink-muted">
              {isRepo ? `${full(holding.length)} ${holding.length === 1 ? "person" : "people"}` : `${full(holding.length)} ${holding.length === 1 ? "repository" : "repositories"}`}
            </span>
          </DropdownRow>
        </div>
      )}
    </MenuButton>
  );
  const others = `${full(held)} ${isRepo ? (held === 1 ? "person" : "people") : held === 1 ? "repository" : "repositories"}`;

  return (
    <Card>
      <div className="mb-2 flex items-start gap-2.5">
        {isRepo ? <span className="mt-0.5"><RepoMark size={32} /></span>
          : avatar ? <img src={avatar} alt="" width={32} height={32} className="mt-0.5 shrink-0 rounded-full" loading="lazy" />
          : <div className="mt-0.5 h-8 w-8 shrink-0 rounded-full" style={{ background: "var(--wash-strong)" }} />}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {htmlUrl
              ? <a href={htmlUrl} target="_blank" rel="noreferrer" title={source.name} className="truncate text-[13px] font-semibold text-accent hover:underline">{source.name}</a>
              : <span title={source.name} className="truncate text-[13px] font-semibold text-ink">{source.name}</span>}
            <span className="shrink-0 rounded border border-hairline-strong px-1 text-[10px] tabular text-ink-muted">#{rank}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[12px] tabular">
            <span className="text-ink">{full(lines)} {lines === 1 ? "line" : "lines"}</span>
            {fromStart ? null : <span title="Change since the period began"><Change value={change} /></span>}
            <span className="text-ink-secondary" title="Of all the selected surviving lines">{percent(share)}</span>
            <span className="text-ink-secondary">{others}</span>
          </div>
        </div>
        <SaveChartButton name={source.name} />
        <ExpandButton onClick={() => setExpanded(true)} label={`Expand ${source.name}`} />
        {menu}
      </div>
      <WhenVisible height={CARD_HEIGHT}>{graph}</WhenVisible>
      {expanded ? (
        <Modal title={source.name}
          subtitle={`#${rank} · ${full(lines)} lines, ${percent(share)} of those selected · ${others}`}
          titleAfter={<><CardControls />{menu}</>} onClose={() => setExpanded(false)}>
          {(height) => <ChartHeight value={height}>{graph}</ChartHeight>}
        </Modal>
      ) : null}
      {showNumbers ? (
        <div className="mt-3 border-t border-hairline pt-2">
          <DataTable rows={parts} maxHeight={180} rowKey={(r) => r.key} empty="No lines in this period" columns={[
            { key: "name", header: isRepo ? "Person" : "Repository", render: (r) => r.label, sortValue: (r) => r.label },
            { key: "lines", header: "Lines", align: "right", render: (r) => full(r.lines), sortValue: (r) => r.lines },
            { key: "share", header: "Share", align: "right", render: (r) => (lines ? percent(r.lines / lines) : "—"), sortValue: (r) => r.lines },
            ...(fromStart ? [] : [{ key: "change", header: "Change", align: "right" as const, render: (r: (typeof parts)[number]) => <Change value={r.change} />, sortValue: (r: (typeof parts)[number]) => r.change }]),
          ]} />
        </div>
      ) : null}
    </Card>
  );
});
