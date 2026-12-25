import type Database from "@tauri-apps/plugin-sql";
import { GitHubError, type GitHubClient } from "../github/client";
import { bulkInsert, withWriteLock } from "../db";

/**
 * Pulse has no dedicated REST endpoint, so it is derived from pull requests and
 * issues. GraphQL is used rather than REST search because it returns the review
 * and comment counts in the same round trip, and because GraphQL's `issues`
 * connection excludes pull requests (REST's `/issues` conflates the two).
 *
 * Each kind is read in one of two orders:
 *  - the history walk, newest created first. A creation date never changes, so
 *    the cursor still means the same place after an interruption, however long,
 *    and nothing can move past it while the walk is running;
 *  - updates, latest updated first, back to when the stored rows were last
 *    current. That is all a repository needs once its history is complete.
 *
 * `pulse_history` records which of the two a repository is on. Every page is
 * stored as it arrives, with the cursor after it, so a long history is never
 * held in memory and an interrupted walk continues where it stopped.
 */

interface PulseRepo {
  id: number;
  owner: string;
  name: string;
  fullName: string;
}

interface PrNode {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  additions: number;
  deletions: number;
  author: { login: string } | null;
  comments: { totalCount: number };
  reviews: { totalCount: number };
}

interface IssueNode {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  author: { login: string } | null;
  comments: { totalCount: number };
}

interface Connection<T> {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: Array<T | null>;
}

/** One of the two connections, and how its nodes become rows. */
interface PulseKind<T> {
  /** Also the table name, and `kind` in pulse_history. */
  table: "pull_requests" | "issues";
  connection: "pullRequests" | "issues";
  label: string;
  fields: string;
  columns: string[];
  values: (node: T) => unknown[];
}

const PULL_REQUESTS: PulseKind<PrNode> = {
  table: "pull_requests",
  connection: "pullRequests",
  label: "pull requests",
  fields:
    "number title state createdAt updatedAt mergedAt closedAt additions deletions author { login } comments { totalCount } reviews { totalCount }",
  columns: [
    "number", "author", "title", "state", "created_at", "merged_at", "closed_at",
    "additions", "deletions", "comments", "reviews",
  ],
  values: (pr) => [
    pr.number, pr.author?.login ?? null, pr.title, pr.state, pr.createdAt, pr.mergedAt, pr.closedAt,
    pr.additions ?? 0, pr.deletions ?? 0, pr.comments?.totalCount ?? 0, pr.reviews?.totalCount ?? 0,
  ],
};

const ISSUES: PulseKind<IssueNode> = {
  table: "issues",
  connection: "issues",
  label: "issues",
  fields: "number title state createdAt updatedAt closedAt author { login } comments { totalCount }",
  columns: ["number", "author", "title", "state", "created_at", "closed_at", "comments"],
  values: (issue) => [
    issue.number, issue.author?.login ?? null, issue.title, issue.state, issue.createdAt, issue.closedAt,
    issue.comments?.totalCount ?? 0,
  ],
};

const pageQuery = (kind: PulseKind<never>) => `
query($owner: String!, $name: String!, $cursor: String, $orderBy: IssueOrder!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    ${kind.connection}(first: $first, orderBy: $orderBy, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { ${kind.fields} }
    }
  }
}`;

/**
 * Records per request. GitHub gives up on a query after about ten seconds, and a
 * hundred pull requests with line counts can take nearly that long, so a page it
 * cannot serve is asked for in smaller pieces before the walk is called failed.
 */
const PAGE_SIZES = [100, 50, 20] as const;

/** Covers clock skew and GitHub serving a page moments out of date. Rows are upserted, so repeats are harmless. */
const OVERLAP_MS = 10 * 60_000;

interface HistoryState {
  complete: boolean;
  /** Every stored row is at least as current as this. */
  syncedAt: string;
  /** Where an unfinished walk continues. */
  cursor: string | null;
}

/** Everything one kind of one repository needs while it is read. */
interface Reader<T> {
  client: GitHubClient;
  db: Database;
  repo: PulseRepo;
  kind: PulseKind<T>;
  signal?: AbortSignal;
  onPage?: (page: number) => void;
}

