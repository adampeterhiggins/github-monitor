import type Database from "@tauri-apps/plugin-sql";
import { concentration } from "../agg/concentration";
import { commitBounds, dayKey, WEEK_SECONDS } from "../agg/weeks";
import { ownershipAccountIndex, ownershipReport, ownershipRevisions } from "../db/lineOwnership";
import * as q from "../db/queries";
import { aggregateOwnership, type OwnershipReport } from "../lineOwnership";
import type { Scope } from "../scope";
import type { ContentPageId } from "../state/nav";

/**
 * The numbers behind each page, as data.
 *
 * Every reader runs the queries its page runs, over the same `Scope`, so an agent
 * and the person looking at the app cannot get different answers. What a page
 * works out in a component on top of those is repeated here only where the
 * result is something the page states as a figure.
 */

export interface ReadContext {
  db: Database;
  scope: Scope;
  prOnly: boolean;
  /** Rows per table. */
  limit: number;
}

type Row = Record<string, unknown>;

export interface Table {
  /** How many rows there are, of which `rows` may be only the first. */
  total: number;
  rows: Row[];
  /** Present when rows were left out: which ones are here. */
  showing?: string;
}

export interface PageData {
  /** What a reader has to know not to misread the figures. */
  notes: string[];
  summary: Row;
  tables: Record<string, Table>;
}

const n = (value: unknown) => Number(value ?? 0);
const round = (value: number, places = 1) => Math.round(value * 10 ** places) / 10 ** places;
const percent = (share: number) => round(share * 100);
const week = (seconds: number) => dayKey(seconds * 1000);

/** The nearest-rank percentile the pages use, over an unsorted sample. */
function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

const hours = (values: readonly number[], p: number) => {
  const value = percentile(values, p);
  return value == null ? null : round(value);
};

/** A ranking: the rows that matter most come first, so keep the start. */
function ranked(rows: Row[], limit: number, by: string): Table {
  return { total: rows.length, rows: rows.slice(0, limit), ...(rows.length > limit ? { showing: `first ${limit}, by ${by}` } : {}) };
}

/** A series: keep the most recent end, oldest first. */
function series(rows: Row[], limit: number): Table {
  return { total: rows.length, rows: rows.slice(-limit), ...(rows.length > limit ? { showing: `latest ${limit}` } : {}) };
}

function countBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

const NO_PEOPLE = "GitHub gives no per-person figures for this, so the people filter does not apply.";
const PR_LOG = "Commits and lines count only commits a merged pull request introduced.";
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Commits and lines per person and repository, from whichever source the PR-only switch picks. */
function commitQueries({ db, scope, prOnly }: ReadContext) {
  const [from, to] = commitBounds(scope.range, prOnly);
  const args = [db, scope.repoIds, from, to, scope.logins] as const;
  return {
    weekly: () => (prOnly ? q.prCommitWeeklyTotals : q.contributorWeeklyTotals)(...args),
    byPerson: () => (prOnly ? q.prCommitsByPerson : q.commitsByPerson)(...args),
    byRepo: () => (prOnly ? q.prCommitsByRepo : q.commitsByRepo)(...args),
    people: () => (prOnly ? q.prContributorList : q.listContributors)(db, scope.repoIds, from, to),
    repos: () => (prOnly ? q.prRepoSummaries : q.listRepoSummaries)(...args),
    codeWeekly: () => (prOnly ? q.prCodeFrequencyWeekly : q.codeFrequencyWeekly)(...args),
    codeByRepo: () => (prOnly ? q.prCodeFrequencyByRepo : q.codeFrequencyByRepo)(...args),
  };
}

const lines = (r: { additions: unknown; deletions: unknown }) => ({ additions: n(r.additions), deletions: n(r.deletions) });
const personTotals = (r: q.PersonTotalsRow) => ({ person: r.login, commits: n(r.commits), ...lines(r) });
const weekTotals = (r: q.WeekPoint) => ({ week: week(r.week), commits: n(r.commits), ...lines(r) });

