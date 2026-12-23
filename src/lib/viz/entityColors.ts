import { ENTITY_COLORS } from "./palette";

/**
 * Which colour a repository, person or referrer wears.
 *
 * An entity is given a colour from the palette the first time it is seen and keeps
 * it, so it looks the same in every chart, under every filter and period, and next
 * month. There are more entities than colours, so some share; `assignSlots`
 * decides who. `chartSlots` then settles what one chart does with that, which
 * depends on the colour mode the user chose.
 */
export type EntityKind = "repo" | "person" | "referrer";

/**
 * An entity as the charts name it: a repository's id, a login in any casing, or a
 * referrer's host.
 */
export interface EntityRef {
  kind: EntityKind;
  key: string;
}

export const ENTITY_KINDS: readonly EntityKind[] = ["repo", "person", "referrer"];

/** Logins are case-insensitive, and GitHub reports one person in several casings. */
export function entityKey({ kind, key }: EntityRef): string {
  return kind === "person" ? key.toLowerCase() : key;
}

/** One string per entity, across kinds. */
export function entityId(ref: EntityRef): string {
  return `${ref.kind}:${entityKey(ref)}`;
}

/* ── The palette ──────────────────────────────────────────────────────────── */

export interface ChartColor {
  /** What entity_colors stores. Never reused for another colour while it is worn. */
  id: number;
  name: string;
  light: string;
  dark: string;
}

export const BUILT_IN_COLORS: readonly ChartColor[] = ENTITY_COLORS.map((c, id) => ({ id, ...c }));

export const isBuiltIn = (id: number) => id < BUILT_IN_COLORS.length;

/** An id for a new colour, clear of every built-in one, removed or not. */
export function nextColorId(colors: readonly ChartColor[]): number {
  return Math.max(BUILT_IN_COLORS.length - 1, ...colors.map((c) => c.id)) + 1;
}

/** The saved palette, or the built-in one when there is none or it cannot be read. */
export function parsePalette(json: string | null): readonly ChartColor[] {
  if (!json) return BUILT_IN_COLORS;
  try {
    const list = JSON.parse(json) as unknown;
    if (!Array.isArray(list)) return BUILT_IN_COLORS;
    const ids = new Set<number>();
    const colors = (list as Array<Partial<ChartColor> | null>).flatMap((c): ChartColor[] => {
      const hex = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/.test(v);
      if (!c || !Number.isInteger(c.id) || c.id! < 0 || ids.has(c.id!) || !hex(c.light) || !hex(c.dark)) return [];
      ids.add(c.id!);
      return [{ id: c.id!, name: String(c.name ?? "") || `Colour ${c.id}`, light: c.light, dark: c.dark }];
    });
    return colors.length > 0 ? colors : BUILT_IN_COLORS;
  } catch {
    return BUILT_IN_COLORS;
  }
}

/* ── Handing colours out ──────────────────────────────────────────────────── */

/**
 * Colours for the entities that have none yet.
 *
 * `ranked` is every known entity, busiest first. Each newcomer takes the colour it
 * would clash over least: sharing with another costs as much as the quieter of the
 * two is busy. So the busiest get colours to themselves, and when colours have to be
 * shared a busy one is paired with quiet ones rather than with its rival. Between
 * equals, the colour with fewer holders wins, then the one with quieter holders.
 */
export function assignSlots(
  existing: ReadonlyMap<string, number>,
  ranked: ReadonlyArray<{ key: string; weight: number }>,
  ids: readonly number[],
): Map<string, number> {
  const holders: number[][] = ids.map(() => []);
  const at = new Map(ids.map((id, i) => [id, i]));
  const weights = new Map(ranked.map((r) => [r.key, r.weight]));
  for (const [key, id] of existing) {
    const i = at.get(id);
    if (i != null) holders[i].push(weights.get(key) ?? 0);
  }

  const added = new Map<string, number>();
  for (const { key, weight } of ranked) {
    if (existing.has(key) || added.has(key)) continue;
    let best = 0;
    let least: readonly number[] = [Infinity];
    holders.forEach((held, i) => {
      const clash = held.reduce((sum, w) => sum + Math.min(w, weight), 0);
      const cost = [clash, held.length, held.reduce((sum, w) => sum + w, 0)];
      const differs = cost.findIndex((c, n) => c !== least[n]);
      if (differs !== -1 && cost[differs] < (least[differs] ?? Infinity)) {
        best = i;
        least = cost;
      }
    });
    added.set(key, ids[best]);
    holders[best].push(weight);
  }
  return added;
}

