import { useMemo, useState } from "react";
import { useScope, useScopedQuery } from "../lib/hooks";
import {
  commitDailyRepoBreakdown,
  commitsByPerson,
  contributorRepoBreakdown,
  contributorWeekBounds,
  contributorWeeklyTotals,
  listContributorMeta,
  listContributors,
  listRepoSummaries,
  mergedPrDurations,
  prCommitWeeklyTotals,
  prCommitsByPerson,
  prContributorList,
  prRepoSummaries,
  pulseAuthors,
  pulseByRepo,
  repoLabel,
  repoWeekBounds,
} from "../lib/db/queries";
import { PERIODS, axisWeeksFor, commitBounds, formatDate, weekToDate } from "../lib/agg/weeks";
import { useApp } from "../lib/state/app";
import { PageShell } from "../components/PageShell";
import { BySwitch, RepoMark, useBy, type By } from "../components/BySwitch";
import { HideInactiveToggle, useHideInactive } from "../components/HideInactive";
import { BackfillNotice } from "../components/BackfillNotice";
import { PrOnlyNote, PrOnlyToggle } from "../components/PrOnlyFilter";
import { RankedBars, WeeklyColumns } from "../components/charts";
import { ReadingChart, ReadingOptions, useReading } from "../components/ReadingChart";
import { denseWeeks } from "../lib/agg/reading";
import {
  Callout,
  Card,
  ChartCard,
  DataTable,
  EmptyState,
  Spinner,
  StatTile,
  full,
} from "../components/ui";

const COMMIT_SERIES = [{ key: "value", label: "Commits", slot: 0 }];

function hoursLabel(h: number): string {
  if (h <= 0) return "—";
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 48) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

/** One entry in the rail: a person, or a repository and the people in it. */
interface Subject {
  /** Lowercased login, or the repository id as text. */
  id: string;
  kind: By;
  name: string;
  avatar: string | null;
  url: string | null;
  commits: number;
  commitsAll: number;
  additions: number;
  deletions: number;
  /** Repositories a person touched in the period, or people in a repository. */
  others: number;
}

function SubjectMark({ subject, size }: { subject: Subject; size: number }) {
  if (subject.kind === "repos") return <RepoMark size={size} />;
  return subject.avatar ? (
    <img src={subject.avatar} alt="" width={size} height={size} className="shrink-0 rounded-full" loading="lazy" />
  ) : (
    <span className="shrink-0 rounded-full" style={{ width: size, height: size, background: "var(--wash-strong)" }} />
  );
}

