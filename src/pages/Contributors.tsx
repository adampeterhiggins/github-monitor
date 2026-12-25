import {
  createContext,
  memo,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useApp } from "../lib/state/app";
import {
  METRICS,
  metricCanBeNegative,
  metricLabel,
  metricValue,
  type ContributionMetric,
} from "../lib/agg/metrics";
import { useScope, useScopedQuery } from "../lib/hooks";
import {
  commitDailyByLogin,
  commitDailyByLoginRepo,
  commitDailyByRepo,
  commitDailyTotals,
  commitDailyPersonBreakdown,
  commitDailyRepoBreakdown,
  commitsByPerson,
  contributorRepoBreakdown,
  contributorRepoIds,
  contributorWeekBounds,
  contributorWeeklyByLogin,
  contributorRepoWeeklyAll,
  contributorWeeklyTotals,
  listContributorMeta,
  repoLabel,
  repoWeekBounds,
  weeklyByRepo,
  type LoginRepoWeekRow,
  type WeekPoint,
} from "../lib/db/queries";
import { buildStacks } from "../lib/agg/stacks";
import type { EntityRef } from "../lib/viz/entityColors";
import { EntityColorScope } from "../lib/viz/useEntityColors";
import {
  bucketLabel,
  bucketNextStart,
  bucketStart,
  chartBounds,
  rollUp,
  sliceAxisRows,
  toRollingRate,
  weekWindow,
  type Granularity,
} from "../lib/agg/series";
import {
  AGGREGATIONS as SHARED_AGGREGATIONS,
  applyReading,
  drawnSpan,
  seriesSpan,
  isAggregation,
  type Aggregation,
  type Reading,
} from "../lib/agg/reading";
import {
  DAY_SECONDS,
  WEEK_SECONDS,
  axisDaysFor,
  axisWeeksFor,
  formatDate,
  weekSpan,
} from "../lib/agg/weeks";
import { BySwitch, RepoMark, useBy, type By } from "../components/BySwitch";
import { HideInactiveToggle, useHideInactive } from "../components/HideInactive";
import { useLegendSelection } from "../components/legendSelection";
import { BackfillNotice } from "../components/BackfillNotice";
import { PrOnlyNote, PrOnlyToggle } from "../components/PrOnlyFilter";
import { PageShell } from "../components/PageShell";
import { ColorModeControl } from "../components/ColorModeControl";
import { Sparkline, TimelineArea, type TimelineShape } from "../components/charts";
import {
  Button,
  type Column,
  ChartCard,
  ChartHeight,
  Card,
  Checkbox,
  DataTable,
  Dropdown,
  DropdownRow,
  EmptyState,
  ExpandButton,
  SaveChartButton,
  FilterPopover,
  LabeledControl,
  MenuButton,
  Modal,
  Segmented,
  Slider,
  SeriesLimitSlider,
  Spinner,
  WhenVisible,
  parseSeriesLimit,
  compact,
  full,
} from "../components/ui";

type Breakdown = "none" | "contributor" | "repository";

/* Module-level so the timeline rows are not rebuilt on every render. */

/** Here the bucket size is a choice of its own, so the running total says so. */
const AGGREGATIONS = SHARED_AGGREGATIONS.map((o) =>
  o.value === "cumulative" ? { ...o, title: "Running total. The period sets how often a point is drawn" } : o,
);

const GRANULARITIES: Array<{ value: Granularity; label: string }> = [
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "quarter", label: "Quarter" },
];

const SHAPES: Array<{ value: TimelineShape; label: string }> = [
  { value: "bar", label: "Bars" },
  { value: "area", label: "Area" },
  { value: "line", label: "Line" },
];

const BREAKDOWNS: Array<{ value: Breakdown; label: string }> = [
  { value: "none", label: "None" },
  { value: "contributor", label: "Contributor" },
  { value: "repository", label: "Repository" },
];

type StackMode = "stacked" | "overlaid";
type ValueMode = "total" | "share";

const STACKINGS: Array<{ value: StackMode; label: string }> = [
  { value: "stacked", label: "Stacked" },
  { value: "overlaid", label: "Overlaid" },
];

/**
 * What the axis measures, which is a separate question from how the series share
 * the plot: stacked shares show composition, overlaid shares show whose share is
 * largest at a given point without adding bands up by eye.
 */
const VALUE_MODES: Array<{ value: ValueMode; label: string }> = [
  { value: "total", label: "Totals" },
  { value: "share", label: "Share" },
];

const SCALES: Array<{ value: "shared" | "own"; label: string }> = [
  { value: "shared", label: "Shared scale" },
  { value: "own", label: "Own scale" },
];

/** The same two, for the label chip in a popover where "scale" is already said. */
const SCALES_SHORT: Array<{ value: "shared" | "own"; label: string }> = [
  { value: "shared", label: "Shared" },
  { value: "own", label: "Own" },
];

const Y_AXES: Array<{ value: "full" | "fit"; label: string }> = [
  { value: "full", label: "Full" },
  { value: "fit", label: "Fit to data" },
];

/**
 * How each card is split, by what the cards are: a person's by repository, a
 * repository's by person. One stored choice, so switching sides keeps the split.
 */
type CardSplit = "none" | "split";
const CARD_SPLITS: Record<By, Array<{ value: CardSplit; label: string }>> = {
  people: [
    { value: "none", label: "Total" },
    { value: "split", label: "By repository" },
  ],
  repos: [
    { value: "none", label: "Total" },
    { value: "split", label: "By person" },
  ],
};

const DAY_MS = DAY_SECONDS * 1000;

/** Shared, so a card with nothing on its other side gets the same list each render. */
const NONE: Array<number | string> = [];
const NO_ROWS: ReadonlyMap<number, WeekPoint> = new Map();

/**
 * The controls an expanded card shows, handed down out of band.
 *
 * They are rebuilt on every render of the page, so as a prop they would make
 * every card look changed every time. Only an open card reads them, and through
 * context only that card re-renders when they do change.
 */
const CardControlsContext = createContext<ReactNode>(null);

function CardControls() {
  return <>{useContext(CardControlsContext)}</>;
}

/** Remember a view choice: how you read the data, not a transient action. */
function persist<T>(key: string, value: T, set: (v: T) => void) {
  localStorage.setItem(key, String(value));
  set(value);
}

/**
 * The series and rows one card draws: its split by repository or person when that
 * is on, otherwise a single series, put through the same roll-up and running
 * total as the org chart so the cards and the headline never describe time
 * differently.
 *
 * `keys` comes back with it because the caller needs the series keys to measure
 * how tall each row draws, and re-deriving them is how they drift.
 */
function buildCardChart(
  series: Array<{ key: string; label: string; slot: number | null; entity?: EntityRef }>,
  base: Array<Record<string, number>>,
  /** Running totals from before `base` begins; only read when cumulative. */
  baseline: Record<string, number> | undefined,
  split: boolean,
  granularity: Granularity,
  reading: Reading,
  axisWindow?: { fromMs: number; toMs: number } | null,
) {
  const keys = series.map((sr) => sr.key);
  const rolled = rollUp(base, keys, granularity);
  const computed = applyReading(rolled, keys, reading, baseline);
  return {
    series,
    keys,
    split,
    data: axisWindow ? sliceAxisRows(computed, axisWindow.fromMs, axisWindow.toMs, granularity) : computed,
  };
}

/**
 * Card axes label their bounds, and the trend readings average to fractions, so
 * round outwards to whole numbers with an even span: the midpoint tick between
 * them is then whole too.
 */
function wholeBounds({ floor, ceiling }: { floor: number; ceiling: number }) {
  const low = Math.floor(floor);
  let high = Math.ceil(ceiling);
  if ((high - low) % 2 !== 0 && low !== 0) high += 1;
  return { floor: low, ceiling: high };
}

/** One person or one repository, whichever the cards are showing. */
interface CardItem {
  /** Lowercased login, or the repository id as text. */
  id: string;
  kind: By;
  name: string;
  avatar: string | null;
  url: string | null;
  commits: number;
  additions: number;
  deletions: number;
  /** Derived, not stored — see `metricValue`. Held here so `card[metric]` works. */
  net: number;
}

/** What a card's rows are keyed and coloured by. */
const entityOf = (kind: By, id: string): EntityRef => ({ kind: kind === "people" ? "person" : "repo", key: id });

/** card id -> its name, and bucket -> row. */
type CardRows = Map<string, { name: string; rows: Map<number, WeekPoint> }>;

function indexRows<T extends WeekPoint>(
  rows: readonly T[] | undefined,
  idOf: (row: T) => string,
  nameOf: (row: T) => string,
): CardRows {
  const out: CardRows = new Map();
  for (const row of rows ?? []) {
    const id = idOf(row);
    let card = out.get(id);
    if (!card) {
      card = { name: nameOf(row), rows: new Map() };
      out.set(id, card);
    }
    card.rows.set(row.week, row);
  }
  return out;
}

