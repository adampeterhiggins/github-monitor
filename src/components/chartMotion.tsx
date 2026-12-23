/**
 * Chart motion, in one place: every chart in the app animates through this file.
 *
 * Recharts animates by re-rendering every series on every frame. Its entrance only
 * sweeps a clip rectangle across the plot, but each frame still rebuilds each
 * series' full SVG path through React; a data change interpolates every point and
 * rebuilds them too. With a few hundred series on screen that is hundreds of
 * thousands of points per frame, and the animation drops to a handful of frames.
 *
 * Here React draws each mark once, at its final position, and the browser runs the
 * animation. Charts use this file's drop-in replacements for Recharts' pieces, so
 * none of them has to know how:
 *
 * - `ChartFrame` in place of `ResponsiveContainer`. It marks the chart for the
 *   entrances in index.css (`.chart-motion`), and draws it still when asked to or
 *   when the system asks for less motion.
 * - `Area`, `Line`, `Bar`, `Pie` and `Scatter` in place of Recharts' own, with the
 *   same props. Each turns Recharts' animation off and draws through the shapes
 *   below.
 *
 * | mark        | entrance (CSS)                       | data change                  |
 * |-------------|--------------------------------------|------------------------------|
 * | area, line  | left-to-right sweep                  | path morph (SVG `<animate>`) |
 * | bar         | grows from the zero line, per series | per-bar morph, within budget |
 * | scatter     | left-to-right sweep                  | moves straight there         |
 * | pie         | clockwise sweep from twelve o'clock  | moves straight there         |
 *
 * A bar chart too dense to draw bar by bar (bars at most a few pixels wide,
 * touching, more than can morph) is drawn a series at a time instead: each
 * series is one path with its bars' outline, which grows and morphs as bars do.
 * A daily chart split by repository would otherwise be tens of thousands of
 * elements. See `isDense`.
 *
 * A morph needs the old and new paths to have the same commands; when they do not
 * (a different number of points, say) the mark moves straight to its new shape.
 * Timings and easing match Recharts' defaults, so this looks as it did.
 *
 * `npm run check` fails if a chart imports these pieces from Recharts directly.
 */
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type SVGProps,
} from "react";
import {
  Area as RechartsArea,
  Bar as RechartsBar,
  BarChart,
  ComposedChart,
  Line as RechartsLine,
  Pie as RechartsPie,
  ResponsiveContainer,
  Scatter as RechartsScatter,
  usePlotArea,
  useXAxisScale,
  useYAxisScale,
  type ResponsiveContainerProps,
} from "recharts";
import { area, curveLinear, curveMonotoneX, curveStepAfter, line, type CurveFactory } from "d3-shape";

/** Recharts' `ease`, as an SVG spline. */
const EASE = "0.25 0.1 0.25 1";
/** Recharts' default durations. */
const CURVE_MS = 1500;
const BAR_MS = 400;
/**
 * Bars in one chart above which a data change moves them straight to their new
 * size rather than morphing them. Each morphing bar is a component with its own
 * SVG animation, and a stacked daily chart can have tens of thousands of bars.
 * Above it, bars are drawn by Recharts as usual.
 */
const BAR_MORPH_LIMIT = 1500;

/* ── The frame ──────────────────────────────────────────────────────────────── */

interface Motion {
  /** False when the chart asked to be drawn still, or the system asks for less motion. */
  on: boolean;
  /** A class on the frame, for styles scoped to this chart. */
  scope: string;
  /** Whether the chart has few enough bars for each to morph. */
  morphBars: boolean;
}

