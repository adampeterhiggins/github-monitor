import type Database from "@tauri-apps/plugin-sql";
import { BUILT_IN_COLORS, assignSlots, parsePalette, type ChartColor, type EntityKind } from "../viz/entityColors";
import { bulkInsert, getMeta, setMeta, withWriteLock } from "./index";

export interface EntityColor {
  /** The colour it was given. */
  slot: number;
  /** The one the user chose instead, if they did. */
  picked: number | null;
}

/** Saved colours, per kind, by entity key. */
export type EntityColors = Record<EntityKind, Map<string, EntityColor>>;

const PALETTE_KEY = "chart_palette";

export async function loadPalette(db: Database): Promise<readonly ChartColor[]> {
  return parsePalette(await getMeta(db, PALETTE_KEY));
}

/** Save the palette, or go back to the built-in one with null. */
export async function savePalette(db: Database, colors: readonly ChartColor[] | null): Promise<void> {
  await withWriteLock(() => setMeta(db, PALETTE_KEY, colors ? JSON.stringify(colors) : ""));
}

export async function listEntityColors(db: Database): Promise<EntityColors> {
  const rows = await db.select<Array<{ kind: EntityKind; key: string; slot: number; picked: number | null }>>(
    "SELECT kind, key, slot, picked FROM entity_colors",
  );
  const out: EntityColors = { repo: new Map(), person: new Map(), referrer: new Map() };
  for (const row of rows) {
    out[row.kind]?.set(row.key, { slot: Number(row.slot), picked: row.picked == null ? null : Number(row.picked) });
  }
  return out;
}

const COMMITS = (key: string) => `
  SELECT ${key} AS key, week AS at, commits AS n FROM contributor_weeks
  UNION ALL
  SELECT ${key} AS key, day AS at, 1 AS n FROM commit_log`;

/**
 * Every entity with any activity. Both commit sources are read, because the weekly
 * stats stop at a repository's hundred busiest people and the log may not reach as
 * far back; only the order matters, so counting a commit in both is harmless.
 */
const SOURCES: Record<EntityKind, string> = {
  repo: COMMITS("CAST(repo_id AS TEXT)"),
  person: COMMITS("LOWER(login)"),
  referrer: "SELECT referrer AS key, CAST(strftime('%s', snapshot_day) AS INTEGER) AS at, count AS n FROM traffic_referrers",
};

const YEAR_SECONDS = 365 * 86_400;

/**
 * Give every entity without a colour one, busiest first, and return them all.
 *
 * "Busiest" is over the last year, then over all time: colours are kept, so what
 * matters is who will share charts from here on, not who did years ago. Colours
 * already given out are never touched, unless the palette no longer has them.
 */
export async function ensureEntityColors(
  db: Database,
  palette: readonly ChartColor[] = BUILT_IN_COLORS,
  nowMs = Date.now(),
): Promise<EntityColors> {
  const ids = palette.map((c) => c.id);
  const known = new Set(ids);
  return withWriteLock(async () => {
    await db.execute(
      `UPDATE entity_colors SET picked = NULL WHERE picked IS NOT NULL AND picked NOT IN (${ids.map((_, i) => `$${i + 1}`).join(", ")})`,
      ids,
    );
    const colors = await listEntityColors(db);
    const since = Math.floor(nowMs / 1000) - YEAR_SECONDS;
    for (const kind of Object.keys(SOURCES) as EntityKind[]) {
      const mine = colors[kind];
      const active = await db.select<Array<{ key: string; recent: number; total: number }>>(
        `SELECT key, SUM(CASE WHEN at >= $1 THEN n ELSE 0 END) AS recent, SUM(n) AS total
         FROM (${SOURCES[kind]}) GROUP BY key ORDER BY recent DESC, total DESC, key`,
        [since],
      );
      // All-time counts only break ties between entities quiet for a year.
      const ranked = active.map((r) => ({ key: r.key, weight: Number(r.recent) + Number(r.total) / 1e6 }));
      // Whoever has lost their colour needs a new one, with activity or without.
      const worn = new Map<string, number>();
      for (const [key, c] of mine) {
        if (known.has(c.slot)) worn.set(key, c.picked ?? c.slot);
        else ranked.push({ key, weight: 0 });
      }
      const added = assignSlots(worn, ranked, ids);
      await bulkInsert(db, {
        table: "entity_colors",
        columns: ["kind", "key", "slot"],
        rows: [...added].map(([key, slot]) => [kind, key, slot]),
        conflictColumns: ["kind", "key"],
      });
      for (const [key, slot] of added) mine.set(key, { slot, picked: mine.get(key)?.picked ?? null });
    }
    return colors;
  });
}

/** Save the colour chosen for an entity, or go back to its own with a null `picked`. */
export async function saveEntityColor(db: Database, kind: EntityKind, key: string, color: EntityColor): Promise<void> {
  await withWriteLock(() =>
    db.execute(
      `INSERT INTO entity_colors (kind, key, slot, picked) VALUES ($1, $2, $3, $4)
       ON CONFLICT (kind, key) DO UPDATE SET picked = excluded.picked`,
      [kind, key, color.slot, color.picked],
    ),
  );
}

/** Forget every colour the user chose, leaving each entity the one it was given. */
export async function clearPickedColors(db: Database): Promise<void> {
  await withWriteLock(() => db.execute("UPDATE entity_colors SET picked = NULL WHERE picked IS NOT NULL"));
}

/** Take back every colour that was not chosen, for `ensureEntityColors` to hand out afresh. */
export async function clearGivenColors(db: Database): Promise<void> {
  await withWriteLock(() => db.execute("DELETE FROM entity_colors WHERE picked IS NULL"));
}
