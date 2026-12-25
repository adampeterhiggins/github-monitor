import { creditCommit, type CreditedCommit, type HistoryCommitNode } from "../ingest/commitCredits";
import { GitHubError, type GitHubClient } from "./client";
import type {
  GhBranch,
  GhCodeFrequency,
  GhCommitActivity,
  GhCommunityProfile,
  GhContributorStats,
  GhDependabotAlert,
  GhFork,
  GhParticipation,
  GhPunchCard,
  GhRepo,
  GhSbomResponse,
  GhTrafficClones,
  GhTrafficPath,
  GhTrafficReferrer,
  GhTrafficViews,
  GhWorkflow,
  GhWorkflowRun,
} from "./types";

export interface RepoRef {
  owner: string;
  name: string;
}

const enc = (s: string) => encodeURIComponent(s);
const base = (r: RepoRef) => `repos/${enc(r.owner)}/${enc(r.name)}`;

export async function listOrgRepos(
  client: GitHubClient,
  org: string,
  signal?: AbortSignal,
): Promise<GhRepo[]> {
  return client.paginate<GhRepo>(`orgs/${enc(org)}/repos?per_page=100&type=all`, { signal });
}

/** Whether a tracked login is an organisation or a personal account. */
export type OwnerKind = "org" | "user";

/**
 * Every repository an owner holds, whether that owner is an organisation or a
 * personal account. GitHub has no endpoint that serves both, so the organisation
 * listing is tried first and a 404 falls through to the user listings.
 *
 * `users/{login}/repos` only ever returns public repositories, even to the owner,
 * so the signed-in user's own account is listed through `user/repos` instead.
 */
export async function listOwnerRepos(
  client: GitHubClient,
  login: string,
  signal?: AbortSignal,
): Promise<{ kind: OwnerKind; repos: GhRepo[] }> {
  try {
    return { kind: "org", repos: await listOrgRepos(client, login, signal) };
  } catch (err) {
    if (!(err instanceof GitHubError && err.status === 404)) throw err;
  }
  const viewer = await client.request<{ login: string }>("user", { signal });
  if (viewer.data?.login.toLowerCase() === login.toLowerCase()) {
    const repos = await client.paginate<GhRepo>("user/repos?per_page=100&affiliation=owner", { signal });
    return { kind: "user", repos };
  }
  // A 404 here means the login names no account at all, and is left to surface.
  const repos = await client.paginate<GhRepo>(`users/${enc(login)}/repos?per_page=100&type=owner`, { signal });
  return { kind: "user", repos };
}

export async function listUserRepos(
  client: GitHubClient,
  signal?: AbortSignal,
): Promise<GhRepo[]> {
  return client.paginate<GhRepo>("user/repos?per_page=100&affiliation=owner,organization_member", {
    signal,
  });
}

export async function listOrgs(
  client: GitHubClient,
  signal?: AbortSignal,
): Promise<Array<{ login: string; avatar_url: string }>> {
  return client.paginate<{ login: string; avatar_url: string }>("user/orgs?per_page=100", { signal });
}

/**
 * How many commits a repository has — in a single request.
 *
 * Asking for `per_page=1` makes the Link rel="last" page number equal the commit
 * count, so no commits are actually downloaded. This is what lets the app know
 * anything about commits *before* a sync: the `stats/*` endpoints are the only
 * source of full history and they answer 202 while cold, so on a fresh install
 * they tell you nothing. GraphQL is no help either — `contributionsCollection`
 * withholds private-repository contributions, reporting them only as an opaque
 * `restrictedContributionsCount`.
 *
 * `author` narrows it to one person, `since` to a window; both are the same single
 * request. Returns 0 for "none" and null when the repository cannot be read at all
 * (empty repo, no access), so callers can tell those two apart.
 */
export async function commitCount(
  client: GitHubClient,
  repo: RepoRef,
  opts: { signal?: AbortSignal; author?: string; since?: string } = {},
): Promise<number | null> {
  const params = new URLSearchParams({ per_page: "1" });
  if (opts.author) params.set("author", opts.author);
  if (opts.since) params.set("since", opts.since);

  const res = await client.request<unknown[]>(`${base(repo)}/commits?${params.toString()}`, {
    signal: opts.signal,
    allowNotFound: true,
    allowForbidden: true,
  });

  // 404 on an empty repository, 403 without access, 409 for an unborn default branch.
  if (res.status === 404 || res.status === 403 || res.status === 409) return null;
  if (res.lastPage != null) return res.lastPage;
  // No rel="last" means a single page: 0 or 1 commits.
  return Array.isArray(res.data) ? res.data.length : 0;
}

/**
 * Default-branch commits, oldest pages last, with every account GitHub credits.
 *
 * `since` limits the walk to commits after that instant (the incremental
 * checkpoint). Null walks the whole branch: the weekly stats have no such
 * window, and the daily view has to be able to match them. An empty repository
 * has no branch and contributes nothing. A repository GitHub will not show us
 * throws, so the caller leaves whatever it already stored.
 */
