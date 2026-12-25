import type Database from "@tauri-apps/plugin-sql";
import { dayKey, resolvePeriod, type PeriodId, type ResolvedRange } from "./agg/weeks";
import type { Logins, RepoRow } from "./db/queries";

/**
 * The slice of data a page describes, worked out without React so the pages and
 * the agent tools (src/lib/agent) can only ever mean the same thing by it.
 */
export interface Scope {
  db: Database | null;
  repoIds: number[];
  /** Null when unfiltered, so queries add no clause at all. */
  logins: Logins;
  /** True when a contributor filter is active. */
  filteredByUser: boolean;
  /** True when the period only filters chart x-axes without narrowing calculations. */
  xAxisOnly: boolean;
  range: ResolvedRange;
  /**
   * The date range used for data queries when calculations stay across all
   * history (`xAxisOnly`), or `range` otherwise.
   */
  dataRange: ResolvedRange;
  fromIso: string;
  toIso: string;
  fromDay: string;
  toDay: string;
  dataFromDay: string;
  dataToDay: string;
  /** False when there is nothing to query — no db, or no repositories selected. */
  ready: boolean;
  /** Stable cache key for the current slice. */
  key: string;
  /** Stable cache key for `dataRange` queries — unchanged when only the x-axis window moves. */
  dataKey: string;
}

export interface ScopeInput {
  db: Database | null;
  repoIds: readonly number[];
  selectedLogins: readonly string[];
  period: PeriodId;
  customFrom: number | null;
  customTo: number | null;
  xAxisOnly: boolean;
  nowMs: number;
}

export function buildScope({ db, repoIds, selectedLogins, period, customFrom, customTo, xAxisOnly, nowMs }: ScopeInput): Scope {
  const now = new Date(nowMs);
  const range = resolvePeriod(period, {
    now,
    customFrom: customFrom ?? undefined,
    customTo: customTo ?? undefined,
  });
  const dataRange = xAxisOnly ? resolvePeriod("all", { now }) : range;

  // Sorted so selection order never invalidates the cache.
  const sortedRepos = [...repoIds].sort((a, b) => a - b);
  const sortedLogins = [...selectedLogins].sort((a, b) => a.localeCompare(b));
  const logins = sortedLogins.length > 0 ? sortedLogins : null;
  const entityKey = `${sortedRepos.join(",")}:${sortedLogins.join(",")}`;
  const periodKey = `${period}:${customFrom ?? ""}:${customTo ?? ""}:${xAxisOnly ? "axis" : "data"}`;

  return {
    db,
    repoIds: sortedRepos,
    logins,
    filteredByUser: logins != null,
    xAxisOnly,
    range,
    dataRange,
    fromIso: new Date(range.fromMs).toISOString(),
    toIso: new Date(range.toMs).toISOString(),
    fromDay: dayKey(range.fromMs),
    toDay: dayKey(range.toMs),
    dataFromDay: dayKey(dataRange.fromMs),
    dataToDay: dayKey(dataRange.toMs),
    ready: db != null && sortedRepos.length > 0,
    key: `${periodKey}:${entityKey}`,
    dataKey: xAxisOnly ? `all:::${entityKey}` : `${period}:${customFrom ?? ""}:${customTo ?? ""}:${entityKey}`,
  };
}

/**
 * Repositories in organisations the organisation filter leaves switched on. The
 * filter only exists with several organisations, so with one it never hides
 * anything — otherwise removing the others could strand a hidden last one.
 */
export function orgVisibleRepos(repos: RepoRow[], orgCount: number, hiddenOrgs: readonly string[]): RepoRow[] {
  if (orgCount < 2 || hiddenOrgs.length === 0) return repos;
  const hidden = new Set(hiddenOrgs);
  return repos.filter((r) => !hidden.has(r.owner.toLowerCase()));
}

/** Selected repositories, less those in organisations filtered out. */
export function scopedRepoIds(selected: number[], visible: RepoRow[], all: RepoRow[]): number[] {
  if (visible === all) return selected;
  const ids = new Set(visible.map((r) => r.id));
  return selected.filter((id) => ids.has(id));
}