async function pulse({ db, scope, limit }: ReadContext): Promise<PageData> {
  const { repoIds, fromIso, toIso, range, logins } = scope;
  const [summary, daily, byRepo, authors, merged, open] = await Promise.all([
    q.pulseSummary(db, repoIds, fromIso, toIso, range.fromWeek, range.toWeek, logins),
    q.pulseDaily(db, repoIds, fromIso, toIso, logins),
    q.pulseByRepo(db, repoIds, fromIso, toIso, logins),
    q.pulseAuthors(db, repoIds, fromIso, toIso, logins),
    q.mergedPrDurations(db, repoIds, fromIso, toIso, logins),
    q.openPullRequests(db, repoIds, new Date().toISOString(), logins),
  ]);
  const valid = (values: number[]) => values.filter((h) => Number.isFinite(h) && h >= 0);
  const toMerge = valid(merged.map((r) => n(r.hours)));
  const ages = valid(open.map((r) => n(r.age_hours)));
  const byAge = [...open].sort((a, b) => n(b.age_hours) - n(a.age_hours));
  return {
    notes: ["Open pull requests are everything open as of the last sync, whatever the period."],
    summary: {
      ...summary,
      hoursToMerge: { p50: hours(toMerge, 0.5), p90: hours(toMerge, 0.9) },
      openPullRequests: open.length,
      openAgeHours: { p50: hours(ages, 0.5), p90: hours(ages, 0.9) },
      openOver30Days: ages.filter((h) => h >= 30 * 24).length,
    },
    tables: {
      byRepository: ranked(byRepo.map(({ full_name, ...r }) => ({ repository: full_name, ...r })), limit, "activity"),
      byAuthor: ranked(authors.map((r) => ({ ...r })), limit, "pull requests"),
      openPullRequests: ranked(
        byAge.map((r) => ({
          repository: r.full_name, number: r.number, title: r.title, author: r.author,
          ageDays: round(n(r.age_hours) / 24), ...lines(r), comments: n(r.comments), reviews: n(r.reviews),
        })),
        limit,
        "age, oldest first",
      ),
      daily: series(daily.map((r) => ({ day: r.day, opened: n(r.opened), merged: n(r.merged) })), limit),
    },
  };
}

async function contributors(ctx: ReadContext): Promise<PageData> {
  const { scope, prOnly, limit } = ctx;
  const queries = commitQueries(ctx);
  const [weekly, people] = await Promise.all([queries.weekly(), queries.people()]);
  const wanted = scope.logins ? new Set(scope.logins.map((l) => l.toLowerCase())) : null;
  const listed = people.filter((p) => !wanted || wanted.has(p.login.toLowerCase()));
  const active = listed.filter((p) => n(p.commits) > 0).sort((a, b) => n(b.commits) - n(a.commits));
  return {
    notes: [
      "A co-authored commit counts once for each of its authors.",
      prOnly ? PR_LOG : "GitHub reports commits by whole weeks, so the first and last week can reach past the period.",
    ],
    summary: {
      commits: weekly.reduce((a, r) => a + n(r.commits), 0),
      additions: weekly.reduce((a, r) => a + n(r.additions), 0),
      deletions: weekly.reduce((a, r) => a + n(r.deletions), 0),
      activePeople: active.length,
      quietPeople: listed.length - active.length,
    },
    tables: {
      people: ranked(
        active.map((p) => ({
          person: p.login, commits: n(p.commits), ...lines(p), repositories: n(p.repos), commitsAllTime: n(p.commits_all),
          lastWeek: p.last_week == null ? null : week(n(p.last_week)),
        })),
        limit,
        "commits",
      ),
      weekly: series(weekly.map(weekTotals), limit),
    },
  };
}

