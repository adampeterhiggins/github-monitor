import type Database from "@tauri-apps/plugin-sql";
import { GitHubError, type GitHubClient } from "../github/client";
import { workflowRun, workflowRunsPage, type RepoRef } from "../github/endpoints";
import type { GhWorkflowRun } from "../github/types";
import { syncHistory, type HistoryPage } from "./history";

/**
 * Actions runs, back to the oldest GitHub still keeps.
 *
 * GitHub lists runs newest first but stops after 40,000, or after 1,000 when
 * asked for a range of dates. So they are read in windows: up to 1,000 runs at
 * once, then the next window from the oldest creation time seen. That time is
 * included again, since several runs can share it.
 */
const PAGE = 100;
const WINDOW_PAGES = 10;

/** GitHub ends any run after 35 days, so one stored as unfinished for longer was deleted. */
const LONGEST_RUN_MS = 35 * 86_400_000;

export interface SyncActionsOptions {
  client: GitHubClient;
  db: Database;
  repo: RepoRef & { id: number };
  startedAt: string;
  /** Read a complete history again. */
  restart: boolean;
  signal?: AbortSignal;
  /** Called with each step of a history walk. */
  onHistoryStep?: (step: number) => void;
}

export async function syncActions(options: SyncActionsOptions): Promise<void> {
  const { client, db, repo, startedAt, restart, signal } = options;

  const readWindow = async (sinceIso: string | null, place: string | null): Promise<HistoryPage<GhWorkflowRun>> => {
    const created = place ? `${sinceIso ?? "*"}..${place}` : sinceIso ? `>=${sinceIso}` : null;
    const first = await workflowRunsPage(client, repo, created, 1, signal);
    const pages = Math.max(1, Math.min(WINDOW_PAGES, Math.ceil(first.total / PAGE)));
    // Together, because a busy repository has thousands of pages and each takes a
    // second or two. The client still limits how many requests are in flight.
    const rest = await Promise.all(
      Array.from({ length: pages - 1 }, (_, i) => workflowRunsPage(client, repo, created, i + 2, signal)),
    );
    const listed = [first, ...rest].map((page) => page.runs);
    const runs = listed.flat();
    // GitHub's count can be out of date, so a page that is not full is what ends the list.
    if (listed[listed.length - 1].length < PAGE) return { nodes: runs, next: null };
    const next = runs.reduce((oldest, run) => (run.created_at < oldest ? run.created_at : oldest), runs[0].created_at);
    if (next === place) {
      throw new GitHubError(`GitHub stopped part way through the Actions runs of ${repo.owner}/${repo.name}`, 0, "actions/runs");
    }
    return { nodes: runs, next };
  };

  /**
   * Runs that were still going when they were stored, and are too old for the
   * updates window. The list has no order by update, so they are asked for by id.
   */
  const unfinished = async (beforeIso: string): Promise<GhWorkflowRun[]> => {
    const rows = await db.select<Array<{ run_id: number }>>(
      `SELECT run_id FROM workflow_runs
       WHERE repo_id = $1 AND status IS NOT 'completed' AND created_at < $2 AND created_at > $3`,
      [repo.id, beforeIso, new Date(Date.parse(startedAt) - LONGEST_RUN_MS).toISOString()],
    );
    const runs = await Promise.all(rows.map((row) => workflowRun(client, repo, Number(row.run_id), signal)));
    return runs.filter((run) => run != null);
  };

  await syncHistory<GhWorkflowRun>(
    db,
    {
      repoId: repo.id,
      table: "workflow_runs",
      columns: [
        "run_id", "workflow_id", "name", "event", "status", "conclusion",
        "created_at", "started_at", "updated_at", "duration_ms",
      ],
      values: runValues,
      readHistory: (place) => readWindow(null, place),
      readUpdates: async (sinceIso, place) => {
        const page = await readWindow(sinceIso, place);
        return place ? page : { ...page, nodes: [...page.nodes, ...(await unfinished(sinceIso))] };
      },
      onStep: options.onHistoryStep,
    },
    startedAt,
    restart,
  );
}

function runValues(run: GhWorkflowRun): unknown[] {
  const started = run.run_started_at ?? run.created_at;
  const duration = started && run.updated_at ? new Date(run.updated_at).getTime() - new Date(started).getTime() : null;
  return [
    run.id, run.workflow_id ?? null, run.name ?? null, run.event ?? null, run.status ?? null, run.conclusion ?? null,
    run.created_at ?? null, started ?? null, run.updated_at ?? null,
    // A negative span means GitHub restated timestamps; treat it as unknown.
    duration != null && duration >= 0 ? duration : null,
  ];
}
