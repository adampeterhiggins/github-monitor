import { useMemo } from "react";
import { useScope, useScopedQuery } from "../lib/hooks";
import {
  commitActivityDaily,
  commitsByPerson,
  commitsByRepo,
  contributorWeeklyTotals,
  prCommitDayOfWeek,
  prCommitsByPerson,
  prCommitsByRepo,
  prCommitWeeklyTotals,
} from "../lib/db/queries";
import { useApp } from "../lib/state/app";
import { BySwitch, useBy } from "../components/BySwitch";
import { BackfillNotice } from "../components/BackfillNotice";
import { PrOnlyNote, PrOnlyToggle } from "../components/PrOnlyFilter";
import { WEEK_SECONDS, axisWeeksFor, commitBounds, formatDate } from "../lib/agg/weeks";
import { PageShell } from "../components/PageShell";
import { GroupedColumns, RankedBars, WeeklyColumns } from "../components/charts";
import { ReadingChart, ReadingOptions, useReading } from "../components/ReadingChart";
import { Card, CardHeader, ChartCard, DataTable, StatTile, full } from "../components/ui";

const COMMIT_SERIES = [{ key: "value", label: "Commits", slot: 0 }];

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function Commits() {
  const scope = useScope();
  const reading = useReading("commits", "week");
  const prOnly = useApp((s) => s.prOnly);
  const opts = { key: String(prOnly) };

  // PR-only reads the daily log throughout: the weekly stats cannot tell PR commits apart.
  const weekly = useScopedQuery(
    "commits-weekly",
    scope,
    (db) =>
      (prOnly ? prCommitWeeklyTotals : contributorWeeklyTotals)(
        db, scope.repoIds, ...commitBounds(scope.range, prOnly), scope.logins,
      ),
    opts,
  );

  // `commit_activity` has no contributor dimension, so this one stays unfiltered,
  // unless PR-only reads the log, which has one.
  const daily = useScopedQuery(
    "commits-daily",
    scope,
    (db) =>
      prOnly
        ? prCommitDayOfWeek(db, scope.repoIds, ...commitBounds(scope.range, true), scope.logins)
        : commitActivityDaily(db, scope.repoIds, scope.range.fromWeek, scope.range.toWeek),
    opts,
  );

  /** One choice for the ranking and the totals under it, so the two always describe the same rows. */
  const [by, setBy] = useBy("commits", "repos");
  const byRepos = by === "repos";
  const ranked = useScopedQuery(
    "commits-ranked",
    scope,
    async (db): Promise<Array<{ key: string; name: string; commits: number; additions: number; deletions: number }>> => {
      const [from, to] = commitBounds(scope.range, prOnly);
      if (byRepos) {
        const rows = await (prOnly ? prCommitsByRepo : commitsByRepo)(db, scope.repoIds, from, to, scope.logins);
        return rows.map((r) => ({ ...r, key: String(r.id), name: r.full_name }));
      }
      const rows = await (prOnly ? prCommitsByPerson : commitsByPerson)(db, scope.repoIds, from, to, scope.logins);
      return rows.map((r) => ({ ...r, key: r.login.toLowerCase(), name: r.login }));
    },
    { key: `${by}:${prOnly}` },
  );
  const nameHeader = byRepos ? "Repository" : "Contributor";

  const axisWeeks = useMemo(
    () =>
      axisWeeksFor(
        scope.range.fromWeek,
        scope.range.toWeek,
        (weekly.data ?? []).map((r) => r.week),
      ),
    [scope.range.fromWeek, scope.range.toWeek, weekly.data],
  );

  const series = useMemo(() => {
    const byWeek = new Map(weekly.data?.map((r) => [r.week, Number(r.commits)]) ?? []);
    return axisWeeks.map((week) => ({ week, value: byWeek.get(week) ?? 0 }));
  }, [weekly.data, axisWeeks]);

  const dayOfWeek = useMemo(() => {
    const totals = Array.from({ length: 7 }, () => 0);
    for (const row of daily.data ?? []) totals[row.dow] += Number(row.commits);
    return DAY_NAMES.map((name, i) => ({ name: name.slice(0, 3), commits: totals[i] }));
  }, [daily.data]);

  const total = series.reduce((a, d) => a + d.value, 0);
  const activeWeeks = series.filter((d) => d.value > 0).length;
  const busiest = series.reduce((best, d) => (d.value > best.value ? d : best), { week: 0, value: 0 });
  const busiestDay = dayOfWeek.reduce(
    (best, d) => (d.commits > best.commits ? d : best),
    { name: "—", commits: 0 },
  );

  // `commit_activity` only covers the last 52 weeks, unlike the contributor series.
  const dayDataTruncated =
    !prOnly && scope.range.fromWeek < Math.floor(Date.now() / 1000) - 52 * WEEK_SECONDS;

  return (
    <PageShell
      title="Commits"
      subtitle={`Commit volume across ${full(scope.repoIds.length)} ${
        scope.repoIds.length === 1 ? "repository" : "repositories"
      }`}
      userFilter={prOnly ? "full" : "partial"}
      filterExtra={<PrOnlyToggle />}
      partialUserNote={
        <>
          The contributor filter applies to <strong>Commits over time</strong>, the stat tiles and
          the repository and contributor breakdowns. It does <strong>not</strong> apply to{" "}
          <strong>Commits by day of week</strong>: that comes from GitHub's{" "}
          <code>commit_activity</code> endpoint, which reports totals per day with no
          per-contributor breakdown. That chart continues to show all contributors.
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {prOnly ? <BackfillNotice repoIds={scope.repoIds} kinds={["commits"]} /> : null}
        <PrOnlyNote extra="Commits by day of week then follows the contributor filter too." />
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatTile label="Commits" value={total} hint="Default branch, excluding merges" />
          <StatTile label="Active weeks" value={activeWeeks} hint={`of ${full(series.length)} in range`} />
          <StatTile
            label="Busiest week"
            value={busiest.value}
            hint={busiest.week ? `Week of ${formatDate(busiest.week * 1000)}` : "—"}
          />
          <StatTile
            label="Weekly average"
            value={activeWeeks ? Math.round(total / series.length) : 0}
            hint="Across all weeks in range"
          />
        </div>

        <ChartCard
          title="Commits over time"
          subtitle={`Weekly from ${formatDate(commitBounds(scope.range, prOnly)[0] * 1000)} to ${formatDate(
            commitBounds(scope.range, prOnly)[1] * 1000,
          )}`}
          loading={weekly.isFetching}
          actions={<ReadingOptions state={reading} />}
          table={
            <DataTable
              rows={series.filter((d) => d.value > 0)}
              maxHeight={320}
              rowKey={(r) => r.week}
              initialSort={{ key: "week", dir: "desc" }}
              columns={[
                {
                  key: "week",
                  header: "Week of",
                  render: (r) => formatDate(r.week * 1000),
                  sortValue: (r) => r.week,
                },
                {
                  key: "value",
                  header: "Commits",
                  align: "right",
                  render: (r) => full(r.value),
                  sortValue: (r) => r.value,
                },
              ]}
            />
          }
        >
          <ReadingChart
            state={reading}
            rows={series}
            series={COMMIT_SERIES}
            valueLabel="commits"
            metricLabel="Commits"
            height={260}
            withBrush
          >
            <WeeklyColumns data={series} metricLabel="commits" height={260} withBrush />
          </ReadingChart>
        </ChartCard>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <ChartCard
            title="Commits by day of week"
            subtitle={
              prOnly
                ? "PR commits in the selected period"
                : scope.filteredByUser
                ? "All contributors — GitHub supplies no per-contributor day breakdown"
                : dayDataTruncated
                  ? "GitHub supplies day-level detail for the last 52 weeks only"
                  : "Summed across the selected period"
            }
            loading={daily.isFetching}
            table={
              <DataTable
                rows={dayOfWeek}
                rowKey={(r) => r.name}
                columns={[
                  { key: "day", header: "Day", render: (r) => r.name },
                  {
                    key: "commits",
                    header: "Commits",
                    align: "right",
                    render: (r) => full(r.commits),
                    sortValue: (r) => r.commits,
                  },
                ]}
              />
            }
            actions={
              <span className="mr-1 text-[12px] text-ink-secondary">
                Peak: {busiestDay.name}
              </span>
            }
          >
            <GroupedColumns
              data={dayOfWeek}
              series={[{ key: "commits", label: "Commits", slot: 0 }]}
              height={220}
            />
          </ChartCard>

          <ChartCard
            title={byRepos ? "Commits by repository" : "Commits by person"}
            subtitle="Top 12 in the selected period"
            loading={ranked.isFetching}
            actions={<BySwitch label="Rank commits by" value={by} onChange={setBy} />}
            table={
              <DataTable
                rows={ranked.data ?? []}
                maxHeight={260}
                rowKey={(r) => r.key}
                initialSort={{ key: "commits", dir: "desc" }}
                columns={[
                  { key: "name", header: nameHeader, render: (r) => r.name, sortValue: (r) => r.name },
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
              data={(ranked.data ?? []).slice(0, 12).map((r) => ({
                name: r.name.split("/").pop() ?? r.name,
                value: Number(r.commits),
              }))}
            />
          </ChartCard>
        </div>

        <Card>
          <CardHeader
            title={byRepos ? "Repository totals" : "Contributor totals"}
            subtitle={
              byRepos
                ? "Every selected repository with activity in this period"
                : "Everyone with commits in the selected repositories and period"
            }
            actions={<BySwitch label="Totals by" value={by} onChange={setBy} />}
          />
          <DataTable
            rows={ranked.data ?? []}
            maxHeight={420}
            rowKey={(r) => r.key}
            initialSort={{ key: "commits", dir: "desc" }}
            columns={[
              { key: "name", header: nameHeader, render: (r) => r.name, sortValue: (r) => r.name },
              {
                key: "commits",
                header: "Commits",
                align: "right",
                render: (r) => full(Number(r.commits)),
                sortValue: (r) => Number(r.commits),
              },
              {
                key: "net",
                header: "Net lines",
                align: "right",
                render: (r) => {
                  const net = Number(r.additions) - Number(r.deletions);
                  return (
                    <span style={{ color: net >= 0 ? "var(--delta-up)" : "var(--delta-down)" }}>
                      {net >= 0 ? "+" : "−"}
                      {full(Math.abs(net))}
                    </span>
                  );
                },
                sortValue: (r) => Number(r.additions) - Number(r.deletions),
              },
            ]}
          />
        </Card>
      </div>
    </PageShell>
  );
}