async function commits(ctx: ReadContext): Promise<PageData> {
  const { db, scope, prOnly, limit } = ctx;
  const queries = commitQueries(ctx);
  const [from, to] = commitBounds(scope.range, prOnly);
  const [weekly, byRepo, byPerson, daily] = await Promise.all([
    queries.weekly(),
    queries.byRepo(),
    queries.byPerson(),
    prOnly
      ? q.prCommitDayOfWeek(db, scope.repoIds, from, to, scope.logins)
      : q.commitActivityDaily(db, scope.repoIds, from, to),
  ]);
  const days = DAYS.map((day) => ({ day, commits: 0 }));
  for (const r of daily) days[r.dow].commits += n(r.commits);
  const busiest = weekly.reduce<q.WeekPoint | null>((best, r) => (best && n(best.commits) >= n(r.commits) ? best : r), null);
  return {
    notes: [
      prOnly ? PR_LOG : "Commits by day of the week cover at most the last 52 weeks, and everyone: GitHub does not split them by person.",
    ],
    summary: {
      commits: weekly.reduce((a, r) => a + n(r.commits), 0),
      activeWeeks: weekly.filter((r) => n(r.commits) > 0).length,
      busiestWeek: busiest ? { week: week(busiest.week), commits: n(busiest.commits) } : null,
    },
    tables: {
      byRepository: ranked(byRepo.map((r) => ({ repository: r.full_name, commits: n(r.commits), ...lines(r) })), limit, "commits"),
      byPerson: ranked(byPerson.map(personTotals), limit, "commits"),
      byDayOfWeek: { total: days.length, rows: days },
      weekly: series(weekly.map(weekTotals), limit),
    },
  };
}

async function codeFrequency(ctx: ReadContext): Promise<PageData> {
  const queries = commitQueries(ctx);
  const [weekly, byRepo, byPerson] = await Promise.all([queries.codeWeekly(), queries.codeByRepo(), queries.byPerson()]);
  const additions = weekly.reduce((a, r) => a + n(r.additions), 0);
  const deletions = weekly.reduce((a, r) => a + n(r.deletions), 0);
  const changed = (rows: Array<{ additions: number; deletions: number }>) =>
    rows.filter((r) => r.additions + r.deletions > 0).sort((a, b) => b.additions + b.deletions - a.additions - a.deletions);
  return {
    notes: [
      "Repositories add up to the totals. People can add up to more: a co-authored commit's lines count for each author.",
      ...(ctx.prOnly ? [PR_LOG] : []),
    ],
    summary: { additions, deletions, net: additions - deletions },
    tables: {
      byRepository: ranked(changed(byRepo.map((r) => ({ repository: r.full_name, ...lines(r) }))), ctx.limit, "lines changed"),
      byPerson: ranked(changed(byPerson.map((r) => ({ person: r.login, ...lines(r) }))), ctx.limit, "lines changed"),
      weekly: series(weekly.map((r) => ({ week: week(r.week), ...lines(r) })), ctx.limit),
    },
  };
}

async function punchCard({ db, scope }: ReadContext): Promise<PageData> {
  const cells = (await q.punchcardTotals(db, scope.repoIds)).map((c) => ({ dow: c.dow, hour: c.hour, commits: n(c.commits) }));
  const sum = (keep: (c: (typeof cells)[number]) => boolean) => cells.filter(keep).reduce((a, c) => a + c.commits, 0);
  const total = sum(() => true);
  const peak = cells.reduce<(typeof cells)[number] | null>((best, c) => (best && best.commits >= c.commits ? best : c), null);
  return {
    notes: ["All time, whatever the period: GitHub gives this no dates.", NO_PEOPLE],
    summary: {
      commits: total,
      peak: peak ? { day: DAYS[peak.dow], hour: peak.hour, commits: peak.commits } : null,
      weekendPercent: total ? percent(sum((c) => c.dow === 0 || c.dow === 6) / total) : 0,
      weekdayNineToSixPercent: total ? percent(sum((c) => c.dow >= 1 && c.dow <= 5 && c.hour >= 9 && c.hour < 18) / total) : 0,
    },
    tables: {
      byDay: { total: 7, rows: DAYS.map((day, dow) => ({ day, commits: sum((c) => c.dow === dow) })) },
      byHour: { total: 24, rows: Array.from({ length: 24 }, (_, hour) => ({ hour, commits: sum((c) => c.hour === hour) })) },
    },
  };
}