const COMMIT_HISTORY_QUERY = `query($owner: String!, $name: String!, $cursor: String, $since: GitTimestamp) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef {
      target {
        ... on Commit {
          history(first: 50, after: $cursor, since: $since) {
            pageInfo { hasNextPage endCursor }
            nodes {
              oid
              authoredDate
              changedFilesIfAvailable
              additions
              deletions
              parents { totalCount }
              associatedPullRequests(first: 1) { totalCount }
              authors(first: 50) { nodes { user { login } } }
            }
          }
        }
      }
    }
  }
}`;

interface CommitHistoryPage {
  repository: {
    defaultBranchRef: {
      target: {
        history: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: Array<HistoryCommitNode | null> | null;
        };
      } | null;
    } | null;
  } | null;
}

type CommitHistoryConnection = NonNullable<
  NonNullable<NonNullable<CommitHistoryPage["repository"]>["defaultBranchRef"]>["target"]
>["history"];

export async function listCommitHistory(
  client: GitHubClient,
  repo: RepoRef,
  since: string | null,
  signal?: AbortSignal,
  onPage?: (page: number) => void,
): Promise<CreditedCommit[]> {
  const credits: CreditedCommit[] = [];
  let cursor: string | null = null;
  for (let pageNumber = 1; ; pageNumber++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    onPage?.(pageNumber);
    const data = (await client.graphql(
      COMMIT_HISTORY_QUERY,
      { owner: repo.owner, name: repo.name, cursor, since },
      { signal },
    )) as CommitHistoryPage | null;
    const found: CommitHistoryPage["repository"] = data?.repository ?? null;
    if (!found) {
      throw new GitHubError(`Cannot read ${repo.owner}/${repo.name}`, 404, "graphql");
    }
    const history: CommitHistoryConnection | null = found.defaultBranchRef?.target?.history ?? null;
    if (!history) return credits;
    for (const node of history.nodes ?? []) {
      const credited = creditCommit(node);
      if (credited) credits.push(credited);
    }
    if (!history.pageInfo.hasNextPage || !history.pageInfo.endCursor) return credits;
    cursor = history.pageInfo.endCursor;
  }
}

/* ── stats/* — all subject to the 202 cold-cache dance ─────────────────────── */

export function contributorStats(
  client: GitHubClient,
  repo: RepoRef,
  opts: { signal?: AbortSignal; hasCommits?: boolean } = {},
): Promise<GhContributorStats[] | null> {
  return client.stats<GhContributorStats[]>(`${base(repo)}/stats/contributors`, {
    signal: opts.signal,
    allowNotFound: true,
    allowForbidden: true,
    treatEmptyAsPending: opts.hasCommits === true,
  });
}

export function commitActivity(
  client: GitHubClient,
  repo: RepoRef,
  opts: { signal?: AbortSignal; hasCommits?: boolean } = {},
): Promise<GhCommitActivity[] | null> {
  return client.stats<GhCommitActivity[]>(`${base(repo)}/stats/commit_activity`, {
    signal: opts.signal,
    allowNotFound: true,
    allowForbidden: true,
    treatEmptyAsPending: opts.hasCommits === true,
  });
}

export function participation(
  client: GitHubClient,
  repo: RepoRef,
  opts: { signal?: AbortSignal } = {},
): Promise<GhParticipation | null> {
  return client.stats<GhParticipation>(`${base(repo)}/stats/participation`, {
    signal: opts.signal,
    allowNotFound: true,
    allowForbidden: true,
  });
}

export function codeFrequency(
  client: GitHubClient,
  repo: RepoRef,
  opts: { signal?: AbortSignal; hasCommits?: boolean } = {},
): Promise<GhCodeFrequency[] | null> {
  return client.stats<GhCodeFrequency[]>(`${base(repo)}/stats/code_frequency`, {
    signal: opts.signal,
    allowNotFound: true,
    allowForbidden: true,
    treatEmptyAsPending: opts.hasCommits === true,
  });
}

export function punchCard(
  client: GitHubClient,
  repo: RepoRef,
  opts: { signal?: AbortSignal } = {},
): Promise<GhPunchCard[] | null> {
  return client.stats<GhPunchCard[]>(`${base(repo)}/stats/punch_card`, {
    signal: opts.signal,
    allowNotFound: true,
    allowForbidden: true,
  });
}

/* ── traffic — needs push access, and GitHub keeps only 14 days ────────────── */

