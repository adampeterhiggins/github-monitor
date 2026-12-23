import { useCallback, useEffect, useState } from "react";

/**
 * Which series of one chart are picked out in its legend. Empty means all of them.
 *
 * The first click isolates, later clicks build a set. From nothing selected,
 * clicking picks that one series out — which is what you want nine times in ten,
 * and the reason it is not "hide the thing I clicked". After that a click adds an
 * unselected series or removes a selected one, and emptying the set returns to
 * everything, the state it started in.
 *
 * The selection is kept to series that still exist. A different split, a lower
 * limit folding the tail into "Other" or a narrower period can each drop one, and
 * a key left behind is unreachable: it is not in the legend, so nothing can be
 * clicked to remove it. Changes that leave the keys alone keep the selection.
 */
export function useLegendSelection(series: ReadonlyArray<{ key: string }>): {
  activeKeys: Set<string>;
  toggleKey: (key: string) => void;
} {
  const [activeKeys, setActiveKeys] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setActiveKeys((prev) => {
      if (prev.size === 0) return prev;
      const present = new Set(series.map((s) => s.key));
      const next = new Set([...prev].filter((k) => present.has(k)));
      // Same identity when nothing was stale, or this would re-render forever.
      return next.size === prev.size ? prev : next;
    });
  }, [series]);

  const toggleKey = useCallback(
    (key: string) =>
      setActiveKeys((prev) => {
        if (prev.size === 0) return new Set([key]);
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      }),
    [],
  );

  return { activeKeys, toggleKey };
}