async function community({ db, scope, limit }: ReadContext): Promise<PageData> {
  const rows = await q.communityRows(db, scope.repoIds);
  const checks = {
    description: "has_desc", readme: "has_readme", licence: "has_license", contributing: "has_contrib",
    codeOfConduct: "has_coc", issueTemplate: "has_issue_tpl", pullRequestTemplate: "has_pr_tpl", securityPolicy: "has_security",
  } as const;
  const names = Object.keys(checks) as Array<keyof typeof checks>;
  const listed = [...rows].sort((a, b) => n(a.health) - n(b.health) || a.full_name.localeCompare(b.full_name));
  return {
    notes: ["As of the last sync, whatever the period.", NO_PEOPLE],
    summary: {
      repositories: rows.length,
      averageHealth: rows.length ? Math.round(rows.reduce((a, r) => a + n(r.health), 0) / rows.length) : 0,
      repositoriesWith: Object.fromEntries(names.map((name) => [name, rows.filter((r) => n(r[checks[name]]) === 1).length])),
    },
    tables: {
      repositories: ranked(
        listed.map((r) => ({
          repository: r.full_name, health: n(r.health), missing: names.filter((name) => n(r[checks[name]]) !== 1),
        })),
        limit,
        "health, lowest first",
      ),
    },
  };
}

async function traffic({ db, scope, limit }: ReadContext): Promise<PageData> {
  const [daily, byRepo, paths, referrers] = await Promise.all([
    q.trafficDaily(db, scope.repoIds, scope.fromDay, scope.toDay),
    q.trafficByRepo(db, scope.repoIds, scope.fromDay, scope.toDay),
    q.topTrafficPaths(db, scope.repoIds, limit),
    q.topTrafficReferrers(db, scope.repoIds, limit),
  ]);
  const days = [...countBy(daily, (r) => r.day)].sort(([a], [b]) => a.localeCompare(b)).map(([day, rows]) => {
    const count = (view: boolean) => rows.filter((r) => (r.kind === "view") === view).reduce((a, r) => a + n(r.count), 0);
    return { day, views: count(true), clones: count(false) };
  });
  return {
    notes: [
      "GitHub keeps 14 days, so history starts at the first sync, and only repositories the token can push to have any.",
      "Paths and referrers are the latest 14-day snapshot, whatever the period. Daily uniques cannot be added up across days.",
      NO_PEOPLE,
    ],
    summary: {
      views: byRepo.reduce((a, r) => a + n(r.views), 0),
      clones: byRepo.reduce((a, r) => a + n(r.clones), 0),
      repositoriesWithTraffic: byRepo.filter((r) => n(r.views) + n(r.clones) > 0).length,
    },
    tables: {
      byRepository: ranked(byRepo.map(({ full_name, ...r }) => ({ repository: full_name, ...r })), limit, "views"),
      paths: { total: paths.length, rows: paths.map((r) => ({ ...r })) },
      referrers: { total: referrers.length, rows: referrers.map((r) => ({ ...r })) },
      daily: series(days, limit),
    },
  };
}

async function dependencies({ db, scope, limit }: ReadContext): Promise<PageData> {
  const [ecosystems, top, drift, alerts] = await Promise.all([
    q.dependencyTotals(db, scope.repoIds),
    q.topDependencies(db, scope.repoIds, limit),
    q.dependencyDrift(db, scope.repoIds, limit),
    q.dependabotAlertRows(db, scope.repoIds),
  ]);
  const severity = countBy(alerts, (a) => (a.severity ?? "unknown").toLowerCase());
  return {
    notes: ["As of the last sync, whatever the period.", NO_PEOPLE, "mostShared and versionDrift hold at most limit rows, so their totals are not counts of everything."],
    summary: {
      packages: ecosystems.reduce((a, e) => a + n(e.packages), 0),
      openAlerts: alerts.length,
      alertsBySeverity: Object.fromEntries([...severity].map(([name, rows]) => [name, rows.length])),
      alertsOnDriftingPackages: alerts.filter((a) => n(a.drifting) === 1).length,
    },
    tables: {
      ecosystems: { total: ecosystems.length, rows: ecosystems.map((r) => ({ ...r })) },
      alerts: ranked(
        alerts.map((a) => ({
          repository: a.full_name, severity: a.severity, package: a.package, ecosystem: a.ecosystem, summary: a.summary,
          ghsa: a.ghsa_id, created: a.created_at?.slice(0, 10) ?? null, versionsDiffer: n(a.drifting) === 1,
        })),
        limit,
        "severity",
      ),
      versionDrift: { total: drift.length, rows: drift.map((r) => ({ ...r })) },
      mostShared: { total: top.length, rows: top.map((r) => ({ ...r })) },
    },
  };
}