const shortRepo = (fullName: string) => fullName.split("/").pop() ?? fullName;

export function Contributors() {
  const scope = useScope();
  const period = useApp((s) => s.period);
  const onlyPrCommits = useApp((s) => s.prOnly);
  const metric = useApp((s) => s.metric);
  const setMetric = useApp((s) => s.setMetric);
  const setPeriod = useApp((s) => s.setPeriod);
  const setSelectedRepos = useApp((s) => s.setSelectedRepos);
  const setSelectedLogins = useApp((s) => s.setSelectedLogins);
  const repos = useApp((s) => s.repos);
  const multipleOrgs = useApp((s) => s.orgs.length > 1);
  /** Whether the cards and the table under them are one per person or per repository. */
  const [by, setBy] = useBy("contributors", "people");
  const byRepos = by === "repos";
  const [limit, setLimit] = useState(24);
  /** How the org-wide chart is split. */
  const [breakdown, setBreakdown] = useState<Breakdown>("none");

  /**
   * Timeline view state. Persisted, because these are a way of reading the data
   * rather than a transient action, and re-choosing them on every visit is a chore.
   */
  const [shape, setShape] = useState<TimelineShape>(
    () => (localStorage.getItem("github-monitor.shape") as TimelineShape) || "bar",
  );
  /**
   * How several series share the plot, and what the axis measures.
   *
   * Both read through the settings they replaced, so an existing preference
   * survives: "normalised" used to be a third stacking option, and before that
   * stacking was a boolean.
   */
  const [stackMode, setStackMode] = useState<StackMode>(() => {
    const stored = localStorage.getItem("github-monitor.stackMode");
    if (stored === "overlaid") return "overlaid";
    if (stored === "stacked" || stored === "normalised") return "stacked";
    return localStorage.getItem("github-monitor.stacked") === "false" ? "overlaid" : "stacked";
  });
  const [valueMode, setValueMode] = useState<ValueMode>(() => {
    const stored = localStorage.getItem("github-monitor.valueMode") as ValueMode | null;
    if (stored) return stored;
    // The old three-way control called stacked shares "normalised". Written through
    // straight away: changing the stacking overwrites the key this reads, so a
    // migration left until later would lose the preference it was migrating.
    const migrated = localStorage.getItem("github-monitor.stackMode") === "normalised";
    localStorage.setItem("github-monitor.valueMode", migrated ? "share" : "total");
    return migrated ? "share" : "total";
  });
  const [aggregation, setAggregation] = useState<Aggregation>(() => {
    const stored = localStorage.getItem("github-monitor.reading");
    if (isAggregation(stored)) return stored;
    return localStorage.getItem("github-monitor.cumulative") === "true" ? "cumulative" : "period";
  });
  /** Trailing window for the trend readings, in buckets of the chosen period. */
  const [rateWindow, setRateWindow] = useState(() => {
    const n = Number(localStorage.getItem("github-monitor.rateWindow"));
    return Number.isInteger(n) && n >= 2 && n <= 26 ? n : 8;
  });
  const reading = useMemo<Reading>(() => ({ aggregation, window: rateWindow }), [aggregation, rateWindow]);
  const [bucket, setBucket] = useState<Granularity>(() => {
    const stored = localStorage.getItem("github-monitor.granularity");
    return stored === "day" || stored === "week" || stored === "month" || stored === "quarter"
      ? stored
      : "week";
  });
  /** Stretch the y axis to the data rather than starting at zero or 0–100%. */
  const [yAxis, setYAxis] = useState<"full" | "fit">(
    () => (localStorage.getItem("github-monitor.yAxis") === "fit" ? "fit" : "full"),
  );
  /** Leave the folded Other band undrawn; it still counts in every share and total. */
  const [hideOther, setHideOther] = useState(() => localStorage.getItem("github-monitor.hideOther") === "true");

  /** How many series a breakdown draws before folding the rest into "Other". */
  const [seriesLimit, setSeriesLimit] = useState<string>(
    () => parseSeriesLimit(localStorage.getItem("github-monitor.seriesLimit")),
  );
  const maxSeries = seriesLimit === "all" ? Number.POSITIVE_INFINITY : Number(seriesLimit);

  /** Net lines can be negative, which several defaults here assume away. */
  const signedMetric = metricCanBeNegative(metric);

  const cumulative = aggregation === "cumulative" || aggregation === "withRate";
  /**
   * Change and growth go both ways and do not add up across series — a stack of
   * growth rates, or a share of one, means nothing — so those readings always
   * overlay their series as totals. The stored preferences are left alone.
   */
  const signedReading = aggregation === "change" || aggregation === "growth";
  const drawStack: StackMode = signedReading ? "overlaid" : stackMode;
  const drawValues: ValueMode = signedReading ? "total" : valueMode;
  const unit: "count" | "rate" | "percent" = aggregation === "growth" ? "percent" : aggregation === "trend" || aggregation === "change" ? "rate" : "count";
  /**
   * Per day reads the commit log rather than the weekly stats, for every metric:
   * the log carries each commit's line counts as well as its credited accounts.
   * The reading is untouched: a cumulative day and a day on its own both need
   * that log. PR-only counts also read this source, for every metric, then roll
   * up to the chosen bucket size.
   */
  const prOnly = onlyPrCommits;
  const daily = bucket === "day" || prOnly;
  const granularity: Granularity = bucket;
  const stepped = cumulative && granularity === "day";

  /** Stable across renders of the options panel. The two choices persist apart,
   * so picking a running total no longer forgets the bucket size under it. */
  const chooseAggregation = useCallback((value: Aggregation) => {
    localStorage.setItem("github-monitor.cumulative", String(value === "cumulative" || value === "withRate"));
    localStorage.setItem("github-monitor.reading", value);
    setAggregation(value);
  }, []);
  const chooseGranularity = useCallback((value: Granularity) => {
    localStorage.setItem("github-monitor.granularity", value);
    setBucket(value);
  }, []);

  /** How every card is split. One control for all of them; stored as "repository" from when cards were only people. */
  const [cardSplit, setCardSplit] = useState<CardSplit>(
    () => (localStorage.getItem("github-monitor.cardSplit") === "repository" ? "split" : "none"),
  );
  const setSplit = (mode: CardSplit) => {
    localStorage.setItem("github-monitor.cardSplit", mode === "split" ? "repository" : "none");
    setCardSplit(mode);
  };

  /**
   * Whether the cards share one y scale. On by default: self-scaled small
   * multiples make a card with 20 commits draw the same picture as one
   * with 2,000. Off is still worth having — a shared ceiling flattens the long
   * tail, and reading the shape of one quiet card's year is a fair thing
   * to want.
   */
  const [sharedScale, setSharedScale] = useState(
    () => localStorage.getItem("github-monitor.cardScale") !== "own",
  );

  /**
   * Whether every card shows its breakdown as numbers. One control rather than one
   * per card: comparing where two people's commits went meant opening each of them
   * in turn, and the answer was never on screen at the same time.
   *
   * Not persisted, unlike the other card controls — each open card runs its own
   * query, so this is not a state to restore two dozen of on every visit.
   */
  const [showNumbers, setShowNumbers] = useState(false);
  const [hideInactive, setHideInactive] = useHideInactive();

  const queryRange = scope.dataRange;
  /**
   * The period as an x-axis window, widened to whole UTC days.
   *
   * Every bucket starts on a UTC midnight, so the instant within a day never
   * decides which buckets fall inside the window. Keyed by the day, the window —
   * and every row and chart derived from it below — holds still while the clock
   * moves, instead of being rebuilt each time the range edges forward.
   */
  const windowFromDay = Math.floor(scope.range.fromMs / DAY_MS);
  const windowToDay = Math.floor(scope.range.toMs / DAY_MS);
  const periodWindow = useMemo(
    () =>
      scope.xAxisOnly && period !== "all"
        ? { fromMs: windowFromDay * DAY_MS, toMs: (windowToDay + 1) * DAY_MS - 1 }
        : null,
    [scope.xAxisOnly, period, windowFromDay, windowToDay],
  );
  /**
   * Set only for a reading that carries earlier history into the period: a running
   * total, a trend, a change. "Each month" has nothing to carry, so it is worked
   * out over the period alone — otherwise the first and last bars would count
   * the whole of a month that is only partly selected.
   */
  const xAxisWindow = aggregation === "period" ? null : periodWindow;

  const totals = useScopedQuery(
    "contrib-totals",
    scope,
    (db) =>
      contributorWeeklyTotals(db, scope.repoIds, queryRange.fromWeek, queryRange.toWeek, scope.logins),
    { useDataRange: true },
  );

  const perLogin = useScopedQuery(
    "contrib-by-login",
    scope,
    (db) =>
      contributorWeeklyByLogin(
        db,
        scope.repoIds,
        queryRange.fromWeek,
        queryRange.toWeek,
        scope.logins,
      ),
    { useDataRange: true },
  );

  const meta = useScopedQuery("contrib-meta", scope, (db) => listContributorMeta(db), {
    staleTime: 10 * 60_000,
  });

  /**
   * Each card's whole span, for the action that jumps the period to it.
   * Unbounded by the period on screen, which is the point of it.
   */
  const personExtents = useScopedQuery(
    "contrib-extents",
    scope,
    (db) => contributorWeekBounds(db, scope.repoIds),
    { enabled: !byRepos, staleTime: 5 * 60_000 },
  );
  const repoExtents = useScopedQuery(
    "contrib-repo-extents",
    scope,
    (db) => repoWeekBounds(db, scope.repoIds),
    { enabled: byRepos, staleTime: 5 * 60_000 },
  );

  /**
   * Who has touched which repository, for the card action that selects the other
   * side. Unscoped by design — see `contributorRepoIds`.
   */
  const contributorRepos = useScopedQuery(
    "contrib-repo-ids",
    scope,
    (db) => contributorRepoIds(db),
    { staleTime: 5 * 60_000 },
  );

  /** card id -> the repositories of a person, or the people of a repository. */
  const relatedById = useMemo(() => {
    const out = new Map<string, Array<number | string>>();
    for (const row of contributorRepos.data ?? []) {
      const id = byRepos ? String(row.repo_id) : row.login.toLowerCase();
      const other = byRepos ? row.login : Number(row.repo_id);
      const list = out.get(id);
      if (list) list.push(other);
      else out.set(id, [other]);
    }
    return out;
  }, [contributorRepos.data, byRepos]);

  const spanById = useMemo(() => {
    const out = new Map<string, { from: number; to: number }>();
    const rows = byRepos
      ? (repoExtents.data ?? []).map((r) => ({ ...r, id: String(r.repo_id) }))
      : (personExtents.data ?? []).map((r) => ({ ...r, id: r.login.toLowerCase() }));
    for (const row of rows) {
      const span = weekSpan({ firstWeek: Number(row.first_week), lastWeek: Number(row.last_week) });
      if (span) out.set(row.id, span);
    }
    return out;
  }, [byRepos, repoExtents.data, personExtents.data]);

  const selectRelated = useCallback(
    (kind: By, related: Array<number | string>) =>
      kind === "people" ? void setSelectedRepos(related as number[]) : setSelectedLogins(related as string[]),
    [setSelectedRepos, setSelectedLogins],
  );

  // One query for every card's split, whichever side the cards are, fetched only when it is on.
  const cardRepoWeekly = useScopedQuery(
    "contrib-card-repo-weekly",
    scope,
    (db) =>
      contributorRepoWeeklyAll(
        db,
        scope.repoIds,
        queryRange.fromWeek,
        queryRange.toWeek,
        scope.logins,
      ),
    { enabled: scope.ready && cardSplit === "split", useDataRange: true },
  );

  // Only fetched when the headline is split by repository or the cards are
  // repositories — it is a bigger result than the plain totals.
  const needsRepos = breakdown === "repository" || byRepos;
  const byRepoWeekly = useScopedQuery(
    "contrib-by-repo-weekly",
    scope,
    (db) =>
      weeklyByRepo(db, scope.repoIds, queryRange.fromWeek, queryRange.toWeek, scope.logins),
    { enabled: scope.ready && needsRepos, useDataRange: true },
  );

  /**
   * The daily sources, used per day and for PR-only counts. Same row shapes as the
   * weekly ones above, so everything below swaps one for the other. They cover
   * exactly the period's days, not the whole weeks it falls in.
   */
  const { firstDay: fromDay, lastDay: toDay } = queryRange;
  const dailyTotals = useScopedQuery(
    "contrib-daily-totals",
    scope,
    (db) => commitDailyTotals(db, scope.repoIds, fromDay, toDay, scope.logins, prOnly),
    { enabled: scope.ready && daily, key: String(prOnly), useDataRange: true },
  );
  const dailyByLogin = useScopedQuery(
    "contrib-daily-by-login",
    scope,
    (db) => commitDailyByLogin(db, scope.repoIds, fromDay, toDay, scope.logins, prOnly),
    { enabled: scope.ready && daily, key: String(prOnly), useDataRange: true },
  );
  const dailyByRepo = useScopedQuery(
    "contrib-daily-by-repo",
    scope,
    (db) => commitDailyByRepo(db, scope.repoIds, fromDay, toDay, scope.logins, prOnly),
    { enabled: scope.ready && daily && needsRepos, key: String(prOnly), useDataRange: true },
  );
  const dailyCardRepo = useScopedQuery(
    "contrib-daily-card-repo",
    scope,
    (db) => commitDailyByLoginRepo(db, scope.repoIds, fromDay, toDay, scope.logins, prOnly),
    { enabled: scope.ready && daily && cardSplit === "split", key: String(prOnly), useDataRange: true },
  );

  const selectedRepoCount = scope.repoIds.length;

  /** Every week in range, clamped to where data starts so "All time" stays sane. */
  const fullAxisWeeks = useMemo(
    () =>
      axisWeeksFor(
        queryRange.fromWeek,
        queryRange.toWeek,
        (totals.data ?? []).map((r) => r.week),
      ),
    [queryRange.fromWeek, queryRange.toWeek, totals.data],
  );

  const fullAxisDays = useMemo(
    () => (daily ? axisDaysFor(fromDay, toDay, (dailyTotals.data ?? []).map((r) => r.week)) : []),
    [daily, fromDay, toDay, dailyTotals.data],
  );

  /** Every bucket loaded: all history in x-axis-only mode, or the selected period otherwise. */
  const loadedAxis = daily ? fullAxisDays : fullAxisWeeks;
  const bucketStep = daily ? DAY_SECONDS : WEEK_SECONDS;

  /** The buckets in the selected period, before any brush zoom. */
  const axis = useMemo(() => {
    if (!periodWindow) return loadedAxis;
    return loadedAxis.filter(
      (w) => w * 1000 <= periodWindow.toMs && (w + bucketStep) * 1000 > periodWindow.fromMs,
    );
  }, [loadedAxis, periodWindow, bucketStep]);
  /** What the charts calculate over, which is more than the period only when `xAxisWindow` is set. */
  const fullAxis = xAxisWindow ? loadedAxis : axis;

  const axisWeeks = useMemo(() => {
    if (!periodWindow) return fullAxisWeeks;
    return fullAxisWeeks.filter(
      (w) => w * 1000 <= periodWindow.toMs && (w + WEEK_SECONDS) * 1000 > periodWindow.fromMs,
    );
  }, [fullAxisWeeks, periodWindow]);

  const masterSeries = useMemo(() => {
    const rows = daily ? dailyTotals.data : totals.data;
    const byBucket = new Map(rows?.map((r) => [r.week, r]) ?? []);
    return fullAxis.map((week) => ({
      week,
      value: metricValue(byBucket.get(week), metric),
    }));
  }, [daily, dailyTotals.data, totals.data, fullAxis, metric]);

  /**
   * The org-wide chart, split by contributor or repository.
   *
   * Both are derived from data already loaded for the cards where possible — the
   * contributor split reuses `perLogin` rather than issuing a second query.
   */
  const orgStack = useMemo(() => {
    const span = seriesSpan(axis, bucketStep, aggregation, hideInactive, drawnSpan(fullAxis, xAxisWindow, granularity, reading));
    if (breakdown === "contributor") {
      return buildStacks({
        rows: (daily ? dailyByLogin.data : perLogin.data) ?? [],
        weeks: fullAxis,
        weekOf: (r) => r.week,
        keyOf: (r) => r.login.toLowerCase(),
        labelOf: (r) => r.login,
        valueOf: (r) => metricValue(r, metric),
        entity: "person",
        ...span,
        rankBy: signedMetric ? Math.abs : undefined,
        maxSeries,
      });
    }
    if (breakdown === "repository") {
      return buildStacks({
        rows: (daily ? dailyByRepo.data : byRepoWeekly.data) ?? [],
        weeks: fullAxis,
        weekOf: (r) => r.week,
        keyOf: (r) => String(r.repo_id),
        labelOf: (r) => shortRepo(r.full_name),
        valueOf: (r) => metricValue(r, metric),
        entity: "repo",
        ...span,
        rankBy: signedMetric ? Math.abs : undefined,
        maxSeries,
      });
    }
    return null;
  }, [
    breakdown,
    daily,
    perLogin.data,
    dailyByLogin.data,
    byRepoWeekly.data,
    dailyByRepo.data,
    axis,
    bucketStep,
    hideInactive,
    fullAxis,
    xAxisWindow,
    granularity,
    reading,
    metric,
    signedMetric,
    maxSeries,
  ]);

  /**
   * One dataset for the org chart whichever view is selected: the breakdown when
   * there is one, otherwise a single total series. Rolled up and accumulated last,
   * so those two controls compose with every breakdown rather than each view
   * needing its own path.
   */
  const orgChart = useMemo(() => {
    const series = orgStack
      ? orgStack.series.map((sr) => ({ key: sr.key, label: sr.label, slot: sr.slot, entity: sr.entity }))
      : [{ key: "total", label: metricLabel(metric), slot: 0 }];

    const base: Array<Record<string, number>> = orgStack
      ? orgStack.data
      : masterSeries.map((d) => ({ week: d.week, total: d.value }));

    const keys = series.map((sr) => sr.key);
    const rolled = rollUp(base, keys, granularity);
    const computed = applyReading(rolled, keys, reading);
    const slice = (rows: Array<Record<string, number>>) =>
      xAxisWindow ? sliceAxisRows(rows, xAxisWindow.fromMs, xAxisWindow.toMs, granularity) : rows;
    const rate = reading.aggregation === "withRate" ? slice(toRollingRate(rolled, keys, reading.window)) : null;
    return { series, data: slice(computed), rate };
  }, [orgStack, masterSeries, metric, granularity, reading, xAxisWindow]);

  // Keep the chart's input fixed while brushing. Recharts slices the plotted
  // rows itself, and changing the input would reset its handles and running totals.
  const lastChartIndex = orgChart.data.length - 1;
  const brushKey = JSON.stringify([
    scope.key, prOnly, granularity, orgChart.data[0]?.week, lastChartIndex,
    orgChart.data[lastChartIndex]?.week,
  ]);
  const [selection, setSelection] = useState<{
    key: string;
    startIndex: number;
    endIndex: number;
  } | null>(null);
  // Held steady between changes: the chart below is only rebuilt when one of its
  // inputs is, and a fresh object here on every render would count as one.
  const brushRange = useMemo(
    () => (selection?.key === brushKey ? selection : { startIndex: 0, endIndex: lastChartIndex }),
    [selection, brushKey, lastChartIndex],
  );
  const zoomed = brushRange.startIndex > 0 || brushRange.endIndex < lastChartIndex;

  // The chart follows the handles immediately. Delay rebuilding the cards
  // while the handles are moving, especially on dense daily histories.
  const [settledSelection, setSettledSelection] = useState(selection);
  const resetZoom = useCallback(() => {
    setSelection(null);
    setSettledSelection(null);
  }, []);
  useEffect(resetZoom, [brushKey, resetZoom]);
  useEffect(() => {
    if (selection?.key !== brushKey) return;
    // A transition, so a rebuild of every card gives way if the handles move
    // again before it is done rather than holding the drag up until it finishes.
    const timer = setTimeout(() => startTransition(() => setSettledSelection(selection)), 60);
    return () => clearTimeout(timer);
  }, [brushKey, selection]);
  const settledRange = selection?.key === brushKey && settledSelection?.key === brushKey
    ? settledSelection
    : null;
  const visibleAxis = useMemo(() => {
    if (!settledRange) return axis;
    const window = weekWindow(orgChart.data, axis, settledRange.startIndex, settledRange.endIndex);
    return window ? axis.slice(window.start, window.end + 1) : [];
  }, [axis, orgChart.data, settledRange]);
  const cardsZoomed = visibleAxis !== axis;
  const handleBrush = useCallback(({ startIndex, endIndex }: { startIndex: number; endIndex: number }) => {
    if (startIndex === 0 && endIndex === lastChartIndex) {
      resetZoom();
      return;
    }
    setSelection({ key: brushKey, startIndex, endIndex });
  }, [brushKey, lastChartIndex, resetZoom]);

  /** The commit log fills in on the next sync; until then per day has nothing to draw. */
  const dailyMissing =
    !prOnly && daily && dailyTotals.data != null && dailyTotals.data.length === 0 && (totals.data?.length ?? 0) > 0;
  /**
   * What every number on the page is counted from and over: the same source and
   * the same buckets as the charts, within the period and any zoom. The weekly
   * stats stand in for a daily log that has not been synced yet.
   */
  const countByDay = daily && !dailyMissing;
  const countAxis = dailyMissing ? axisWeeks : visibleAxis;

  /**
   * The rows behind each card, weekly and daily. Built from the query results
   * alone so that brushing does not redo it; only the windowed sums below re-run
   * on a drag.
   */
  const weeklyCards = useMemo(
    () =>
      byRepos
        ? indexRows(byRepoWeekly.data, (r) => String(r.repo_id), (r) => r.full_name)
        : indexRows(perLogin.data, (r) => r.login.toLowerCase(), (r) => r.login),
    [byRepos, byRepoWeekly.data, perLogin.data],
  );
  const dailyCards = useMemo(
    () =>
      byRepos
        ? indexRows(dailyByRepo.data, (r) => String(r.repo_id), (r) => r.full_name)
        : indexRows(dailyByLogin.data, (r) => r.login.toLowerCase(), (r) => r.login),
    [byRepos, dailyByRepo.data, dailyByLogin.data],
  );

  /**
   * Everyone who could have a card, in the period or not: committed at some point
   * to a selected repository, and within the contributor filter.
   */
  const known = useMemo(() => {
    const wanted = scope.logins ? new Set(scope.logins.map((l) => l.toLowerCase())) : null;
    const out = new Map<string, string>();
    if (byRepos) {
      for (const r of repoExtents.data ?? []) {
        const id = String(r.repo_id);
        if (wanted && !relatedById.get(id)?.some((l) => wanted.has(String(l).toLowerCase()))) continue;
        out.set(id, id);
      }
    } else {
      for (const r of personExtents.data ?? []) {
        const id = r.login.toLowerCase();
        if (!wanted || wanted.has(id)) out.set(id, r.login);
      }
    }
    return out;
  }, [byRepos, scope.logins, repoExtents.data, personExtents.data, relatedById]);

  const allCards = useMemo(() => {
    const metaByLogin = new Map(meta.data?.map((m) => [m.login.toLowerCase(), m]) ?? []);
    const repoById = new Map(repos.map((r) => [String(r.id), r]));
    const active: CardItem[] = [];
    const quiet: CardItem[] = [];
    const source = countByDay ? dailyCards : weeklyCards;
    const unseen = [...known].filter(([id]) => !source.has(id)).map(([id, name]) => [id, { name, rows: NO_ROWS }] as const);

    for (const [id, { name, rows }] of [...source, ...unseen]) {
      let seen = false;
      let commits = 0;
      let additions = 0;
      let deletions = 0;

      // Totals are summed over the visible window too, so the figures on a card
      // always describe the chart beside them — which is what makes brushing
      // useful rather than confusing.
      for (const week of countAxis) {
        const row = rows.get(week);
        if (!row) continue;
        // Not the total: additions and deletions can cancel to nothing over a
        // window that was anything but quiet.
        if (metricValue(row, metric) !== 0) seen = true;
        commits += Number(row?.commits ?? 0);
        additions += Number(row?.additions ?? 0);
        deletions += Number(row?.deletions ?? 0);
      }

      const repo = byRepos ? repoById.get(id) : undefined;
      const person = byRepos ? undefined : metaByLogin.get(id);
      (seen ? active : quiet).push({
        id,
        kind: by,
        name: byRepos ? (repo ? repoLabel(repo, multipleOrgs) : shortRepo(name)) : name,
        avatar: person?.avatar_url ?? null,
        url: (byRepos ? repo?.html_url : person?.html_url) ?? null,
        commits,
        additions,
        deletions,
        net: additions - deletions,
      });
    }

    /* Rank by the selected contribution type, as the repo-level page does, so the
       order changes with the window — which is the point. The quiet ones follow
       by name, since they have nothing to rank. */
    active.sort((a, b) => b[metric] - a[metric]);
    quiet.sort((a, b) => a.name.localeCompare(b.name));
    return { active, quiet };
  }, [by, byRepos, dailyCards, weeklyCards, known, meta.data, repos, multipleOrgs, countByDay, countAxis, metric]);
  const cards = useMemo(
    () => (hideInactive ? allCards.active : [...allCards.active, ...allCards.quiet]),
    [allCards, hideInactive],
  );

  /** Nothing has arrived yet for the side just chosen, as opposed to there being nothing. */
  const cardSource = byRepos ? (countByDay ? dailyByRepo : byRepoWeekly) : countByDay ? dailyByLogin : perLogin;
  const cardsPending = cardSource.data == null && cardSource.isFetching;

  const { activeKeys, toggleKey } = useLegendSelection(orgChart.series);

  const cardAxisWindow = useMemo(() => {
    if (!xAxisWindow || !settledRange) return xAxisWindow;
    const start = orgChart.data[settledRange.startIndex].week;
    const end = orgChart.data[settledRange.endIndex].week;
    return {
      fromMs: Math.max(start * 1000, xAxisWindow.fromMs),
      toMs: Math.min(bucketNextStart(end, granularity) * 1000 - 1, xAxisWindow.toMs),
    };
  }, [xAxisWindow, orgChart.data, settledRange, granularity]);

  /**
   * The buckets the cards actually draw, and where their running totals start.
   *
   * With an all-time calculation the query covers every day since the first
   * commit, but a card only shows the window. Materialising, stacking and rolling
   * up years of rows only to slice them off again was most of the cards' cost on a
   * long daily history, so only the buckets that survive the slice are built, and
   * everything earlier is carried in as a starting total. `cut` is the first kept
   * bucket, null when nothing comes before it.
   *
   * Kept by the same test `sliceAxisRows` applies after the roll-up, so a month or
   * quarter straddling the window's start keeps all of its weeks.
   */
  const cardBuckets = useMemo(() => {
    const all = xAxisWindow ? fullAxis : visibleAxis;
    if (!cardAxisWindow) return { buckets: all, cut: null, all };
    const keep = (w: number) => {
      const start = bucketStart(w, granularity);
      return start * 1000 <= cardAxisWindow.toMs && bucketNextStart(start, granularity) * 1000 > cardAxisWindow.fromMs;
    };
    const first = all.findIndex(keep);
    if (first === -1) return { buckets: [], cut: null, all };
    let last = first;
    while (last + 1 < all.length && keep(all[last + 1])) last++;
    return { buckets: all.slice(first, last + 1), cut: first > 0 ? all[first] : null, all };
  }, [xAxisWindow, fullAxis, visibleAxis, cardAxisWindow, granularity]);

  /** The cards that are drawn at all: the rest have totals and a table row, not a chart. */
  const shownCards = useMemo(() => cards.slice(0, limit), [cards, limit]);

  /**
   * card id -> its stacked series, by repository for a person and by person for a
   * repository. Cards past the "Show more" limit are skipped: on a large
   * organisation that is hundreds of stacks that would be built and never drawn.
   */
  const cardStacks = useMemo(() => {
    if (cardSplit !== "split") return null;
    const wanted = new Set(shownCards.map((c) => c.id));
    const personOf = (r: LoginRepoWeekRow) => r.login.toLowerCase();
    const repoOf = (r: LoginRepoWeekRow) => String(r.repo_id);
    const [cardOf, seriesOf] = byRepos ? [repoOf, personOf] : [personOf, repoOf];
    const rowsById = new Map<string, LoginRepoWeekRow[]>();
    for (const row of (daily ? dailyCardRepo.data : cardRepoWeekly.data) ?? []) {
      const id = cardOf(row);
      if (!wanted.has(id)) continue;
      const list = rowsById.get(id);
      if (list) list.push(row);
      else rowsById.set(id, [row]);
    }
    const out = new Map<string, ReturnType<typeof buildStacks>>();
    // Only a running total draws what came before the buckets on screen.
    const span = seriesSpan(visibleAxis, bucketStep, aggregation, hideInactive, drawnSpan(
      cumulative ? cardBuckets.all : cardBuckets.buckets, cardAxisWindow, granularity, reading,
    ));
    for (const [id, rows] of rowsById) {
      out.set(
        id,
        buildStacks({
          rows,
          weeks: cardBuckets.buckets,
          weekOf: (r) => r.week,
          keyOf: seriesOf,
          labelOf: (r) => (byRepos ? r.login : shortRepo(r.full_name)),
          valueOf: (r) => metricValue(r, metric),
          entity: byRepos ? "person" : "repo",
          ...span,
          rankBy: signedMetric ? Math.abs : undefined,
          maxSeries,
          baselineBefore: cumulative && cardBuckets.cut != null ? cardBuckets.cut : undefined,
        }),
      );
    }
    // With one person (or repository) behind every card there is nothing to split:
    // each would be the same bars in that one's colour, with no legend to say whose.
    // So the cards draw as totals, in their own colours, matching the chart above.
    const drawn = new Set([...out.values()].flatMap((stack) => stack.series.map((sr) => sr.key)));
    return drawn.size > 1 ? out : null;
  }, [cardSplit, byRepos, shownCards, daily, cardRepoWeekly.data, dailyCardRepo.data, cardBuckets, cardAxisWindow, visibleAxis, bucketStep, hideInactive, granularity, reading, metric, signedMetric, maxSeries, cumulative]);

  /**
   * Every visible card's chart, plus the bounds that fit all of them.
   *
   * Built here rather than inside the cards because a shared scale has to cover
   * what they actually draw: the roll-up sums weeks into bigger buckets and the
   * running total climbs the whole way, so bounds taken from raw weekly values
   * would clip the tallest card in most views.
   *
   * The floor is only ever below zero for net lines, and it has to be — an axis
   * that starts at zero draws a week that deleted 5,000 lines as nothing at all.
   */
  const cardCharts = useMemo(() => {
    const { buckets, cut, all } = cardBuckets;
    const charts = shownCards.map((c) => {
      const stack = cardStacks?.get(c.id);
      if (stack) {
        return buildCardChart(
          stack.series.map((sr) => ({ key: sr.key, label: sr.label, slot: sr.slot, entity: sr.entity })),
          stack.data,
          stack.baseline,
          true,
          granularity,
          reading,
          cardAxisWindow,
        );
      }
      const rows = (daily ? dailyCards : weeklyCards).get(c.id)?.rows;
      let before = 0;
      if (cumulative && cut != null) {
        for (const w of all) {
          if (w >= cut) break;
          before += metricValue(rows?.get(w), metric);
        }
      }
      return buildCardChart(
        // In its own colour, so a card matches its band in the chart above.
        [{ key: "value", label: metric, slot: 0, entity: entityOf(c.kind, c.id) }],
        buckets.map((week) => ({ week, value: metricValue(rows?.get(week), metric) })),
        { value: before },
        false,
        granularity,
        reading,
        cardAxisWindow,
      );
    });

    return {
      byId: new Map(shownCards.map((c, i) => [c.id, charts[i]])),
      ...wholeBounds(chartBounds(charts, drawStack !== "overlaid")),
    };
  }, [shownCards, cardStacks, cardBuckets, daily, dailyCards, weeklyCards, metric, granularity, cumulative, reading, drawStack, cardAxisWindow]);

  /**
   * What the page shows, the headline chart first and then the cards from the top:
   * who has first call on a colour when they are settled per page rather than fixed.
   */
  const colorRefs = useMemo(
    () =>
      [...(orgStack?.series ?? []), ...[...cardCharts.byId.values()].flatMap((c) => c.series)].flatMap(
        (s) => s.entity ?? [],
      ),
    [orgStack, cardCharts],
  );

  /**
   * Whether anything behind the filter button is off its default. Marks the
   * button, so a chart split by contributor never looks like a plain total.
   * Stacking is not counted on its own: it only takes effect with a breakdown,
   * which is flagged anyway.
   */
  const readingChanged = aggregation !== "period" || bucket !== "week";
  const viewChanged = breakdown !== "none" || shape !== "bar" || readingChanged || yAxis !== "full" || hideOther;

  /** Whether an "Other" band can exist: from the limit, or from who was quiet in the period. */
  const mayFold = seriesLimit !== "all" || (hideInactive && xAxisWindow != null);

  /** Reading and bucket size, shared by the headline chart and an expanded card. */
  const timelineReading = (
    <>
      <LabeledControl label="Reading">
        <Segmented<Aggregation>
          ariaLabel="Reading"
          variant="bare"
          stretch
          value={aggregation}
          onChange={chooseAggregation}
          options={AGGREGATIONS}
        />
      </LabeledControl>
      {aggregation === "trend" || aggregation === "change" || aggregation === "withRate" ? (
        <LabeledControl label="Window">
          <Slider
            ariaLabel="Trend window"
            min={2}
            max={26}
            value={rateWindow}
            format={(n) => `${n}${{ day: "d", week: "w", month: "mo", quarter: "q" }[granularity]}`}
            onChange={(n) => {
              localStorage.setItem("github-monitor.rateWindow", String(n));
              setRateWindow(n);
            }}
          />
        </LabeledControl>
      ) : null}
      <LabeledControl label="Period">
        <Segmented<Granularity>
          ariaLabel="Time period"
          variant="bare"
          stretch
          value={bucket}
          onChange={chooseGranularity}
          options={GRANULARITIES}
        />
      </LabeledControl>
    </>
  );

  /**
   * The controls a card carries when it is opened full screen.
   *
   * The cards follow the page's timeline view, so this is the headline chart's
   * options with its breakdown swapped for the two that belong to the
   * cards — how each one is split, and whether they share a scale. Cheap to build
   * once here and hand to every card: only the open one ever renders it.
   */
  const cardControls = (
    <FilterPopover active={shape !== "bar" || cardSplit !== "none" || readingChanged || yAxis !== "full" || hideOther} width={420}>
        {timelineReading}
        <Segmented<TimelineShape>
          ariaLabel="Chart shape"
          stretch
          value={shape}
          onChange={(v) => persist("github-monitor.shape", v, setShape)}
          options={SHAPES}
        />
        <LabeledControl label="Split by">
          <Segmented
            ariaLabel="Split card charts"
            variant="bare"
            stretch
            value={cardSplit}
            onChange={setSplit}
            options={CARD_SPLITS[by]}
          />
        </LabeledControl>
        <LabeledControl label="Show">
          <SeriesLimitSlider
            value={seriesLimit}
            onChange={(v) => persist("github-monitor.seriesLimit", v, setSeriesLimit)}
          />
        </LabeledControl>
        <ColorModeControl />
        <HideInactiveToggle value={hideInactive} onChange={setHideInactive} />
        <Checkbox
          checked={hideOther}
          disabled={!mayFold || cardSplit === "none"}
          onChange={(v: boolean) => persist("github-monitor.hideOther", v, setHideOther)}
          label={<span className="text-ink-secondary" title="Other stays in every share and total; it is only not drawn">Hide Other</span>}
        />
        <Segmented
          ariaLabel="Stacking"
          stretch
          // Here it is the card's own split that decides whether stacking means
          // anything, not the headline chart's breakdown.
          disabled={cardSplit === "none" || signedReading}
          value={drawStack}
          onChange={(v) => persist("github-monitor.stackMode", v, setStackMode)}
          options={STACKINGS}
        />
        <Segmented<ValueMode>
          ariaLabel="Values"
          stretch
          // A share of one series is always 100%, so this needs something to split.
          disabled={cardSplit === "none" || signedReading}
          value={drawValues}
          onChange={(v) => persist("github-monitor.valueMode", v, setValueMode)}
          options={VALUE_MODES}
        />
        <LabeledControl label="Scale">
          <Segmented
            ariaLabel="Card y-axis scale"
            variant="bare"
            stretch
            value={sharedScale ? "shared" : "own"}
            onChange={(v) =>
              persist("github-monitor.cardScale", v, (mode) => setSharedScale(mode === "shared"))
            }
            options={SCALES_SHORT}
          />
        </LabeledControl>
        <LabeledControl label="Y axis">
          <Segmented
            ariaLabel="Card y axis range"
            variant="bare"
            stretch
            value={yAxis}
            onChange={(v) => persist("github-monitor.yAxis", v, setYAxis)}
            options={Y_AXES}
          />
        </LabeledControl>
        {sharedScale && yAxis === "fit" ? (
          <p className="px-0.5 text-[11px] text-ink-muted">
            Cards on a shared scale keep one ceiling so they compare; choose Own to fit each card.
          </p>
        ) : null}
    </FilterPopover>
  );

  const tableRows = useMemo(() => {
    const buckets = new Set(visibleAxis);
    return masterSeries.filter((row) => buckets.has(row.week) && row.value !== 0);
  }, [masterSeries, visibleAxis]);
  /** From the totals rather than the cards, so it does not depend on which side they show. */
  const periodTotal = useMemo(() => {
    const byBucket = new Map(((countByDay ? dailyTotals.data : totals.data) ?? []).map((r) => [r.week, r]));
    return countAxis.reduce((a, week) => a + metricValue(byBucket.get(week), metric), 0);
  }, [countByDay, dailyTotals.data, totals.data, countAxis, metric]);
  /** For scale beside the period's own, where all of history is loaded anyway. */
  const allTimeTotal = useMemo(() => {
    if (!periodWindow) return null;
    return ((countByDay ? dailyTotals.data : totals.data) ?? []).reduce((a, r) => a + metricValue(r, metric), 0);
  }, [periodWindow, countByDay, dailyTotals.data, totals.data, metric]);
  const valueLabel =
    aggregation === "trend" || aggregation === "change"
      ? `${metricLabel(metric).toLowerCase()} per ${{ day: "day", week: "week", month: "month", quarter: "quarter" }[granularity]}`
      : metricLabel(metric).toLowerCase();

  /**
   * The headline chart as one element, rebuilt only when something it draws
   * changes. The page re-renders for plenty that the chart does not care about —
   * a popover opening, a query settling, the cards catching up with the brush —
   * and redrawing every mark each time is what made those feel slow.
   */
  const orgTimeline = useMemo(
    () => (
      <TimelineArea
        data={orgChart.data}
        series={orgChart.series}
        shape={shape}
        stepped={stepped}
        stackMode={drawStack}
        values={drawValues}
        height={260}
        valueLabel={valueLabel}
        unit={unit}
        labelOf={(week) => bucketLabel(week, granularity)}
        activeKeys={activeKeys}
        onToggleKey={toggleKey}
        withBrush={lastChartIndex > 0}
        brushRange={brushRange}
        onBrushChange={handleBrush}
        yFit={yAxis === "fit"}
        hideOther={hideOther}
      />
    ),
    [
      orgChart, shape, stepped, drawStack, drawValues, valueLabel, unit, granularity, activeKeys,
      toggleKey, lastChartIndex, brushRange, handleBrush, yAxis, hideOther,
    ],
  );

  /** One object for every card, so an unchanged view is not a changed prop. */
  const cardView = useMemo(
    () => ({
      shape, stepped, smooth: cumulative || aggregation === "trend", stackMode: drawStack, valueMode: drawValues,
      granularity, yFit: yAxis === "fit" && !sharedScale, hideOther, unit, valueLabel,
    }),
    [shape, stepped, cumulative, aggregation, drawStack, drawValues, granularity, yAxis, sharedScale, hideOther, unit, valueLabel],
  );
  const loading =
    totals.isFetching || perLogin.isFetching || (daily && (dailyTotals.isFetching || dailyByLogin.isFetching));
  const grain = { day: "day", week: "week", month: "month", quarter: "quarter" }[granularity];
  const windowLabel = `${rateWindow}-${grain} average`;
  const readingLabel = {
    cumulative: `Cumulative by ${grain}`,
    period: `Each ${grain}`,
    trend: `${metricLabel(metric)} per ${grain}, ${windowLabel}`,
    change: `Change in the ${windowLabel} over ${rateWindow} ${grain}s`,
    growth: `% change on the previous ${grain}`,
    withRate: `Cumulative by ${grain}, with the ${windowLabel} beneath`,
  }[aggregation];
  const bucketEnd = (start: number) => (start + (daily ? DAY_SECONDS : WEEK_SECONDS)) * 1000 - 1;
  const periodStart = period === "all" ? axis[0] ?? 0 : daily ? scope.range.firstDay : scope.range.fromWeek;

  return (
    <PageShell
      title="Contributors"
      userFilter="full"
      subtitle={
        <>
          Contributions per {daily ? "day" : "week"} across{" "}
          <strong className="font-medium text-ink">{full(selectedRepoCount)}</strong>{" "}
          {selectedRepoCount === 1 ? "repository" : "repositories"}, excluding merge commits
          {scope.filteredByUser ? (
            <> — filtered to {full(scope.logins?.length ?? 0)} selected contributors</>
          ) : null}
        </>
      }
      filterExtra={
        <>
          <PrOnlyToggle />
          <Dropdown label={`Contributions: ${metricLabel(metric)}`} width={180} align="left">
            {(close) => (
              <div className="py-1">
                {METRICS.map((m) => (
                  <DropdownRow
                    key={m.id}
                    selected={m.id === metric}
                    onClick={() => {
                      setMetric(m.id);
                      close();
                    }}
                  >
                    {m.label}
                  </DropdownRow>
                ))}
              </div>
            )}
          </Dropdown>
        </>
      }
    >
      <EntityColorScope refs={colorRefs}>
      <div className="flex flex-col gap-4">
        <BackfillNotice repoIds={scope.repoIds} kinds={["commits"]} />
        <PrOnlyNote />
        <ChartCard
          title={`${metricLabel(metric)} over time`}
          subtitle={
            dailyMissing
              ? "No daily commits cached yet — sync Daily commits to fill this in"
              : zoomed
                ? `${readingLabel} · ${bucketLabel(orgChart.data[brushRange.startIndex].week, granularity)} to ${bucketLabel(
                    orgChart.data[brushRange.endIndex].week, granularity,
                  )}`
                : xAxisWindow
                  ? `${readingLabel} from ${formatDate(xAxisWindow.fromMs)} to ${formatDate(xAxisWindow.toMs)}, carried on from all earlier history`
                  : `${readingLabel} from ${formatDate(periodStart * 1000)} to ${formatDate(
                      daily && axis.length > 0
                        ? bucketEnd(axis[axis.length - 1])
                        : scope.range.toWeek * 1000 + WEEK_SECONDS * 1000 - 1,
                    )}`
          }
          loading={loading}
          titleAfter={
              <FilterPopover active={viewChanged} width={420}>
                {timelineReading}
                <Segmented<TimelineShape>
                  ariaLabel="Chart shape"
                  stretch
                  value={shape}
                  onChange={(v) => persist("github-monitor.shape", v, setShape)}
                  options={SHAPES}
                />
                <LabeledControl label="Split by">
                  <Segmented<Breakdown>
                    ariaLabel="Break down"
                    variant="bare"
                    stretch
                    value={breakdown}
                    onChange={setBreakdown}
                    options={BREAKDOWNS}
                  />
                </LabeledControl>
                <LabeledControl label="Show">
                  <SeriesLimitSlider
                    value={seriesLimit}
                    onChange={(v) => persist("github-monitor.seriesLimit", v, setSeriesLimit)}
                  />
                </LabeledControl>
                <ColorModeControl />
                <HideInactiveToggle value={hideInactive} onChange={setHideInactive} />
                <Checkbox
                  checked={hideOther}
                  disabled={!mayFold || breakdown === "none"}
                  onChange={(v: boolean) => persist("github-monitor.hideOther", v, setHideOther)}
                  label={<span className="text-ink-secondary" title="Other stays in every share and total; it is only not drawn">Hide Other</span>}
                />
                <Segmented
                  ariaLabel="Stacking"
                  stretch
                  // Nothing to stack without a breakdown, but hiding the control
                  // would make the popover jump as the breakdown changes.
                  disabled={breakdown === "none" || signedReading}
                  value={drawStack}
                  onChange={(v) => persist("github-monitor.stackMode", v, setStackMode)}
                  options={STACKINGS}
                />
                <Segmented<ValueMode>
                  ariaLabel="Values"
                  stretch
                  // A share of one series is always 100%, so this needs a breakdown.
                  disabled={breakdown === "none" || signedReading}
                  value={drawValues}
                  onChange={(v) => persist("github-monitor.valueMode", v, setValueMode)}
                  options={VALUE_MODES}
                />
                <LabeledControl label="Y axis">
                  <Segmented
                    ariaLabel="Y axis range"
                    variant="bare"
                    stretch
                    value={yAxis}
                    onChange={(v) => persist("github-monitor.yAxis", v, setYAxis)}
                    options={Y_AXES}
                  />
                </LabeledControl>
              </FilterPopover>
          }
          actions={
            <>
              {zoomed ? (
                <Button
                  variant="ghost"
                  onClick={resetZoom}
                  title="Show the whole period again"
                >
                  Reset zoom
                </Button>
              ) : null}
              <span className="mr-1 text-[12px] tabular text-ink-secondary">
                {allTimeTotal != null
                  ? `${full(periodTotal)} ${zoomed ? "in selection" : "in this period"} · ${full(allTimeTotal)} all-time`
                  : `${full(periodTotal)} total`}
              </span>
            </>
          }
          table={
            <DataTable
              rows={tableRows}
              maxHeight={320}
              rowKey={(r) => r.week}
              initialSort={{ key: "week", dir: "desc" }}
              columns={[
                {
                  key: "week",
                  header: daily ? "Day" : "Week of",
                  render: (r) => formatDate(r.week * 1000),
                  sortValue: (r) => r.week,
                },
                {
                  key: "value",
                  header: metricLabel(metric),
                  align: "right",
                  render: (r) => full(r.value),
                  sortValue: (r) => r.value,
                },
              ]}
            />
          }
        >
          {orgTimeline}
          {orgChart.rate ? (
            <div className="mt-2 border-t border-hairline pt-2">
              <p className="mb-1 text-[11px] text-ink-muted">Trend · {windowLabel} per {grain}</p>
              <TimelineArea
                data={orgChart.rate}
                series={orgChart.series}
                shape="line"
                stackMode={drawStack}
                values={drawValues}
                unit="rate"
                height={120}
                valueLabel={`${valueLabel} per ${grain}`}
                labelOf={(week) => bucketLabel(week, granularity)}
                activeKeys={activeKeys}
                onToggleKey={toggleKey}
                hideOther={hideOther}
              />
            </div>
          ) : null}
        </ChartCard>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <BySwitch label="Cards show" value={by} onChange={setBy} />
            <p className="text-[12px] text-ink-secondary">
              {`Numbers and ranking cover ${
                cardsZoomed
                  ? `the selected ${full(countAxis.length)} ${countByDay ? "day" : "week"}${countAxis.length === 1 ? "" : "s"}`
                  : period === "all"
                    ? "all time"
                    : countByDay ? "the selected period" : "the weeks the selected period falls in"
              }.${xAxisWindow ? " Charts carry on from all earlier history." : ""}`}
              {cardSplit === "split" && (daily ? dailyCardRepo : cardRepoWeekly).isFetching
                ? " Loading splits…"
                : ""}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1.5">
              <HideInactiveToggle value={hideInactive} onChange={setHideInactive} count={allCards.quiet.length} />
            </span>
            <Segmented
              ariaLabel="Card y-axis scale"
              value={sharedScale ? "shared" : "own"}
              onChange={(v) =>
                persist("github-monitor.cardScale", v, (mode) =>
                  setSharedScale(mode === "shared"),
                )
              }
              options={SCALES}
            />
            <Segmented
              ariaLabel="Split card charts"
              value={cardSplit}
              onChange={setSplit}
              options={CARD_SPLITS[by]}
            />
            <Button
              variant={showNumbers ? "primary" : "default"}
              onClick={() => setShowNumbers((v) => !v)}
              title={`Show the ${byRepos ? "people" : "repository"} breakdown under every chart`}
            >
              {showNumbers ? "Hide numbers" : "Numbers"}
            </Button>
          </div>
        </div>

        {cardsPending ? (
          <div className="flex h-40 items-center justify-center gap-2 text-[12px] text-ink-muted" role="status">
            <Spinner /> Loading {byRepos ? "repositories" : "contributors"}…
          </div>
        ) : cards.length === 0 ? (
          <EmptyState
            title="No contributions in this period"
            body={
              allCards.quiet.length > 0
                ? "Try a longer period, or untick “Hide inactive” to see who was quiet."
                : "Try a longer period, or widen the repository selection."
            }
          />
        ) : (
          <>
            <CardControlsContext.Provider value={cardControls}>
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                {shownCards.map((c, i) => (
                  <CardView
                    key={`${c.kind}:${c.id}`}
                    card={c}
                    rank={i + 1}
                    metric={metric}
                    chart={cardCharts.byId.get(c.id)!}
                    yMax={sharedScale ? cardCharts.ceiling : undefined}
                    yMin={sharedScale ? cardCharts.floor : undefined}
                    repoCount={repos.length}
                    view={cardView}
                    showNumbers={showNumbers}
                    prOnly={prOnly}
                    byDay={countByDay}
                    from={countAxis[0] ?? 0}
                    to={countAxis[countAxis.length - 1] ?? -1}
                    span={spanById.get(c.id) ?? null}
                    related={relatedById.get(c.id) ?? NONE}
                    onSetPeriod={setPeriod}
                    onSelectRelated={selectRelated}
                  />
                ))}
              </div>
            </CardControlsContext.Provider>

            {cards.length > limit ? (
              <div className="flex items-center justify-center gap-3">
                <span className="text-[12px] text-ink-secondary">
                  Showing {full(limit)} of {full(cards.length)} {byRepos ? "repositories" : "contributors"}
                </span>
                <Button onClick={() => setLimit((l) => l + 24)}>Show more</Button>
                <Button variant="ghost" onClick={() => setLimit(cards.length)}>
                  Show all
                </Button>
              </div>
            ) : null}

            <Card>
              <h2 className="mb-2 text-[15px] font-semibold text-ink">
                {byRepos ? "All repositories" : "All contributors"}
              </h2>
              <DataTable
                rows={cards}
                maxHeight={420}
                rowKey={(r) => r.id}
                initialSort={{ key: metric, dir: "desc" }}
                columns={([
                  {
                    key: "name",
                    header: byRepos ? "Repository" : "Contributor",
                    render: (r) => r.name,
                    sortValue: (r) => r.name,
                  },
                  {
                    key: "commits",
                    header: "Commits",
                    align: "right",
                    render: (r) => full(r.commits),
                    sortValue: (r) => r.commits,
                  },
                  {
                    key: "additions",
                    header: "Additions",
                    align: "right",
                    render: (r) => full(r.additions),
                    sortValue: (r) => r.additions,
                  },
                  {
                    key: "deletions",
                    header: "Deletions",
                    align: "right",
                    render: (r) => full(r.deletions),
                    sortValue: (r) => r.deletions,
                  },
                  {
                    key: "net",
                    header: "Net lines",
                    align: "right",
                    // Signed, and carrying the direction in ink as well as the sign
                    // so it does not rest on colour alone.
                    render: (r) => (
                      <span
                        style={{
                          color: r.net >= 0 ? "var(--delta-up)" : "var(--delta-down)",
                        }}
                      >
                        {r.net >= 0 ? "+" : "−"}
                        {full(Math.abs(r.net))}
                      </span>
                    ),
                    sortValue: (r) => r.net,
                  },
                ] satisfies Column<CardItem>[])}
              />
            </Card>
          </>
        )}
      </div>
      </EntityColorScope>
    </PageShell>
  );
}