export interface SyncPulseOptions {
  client: GitHubClient;
  db: Database;
  repos: PulseRepo[];
  /** Read every history from the start again, even one that is complete or part way through. */
  restart?: boolean;
  signal?: AbortSignal;
  /** Called before each page of a history walk. */
  onHistoryPage?: (fullName: string, label: string, page: number) => void;
  /**
   * Called once per repository. `startedAt` is when reading began: anything
   * updated after that may not have been seen, so it is the time to record.
   */
  onRepoDone?: (repoId: number, outcome: { startedAt: string; error: string | null }) => void | Promise<void>;
}

export async function syncPulse(options: SyncPulseOptions): Promise<void> {
  const { repos, signal } = options;

  // GraphQL is heavier per call than REST, so keep the fan-out modest.
  const concurrency = 4;
  let next = 0;

  const workers = Array.from({ length: Math.min(concurrency, repos.length) }, async () => {
    for (;;) {
      if (signal?.aborted) return;
      const i = next++;
      if (i >= repos.length) return;
      const startedAt = new Date().toISOString();
      const error = await syncRepoPulse(options, repos[i], startedAt);
      await options.onRepoDone?.(repos[i].id, { startedAt, error });
    }
  });

  await Promise.all(workers);
}

/** Returns why the repository is unfinished, or null once both kinds are complete and current. */
async function syncRepoPulse(options: SyncPulseOptions, repo: PulseRepo, startedAt: string): Promise<string | null> {
  const { client, db, restart = false, signal, onHistoryPage } = options;
  const read = <T extends { updatedAt: string }>(kind: PulseKind<T>) =>
    syncKind<T>(
      { client, db, repo, kind, signal, onPage: (page) => onHistoryPage?.(repo.fullName, kind.label, page) },
      startedAt,
      restart,
    );
  // These are independent cursor chains. Running both at once keeps the shared
  // client busy without raising its global request-concurrency limit, and one
  // failing does not cost the other its progress.
  const results = await Promise.allSettled([read(PULL_REQUESTS), read(ISSUES)]);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  return failed ? ((failed.reason as Error)?.message ?? String(failed.reason)) : null;
}

async function syncKind<T extends { updatedAt: string }>(
  reader: Reader<T>,
  startedAt: string,
  restart: boolean,
): Promise<void> {
  const state = await loadState(reader);

  if (state && !restart) {
    // Before the rest of an unfinished walk, not after: a page GitHub keeps
    // failing to serve must not also stop new activity from arriving.
    await readUpdates(reader, new Date(Date.parse(state.syncedAt) - OVERLAP_MS).toISOString());
    await saveState(reader, { ...state, syncedAt: startedAt });
    if (state.complete) return;
    try {
      return await walkHistory(reader, startedAt, state.cursor, true);
    } catch (err) {
      if (!isInvalidCursor(err)) throw err;
      // GitHub no longer accepts the saved place, so start over.
    }
  }

  // Re-reading a complete history leaves it complete, and its rows only as
  // current as they were, until the new walk reaches the end.
  await walkHistory(reader, startedAt, null, !state?.complete);
}

/** Read from `cursor` to the oldest record. Returning at all means the end was reached. */
async function walkHistory<T>(
  reader: Reader<T>,
  startedAt: string,
  cursor: string | null,
  saveProgress: boolean,
): Promise<void> {
  for (let page = 1; ; page++) {
    reader.onPage?.(page);
    const { nodes, next } = await fetchPage(reader, "CREATED_AT", cursor);
    await storePage(
      reader,
      nodes,
      next == null
        ? { complete: true, syncedAt: startedAt, cursor: null }
        : saveProgress
          ? { complete: false, syncedAt: startedAt, cursor: next }
          : null,
    );
    if (next == null) return;
    cursor = next;
  }
}