async function network({ db, scope, limit }: ReadContext): Promise<PageData> {
  const [branches, forks] = await Promise.all([q.branchCounts(db, scope.repoIds), q.forkRows(db, scope.repoIds)]);
  return {
    notes: ["As of the last sync, whatever the period.", NO_PEOPLE],
    summary: {
      branches: branches.reduce((a, r) => a + n(r.branches), 0),
      protectedBranches: branches.reduce((a, r) => a + n(r.protected_branches), 0),
      repositoriesWithNoProtection: branches.filter((r) => n(r.protected_branches) === 0).length,
      forks: forks.length,
    },
    tables: {
      repositories: ranked(
        branches.map((r) => ({
          repository: r.full_name, defaultBranch: r.default_branch, branches: n(r.branches), protectedBranches: n(r.protected_branches),
        })),
        limit,
        "branches",
      ),
    },
  };
}

async function forks({ db, scope, limit }: ReadContext): Promise<PageData> {
  const rows = await q.forkRows(db, scope.repoIds, scope.logins);
  const recent = new Date(Date.now() - 90 * 86_400_000).toISOString();
  return {
    notes: ["As of the last sync, whatever the period.", "The people filter means who owns the fork."],
    summary: {
      forks: rows.length,
      pushedInLast90Days: rows.filter((f) => (f.pushed_at ?? "") >= recent).length,
      owners: new Set(rows.map((f) => f.owner_login)).size,
    },
    tables: { forks: ranked(rows.map((r) => ({ ...r })), limit, "the page's order") },
  };
}

async function actionsUsage({ db, scope, limit }: ReadContext): Promise<PageData> {
  const args = [db, scope.repoIds, scope.fromIso, scope.toIso] as const;
  const [summary, daily, runs] = await Promise.all([q.actionsSummary(...args), q.actionsDaily(...args), q.workflowDurations(...args)]);
  const { totalMs, ...counts } = summary;
  const minutes = (ms: number) => round(ms / 60_000);
  const byRepo = [...countBy(runs, (r) => r.full_name)]
    .map(([repository, rows]) => ({ repository, runs: rows.length, minutes: minutes(rows.reduce((a, r) => a + n(r.duration_ms), 0)) }))
    .sort((a, b) => b.minutes - a.minutes);
  return {
    notes: ["Minutes are elapsed time from start to finish, not billable minutes.", NO_PEOPLE],
    summary: { ...counts, minutes: minutes(totalMs) },
    tables: {
      byRepository: ranked(byRepo, limit, "minutes"),
      daily: series(
        daily.map((r) => ({ day: r.day, runs: n(r.runs), success: n(r.success), failure: n(r.failure), minutes: minutes(n(r.total_ms)) })),
        limit,
      ),
    },
  };
}

