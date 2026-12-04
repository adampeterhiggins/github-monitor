/**
 * Chart motion the browser runs natively, in place of Recharts' JavaScript tweens.
 *
 * Recharts animates by re-rendering every series on every frame. Its entrance only
 * sweeps a clip rectangle across the plot, but each frame still rebuilds each
 * series' full SVG path through React; a data change interpolates every point and
 * rebuilds them too. With a few hundred series on screen that is hundreds of
 * thousands of points per frame, and the animation drops to a handful of frames.
 *
 * Here React draws each path once, at its final position, and the animation is
 * handed to the browser:
 *
 * - Areas and lines enter with the same left-to-right sweep, as a CSS clip-path
 *   animation on each series (`.chart-reveal` in index.css).
 * - When their data changes, each path morphs from where it was to where it is
 *   going with an SVG `<animate>` on its `d`, which the browser interpolates. That
 *   needs both paths to have the same commands; when they do not (a different
 *   number of points, say) the path moves straight to its new shape.
 * - Bars grow from the zero line, one CSS transform per series rather than one
 *   animation per bar (`.chart-grow`), since a stacked daily chart can have tens of
 *   thousands of them.
 *
 * Timings and easing match Recharts' defaults, so this looks as it did.
 */
import { useLayoutEffect, useRef, useState, type SVGProps } from "react";
import { usePlotArea, useYAxisScale } from "recharts";
import { area, curveLinear, curveMonotoneX, curveStepAfter, line, type CurveFactory } from "d3-shape";

/** Recharts' `ease`, as an SVG spline. */
const EASE = "0.25 0.1 0.25 1";
const MOTION_MS = 1500;

type Point = { x?: number | null; y?: number | null };

const defined = (p: Point) => p != null && Number.isFinite(p.x) && Number.isFinite(p.y);

function curveFor(type: unknown): CurveFactory {
  if (type === "stepAfter") return curveStepAfter;
  if (type === "monotone") return curveMonotoneX;
  return curveLinear;
}

/** A path's commands with its numbers left out. Two paths can morph when these match. */
function commands(d: string): string {
  return d.replace(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi, "#").replace(/[\s,]+/g, "");
}

/**
 * The path each mounted series is showing, so its next one can morph from it.
 *
 * Kept outside the component because Recharts remounts a series' shape whenever
 * its data changes (it keys its animation wrapper by a fresh id, even with
 * animation off), which takes component state with it. The replacement reads the
 * old path while rendering, before the old one's cleanup removes it, so an entry
 * lives exactly as long as its series is on screen.
 */
const lastPaths = new Map<string, string>();

function morphFrom(key: string | undefined, d: string): string | null {
  const before = key == null ? undefined : lastPaths.get(key);
  return before != null && before !== d && commands(before) === commands(d) ? before : null;
}

/** A `<path>` that morphs to each new `d`, from the last one drawn under `motionKey`. */
function MorphPath({
  d,
  motionKey,
  ...rest
}: Omit<SVGProps<SVGPathElement>, "d"> & { d: string; motionKey?: string }) {
  // Adjusted during render rather than in an effect, so the frame that shows the
  // new `d` already carries the animation towards it.
  const [motion, setMotion] = useState(() => ({ to: d, from: morphFrom(motionKey, d), run: 0 }));
  if (motion.to !== d) setMotion({ to: d, from: morphFrom(motionKey, d), run: motion.run + 1 });

  const animate = useRef<SVGAnimateElement>(null);
  useLayoutEffect(() => {
    if (motionKey == null) return;
    lastPaths.set(motionKey, motion.to);
    return () => {
      lastPaths.delete(motionKey);
    };
  }, [motion.to, motionKey]);

  useLayoutEffect(() => {
    const el = animate.current;
    if (!el) return;
    el.beginElement();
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
          dur={`${MOTION_MS}ms`}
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

/**
 * The props Recharts hands a custom area or line shape that this file reads.
 * Everything else it passes (event handlers, the animation flags it no longer
 * drives) is ignored.
 */
interface CurveShapeProps {
  /** The series' id, stable while the chart is mounted: what a morph is keyed by. */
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

const linePath = (points: Point[], type: unknown) =>
  line<Point>().defined(defined).x((p) => p.x!).y((p) => p.y!).curve(curveFor(type))(points);

/** `shape` for a Recharts `<Area>`: the fill and its top edge, as Recharts draws them. */
export function MotionArea(props: CurveShapeProps) {
  const { id, points = [], baseLine, type, stroke, strokeWidth, strokeOpacity, strokeLinecap, strokeLinejoin, fill, fillOpacity } = props;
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
          motionKey={id == null ? undefined : `${id}:fill`}
          d={fillD}
          fill={fill}
          fillOpacity={fillOpacity}
          stroke="none"
        />
      ) : null}
      {lineD ? (
        <MorphPath
          className="recharts-curve recharts-area-curve"
          motionKey={id == null ? undefined : `${id}:line`}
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

/** `shape` for a Recharts `<Line>`. */
export function MotionLine(props: CurveShapeProps) {
  const { id, points = [], type, stroke, strokeWidth, strokeOpacity, strokeLinecap, strokeLinejoin } = props;
  if (points.length < 2) return null;
  const d = linePath(points, type);
  if (!d) return null;
  return (
    <MorphPath
      className="recharts-curve recharts-line-curve"
      motionKey={id == null ? undefined : `${id}:line`}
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
export const MOTION_AREA = <MotionArea />;
export const MOTION_LINE = <MotionLine />;

/**
 * Where bars grow from: the zero line, in the chart's own pixels. Placed inside a
 * bar chart, it writes that origin for the `.chart-grow` animation, scoped to the
 * chart by `scope`, a class on its wrapper. Scaling each series about zero grows a
 * whole stack together, and negative bars downwards, as Recharts' did.
 */
export function BarGrowOrigin({ scope }: { scope: string }) {
  const scale = useYAxisScale();
  const plot = usePlotArea();
  if (!scale || !plot) return null;
  // Zero is off the axis when the domain does not reach it; grow from the edge
  // nearest to it instead.
  const zero = scale(0);
  const bottom = plot.y + plot.height;
  const origin = zero == null || !Number.isFinite(zero) ? bottom : Math.min(Math.max(zero, plot.y), bottom);
  return <style>{`.${scope} .recharts-bar-rectangles{transform-origin:0 ${Math.round(origin)}px}`}</style>;
}
