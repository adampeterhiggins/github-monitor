import { useSyncExternalStore } from "react";

/**
 * "Now", held still for a minute at a time.
 *
 * Every page resolves its period against the current time. Read fresh on each
 * render, that time differs by a few milliseconds every time, so nothing derived
 * from it can be memoised: the range, the axis window and every chart's rows are
 * rebuilt on each render even though the buckets they describe only change at
 * midnight.
 *
 * The value is the *end* of the current minute rather than its start, so a window
 * that ends "now" still covers everything that has happened so far — rows written
 * by a sync seconds ago included.
 */

const MINUTE_MS = 60_000;

const endOfMinute = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS + MINUTE_MS - 1;

/**
 * Derived from the wall clock on every read, so a render never sees a stale
 * minute even when timers were throttled while the window was hidden. The timer
 * below only exists to re-render components that would otherwise sit idle across
 * the boundary.
 */
const getSnapshot = () => endOfMinute(Date.now());

const listeners = new Set<() => void>();
let announced = getSnapshot();
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * Tell subscribers when the minute has turned over. Cheap enough to call from
 * anywhere that knows time matters — sync progress does, so query windows keep up
 * with a long sync even if the timer is not being serviced.
 */
export function refreshNow(): void {
  const next = getSnapshot();
  if (next === announced) return;
  announced = next;
  for (const listener of [...listeners]) listener();
}

function arm(): void {
  // Just past the boundary; the floor keeps an early-firing timer from spinning.
  const delay = Math.max(250, getSnapshot() + 1 - Date.now());
  timer = setTimeout(() => {
    refreshNow();
    arm();
  }, delay);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    arm();
    document.addEventListener("visibilitychange", refreshNow);
    window.addEventListener("focus", refreshNow);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    if (timer) clearTimeout(timer);
    timer = null;
    document.removeEventListener("visibilitychange", refreshNow);
    window.removeEventListener("focus", refreshNow);
  };
}

/** The end of the current minute, in ms. Stable between minute boundaries. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, getSnapshot);
}