/**
 * Memoised, and every prop is held steady by the page when its value has not
 * changed: with two dozen cards on screen — or all of them — re-rendering each
 * one whenever the page did was most of what the page spent its time on.
 */
const CardView = memo(function CardView({
  card,
  rank,
  metric,
  chart,
  yMax,
  yMin,
  repoCount,
  view,
  showNumbers,
  prOnly,
  byDay,
  from,
  to,
  span,
  related,
  onSetPeriod,
  onSelectRelated,
}: {
  card: CardItem;
  rank: number;
  metric: ContributionMetric;
  /** Prepared by the page, which needs every card's rows to size a shared scale. */
  chart: ReturnType<typeof buildCardChart>;
  /** A shared ceiling across the cards, or undefined to self-scale. */
  yMax?: number;
  /** The matching floor, below zero only where the metric goes there. */
  yMin?: number;
  repoCount: number;
  /** The shared timeline view, so cards and the org chart never disagree. */
  view: {
    shape: TimelineShape;
    stepped: boolean;
    /** Running totals and trends thin by their level, per-period values by their peaks. */
    smooth: boolean;
    stackMode: StackMode;
    valueMode: ValueMode;
    unit: "count" | "rate" | "percent";
    valueLabel: string;
    granularity: Granularity;
    /** Only on an own-scale card: a shared ceiling is what makes cards comparable. */
    yFit: boolean;
    hideOther: boolean;
  };
  /** Set for every card at once, from the control above the grid. */
  showNumbers: boolean;
  /** Count only commits a PR introduced, as the card's chart and totals do. */
  prOnly: boolean;
  /** What the card's totals are counted from and over, so its breakdown adds up to them. */
  byDay: boolean;
  from: number;
  to: number;
  /** The period covering this card's whole history, or null if it has none. */
  span: { from: number; to: number } | null;
  /** A person's repositories or a repository's people, across the cache rather than the selection. */
  related: Array<number | string>;
  onSetPeriod: (period: "custom", custom: { from: number; to: number }) => void;
  onSelectRelated: (kind: By, related: Array<number | string>) => void;
}) {
  const scope = useScope();
  const [expanded, setExpanded] = useState(false);

  const isRepo = card.kind === "repos";
  const breakdown = useScopedQuery(
    `contrib-numbers-${card.kind}-${card.id}`,
    scope,
    async (db): Promise<Array<{ name: string; commits: number; additions: number; deletions: number }>> => {
      if (isRepo) {
        const ids = [Number(card.id)];
        const people = byDay
          ? await commitDailyPersonBreakdown(db, ids, from, to, scope.logins, prOnly)
          : await commitsByPerson(db, ids, from, to, scope.logins);
        return people.map((r) => ({ ...r, name: r.login }));
      }
      const theirs = byDay
        ? await commitDailyRepoBreakdown(db, card.id, scope.repoIds, from, to, prOnly)
        : await contributorRepoBreakdown(db, card.id, scope.repoIds, from, to);
      return theirs.map((r) => ({ ...r, name: r.full_name }));
    },
    { enabled: scope.ready && showNumbers, key: `${prOnly}:${byDay}:${from}:${to}` },
  );

  const menu = (
    <MenuButton label={`Options for ${card.name}`} width={268}>
      {(close) => (
        <div className="py-1">
          <DropdownRow
            disabled={span == null}
            onClick={() => {
              if (!span) return;
              onSetPeriod("custom", span);
              close();
            }}
          >
            <span className="block truncate">Set period to all {isRepo ? "its" : "their"} commits</span>
            <span className="block truncate text-[11px] text-ink-muted">
              {span ? `${formatDate(span.from)} – ${formatDate(span.to)}` : "No commits cached"}
            </span>
          </DropdownRow>

          <DropdownRow
            disabled={related.length === 0}
            onClick={() => {
              if (related.length === 0) return;
              onSelectRelated(card.kind, related);
              close();
            }}
          >
            <span className="block truncate">
              {isRepo ? "Select everyone who committed to it" : "Select all their repositories"}
            </span>
            <span className="block truncate text-[11px] text-ink-muted">
              {related.length === 0
                ? `No ${isRepo ? "contributors" : "repositories"} cached`
                : isRepo
                  ? `${full(related.length)} ${related.length === 1 ? "contributor" : "contributors"}`
                  : `${full(related.length)} ${related.length === 1 ? "repository" : "repositories"} with their commits`}
            </span>
          </DropdownRow>
        </div>
      )}
    </MenuButton>
  );

  /* One element for both places: shown expanded, `ChartHeight` overrides the
     height it was authored at, so there is nothing to keep in step. Kept across
     renders while what it draws is unchanged, so the card can re-render — its menu
     opening, its breakdown arriving — without redrawing the chart. */
  const { activeKeys, toggleKey } = useLegendSelection(chart.series);
  const graph = useMemo(
    () =>
      view.shape === "bar" && !chart.split ? (
        // The plain bar sparkline stays for the unbroken case: it is denser and
        // needs no legend, which matters at two dozen cards on screen.
        <Sparkline
          data={chart.data as Array<{ week: number; value: number }>}
          metricLabel={metric}
          entity={chart.series[0].entity}
          yMax={yMax}
          yMin={yMin}
          height={72}
          downsample={view.smooth ? "level" : "peak"}
        />
      ) : (
        <TimelineArea
          data={chart.data}
          series={chart.series}
          shape={view.shape}
          stepped={view.stepped}
          stackMode={view.stackMode}
          values={view.valueMode}
          height={96}
          valueLabel={view.valueLabel}
          unit={view.unit}
          labelOf={(week) => bucketLabel(week, view.granularity)}
          activeKeys={activeKeys}
          onToggleKey={toggleKey}
          yMax={yMax}
          yMin={yMin}
          yFit={view.yFit}
          hideOther={view.hideOther}
          downsample={view.smooth ? "level" : "peak"}
        />
      ),
    [chart, view, metric, yMax, yMin, activeKeys, toggleKey],
  );

  return (
    <Card>
      <div className="mb-2 flex items-start gap-2.5">
        {isRepo ? (
          <span className="mt-0.5">
            <RepoMark size={32} />
          </span>
        ) : card.avatar ? (
          <img
            src={card.avatar}
            alt=""
            width={32}
            height={32}
            className="mt-0.5 shrink-0 rounded-full"
            loading="lazy"
          />
        ) : (
          <div className="mt-0.5 h-8 w-8 shrink-0 rounded-full" style={{ background: "var(--wash-strong)" }} />
        )}

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <a
              href={card.url ?? undefined}
              target="_blank"
              rel="noreferrer"
              className="truncate text-[13px] font-semibold text-accent hover:underline"
            >
              {card.name}
            </a>
            <span className="shrink-0 rounded border border-hairline-strong px-1 text-[10px] tabular text-ink-muted">
              #{rank}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[12px] tabular">
            <span className="text-ink">{full(card.commits)} commits</span>
            {/* Delta cues wear status ink and are labelled, never color alone. */}
            <span style={{ color: "var(--delta-up)" }}>{full(card.additions)} ++</span>
            <span style={{ color: "var(--delta-down)" }}>{full(card.deletions)} --</span>
          </div>
        </div>

        <SaveChartButton name={card.name} />
        <ExpandButton onClick={() => setExpanded(true)} label={`Expand ${card.name}`} />

        {menu}
      </div>

      {/* Only the chart waits: the name and totals above it are cheap, and showing
          them straight away keeps the page's layout and ranking readable at once. */}
      <WhenVisible height={view.shape === "bar" && !chart.split ? 72 : 96}>{graph}</WhenVisible>

      {expanded ? (
        <Modal
          title={card.name}
          subtitle={`#${rank} · ${full(card.commits)} commits, ${full(card.additions)} added and ${full(card.deletions)} deleted`}
          titleAfter={
            <>
              <CardControls />
              {menu}
            </>
          }
          onClose={() => setExpanded(false)}
        >
          {(height) => <ChartHeight value={height}>{graph}</ChartHeight>}
        </Modal>
      ) : null}

      {showNumbers ? (
        <div className="mt-3 border-t border-hairline pt-2">
          <DataTable
            rows={breakdown.data ?? []}
            maxHeight={180}
            empty={breakdown.isFetching ? "Loading…" : "No commits in this selection"}
            rowKey={(r) => r.name}
            columns={[
              {
                key: "name",
                header: isRepo ? "Contributor" : `Repository (of ${full(repoCount)})`,
                render: (r) => r.name,
              },
              {
                key: "commits",
                header: "Commits",
                align: "right",
                render: (r) => compact(Number(r.commits)),
                sortValue: (r) => Number(r.commits),
              },
              {
                key: "net",
                header: "Net lines",
                align: "right",
                render: (r) => {
                  const net = Number(r.additions) - Number(r.deletions);
                  return (
                    <span style={{ color: net >= 0 ? "var(--delta-up)" : "var(--delta-down)" }}>
                      {net >= 0 ? "+" : "−"}
                      {compact(Math.abs(net))}
                    </span>
                  );
                },
                sortValue: (r) => Number(r.additions) - Number(r.deletions),
              },
            ]}
          />
        </div>
      ) : null}
    </Card>
  );
});