export async function trafficViews(
  client: GitHubClient,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<GhTrafficViews | null> {
  const res = await client.request<GhTrafficViews>(`${base(repo)}/traffic/views`, {
    signal,
    allowForbidden: true,
    allowNotFound: true,
  });
  return res.data;
}

export async function trafficClones(
  client: GitHubClient,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<GhTrafficClones | null> {
  const res = await client.request<GhTrafficClones>(`${base(repo)}/traffic/clones`, {
    signal,
    allowForbidden: true,
    allowNotFound: true,
  });
  return res.data;
}

export async function trafficPaths(
  client: GitHubClient,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<GhTrafficPath[] | null> {
  const res = await client.request<GhTrafficPath[]>(`${base(repo)}/traffic/popular/paths`, {
    signal,
    allowForbidden: true,
    allowNotFound: true,
  });
  return res.data;
}

export async function trafficReferrers(
  client: GitHubClient,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<GhTrafficReferrer[] | null> {
  const res = await client.request<GhTrafficReferrer[]>(`${base(repo)}/traffic/popular/referrers`, {
    signal,
    allowForbidden: true,
    allowNotFound: true,
  });
  return res.data;
}

/* ── community, forks, network ─────────────────────────────────────────────── */

export async function communityProfile(
  client: GitHubClient,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<GhCommunityProfile | null> {
  const res = await client.request<GhCommunityProfile>(`${base(repo)}/community/profile`, {
    signal,
    allowForbidden: true,
    allowNotFound: true,
  });
  return res.data;
}

export function listForks(
  client: GitHubClient,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<GhFork[]> {
  return client.paginate<GhFork>(`${base(repo)}/forks?per_page=100&sort=newest`, { signal });
}

export function listBranches(
  client: GitHubClient,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<GhBranch[]> {
  return client.paginate<GhBranch>(`${base(repo)}/branches?per_page=100`, { signal });
}

/* ── dependency graph ──────────────────────────────────────────────────────── */

export async function sbom(
  client: GitHubClient,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<GhSbomResponse | null> {
  const res = await client.request<GhSbomResponse>(`${base(repo)}/dependency-graph/sbom`, {
    signal,
    allowForbidden: true,
    allowNotFound: true,
  });
  return res.data;
}

/**
 * Open Dependabot alerts for the organisation.
 *
 * Returns `null` when the token cannot read them (missing `security_events`, or
 * Dependabot is off) so a caller can leave the cache alone rather than wiping
 * last-known alerts because this run was not allowed to see them. An empty
 * array means the fetch succeeded and there are none.
 */
export async function dependabotAlerts(
  client: GitHubClient,
  org: string,
  signal?: AbortSignal,
): Promise<GhDependabotAlert[] | null> {
  try {
    return await client.paginate<GhDependabotAlert>(
      `orgs/${enc(org)}/dependabot/alerts?per_page=100&state=open`,
      { signal },
    );
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) return null;
    return null;
  }
}

/**
 * Open Dependabot alerts for one repository. Personal accounts have no
 * account-wide endpoint, so their repositories are asked one at a time. The
 * per-repository payload omits `repository`; it is filled in so the result can
 * go through the same writer as the organisation-level alerts. Same `null`
 * contract as {@link dependabotAlerts}.
 */
export async function repoDependabotAlerts(
  client: GitHubClient,
  repo: RepoRef & { id: number },
  signal?: AbortSignal,
): Promise<GhDependabotAlert[] | null> {
  try {
    const alerts = await client.paginate<GhDependabotAlert>(
      `${base(repo)}/dependabot/alerts?per_page=100&state=open`,
      { signal },
    );
    const repository = { id: repo.id, name: repo.name, full_name: `${repo.owner}/${repo.name}` };
    return alerts.map((a) => ({ ...a, repository }));
  } catch {
    return null;
  }
}

/* ── actions ───────────────────────────────────────────────────────────────── */

export function listWorkflows(
  client: GitHubClient,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<GhWorkflow[]> {
  return client
    .request<{ workflows: GhWorkflow[] }>(`${base(repo)}/actions/workflows?per_page=100`, {
      signal,
      allowForbidden: true,
      allowNotFound: true,
    })
    .then((r) => r.data?.workflows ?? []);
}

/**
 * One page of up to 100 workflow runs, newest first. `created` is GitHub's date
 * filter, such as `>=2026-01-01`, or null for every run. A list that cannot be
 * read throws, so it is never taken for a repository without runs.
 */
export async function workflowRunsPage(
  client: GitHubClient,
  repo: RepoRef,
  created: string | null,
  page: number,
  signal?: AbortSignal,
): Promise<{ total: number; runs: GhWorkflowRun[] }> {
  const filter = created ? `&created=${enc(created)}` : "";
  const { data } = await client.request<{ total_count: number; workflow_runs: GhWorkflowRun[] }>(
    `${base(repo)}/actions/runs?per_page=100&page=${page}${filter}`,
    { signal },
  );
  if (!data?.workflow_runs) throw new GitHubError(`GitHub returned no Actions runs for ${repo.owner}/${repo.name}`, 0, "actions/runs");
  return { total: data.total_count, runs: data.workflow_runs };
}

/** One workflow run, or null once it has been deleted. */
export async function workflowRun(
  client: GitHubClient,
  repo: RepoRef,
  id: number,
  signal?: AbortSignal,
): Promise<GhWorkflowRun | null> {
  return (await client.request<GhWorkflowRun>(`${base(repo)}/actions/runs/${id}`, { signal, allowNotFound: true })).data;
}