async function actionsPerformance({ db, scope, limit }: ReadContext): Promise<PageData> {
  const runs = await q.workflowDurations(db, scope.repoIds, scope.fromIso, scope.toIso);
  const seconds = (values: number[], p: number) => Math.round((percentile(values, p) ?? 0) / 1000);
  const describe = (rows: typeof runs) => {
    const durations = rows.map((r) => n(r.duration_ms));
    const failures = rows.filter((r) => r.conclusion === "failure").length;
    return {
      runs: rows.length, failures, failurePercent: rows.length ? percent(failures / rows.length) : 0,
      p50Seconds: seconds(durations, 0.5), p90Seconds: seconds(durations, 0.9), p99Seconds: seconds(durations, 0.99),
      totalMinutes: round(durations.reduce((a, d) => a + d, 0) / 60_000),
    };
  };
  const workflows = [...countBy(runs, (r) => `${r.full_name}\0${r.name ?? "(unnamed)"}`).values()]
    .map((rows) => ({ repository: rows[0].full_name, workflow: rows[0].name ?? "(unnamed)", ...describe(rows) }))
    .sort((a, b) => b.totalMinutes - a.totalMinutes);
  return {
    notes: ["Durations are elapsed time, queueing included, not billable minutes.", NO_PEOPLE],
    summary: { workflows: workflows.length, ...describe(runs) },
    tables: { workflows: ranked(workflows, limit, "total minutes") },
  };
}

function shareOf(rows: readonly q.OwnershipCell[], nameOf: (r: q.OwnershipCell) => string, otherOf: (r: q.OwnershipCell) => string) {
  const top = rows.reduce((best, r) => (n(r.commits) > n(best.commits) ? r : best), rows[0]);
  const share = concentration(rows.map((r) => n(r.commits)));
  return { name: nameOf(rows[0]), commits: share.total, others: share.contributors, top: otherOf(top), topPercent: percent(share.top1) };
}

async function ownership({ db, scope, limit }: ReadContext): Promise<PageData> {
  const cells = await q.ownershipCells(db, scope.repoIds, scope.range.fromWeek, scope.range.toWeek, scope.logins);
  const people = [...countBy(cells, (r) => r.login.toLowerCase()).values()]
    .map((rows) => shareOf(rows, (r) => r.login, (r) => r.full_name)).sort((a, b) => b.commits - a.commits);
  const repos = [...countBy(cells, (r) => String(r.repo_id)).values()]
    .map((rows) => shareOf(rows, (r) => r.full_name, (r) => r.login)).sort((a, b) => b.commits - a.commits);
  const all = concentration(people.map((p) => p.commits));
  return {
    notes: ["Ownership here is share of commits in the period. line-ownership has who wrote the code that is there now."],
    summary: {
      commits: all.total, people: all.contributors, repositories: repos.length,
      top1Percent: percent(all.top1), top3Percent: percent(all.top3), top5Percent: percent(all.top5),
      repositoriesWithOnePerson: repos.filter((r) => r.others === 1).length,
    },
    tables: {
      repositories: ranked(
        repos.map((r) => ({ repository: r.name, commits: r.commits, people: r.others, topPerson: r.top, topPersonPercent: r.topPercent })),
        limit,
        "commits",
      ),
      people: ranked(
        people.map((p) => ({ person: p.name, commits: p.commits, repositories: p.others, topRepository: p.top, topRepositoryPercent: p.topPercent })),
        limit,
        "commits",
      ),
    },
  };
}

