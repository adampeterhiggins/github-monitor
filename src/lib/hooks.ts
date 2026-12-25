import { useMemo } from "react";
import { keepPreviousData, useQuery, type UseQueryResult } from "@tanstack/react-query";
import type Database from "@tauri-apps/plugin-sql";
import { useApp } from "./state/app";
import { useNow } from "./clock";
import { buildScope, orgVisibleRepos, scopedRepoIds, type Scope } from "./scope";
import type { RepoRow } from "./db/queries";

export type { Scope } from "./scope";

/**
 * How completely a page can honour the contributor filter.
 *
 * Several GitHub endpoints carry no contributor dimension at all, so a filter that
 * appeared to apply but silently did nothing would be worse than no filter. Pages
 * declare their support and the filter bar says which case it is.
 */
export type UserFilterSupport =
  /** Every number on the page respects it. */
  | "full"
  /** Some charts respect it; the page names the ones that cannot. */
  | "partial"
  /** GitHub supplies no per-contributor breakdown for this data. */
  | "none";

/** Repositories in organisations the organisation filter leaves switched on. */
export function useOrgVisibleRepos(): RepoRow[] {
  const repos = useApp((s) => s.repos);
  const orgCount = useApp((s) => s.orgs.length);
  const hiddenOrgs = useApp((s) => s.hiddenOrgs);
  return useMemo(() => orgVisibleRepos(repos, orgCount, hiddenOrgs), [repos, orgCount, hiddenOrgs]);
}

/** Selected repositories, less those in organisations filtered out. */
export function useScopedRepoIds(): number[] {
  const selected = useApp((s) => s.selectedRepoIds);
  const visible = useOrgVisibleRepos();
  const allRepos = useApp((s) => s.repos);
  return useMemo(() => scopedRepoIds(selected, visible, allRepos), [selected, visible, allRepos]);
}

/**
 * The slice every page renders against: selected repositories, selected
 * contributors, and the resolved date range. Keeping it in one place is what makes
 * the numbers agree across pages.
 */
export function useScope(): Scope {
  const db = useApp((s) => s.db);
  const repoIds = useScopedRepoIds();
  const selectedLogins = useApp((s) => s.selectedLogins);
  const period = useApp((s) => s.period);
  const customFrom = useApp((s) => s.customFrom);
  const customTo = useApp((s) => s.customTo);
  const xAxisOnly = !useApp((s) => s.periodFilterValues);
  const nowMs = useNow();

  // One object per distinct slice. Pages hang their memoised rows off this, and
  // a scope rebuilt on every render — with a range a few milliseconds later than
  // the last — made each of them recompute on every render too.
  return useMemo(
    () => buildScope({ db, repoIds, selectedLogins, period, customFrom, customTo, xAxisOnly, nowMs }),
    [db, repoIds, selectedLogins, period, customFrom, customTo, xAxisOnly, nowMs],
  );
}

/** react-query wrapper that waits for the scope and keeps the last render during refetch. */
export function useScopedQuery<T>(
  name: string,
  scope: Scope,
  fn: (db: Database) => Promise<T>,
  options: {
    enabled?: boolean;
    staleTime?: number;
    /** Extra cache key when the query is not fully described by the page scope. */
    key?: string;
    /** Key the query by `scope.dataKey` so x-axis-only period changes reuse cached all-time results. */
    useDataRange?: boolean;
  } = {},
): UseQueryResult<T, Error> {
  return useQuery<T, Error, T, readonly unknown[]>({
    queryKey: [name, options.useDataRange ? scope.dataKey : scope.key, options.key ?? ""],
    enabled: (options.enabled ?? true) && scope.ready,
    queryFn: () => fn(scope.db!),
    staleTime: options.staleTime ?? 60_000,
    // Charts hold their previous render at reduced opacity rather than flashing.
    placeholderData: keepPreviousData,
  });
}