/**
 * A colour worked out from the key alone, for an entity with none saved: someone
 * who appears only in line ownership, or a repository synced a moment ago.
 *
 * Each colour is scored against the key and the highest wins, so adding or removing
 * one only moves the entities that gain or lose it.
 */
export function fallbackSlot(key: string, ids: readonly number[]): number {
  let best = ids[0];
  let most = -1;
  for (const id of ids) {
    let h = Math.imul(2166136261 ^ id, 16777619);
    for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    if (h >>> 0 > most) {
      most = h >>> 0;
      best = id;
    }
  }
  return best;
}

/* ── Within one chart ─────────────────────────────────────────────────────── */

/**
 * `fixed`: everyone wears their own colour, even where two in a chart share one.
 * `distinct`: the same, except that where two share, the lower-ranked one borrows a
 * colour nobody else in the chart is wearing.
 * `ranked`: colours go by the order of the legend, whoever that is.
 *
 * A colour the user chose for something is worn in every mode.
 */
export type ColorMode = "fixed" | "distinct" | "ranked";

export const COLOR_MODES: ReadonlyArray<{ value: ColorMode; label: string; title: string }> = [
  { value: "fixed", label: "Fixed", title: "Each repository and person keeps one colour in every chart. With many in a chart, some share." },
  { value: "distinct", label: "No repeats", title: "Each keeps its own colour, unless a larger one in the same chart is wearing it. Then it borrows a free one." },
  { value: "ranked", label: "By order", title: "The first in the legend takes the first colour in the palette, the second the next, and so on. Colours move when the order does." },
];

export function parseColorMode(value: string | null): ColorMode {
  return COLOR_MODES.find((m) => m.value === value)?.value ?? "fixed";
}

/**
 * The colour each entity of one chart wears, by `entityId`. `refs` is in legend
 * order, which is the order they have first call in.
 *
 * `seed` is what a wider set of charts already settled on (see EntityColorScope),
 * and stands in for an entity's own colour, so the charts of one page agree.
 */
export function chartSlots({
  refs,
  mode,
  ids,
  own,
  picked,
  seed,
}: {
  refs: readonly EntityRef[];
  mode: ColorMode;
  ids: readonly number[];
  own: (ref: EntityRef) => number;
  picked: (ref: EntityRef) => boolean;
  seed?: ReadonlyMap<string, number> | null;
}): Map<string, number> {
  const out = new Map<string, number>();
  if (mode === "fixed") {
    for (const ref of refs) out.set(entityId(ref), own(ref));
    return out;
  }

  const used = new Set<number>();
  const wear = (id: string, slot: number) => {
    out.set(id, slot);
    used.add(slot);
  };
  for (const ref of refs) if (picked(ref)) wear(entityId(ref), own(ref));

  const wanted = (ref: EntityRef) => seed?.get(entityId(ref)) ?? (mode === "distinct" ? own(ref) : undefined);
  const without: EntityRef[] = [];
  for (const ref of refs) {
    if (out.has(entityId(ref))) continue;
    const slot = wanted(ref);
    if (slot != null && !used.has(slot)) wear(entityId(ref), slot);
    else without.push(ref);
  }

  // Past the end of the palette there is nothing left to tell them apart with, so
  // they repeat: their own colour if they have one, or the palette from the top.
  const free = ids.filter((id) => !used.has(id));
  let next = 0;
  for (const ref of without) {
    const id = entityId(ref);
    if (out.has(id)) continue;
    const slot = free[next] ?? wanted(ref) ?? ids[(next - free.length) % ids.length];
    out.set(id, slot);
    next++;
  }
  return out;
}