const MotionContext = createContext<Motion>({ on: false, scope: "", morphBars: false });

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** A `useId` usable in a class name or an SVG id. */
function useCssId(): string {
  return `c${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

type ChartElement = ReactElement<{
  data?: unknown[];
  layout?: "horizontal" | "vertical";
  barCategoryGap?: number | string;
  children?: ReactNode;
}>;

/**
 * How many `Bar` series `chart` holds, and how many bars they draw at most: one
 * per row each. Read from the chart element itself, so the first render knows.
 */
function barsIn(chart: ChartElement): { series: number; bars: number } {
  const series = Children.toArray(chart.props.children).filter((c) => isValidElement(c) && c.type === Bar).length;
  return { series, bars: series * (chart.props.data?.length ?? 0) };
}

/**
 * Widest a bar can be, in pixels, for its chart to be drawn a series at a time.
 * Up to here a series' outline is indistinguishable from its bars', hovering
 * included.
 */
const DENSE_BAR_PX = 4;

type BarElement = ReactElement<ComponentProps<typeof RechartsBar>>;

/**
 * Whether `chart` is a bar chart dense enough to draw a series at a time, at
 * `width` pixels wide: too many bars to morph, every one touching its
 * neighbours (no gap between categories, at most `DENSE_BAR_PX` wide) with
 * square corners, stacked into one column per row.
 */
function isDense(chart: ChartElement, width: number | null): boolean {
  if (chart.type !== BarChart || width == null) return false;
  if ((chart.props.layout ?? "horizontal") !== "horizontal") return false;
  const gap = chart.props.barCategoryGap;
  if (gap !== 0 && gap !== "0%") return false;
  const rows = chart.props.data?.length ?? 0;
  const bars = Children.toArray(chart.props.children).filter(
    (c): c is BarElement => isValidElement(c) && c.type === Bar,
  );
  if (bars.length * rows <= BAR_MORPH_LIMIT || width / rows > DENSE_BAR_PX) return false;
  const stacks = new Set(bars.map((b) => b.props.stackId));
  return (
    (bars.length === 1 || (stacks.size === 1 && !stacks.has(undefined))) &&
    bars.every((b) => isSquare(b.props.radius) && Children.count(b.props.children) === 0)
  );
}

const isSquare = (radius: unknown) =>
  radius == null || (Array.isArray(radius) ? radius.every((r) => !Number(r)) : !Number(radius));

/**
 * `chart`, a dense bar chart, with each series drawn as one path: the same chart
 * as a `ComposedChart`, whose series can be areas, with every `Bar` swapped for
 * a `DenseBars`. One empty `Bar` stays, so the x axis keeps the bars' bands.
 */
function denseChart(chart: ChartElement): ChartElement {
  let stackId: ComponentProps<typeof RechartsBar>["stackId"];
  const children = Children.map(chart.props.children, (c) => {
    if (!isValidElement(c) || c.type !== Bar) return c;
    const bar = c as BarElement;
    stackId = bar.props.stackId;
    return <DenseBars key={bar.key} {...bar.props} />;
  });
  return (
    <ComposedChart {...chart.props}>
      {children}
      <RechartsBar
        key="chart-motion-bands"
        dataKey={() => null}
        stackId={stackId}
        legendType="none"
        tooltipType="none"
        isAnimationActive={false}
      />
    </ComposedChart>
  );
}

/**
 * `ResponsiveContainer`, plus motion: the frame every chart is drawn in.
 *
 * `animate={false}` draws the chart still. Everything else is passed through to
 * `ResponsiveContainer` unchanged.
 */
export function ChartFrame({
  animate = true,
  className,
  id,
  onResize,
  children,
  ...rest
}: Omit<ResponsiveContainerProps, "children"> & { animate?: boolean; children: ChartElement }) {
  const scope = useCssId();
  const on = animate && !prefersReducedMotion();
  const { series, bars } = barsIn(children);
  const morphBars = on && bars <= BAR_MORPH_LIMIT;
  const motion = useMemo<Motion>(() => ({ on, scope, morphBars }), [on, scope, morphBars]);
  const classes = [className, on ? `chart-motion ${scope}` : null].filter(Boolean).join(" ");

  // A bar chart with too many bars to morph may be dense enough to draw a series
  // at a time, depending on its width. Measured here, before the container's
  // first measurement draws the chart, so a dense chart is never drawn bar by bar.
  const mayBeDense = children.type === BarChart && bars > BAR_MORPH_LIMIT;
  const domId = id == null ? scope : String(id);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!mayBeDense) return;
    const w = document.getElementById(domId)?.getBoundingClientRect().width;
    if (w) setWidth(Math.round(w));
  }, [mayBeDense, domId]);
  if (mayBeDense && width == null) return <div id={domId} style={{ width: rest.width, height: rest.height }} />;

  let chart = isDense(children, width) ? denseChart(children) : children;
  // One grow origin per chart, however many series it has: each is a stylesheet,
  // and every stylesheet the page adds restyles it.
  if (on && series > 0) {
    chart = cloneElement(chart, undefined, chart.props.children, <BarGrowOrigin key="chart-motion-origin" scope={scope} />);
  }
  return (
    <MotionContext.Provider value={motion}>
      <ResponsiveContainer
        {...rest}
        id={domId}
        className={classes || undefined}
        onResize={(w, h) => {
          if (mayBeDense) setWidth(Math.round(w));
          onResize?.(w, h);
        }}
      >
        {chart}
      </ResponsiveContainer>
    </MotionContext.Provider>
  );
}

/* ── Morphing paths ─────────────────────────────────────────────────────────── */

/** A path's commands with its numbers left out. Two paths can morph when these match. */
function commands(d: string): string {
  return d.replace(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi, "#").replace(/[\s,]+/g, "");
}

/** What a mark is drawing: `to`, and while it morphs there, where from and since when. */
interface Drawn {
  to: string;
  from: string | null;
  /** `performance.now()` when the morph began. */
  start: number;
}

/**
 * What each mounted mark is drawing, so its next path can morph from it.
 *
 * Kept outside the component because Recharts remounts a mark's shape whenever
 * its data changes (it keys its animation wrapper by a fresh id, even with
 * animation off), which takes component state with it. The replacement reads the
 * entry while rendering, before the old one's cleanup removes it, so an entry
 * lives exactly as long as its mark is on screen.
 *
 * Recharts can also remount a shape a second time for the same data, once the
 * axes have measured themselves. The entry carries the morph in flight so that
 * remount carries on with it rather than cutting it off.
 */
const drawn = new Map<string, Drawn>();

function nextDrawn(key: string, d: string, durationMs: number): Drawn {
  const before = drawn.get(key);
  const now = performance.now();
  if (before == null) return { to: d, from: null, start: now };
  if (before.to === d) {
    const inFlight = before.from != null && now - before.start < durationMs;
    return inFlight ? before : { to: d, from: null, start: now };
  }
  return { to: d, from: commands(before.to) === commands(d) ? before.to : null, start: now };
}

/** A `<path>` that morphs to each new `d`, from the last one drawn under `motionKey`. */
function MorphPath({
  d,
  motionKey,
  durationMs,
  ...rest
}: Omit<SVGProps<SVGPathElement>, "d"> & { d: string; motionKey: string; durationMs: number }) {
  // Adjusted during render rather than in an effect, so the frame that shows the
  // new `d` already carries the animation towards it.
  const [motion, setMotion] = useState(() => ({ ...nextDrawn(motionKey, d, durationMs), run: 0 }));
  if (motion.to !== d) setMotion({ ...nextDrawn(motionKey, d, durationMs), run: motion.run + 1 });

  useLayoutEffect(() => {
    drawn.set(motionKey, { to: motion.to, from: motion.from, start: motion.start });
    return () => {
      drawn.delete(motionKey);
    };
  }, [motion.to, motion.from, motion.start, motionKey]);

  const animate = useRef<SVGAnimateElement>(null);
  useLayoutEffect(() => {
    const el = animate.current;
    if (!el) return;
    // From when the morph began, which is earlier if this mark was remounted mid-way.
    el.beginElementAt(-(performance.now() - motion.start) / 1000);
    // Drop the finished animation, so a chart at rest carries no extra elements.
    const done = () => setMotion((m) => (m.run === motion.run ? { ...m, from: null } : m));
    el.addEventListener("endEvent", done);
    return () => el.removeEventListener("endEvent", done);
  }, [motion.run]);

  return (
    <path d={d} {...rest}>
      {motion.from != null ? (
        <animate
          key={motion.run}
          ref={animate}
          attributeName="d"
          from={motion.from}
          to={motion.to}
          dur={`${durationMs}ms`}
          begin="indefinite"
          calcMode="spline"
          keyTimes="0;1"
          keySplines={EASE}
          fill="remove"
        />
      ) : null}
    </path>
  );
}

/* ── Areas and lines ────────────────────────────────────────────────────────── */

type Point = { x?: number | null; y?: number | null };

const defined = (p: Point) => p != null && Number.isFinite(p.x) && Number.isFinite(p.y);

function curveFor(type: unknown): CurveFactory {
  if (type === "stepAfter") return curveStepAfter;
  if (type === "monotone") return curveMonotoneX;
  return curveLinear;
}

const linePath = (points: Point[], type: unknown) =>
  line<Point>().defined(defined).x((p) => p.x!).y((p) => p.y!).curve(curveFor(type))(points);

/**
 * The props Recharts hands an area or line shape that are read here. Everything
 * else it passes (event handlers, the animation flags it no longer drives) is
 * ignored.
 */
interface CurveShapeProps {
  /** The series' id, stable while it is mounted: what a morph is keyed by. */
  id?: string;
  points?: Point[];
  baseLine?: number | Point[];
  type?: unknown;
  stroke?: string;
  strokeWidth?: number | string;
  strokeOpacity?: number | string;
  strokeLinecap?: SVGProps<SVGPathElement>["strokeLinecap"];
  strokeLinejoin?: SVGProps<SVGPathElement>["strokeLinejoin"];
  fill?: string;
  fillOpacity?: number | string;
}

function AreaShape(props: CurveShapeProps) {
  const { id = "", points = [], baseLine, type, stroke, strokeWidth, strokeOpacity, strokeLinecap, strokeLinejoin, fill, fillOpacity } = props;
  if (points.length < 2) return null;
  const curve = curveFor(type);

  let fillD: string | null;
  if (Array.isArray(baseLine)) {
    const paired = points.map((p, i) => ({ p, b: baseLine[i] }));
    fillD = area<{ p: Point; b: Point }>()
      .defined((r) => defined(r.p) && r.b != null && defined(r.b))
      .x((r) => r.p.x!)
      .y1((r) => r.p.y!)
      .y0((r) => r.b.y!)
      .curve(curve)(paired);
  } else {
    fillD = area<Point>()
      .defined(defined)
      .x((p) => p.x!)
      .y1((p) => p.y!)
      .y0(typeof baseLine === "number" ? baseLine : 0)
      .curve(curve)(points);
  }
  const lineD = stroke === "none" ? null : linePath(points, type);

  return (
    <>
      {fillD ? (
        <MorphPath
          className="recharts-curve recharts-area-area"
          motionKey={`${id}:fill`}
          durationMs={CURVE_MS}
          d={fillD}
          fill={fill}
          fillOpacity={fillOpacity}
          stroke="none"
        />
      ) : null}
      {lineD ? (
        <MorphPath
          className="recharts-curve recharts-area-curve"
          motionKey={`${id}:line`}
          durationMs={CURVE_MS}
          d={lineD}
          fill="none"
          stroke={stroke}
          strokeWidth={strokeWidth}
          strokeOpacity={strokeOpacity}
          strokeLinecap={strokeLinecap}
          strokeLinejoin={strokeLinejoin}
        />
      ) : null}
    </>
  );
}

function LineShape(props: CurveShapeProps) {
  const { id = "", points = [], type, stroke, strokeWidth, strokeOpacity, strokeLinecap, strokeLinejoin } = props;
  if (points.length < 2) return null;
  const d = linePath(points, type);
  if (!d) return null;
  return (
    <MorphPath
      className="recharts-curve recharts-line-curve"
      motionKey={`${id}:line`}
      durationMs={CURVE_MS}
      d={d}
      fill="none"
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeOpacity={strokeOpacity}
      strokeLinecap={strokeLinecap}
      strokeLinejoin={strokeLinejoin}
    />
  );
}

/** Elements Recharts clones with each series' shape props. */
const AREA_SHAPE = <AreaShape />;
const LINE_SHAPE = <LineShape />;

/** Recharts' `Area`, animated by the browser. */
export function Area(props: ComponentProps<typeof RechartsArea>) {
  const motion = useContext(MotionContext);
  const id = useCssId();
  return <RechartsArea id={id} {...props} isAnimationActive={false} shape={motion.on ? AREA_SHAPE : props.shape} />;
}

/** Recharts' `Line`, animated by the browser. */
export function Line(props: ComponentProps<typeof RechartsLine>) {
  const motion = useContext(MotionContext);
  const id = useCssId();
  return <RechartsLine id={id} {...props} isAnimationActive={false} shape={motion.on ? LINE_SHAPE : props.shape} />;
}

/* ── Bars ───────────────────────────────────────────────────────────────────── */

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * A bar with rounded corners as one fixed sequence of commands, so any two bars
 * can morph into each other.
 *
 * Corners are quadratic curves rather than arcs: arcs carry flags, and a path
 * cannot morph across a flag. Radii are given as Recharts takes them (top-left,
 * top-right, bottom-right, bottom-left, for a bar of positive width and height)
 * and flip with the bar, as Recharts' do, so the data end stays rounded.
 */
function barPath(x: number, y: number, width: number, height: number, radius: unknown): string {
  const r = Array.isArray(radius) ? radius.map((v) => Number(v) || 0) : Array(4).fill(Number(radius) || 0);
  let [tl, tr, br, bl] = [r[0] ?? 0, r[1] ?? 0, r[2] ?? 0, r[3] ?? 0];
  if (height < 0) [tl, tr, br, bl] = [bl, br, tr, tl];
  if (width < 0) [tl, tr, br, bl] = [tr, tl, bl, br];
  const top = Math.min(y, y + height);
  const bottom = Math.max(y, y + height);
  const left = Math.min(x, x + width);
  const right = Math.max(x, x + width);
  const max = Math.min((right - left) / 2, (bottom - top) / 2);
  const [a, b, c, e] = [tl, tr, br, bl].map((v) => Math.max(0, Math.min(v, max)));
  return (
    `M${r2(left)},${r2(top + a)}Q${r2(left)},${r2(top)},${r2(left + a)},${r2(top)}` +
    `L${r2(right - b)},${r2(top)}Q${r2(right)},${r2(top)},${r2(right)},${r2(top + b)}` +
    `L${r2(right)},${r2(bottom - c)}Q${r2(right)},${r2(bottom)},${r2(right - c)},${r2(bottom)}` +
    `L${r2(left + e)},${r2(bottom)}Q${r2(left)},${r2(bottom)},${r2(left)},${r2(bottom - e)}Z`
  );
}

interface BarShapeProps {
  /** The series' id, set by `Bar`; with `index`, what a morph is keyed by. */
  motionId?: string;
  index?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  radius?: unknown;
  fill?: string;
  fillOpacity?: number | string;
  stroke?: string;
  cursor?: string;
  segmentGap?: boolean;
}

/** Shorter segments are drawn whole: they have no pixel to spare. */
const GAP_MIN_PX = 4;

function BarShape(props: BarShapeProps) {
  const { motionId = "", index = 0, x = 0, y = 0, width = 0, height = 0, radius, fill, fillOpacity, stroke, cursor, segmentGap } = props;
  if (!Number.isFinite(x + y + width + height) || width === 0 || height === 0) return null;
  // Off the end away from zero. A bar below the axis has a negative height and ends
  // at y + height, so there it is the height alone that gives way.
  const gap = segmentGap && Math.abs(height) >= GAP_MIN_PX ? 1 : 0;
  const d = height > 0 ? barPath(x, y + gap, width, height - gap, radius) : barPath(x, y, width, height + gap, radius);
  return (
    <MorphPath
      className="recharts-rectangle"
      motionKey={`${motionId}:${index}`}
      durationMs={BAR_MS}
      d={d}
      fill={fill}
      fillOpacity={fillOpacity}
      stroke={stroke}
      cursor={cursor}
    />
  );
}

/**
 * Where a chart's bars grow from: the zero line, in the chart's own pixels.
 * Scaling each series about zero grows a whole stack together, and negative bars
 * the other way, as Recharts' did. Columns grow up; bars on a vertical layout grow
 * across. When zero is off the axis, bars grow from the edge nearest it.
 */
function BarGrowOrigin({ scope }: { scope: string }) {
  const yScale = useYAxisScale();
  const xScale = useXAxisScale();
  const plot = usePlotArea();
  if (!plot) return null;
  const clamp = (v: number, lo: number, hi: number) => Math.round(Math.min(Math.max(v, lo), hi));
  // Only the value axis has a zero: the category axis maps 0 to nothing.
  const y0 = yScale?.(0);
  const x0 = xScale?.(0);
  let css: string | null = null;
  if (y0 != null && Number.isFinite(y0)) {
    css = `transform-origin:0 ${clamp(y0, plot.y, plot.y + plot.height)}px`;
  } else if (x0 != null && Number.isFinite(x0)) {
    css = `transform-origin:${clamp(x0, plot.x, plot.x + plot.width)}px 0;animation-name:chart-grow-x`;
  }
  if (css == null) return null;
  return <style>{`.${scope} .recharts-bar-rectangles,.${scope} .chart-dense-bars{${css}}`}</style>;
}

/**
 * Recharts' `Bar`, animated by the browser.
 *
 * `segmentGap` leaves a hairline between the segments of a stack, so two that wear
 * the same colour, or nearly, still read as two.
 */
export function Bar({ segmentGap = false, ...props }: ComponentProps<typeof RechartsBar> & { segmentGap?: boolean }) {
  const motion = useContext(MotionContext);
  const id = useCssId();
  const shape = useMemo(() => <BarShape motionId={id} segmentGap={segmentGap} />, [id, segmentGap]);
  // Over budget, bars keep Recharts' own shape: they would not morph anyway, and
  // it draws a large chart faster than a custom one.
  return <RechartsBar {...props} isAnimationActive={false} shape={motion.morphBars ? shape : props.shape} />;
}

/**
 * One series of a dense bar chart, as one path: the outline of its bars, which
 * touch, so it is their tops joined by their sides and closed along their bases.
 * Drawn from the points of a stacked `Area`, centred in the bars' bands.
 */
function DenseBarShape({
  id = "",
  points = [],
  baseLine,
  fill,
  fillOpacity,
  still,
}: {
  id?: string;
  points?: Array<Point & { value?: unknown }>;
  baseLine?: number | Point[];
  fill?: string;
  fillOpacity?: number | string;
  still?: boolean;
}) {
  if (points.length === 0) return null;
  const half = points.length > 1 ? Math.abs((points[1].x ?? 0) - (points[0].x ?? 0)) / 2 : 0;
  let lastBase = typeof baseLine === "number" ? baseLine : 0;
  const top: string[] = [];
  const bottom: string[] = [];
  points.forEach((p, i) => {
    const b = Array.isArray(baseLine) ? baseLine[i]?.y : baseLine;
    const base = b != null && Number.isFinite(b) ? b : lastBase;
    lastBase = base;
    // A row with nothing in this series is no bar. An area point still has a height
    // there under a "sign" stack, where zero joins the positive side.
    const empty = Array.isArray(p.value) && p.value[0] === p.value[1];
    const y = !empty && p.y != null && Number.isFinite(p.y) ? p.y : base;
    const x = p.x ?? 0;
    top.push(`${r2(x - half)},${r2(y)}`, `${r2(x + half)},${r2(y)}`);
    bottom.push(`${r2(x - half)},${r2(base)}`, `${r2(x + half)},${r2(base)}`);
  });
  const d = `M${top.join("L")}L${bottom.reverse().join("L")}Z`;
  const paint = { className: "recharts-curve recharts-area-area", fill, fillOpacity, stroke: "none" };
  if (still) return <path d={d} {...paint} />;
  return <MorphPath motionKey={`${id}:bars`} durationMs={BAR_MS} d={d} {...paint} />;
}

/** A `Bar` of a dense bar chart, drawn as one path. See `denseChart`. */
function DenseBars(props: ComponentProps<typeof RechartsBar>) {
  const motion = useContext(MotionContext);
  const id = useCssId();
  const shape = useMemo(() => <DenseBarShape still={!motion.on} />, [motion.on]);
  return (
    <RechartsArea
      id={id}
      className="chart-dense-bars"
      type="linear"
      dataKey={props.dataKey!}
      stackId={props.stackId}
      name={props.name == null ? undefined : String(props.name)}
      hide={props.hide}
      xAxisId={props.xAxisId}
      yAxisId={props.yAxisId}
      fill={props.fill}
      fillOpacity={props.fillOpacity ?? 1}
      stroke="none"
      dot={false}
      activeDot={false}
      legendType="rect"
      isAnimationActive={false}
      shape={shape}
    />
  );
}

/* ── Pie and scatter ────────────────────────────────────────────────────────── */

/** Recharts' `Pie`; its entrance is a CSS sweep on the frame. */
export function Pie(props: ComponentProps<typeof RechartsPie>) {
  return <RechartsPie {...props} isAnimationActive={false} />;
}

/** Recharts' `Scatter`; its entrance is a CSS sweep on the frame. */
export function Scatter(props: ComponentProps<typeof RechartsScatter>) {
  return <RechartsScatter {...props} isAnimationActive={false} />;
}
