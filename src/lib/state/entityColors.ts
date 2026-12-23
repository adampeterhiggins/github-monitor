import { create } from "zustand";
import type Database from "@tauri-apps/plugin-sql";
import {
  clearGivenColors,
  clearPickedColors,
  ensureEntityColors,
  loadPalette,
  saveEntityColor,
  savePalette,
  type EntityColors,
} from "../db/entityColors";
import {
  BUILT_IN_COLORS,
  entityKey,
  fallbackSlot,
  parseColorMode,
  type ChartColor,
  type ColorMode,
  type EntityRef,
} from "../viz/entityColors";

const MODE_KEY = "github-monitor.colorMode";

interface EntityColorState {
  entities: EntityColors;
  /** The colours there are to give out, in order. */
  palette: readonly ChartColor[];
  mode: ColorMode;
}

/**
 * The saved colours, held in memory so every chart reads the same ones and a
 * change to one repaints them all at once. Charts read it through `useEntityColors`.
 */
export const useEntityColorStore = create<EntityColorState>(() => ({
  entities: { repo: new Map(), person: new Map(), referrer: new Map() },
  palette: BUILT_IN_COLORS,
  mode: parseColorMode(localStorage.getItem(MODE_KEY)),
}));

const { getState, setState } = useEntityColorStore;

export function setColorMode(mode: ColorMode): void {
  localStorage.setItem(MODE_KEY, mode);
  setState({ mode });
}

/** Counts the user's changes, so a slow load does not put back what one replaced. */
let changes = 0;

/** Read the saved colours, giving one to anything new. Run at startup and after a sync. */
export async function loadEntityColors(db: Database): Promise<void> {
  let seen: number;
  do {
    seen = changes;
    const palette = await loadPalette(db);
    const entities = await ensureEntityColors(db, palette);
    if (seen === changes) setState({ palette, entities });
  } while (seen !== changes);
}

/** The colour an entity goes by: chosen, given, or worked out from its name. */
export function ownColor({ entities, palette }: EntityColorState, ref: EntityRef): number {
  const key = entityKey(ref);
  const saved = entities[ref.kind].get(key);
  return saved ? saved.picked ?? saved.slot : fallbackSlot(key, palette.map((c) => c.id));
}

/** Choose an entity's colour, in every chart and for good. Null goes back to its own. */
export async function pickEntityColor(db: Database, ref: EntityRef, picked: number | null): Promise<void> {
  const state = getState();
  const key = entityKey(ref);
  const color = { slot: state.entities[ref.kind].get(key)?.slot ?? ownColor(state, ref), picked };
  changes++;
  setState({ entities: { ...state.entities, [ref.kind]: new Map(state.entities[ref.kind]).set(key, color) } });
  await saveEntityColor(db, ref.kind, key, color);
}

/**
 * Replace the palette, or restore the built-in one with null. Anything wearing a
 * colour that is gone is given another; everything else keeps the one it has.
 */
export async function changePalette(db: Database, colors: readonly ChartColor[] | null): Promise<void> {
  changes++;
  setState({ palette: colors ?? BUILT_IN_COLORS });
  await savePalette(db, colors);
  await loadEntityColors(db);
}

/** Forget every colour the user chose. */
export async function resetPickedColors(db: Database): Promise<void> {
  changes++;
  await clearPickedColors(db);
  await loadEntityColors(db);
}

/** Hand the colours out afresh by who is busiest now, leaving the chosen ones. */
export async function shareColorsOut(db: Database): Promise<void> {
  changes++;
  await clearGivenColors(db);
  await loadEntityColors(db);
}
