import type Database from "@tauri-apps/plugin-sql";
import { GitHubError, type GitHubClient } from "../github/client";
import { syncHistory, type HistoryPage } from "./history";

/**
 * Pulse has no dedicated REST endpoint, so it is derived from pull requests and
 * issues. GraphQL is used rather than REST search because it returns the review
 * and comment counts in the same round trip, and because GraphQL's `issues`
 * connection excludes pull requests (REST's `/issues` conflates the two).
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

type OrderField = "CREATED_AT" | "UPDATED_AT";

export interface SyncPulseOptions {
  client: GitHubClient;
  db: Database;
  repos: PulseRepo[];
  /** Read complete histories again from the start. */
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
  const read = <T extends { updatedAt: string }>(kind: PulseKind<T>) => {
    const page = (field: OrderField, cursor: string | null) => fetchPage(client, repo, kind, field, cursor, signal);
    return syncHistory<T>(
      db,
      {
        repoId: repo.id,
        table: kind.table,
        columns: kind.columns,
        values: kind.values,
        readHistory: (cursor) => page("CREATED_AT", cursor),
        // Ordered by last update, so the first older record is the end of what changed.
        readUpdates: async (sinceIso, cursor) => {
          const { nodes, next } = await page("UPDATED_AT", cursor);
          return { nodes, next: nodes.some((node) => node.updatedAt < sinceIso) ? null : next };
        },
        isPlaceRefused: isInvalidCursor,
        onStep: (step) => onHistoryPage?.(repo.fullName, kind.label, step),
      },
      startedAt,
      restart,
    );
  };
  // These are independent cursor chains. Running both at once keeps the shared
  // client busy without raising its global request-concurrency limit, and one
  // failing does not cost the other its progress.
  const results = await Promise.allSettled([read(PULL_REQUESTS), read(ISSUES)]);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  return failed ? ((failed.reason as Error)?.message ?? String(failed.reason)) : null;
}

/** One page, and the cursor after it: null only when GitHub says there is nothing further. */
async function fetchPage<T>(
  client: GitHubClient,
  repo: PulseRepo,
  kind: PulseKind<T>,
  field: OrderField,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<HistoryPage<T>> {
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

/** GitHub reports a query that ran too long as a 502 or 504, or as an error in a 200. */
function isTimeout(err: unknown): boolean {
  return err instanceof GitHubError && (err.status >= 500 || /timeout|timed? ?out|something went wrong/i.test(err.message));
}

function isInvalidCursor(err: unknown): boolean {
  return err instanceof GitHubError && Array.isArray(err.body) &&
    err.body.some((e: { type?: string }) => e?.type === "INVALID_CURSOR_ARGUMENTS");
}
