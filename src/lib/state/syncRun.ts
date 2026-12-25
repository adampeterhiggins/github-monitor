import { create } from "zustand";
import { queryClient } from "../queryClient";
import { syncableOrgs } from "../auth";
import { ALL_ENDPOINTS, beginSync, finishSync, runSync, type EndpointId, type SyncMode } from "../ingest/sync";
import { useApp } from "./app";

const ENDPOINT_KEY = "github-monitor.syncEndpoints";
/** Every dimension that existed when the selection was saved. */
const KNOWN_ENDPOINTS_KEY = "github-monitor.syncEndpointsKnown";
/** Not `syncIncludeArchived`: an older checkbox used that key, and this one starts off. */
const ARCHIVED_KEY = "github-monitor.syncRefreshArchived";
/** What a selection saved before the known list was recorded could have chosen from. */
const ENDPOINTS_BEFORE_KNOWN: EndpointId[] = ALL_ENDPOINTS.filter((id) => id !== "commits");

/**
 * Survives leaving the Sync page. A missing key means every dimension, and so
 * does a dimension added since the selection was saved: nobody chose to leave
 * out something they were never offered.
 */
export function storedEndpoints(): EndpointId[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(ENDPOINT_KEY) ?? "");
    if (!Array.isArray(parsed)) return [...ALL_ENDPOINTS];
    const knownRaw = localStorage.getItem(KNOWN_ENDPOINTS_KEY);
    const known: unknown[] = knownRaw ? JSON.parse(knownRaw) : ENDPOINTS_BEFORE_KNOWN;
    return ALL_ENDPOINTS.filter((id) => parsed.includes(id) || !known.includes(id));
  } catch {
    return [...ALL_ENDPOINTS];
  }
}

export function storeEndpoints(ids: readonly EndpointId[]): void {
  localStorage.setItem(ENDPOINT_KEY, JSON.stringify(ids));
  localStorage.setItem(KNOWN_ENDPOINTS_KEY, JSON.stringify(ALL_ENDPOINTS));
}

export function storedIncludeArchived(): boolean {
  return localStorage.getItem(ARCHIVED_KEY) === "true";
}

export function storeIncludeArchived(include: boolean): void {
  localStorage.setItem(ARCHIVED_KEY, String(include));
}

/** Why the last sync stopped before it could finish, wherever it was started from. */
export const useSyncFailure = create<{ failure: string | null }>(() => ({ failure: null }));

/** Repositories of paused owners stay selected for the pages, but no sync fetches them. */
export function syncableRepoIds(ids: readonly number[]): number[] {
  const { repos, pausedOrgs } = useApp.getState();
  const paused = new Set(pausedOrgs);
  const skip = new Set(repos.filter((r) => paused.has(r.owner.toLowerCase())).map((r) => r.id));
  return ids.filter((id) => !skip.has(id));
}

/** Run a sync with the user's settings and refresh every page. Never rejects: see `useSyncFailure`. */
export async function startSync(options: {
  mode: SyncMode;
  repoIds: number[];
  endpoints?: EndpointId[];
  includeArchived?: boolean;
}): Promise<void> {
  const app = useApp.getState();
  const orgs = syncableOrgs(app.orgs, app.pausedOrgs);
  if (!app.db || !app.token || !orgs.length) return;
  const controller = beginSync();
  useSyncFailure.setState({ failure: null });
  app.setSyncing(true);
  try {
    await runSync({
      db: app.db,
      token: app.token,
      orgs,
      mode: options.mode,
      endpoints: options.endpoints ?? storedEndpoints(),
      repoIds: options.repoIds,
      includeArchived: options.includeArchived ?? storedIncludeArchived(),
      signal: controller.signal,
      onProgress: app.setSync,
    });
    await app.refreshRepos();
    await app.reloadSyncTime();
    // Every page reads from SQLite, so invalidating clears all of them at once.
    await queryClient.invalidateQueries();
  } catch (err) {
    useSyncFailure.setState({ failure: (err as Error)?.message ?? String(err) });
  } finally {
    finishSync(controller);
    app.setSyncing(false);
  }
}