async function lineOwnership({ db, scope, limit }: ReadContext): Promise<PageData> {
  const revisions = await ownershipRevisions(db, scope.repoIds);
  const saved: Array<{ row: (typeof revisions)[number]; report: OwnershipReport }> = [];
  // One at a time: a report is a large JSON document, and dozens at once is a lot to hold twice.
  for (const row of revisions) {
    const report = row.hasReport ? await ownershipReport(db, row.repoId) : null;
    if (report) saved.push({ row, report });
  }
  const summary = aggregateOwnership(
    saved.map((s) => s.report), "person", scope.logins ?? [], await ownershipAccountIndex(db), saved.map((s) => s.row.repoId),
  );
  const repositories = saved
    .map(({ row }, i) => ({ row, ...summary.byRepository[i] }))
    .filter((r) => r.totalLines > 0)
    .sort((a, b) => b.totalLines - a.totalLines);
  return {
    notes: [
      "Surviving lines on each default branch as last synced, whatever the period.",
      "Each co-author is credited with the whole line, so people can add up to more than 100%.",
      "People with matched false are Git identities with no known GitHub account.",
    ],
    summary: {
      survivingLines: summary.totalLines, people: summary.authors.length, coauthoredLines: summary.coauthoredLines,
      repositoriesWithData: saved.length, repositoriesWithout: revisions.length - saved.length,
    },
    tables: {
      people: ranked(
        summary.authors.map((a) => ({ person: a.login ?? a.author, matched: a.matched === true, lines: a.lines, percent: percent(a.share) })),
        limit,
        "lines",
      ),
      repositories: ranked(
        repositories.map(({ row, totalLines, authors }) => ({
          repository: row.fullName, lines: totalLines, people: authors.length,
          topPerson: authors[0]?.login ?? authors[0]?.author ?? null, topPersonPercent: percent(authors[0]?.share ?? 0),
          calculated: row.calculatedAt?.slice(0, 10) ?? null,
        })),
        limit,
        "lines",
      ),
    },
  };
}

async function people(ctx: ReadContext): Promise<PageData> {
  const { db, scope, limit } = ctx;
  const { repoIds, fromIso, toIso, range, logins } = scope;
  const queries = commitQueries(ctx);
  const [everyone, cells, authors, merged] = await Promise.all([
    queries.people(),
    q.ownershipCells(db, repoIds, range.fromWeek, range.toWeek, logins),
    q.pulseAuthors(db, repoIds, fromIso, toIso, logins),
    q.mergedPrScatter(db, repoIds, fromIso, toIso, logins),
  ]);
  const key = (login: string | null) => (login ?? "").toLowerCase();
  const wanted = logins ? new Set(logins.map(key)) : null;
  const where = countBy(cells, (r) => key(r.login));
  const prs = new Map(authors.map((a) => [key(a.author), a]));
  const mergedBy = countBy(merged, (r) => key(r.author));
  const listed = everyone
    .filter((p) => !wanted || wanted.has(key(p.login)))
    .sort((a, b) => n(b.commits) - n(a.commits) || n(b.commits_all) - n(a.commits_all));
  return {
    notes: [
      "People quiet in the period are listed too, with zero commits.",
      ...(ctx.prOnly ? [`${PR_LOG} topRepositories counts every commit.`] : []),
    ],
    summary: { people: listed.length, activePeople: listed.filter((p) => n(p.commits) > 0).length },
    tables: {
      people: ranked(
        listed.map((p) => {
          const pr = prs.get(key(p.login));
          const repos = [...(where.get(key(p.login)) ?? [])].sort((a, b) => n(b.commits) - n(a.commits));
          return {
            person: p.login, commits: n(p.commits), ...lines(p), commitsAllTime: n(p.commits_all), repositories: n(p.repos),
            topRepositories: repos.slice(0, 5).map((r) => ({ repository: r.full_name, commits: n(r.commits) })),
            prsOpened: n(pr?.prs_opened), prsMerged: n(pr?.prs_merged),
            hoursToMergeP50: hours((mergedBy.get(key(p.login)) ?? []).map((r) => n(r.hours)).filter((h) => h >= 0), 0.5),
            lastWeek: p.last_week == null ? null : week(n(p.last_week)),
          };
        }),
        limit,
        "commits",
      ),
    },
  };
}

