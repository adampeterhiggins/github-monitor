import { createContext, createElement, useCallback, useContext, useMemo, type ReactNode } from "react";
import { ownColor, useEntityColorStore } from "../state/entityColors";
import { ENTITY_KINDS, chartSlots, entityId, entityKey, type EntityRef } from "./entityColors";
import { useVizMode } from "./useVizPalette";

const ScopeContext = createContext<ReadonlyMap<string, number> | null>(null);

/** Settle the colours of `refs`, in order of first call. Held steady while they are the same. */
function useSlots(refs: readonly EntityRef[], seed: ReadonlyMap<string, number> | null, perKind: boolean) {
  const state = useEntityColorStore();
  const key = refs.map(entityId).join("\n");
  return useMemo(() => {
    const settle = (some: readonly EntityRef[]) =>
      chartSlots({
        refs: some,
        mode: state.mode,
        ids: state.palette.map((c) => c.id),
        own: (ref) => ownColor(state, ref),
        picked: (ref) => state.entities[ref.kind].get(entityKey(ref))?.picked != null,
        seed,
      });
    if (!perKind) return settle(refs);
    return new Map(ENTITY_KINDS.flatMap((kind) => [...settle(refs.filter((r) => r.kind === kind))]));
    // `key` stands for `refs`, which is a new array on every render.
  }, [key, state, seed, perKind]);
}

/**
 * Makes the charts inside agree on colours when the colour mode settles them per
 * chart: `refs` is what they show between them, most important first. With fixed
 * colours they agree already, and this does nothing.
 */
export function EntityColorScope({ refs, children }: { refs: readonly EntityRef[]; children: ReactNode }) {
  const fixed = useEntityColorStore((s) => s.mode === "fixed");
  const slots = useSlots(fixed ? NONE : refs, null, true);
  return createElement(ScopeContext.Provider, { value: fixed ? null : slots }, children);
}

const NONE: readonly EntityRef[] = [];

/**
 * The colours of one chart, in the current theme. `refs` is everything in it, in
 * legend order; the function returned gives the colour of any one of them.
 */
export function useEntityColors(refs: readonly EntityRef[]): (ref: EntityRef) => string {
  const slots = useSlots(refs, useContext(ScopeContext), false);
  const palette = useEntityColorStore((s) => s.palette);
  const mode = useVizMode();
  const byId = useMemo(() => new Map(palette.map((c) => [c.id, c[mode]])), [palette, mode]);
  return useCallback(
    (ref) => {
      const slot = slots.get(entityId(ref)) ?? ownColor(useEntityColorStore.getState(), ref);
      return byId.get(slot) ?? palette[0][mode];
    },
    [slots, byId, palette, mode],
  );
}
