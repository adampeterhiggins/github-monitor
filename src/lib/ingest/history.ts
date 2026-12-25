import type Database from "@tauri-apps/plugin-sql";
import { bulkInsert, withWriteLock } from "../db";

/**
 * Reading a list back to its first record, however long that is, and knowing
 * whether it got there. Pull requests, issues and Actions runs all work this way.
 *
 * Each list is read in one of two orders:
 *  - the history walk, newest created first. A creation date never changes, so a
 *    place in the list still means the same thing after an interruption, however
 *    long, and nothing can move past it while the walk is running;
 *  - updates, back to when the stored rows were last current. That is all a
 *    repository needs once its history is complete.
 *
 * `history_state` records which of the two a repository is on. Every page is
 * stored as it arrives, with the place after it, so a long history is never held
 * in memory and an interrupted walk continues where it stopped.
 */

/** The next place to read from, or null only when there is nothing further. */
export interface HistoryPage<T> {
  nodes: T[];
  next: string | null;
}

export interface HistorySource<T> {
  repoId: number;
  /** Also `kind` in history_state. */
  table: "pull_requests" | "issues" | "workflow_runs";
  /** Every column but repo_id, the first being the key within the repository. */
  columns: readonly string[];
  values: (node: T) => unknown[];
  /** Records from `place` towards the oldest, or from the newest. */
  readHistory: (place: string | null) => Promise<HistoryPage<T>>;
  /** Records that may have changed since `sinceIso`. */
  readUpdates: (sinceIso: string, place: string | null) => Promise<HistoryPage<T>>;
  /** Whether GitHub refused the place itself, so that a walk has to start over. */
  isPlaceRefused?: (err: unknown) => boolean;
  /** Called before each step of a history walk. */
  onStep?: (step: number) => void;
}

interface HistoryState {
  complete: boolean;
  /** Every stored row is at least as current as this. */
  syncedAt: string;
  /** Where an unfinished walk continues. */
  place: string | null;
}

/** Covers clock skew and GitHub serving a page moments out of date. Rows are upserted, so repeats are harmless. */
const OVERLAP_MS = 10 * 60_000;

/**
 * Bring one list up to date, finishing its history first if that was cut short.
 * Returning at all means it is complete and current as of `startedAt`.
 *
 * `restart` reads a complete history again. An unfinished one always continues:
 * what it has read so far is part of the same walk.
 */
export async function syncHistory<T>(
  db: Database,
  source: HistorySource<T>,
  startedAt: string,
  restart: boolean,
): Promise<void> {
  const state = await loadState(db, source);

  if (state && !(restart && state.complete)) {
    // Before the rest of an unfinished walk, not after: a page GitHub keeps
    // failing to serve must not also stop new activity from arriving.
    const sinceIso = new Date(Date.parse(state.syncedAt) - OVERLAP_MS).toISOString();
    let place: string | null = null;
    do {
      const page: HistoryPage<T> = await source.readUpdates(sinceIso, place);
      await store(db, source, page.nodes, null);
      place = page.next;
    } while (place != null);
    await store(db, source, [], { ...state, syncedAt: startedAt });
    if (state.complete) return;
    try {
      return await walk(db, source, startedAt, state.place, true);
    } catch (err) {
      if (!source.isPlaceRefused?.(err)) throw err;
    }
  }

  // Re-reading a complete history leaves it complete, and its rows only as
  // current as they were, until the new walk reaches the end.
  await walk(db, source, startedAt, null, !state?.complete);
}

/** Read from `place` to the oldest record. Returning at all means the end was reached. */
async function walk<T>(
  db: Database,
  source: HistorySource<T>,
  startedAt: string,
  place: string | null,
  saveProgress: boolean,
): Promise<void> {
  for (let step = 1; ; step++) {
    source.onStep?.(step);
    const { nodes, next } = await source.readHistory(place);
    const complete = next == null;
    await store(db, source, nodes, complete || saveProgress ? { complete, syncedAt: startedAt, place: next } : null);
    if (complete) return;
    place = next;
  }
}

/** Store records, then where the walk has got to: a crash between the two only repeats the page. */
async function store<T>(
  db: Database,
  { repoId, table, columns, values }: HistorySource<T>,
  nodes: readonly T[],
  state: HistoryState | null,
): Promise<void> {
  // Serialised against the other concurrent repo writers; see ../db/index.ts.
  await withWriteLock(async () => {
    await bulkInsert(db, {
      table,
      columns: ["repo_id", ...columns],
      conflictColumns: ["repo_id", columns[0]],
      rows: nodes.map((node) => [repoId, ...values(node)]),
    });
    if (!state) return;
    await db.execute(
      `INSERT INTO history_state (repo_id, kind, complete, synced_at, place) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (repo_id, kind) DO UPDATE SET
         complete = excluded.complete, synced_at = excluded.synced_at, place = excluded.place`,
      [repoId, table, Number(state.complete), state.syncedAt, state.place],
    );
  });
}

async function loadState<T>(db: Database, { repoId, table }: HistorySource<T>): Promise<HistoryState | null> {
  const [row] = await db.select<Array<{ complete: number; synced_at: string; place: string | null }>>(
    "SELECT complete, synced_at, place FROM history_state WHERE repo_id = $1 AND kind = $2",
    [repoId, table],
  );
  return row ? { complete: Number(row.complete) === 1, syncedAt: row.synced_at, place: row.place } : null;
}