async function roster({ db, scope, limit }: ReadContext): Promise<PageData> {
  const { fromWeek, toWeek } = scope.range;
  const rows = await q.rosterRows(db, scope.repoIds, fromWeek, toWeek, scope.logins);
  const arrived = rows.filter((r) => n(r.first_week) >= fromWeek && n(r.first_week) <= toWeek);
  const quiet = rows.filter((r) => n(r.last_week) < fromWeek);
  const describe = (r: q.RosterRow) => ({
    person: r.login, firstWeek: week(n(r.first_week)), lastWeek: week(n(r.last_week)),
    weeksQuiet: Math.max(0, Math.round((toWeek - n(r.last_week)) / WEEK_SECONDS)),
    commits: n(r.commits), commitsAllTime: n(r.commits_all), repositoriesAllTime: n(r.repos_all), repositoriesLeftCold: n(r.left_repos),
  });
  return {
    notes: ["A repository left cold is one whose most recent week with commits was this person alone."],
    summary: {
      arrived: arrived.length, quiet: quiet.length, active: rows.filter((r) => n(r.commits) > 0).length,
      leftARepositoryCold: quiet.filter((r) => n(r.left_repos) > 0).length,
    },
    tables: {
      arrived: ranked([...arrived].sort((a, b) => n(b.first_week) - n(a.first_week)).map(describe), limit, "most recent first"),
      quiet: ranked([...quiet].sort((a, b) => n(b.last_week) - n(a.last_week)).map(describe), limit, "most recently quiet first"),
      everyone: ranked([...rows].sort((a, b) => n(b.commits) - n(a.commits)).map(describe), limit, "commits in the period"),
    },
  };
}

async function scorecard({ db, scope, limit }: ReadContext): Promise<PageData> {
  const { repoIds, fromIso, toIso } = scope;
  const [cells, health, alerts, merged, open, views] = await Promise.all([
    q.ownershipCells(db, repoIds, scope.range.fromWeek, scope.range.toWeek),
    q.communityRows(db, repoIds),
    q.dependabotAlertRows(db, repoIds),
    q.mergedPrScatter(db, repoIds, fromIso, toIso),
    q.openPullRequests(db, repoIds, new Date().toISOString()),
    q.trafficByRepo(db, repoIds, scope.fromDay, scope.toDay),
  ]);
  const name = (r: { full_name: string }) => r.full_name;
  const owned = countBy(cells, name);
  const healthOf = new Map(health.map((r) => [r.full_name, n(r.health)]));
  const alertsOf = countBy(alerts, name);
  const mergedOf = countBy(merged, name);
  const openOf = countBy(open, name);
  const viewsOf = new Map(views.map((r) => [r.full_name, n(r.views)]));
  const names = new Set([owned, healthOf, alertsOf, mergedOf, openOf, viewsOf].flatMap((m) => [...m.keys()]));
  const rows = [...names].map((repository) => {
    const share = concentration((owned.get(repository) ?? []).map((r) => n(r.commits)));
    return {
      repository, commits: share.total, people: share.contributors, topPersonPercent: percent(share.top1),
      communityHealth: healthOf.get(repository) ?? 0, openAlerts: alertsOf.get(repository)?.length ?? 0,
      openPullRequests: openOf.get(repository)?.length ?? 0,
      hoursToMergeP50: hours((mergedOf.get(repository) ?? []).map((r) => n(r.hours)).filter((h) => h >= 0), 0.5),
      views: viewsOf.get(repository) ?? 0,
    };
  }).sort((a, b) => b.commits - a.commits || a.repository.localeCompare(b.repository));
  return {
    notes: ["The people filter does not apply: each row describes a whole repository."],
    summary: {
      repositories: rows.length,
      onePersonHas80Percent: rows.filter((r) => r.people > 0 && r.topPersonPercent >= 80).length,
      withOpenAlerts: rows.filter((r) => r.openAlerts > 0).length,
      withOpenPullRequests: rows.filter((r) => r.openPullRequests > 0).length,
      healthUnder50: rows.filter((r) => r.communityHealth > 0 && r.communityHealth < 50).length,
    },
    tables: { repositories: ranked(rows, limit, "commits") },
  };
}

/** Keyed by page, so adding one to the navigation without a reader does not compile. */
export const PAGE_READERS: Record<ContentPageId, (ctx: ReadContext) => Promise<PageData>> = {
  pulse,
  contributors,
  community,
  traffic,
  commits,
  "code-frequency": codeFrequency,
  "punch-card": punchCard,
  dependencies,
  network,
  forks,
  "actions-usage": actionsUsage,
  "actions-performance": actionsPerformance,
  ownership,
  "line-ownership": lineOwnership,
  people,
  roster,
  scorecard,
};