export function People() {
  const scope = useScope();
  const period = useApp((s) => s.period);
  const periodLabel = PERIODS.find((p) => p.id === period)?.label ?? "the selected period";
  const reading = useReading("person-commits", "week");
  /** PR-only reads the daily log for commits and lines; merge times are PRs already. */
  const prOnly = useApp((s) => s.prOnly);

  const [by, setBy] = useBy("people", "people");
  const byRepos = by === "repos";
  const repos = useApp((s) => s.repos);
  const multipleOrgs = useApp((s) => s.orgs.length > 1);

  const people = useScopedQuery(
    "people-list",
    scope,
    (db) =>
      (prOnly ? prContributorList : listContributors)(db, scope.repoIds, ...commitBounds(scope.range, prOnly)),
    { enabled: !byRepos, key: String(prOnly) },
  );
  const repoList = useScopedQuery(
    "people-repo-list",
    scope,
    (db) =>
      (prOnly ? prRepoSummaries : listRepoSummaries)(
        db, scope.repoIds, ...commitBounds(scope.range, prOnly), scope.logins,
      ),
    { enabled: byRepos, key: String(prOnly) },
  );
  const meta = useScopedQuery("people-meta", scope, (db) => listContributorMeta(db));
  const personBounds = useScopedQuery("people-bounds", scope, (db) => contributorWeekBounds(db, scope.repoIds), {
    enabled: !byRepos,
  });
  const repoBounds = useScopedQuery("people-repo-bounds", scope, (db) => repoWeekBounds(db, scope.repoIds), {
    enabled: byRepos,
  });

  const everyone = useMemo<Subject[]>(() => {
    if (byRepos) {
      const byId = new Map(repos.map((r) => [r.id, r]));
      return (repoList.data ?? []).map((r) => {
        const repo = byId.get(r.id);
        return {
          id: String(r.id),
          kind: "repos",
          name: repo ? repoLabel(repo, multipleOrgs) : r.full_name,
          avatar: null,
          url: r.html_url,
          commits: Number(r.commits),
          commitsAll: Number(r.commits_all),
          additions: Number(r.additions),
          deletions: Number(r.deletions),
          others: Number(r.people),
        };
      });
    }
    const wanted = scope.logins ? new Set(scope.logins.map((l) => l.toLowerCase())) : null;
    return (people.data ?? [])
      .filter((p) => !wanted || wanted.has(p.login.toLowerCase()))
      .map((p) => ({
        id: p.login.toLowerCase(),
        kind: "people",
        name: p.login,
        avatar: p.avatar_url,
        url: p.html_url,
        commits: Number(p.commits),
        commitsAll: Number(p.commits_all),
        additions: Number(p.additions),
        deletions: Number(p.deletions),
        others: Number(p.repos),
      }));
  }, [byRepos, repos, multipleOrgs, repoList.data, people.data, scope.logins]);

  const [hideInactive, setHideInactive] = useHideInactive();
  const active = useMemo(() => everyone.filter((s) => s.commits > 0), [everyone]);
  const listed = hideInactive ? active : everyone;
  const inactive = everyone.length - active.length;

  /** The pick on each side, so going back and forth returns to where each was left. */
  const [selected, setSelected] = useState<Record<By, string | null>>({ people: null, repos: null });
  const subject = listed.find((s) => s.id === selected[by]) ?? listed[0] ?? null;
  const id = subject?.id ?? null;
  const listQuery = byRepos ? repoList : people;

  const personMeta = byRepos ? undefined : (meta.data ?? []).find((m) => m.login.toLowerCase() === id);
  const span = byRepos
    ? (repoBounds.data ?? []).find((b) => String(b.repo_id) === id)
    : (personBounds.data ?? []).find((b) => b.login.toLowerCase() === id);

  /** What the detail queries read: one person everywhere, or everyone in one repository. */
  const detailRepoIds = byRepos && id != null ? [Number(id)] : scope.repoIds;
  const detailLogins = byRepos || id == null ? scope.logins : [id];
  const detail = { enabled: id != null, key: `${by}:${id ?? ""}` };
  const commitDetail = { enabled: id != null, key: `${by}:${id ?? ""}:${prOnly}` };

  const weekly = useScopedQuery(
    "people-weekly",
    scope,
    (db) =>
      (prOnly ? prCommitWeeklyTotals : contributorWeeklyTotals)(
        db, detailRepoIds, ...commitBounds(scope.range, prOnly), detailLogins,
      ),
    commitDetail,
  );

  /** A person's repositories, or a repository's people. */
  const others = useScopedQuery(
    "people-others",
    scope,
    async (db): Promise<Array<{ name: string; commits: number; additions: number; deletions: number }>> => {
      const [from, to] = commitBounds(scope.range, prOnly);
      if (byRepos) {
        const rows = await (prOnly ? prCommitsByPerson : commitsByPerson)(
          db, detailRepoIds, from, to, detailLogins,
        );
        return rows.map((r) => ({ ...r, name: r.login }));
      }
      const rows = prOnly
        ? await commitDailyRepoBreakdown(db, id!, scope.repoIds, from, to, true)
        : await contributorRepoBreakdown(db, id!, scope.repoIds, from, to);
      return rows.map((r) => ({ ...r, name: r.full_name }));
    },
    commitDetail,
  );

  const durations = useScopedQuery(
    "people-durations",
    scope,
    (db) => mergedPrDurations(db, detailRepoIds, scope.fromIso, scope.toIso, detailLogins),
    detail,
  );

  const pullRequests = useScopedQuery(
    "people-prs",
    scope,
    async (db): Promise<{ prs_opened: number; prs_merged: number } | null> => {
      const rows = await (byRepos ? pulseByRepo : pulseAuthors)(
        db, detailRepoIds, scope.fromIso, scope.toIso, detailLogins,
      );
      return rows[0] ?? null;
    },
    detail,
  );

  const weekSeries = useMemo(
    () => (weekly.data ?? []).map((r) => ({ week: r.week, value: Number(r.commits) })),
    [weekly.data],
  );
  /** Every week in range, quiet ones included, for the readings to run over. */
  const weekRows = useMemo(
    () =>
      denseWeeks(
        weekSeries,
        ["value"],
        axisWeeksFor(scope.range.fromWeek, scope.range.toWeek, weekSeries.map((r) => r.week)),
      ),
    [weekSeries, scope.range.fromWeek, scope.range.toWeek],
  );

  const leadTimes = useMemo(
    () => (durations.data ?? []).map((d) => Number(d.hours)).filter((h) => Number.isFinite(h) && h >= 0),
    [durations.data],
  );

  const prs = pullRequests.data;

  return (
    <PageShell
      title="People"
      subtitle={`${
        byRepos ? "One repository and the people in it" : "One person across the selected repositories"
      } — ${periodLabel.toLowerCase()}`}
      userFilter="full"
      filterExtra={<PrOnlyToggle />}
    >
      <BackfillNotice repoIds={scope.repoIds} kinds={prOnly ? ["commits", "pulse"] : ["pulse"]} />
      <PrOnlyNote
        className="mb-3"
        extra="Merge times and PR counts are unchanged: they already describe pull requests."
      />
      <Callout>
        GitHub's profile is one person across all of GitHub. This page is one
        person across <em>this</em> organisation: the repositories they touch,
        the shape of their weeks, and how long their pull requests take to merge.
        Switch the list to repositories to read the same things about one
        repository and the people in it. The contributor filter narrows both.
      </Callout>

      <div className="flex flex-wrap items-center gap-3">
        <BySwitch label="List" value={by} onChange={setBy} />
        <HideInactiveToggle value={hideInactive} onChange={setHideInactive} count={inactive} />
      </div>

      {listed.length === 0 && listQuery.data == null && listQuery.isFetching ? (
        <div className="flex h-40 items-center justify-center gap-2 text-[12px] text-ink-muted" role="status">
          <Spinner /> Loading {byRepos ? "repositories" : "people"}…
        </div>
      ) : listed.length === 0 ? (
        <EmptyState
          title={
            everyone.length > 0
              ? "No commits in this period"
              : byRepos ? "No repositories with commits in this selection" : "No contributors in this selection"
          }
          body={
            everyone.length > 0
              ? "Try a longer period, or untick “Hide inactive” to list everything that was quiet."
              : "Pick repositories that have commits, or clear the contributor filter."
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[240px_minmax(0,1fr)]">
          <Card padded={false}>
            <div className="border-b border-hairline px-3 py-2 text-[11px] font-medium uppercase tracking-wide text-ink-muted">
              {full(listed.length)}{" "}
              {byRepos
                ? listed.length === 1 ? "repository" : "repositories"
                : listed.length === 1 ? "person" : "people"}
            </div>
            <ul className="max-h-[640px] overflow-y-auto">
              {listed.map((s) => {
                const current = s.id === id;
                return (
                  <li key={s.id}>
                    <button
                      type="button"
                      onClick={() => setSelected((prev) => ({ ...prev, [by]: s.id }))}
                      aria-current={current ? "true" : undefined}
                      className={
                        "flex w-full items-center gap-2 px-3 py-2 text-left text-[12.5px] transition-colors " +
                        (current
                          ? "bg-wash-strong font-medium text-ink"
                          : "text-ink-secondary hover:bg-wash hover:text-ink")
                      }
                    >
                      <SubjectMark subject={s} size={22} />
                      <span className="min-w-0 flex-1 truncate" title={s.name}>{s.name}</span>
                      <span className="shrink-0 tabular text-[11px] text-ink-muted">{full(s.commits)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Card>

          {subject ? (
            <div className="flex flex-col gap-4">
              <Card>
                <div className="flex items-start gap-3">
                  <SubjectMark subject={subject} size={44} />
                  <div className="min-w-0">
                    <a
                      href={subject.url ?? personMeta?.html_url ?? undefined}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[16px] font-semibold text-accent hover:underline"
                    >
                      {subject.name}
                    </a>
                    <p className="mt-0.5 text-[12px] text-ink-secondary">
                      {span
                        ? `First commit week of ${formatDate(weekToDate(Number(span.first_week)))} · last ${formatDate(
                            weekToDate(Number(span.last_week)),
                          )}`
                        : "No commit span in the selected repositories"}
                      {personMeta?.type ? ` · ${personMeta.type}` : ""}
                    </p>
                  </div>
                </div>
              </Card>

              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <StatTile
                  label="Commits"
                  value={subject.commits}
                  hint={`${full(subject.commitsAll)} all time${byRepos ? "" : " in these repos"}`}
                />
                <StatTile
                  label={byRepos ? "Contributors" : "Repositories"}
                  value={subject.others}
                  hint={byRepos ? "Committed in the period" : "Touched in the period"}
                />
                <StatTile
                  label="Lines added"
                  value={subject.additions}
                  hint={`${full(subject.deletions)} deleted`}
                />
                <StatTile
                  label="Median time to merge"
                  value={hoursLabel(percentile(leadTimes, 0.5))}
                  hint={
                    prs
                      ? `${full(Number(prs.prs_merged))} merged · ${full(Number(prs.prs_opened))} opened`
                      : "No merged pull requests"
                  }
                />
              </div>

              <ChartCard
                title="Commits by week"
                subtitle={byRepos ? "In this repository and period" : "In the selected repositories and period"}
                loading={weekly.isFetching}
                actions={<ReadingOptions state={reading} />}
                table={
                  <DataTable
                    rows={weekly.data ?? []}
                    maxHeight={280}
                    rowKey={(r) => r.week}
                    initialSort={{ key: "week", dir: "desc" }}
                    columns={[
                      {
                        key: "week",
                        header: "Week",
                        render: (r) => formatDate(weekToDate(r.week)),
                        sortValue: (r) => r.week,
                      },
                      {
                        key: "commits",
                        header: "Commits",
                        align: "right",
                        render: (r) => full(Number(r.commits)),
                        sortValue: (r) => Number(r.commits),
                      },
                      {
                        key: "additions",
                        header: "Additions",
                        align: "right",
                        render: (r) => full(Number(r.additions)),
                        sortValue: (r) => Number(r.additions),
                      },
                      {
                        key: "deletions",
                        header: "Deletions",
                        align: "right",
                        render: (r) => full(Number(r.deletions)),
                        sortValue: (r) => Number(r.deletions),
                      },
                    ]}
                  />
                }
              >
                <ReadingChart
                  state={reading}
                  rows={weekRows}
                  series={COMMIT_SERIES}
                  valueLabel="commits"
                  metricLabel="Commits"
                  height={220}
                >
                  <WeeklyColumns data={weekSeries} metricLabel="commits" height={220} />
                </ReadingChart>
              </ChartCard>

              <ChartCard
                title={byRepos ? "Contributors" : "Repositories"}
                subtitle={byRepos ? "Who committed to it in the period" : "Where their commits landed in the period"}
                loading={others.isFetching}
                table={
                  <DataTable
                    rows={others.data ?? []}
                    maxHeight={280}
                    rowKey={(r) => r.name}
                    initialSort={{ key: "commits", dir: "desc" }}
                    columns={[
                      {
                        key: "name",
                        header: byRepos ? "Contributor" : "Repository",
                        render: (r) => r.name,
                        sortValue: (r) => r.name,
                      },
                      {
                        key: "commits",
                        header: "Commits",
                        align: "right",
                        render: (r) => full(Number(r.commits)),
                        sortValue: (r) => Number(r.commits),
                      },
                      {
                        key: "additions",
                        header: "Additions",
                        align: "right",
                        render: (r) => full(Number(r.additions)),
                        sortValue: (r) => Number(r.additions),
                      },
                      {
                        key: "deletions",
                        header: "Deletions",
                        align: "right",
                        render: (r) => full(Number(r.deletions)),
                        sortValue: (r) => Number(r.deletions),
                      },
                    ]}
                  />
                }
              >
                <RankedBars
                  valueLabel="commits"
                  data={(others.data ?? []).slice(0, 12).map((r) => ({
                    name: r.name.split("/").pop() ?? r.name,
                    value: Number(r.commits),
                  }))}
                />
              </ChartCard>
            </div>
          ) : null}
        </div>
      )}
    </PageShell>
  );
}