/** Read everything updated since `sinceIso`, however many pages that is. */
async function readUpdates<T extends { updatedAt: string }>(reader: Reader<T>, sinceIso: string): Promise<void> {
  let cursor: string | null = null;
  do {
    const page: { nodes: T[]; next: string | null } = await fetchPage(reader, "UPDATED_AT", cursor);
    await storePage(reader, page.nodes, null);
    // Ordered by last update, so the first older record ends the walk.
    if (page.nodes.some((node) => node.updatedAt < sinceIso)) return;
    cursor = page.next;
  } while (cursor != null);
}

/** One page, and the cursor after it: null only when GitHub says there is nothing further. */
async function fetchPage<T>(
  { client, repo, kind, signal }: Reader<T>,
  field: "CREATED_AT" | "UPDATED_AT",
  cursor: string | null,
): Promise<{ nodes: T[]; next: string | null }> {
  const ask = async (first: number) => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const data = await client.graphql<{ repository: Record<string, Connection<T> | null> | null } | null>(
      pageQuery(kind as PulseKind<never>),
      { owner: repo.owner, name: repo.name, cursor, orderBy: { field, direction: "DESC" }, first },
      { signal },
    );
    return data?.repository?.[kind.connection];
  };
  let page: Connection<T> | null | undefined;
  for (const first of PAGE_SIZES) {
    try {
      page = await ask(first);
      break;
    } catch (err) {
      if (first === PAGE_SIZES[PAGE_SIZES.length - 1] || !isTimeout(err)) throw err;
    }
  }
  // The client lets NOT_FOUND and FORBIDDEN through as missing data. Taking that
  // for an empty list would record a history nobody could read as complete.
  if (!page) throw new GitHubError(`GitHub returned no ${kind.label} for ${repo.fullName}`, 404, "graphql");
  const { hasNextPage, endCursor } = page.pageInfo;
  if (hasNextPage && (!endCursor || endCursor === cursor)) {
    throw new GitHubError(`GitHub stopped part way through the ${kind.label} of ${repo.fullName}`, 0, "graphql");
  }
  return { nodes: page.nodes.filter((node) => node != null), next: hasNextPage ? endCursor : null };
}

/** Store a page, then where the walk has got to: a crash between the two only repeats the page. */
async function storePage<T>(reader: Reader<T>, nodes: T[], state: HistoryState | null): Promise<void> {
  const { db, repo, kind } = reader;
  // Serialised against the other concurrent repo writers; see ../db/index.ts.
  await withWriteLock(async () => {
    await bulkInsert(db, {
      table: kind.table,
      columns: ["repo_id", ...kind.columns],
      conflictColumns: ["repo_id", "number"],
      rows: nodes.map((node) => [repo.id, ...kind.values(node)]),
    });
    if (state) await writeState(reader, state);
  });
}

async function loadState<T>({ db, repo, kind }: Reader<T>): Promise<HistoryState | null> {
  const [row] = await db.select<Array<{ complete: number; synced_at: string; cursor: string | null }>>(
    "SELECT complete, synced_at, cursor FROM pulse_history WHERE repo_id = $1 AND kind = $2",
    [repo.id, kind.table],
  );
  return row ? { complete: Number(row.complete) === 1, syncedAt: row.synced_at, cursor: row.cursor } : null;
}

const saveState = <T>(reader: Reader<T>, state: HistoryState) => withWriteLock(() => writeState(reader, state));

async function writeState<T>({ db, repo, kind }: Reader<T>, state: HistoryState): Promise<void> {
  await db.execute(
    `INSERT INTO pulse_history (repo_id, kind, complete, synced_at, cursor) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (repo_id, kind) DO UPDATE SET
       complete = excluded.complete, synced_at = excluded.synced_at, cursor = excluded.cursor`,
    [repo.id, kind.table, Number(state.complete), state.syncedAt, state.cursor],
  );
}

/** GitHub reports a query that ran too long as a 502 or 504, or as an error in a 200. */
function isTimeout(err: unknown): boolean {
  return err instanceof GitHubError && (err.status >= 500 || /timeout|timed? ?out|something went wrong/i.test(err.message));
}

function isInvalidCursor(err: unknown): boolean {
  return err instanceof GitHubError && Array.isArray(err.body) &&
    err.body.some((e: { type?: string }) => e?.type === "INVALID_CURSOR_ARGUMENTS");
}
