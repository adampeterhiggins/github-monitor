import { useMemo } from "react";
import { useScope, useScopedQuery } from "../lib/hooks";
import {
  codeFrequencyByRepo,
  codeFrequencyWeekly,
  commitsByPerson,
  prCodeFrequencyByRepo,
  prCodeFrequencyWeekly,
  prCommitsByPerson,
} from "../lib/db/queries";
import { useApp } from "../lib/state/app";
import { BySwitch, useBy } from "../components/BySwitch";
import { BackfillNotice } from "../components/BackfillNotice";
import { PrOnlyNote, PrOnlyToggle } from "../components/PrOnlyFilter";
import { axisWeeksFor, commitBounds, formatDate } from "../lib/agg/weeks";
import { PageShell } from "../components/PageShell";
import { DivergingWeekly, RankedBars } from "../components/charts";
import { ReadingChart, ReadingOptions, useReading } from "../components/ReadingChart";
import { ChartCard, DataTable, StatTile, full } from "../components/ui";

/** The diverging pair's order: additions first, as the bars draw them above. */
const LINE_SERIES = [
  { key: "additions", label: "Additions", slot: 0 },
  { key: "deletions", label: "Deletions", slot: 1 },
];

export function CodeFrequency() {
  const scope = useScope();
  const reading = useReading("code-frequency", "week");

  const prOnly = useApp((s) => s.prOnly);
  const weekly = useScopedQuery(
    "code-frequency",
    scope,
    (db) =>
      (prOnly ? prCodeFrequencyWeekly : codeFrequencyWeekly)(
        db, scope.repoIds, ...commitBounds(scope.range, prOnly), scope.logins,
      ),
    { key: String(prOnly) },
  );

  const [by, setBy] = useBy("code-frequency", "repos");
  const byRepos = by === "repos";
  /**
   * Repositories come from the chart's own source and add up to it. People come
   * from the per-account stats, which credit a co-authored commit to each author.
   */
  const changed = useScopedQuery(
    "code-frequency-by",
    scope,
    async (db) => {
      const [from, to] = commitBounds(scope.range, prOnly);
      const rows = byRepos
        ? (await (prOnly ? prCodeFrequencyByRepo : codeFrequencyByRepo)(db, scope.repoIds, from, to, scope.logins)).map(
            (r) => ({ ...r, key: String(r.id), name: r.full_name }),
          )
        : (await (prOnly ? prCommitsByPerson : commitsByPerson)(db, scope.repoIds, from, to, scope.logins)).map(
            (r) => ({ ...r, key: r.login.toLowerCase(), name: r.login }),
          );
      return rows
        .map(({ key, name, additions, deletions }) => {
          const added = Number(additions);
          const deleted = Number(deletions);
          return { key, name, additions: added, deletions: deleted, churn: added + deleted };
        })
        .filter((r) => r.churn > 0)
        .sort((a, b) => b.churn - a.churn);
    },
    { key: `${by}:${prOnly}` },
  );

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
    const byWeek = new Map(weekly.data?.map((r) => [r.week, r]) ?? []);
    return axisWeeks.map((week) => ({
      week,
      additions: Number(byWeek.get(week)?.additions ?? 0),
      deletions: Number(byWeek.get(week)?.deletions ?? 0),
    }));
  }, [weekly.data, axisWeeks]);

  const additions = series.reduce((a, d) => a + d.additions, 0);
  const deletions = series.reduce((a, d) => a + d.deletions, 0);
  const net = additions - deletions;
  const churn = additions + deletions;
  const biggest = series.reduce(
    (best, d) => (d.additions + d.deletions > best.additions + best.deletions ? d : best),
    { week: 0, additions: 0, deletions: 0 },
  );

  return (
    <PageShell
      title="Code frequency"
      subtitle={`Lines added and removed each week across ${full(scope.repoIds.length)} ${
        scope.repoIds.length === 1 ? "repository" : "repositories"
      }`}
      userFilter="full"
      partialUserNote={null}
      filterExtra={<PrOnlyToggle />}
    >
      <div className="flex flex-col gap-4">
        {prOnly ? <BackfillNotice repoIds={scope.repoIds} kinds={["commits"]} /> : null}
        <PrOnlyNote extra="Commits GitHub could not attribute to an account are not in the daily log, so totals can sit below the unfiltered view." />
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatTile label="Additions" value={additions} />
          <StatTile label="Deletions" value={deletions} />
          <StatTile
            label="Net change"
            value={`${net >= 0 ? "+" : "−"}${full(Math.abs(net))}`}
            hint={net >= 0 ? "Codebase grew" : "Codebase shrank"}
          />
          <StatTile label="Total churn" value={churn} hint="Additions plus deletions" />
        </div>

        <ChartCard
          title="Additions and deletions over time"
          subtitle={
            prOnly
              ? `Weekly lines from PR commits, ${formatDate(scope.range.firstDay * 1000)} to ${formatDate(
                  scope.range.lastDay * 1000,
                )}`
              : scope.filteredByUser
              ? `Weekly, attributed to the selected contributors — totals may sit slightly below the unfiltered view, which counts all default-branch changes including any GitHub could not attribute to an account`
              : `Weekly from ${formatDate(scope.range.fromWeek * 1000)} to ${formatDate(
                  scope.range.toWeek * 1000,
                )}`
          }
          loading={weekly.isFetching}
          actions={
            <>
              {biggest.week ? (
                <span className="mr-1 text-[12px] text-ink-secondary">
                  Largest week: {formatDate(biggest.week * 1000)}
                </span>
              ) : null}
              <ReadingOptions state={reading} />
            </>
          }
          table={
            <DataTable
              rows={series.filter((d) => d.additions > 0 || d.deletions > 0)}
              maxHeight={340}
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
                  key: "additions",
                  header: "Additions",
                  align: "right",
                  render: (r) => full(r.additions),
                  sortValue: (r) => r.additions,
                },
                {
                  key: "deletions",
                  header: "Deletions",
                  align: "right",
                  render: (r) => full(r.deletions),
                  sortValue: (r) => r.deletions,
                },
                {
                  key: "net",
                  header: "Net",
                  align: "right",
                  render: (r) => {
                    const n = r.additions - r.deletions;
                    return (
                      <span style={{ color: n >= 0 ? "var(--delta-up)" : "var(--delta-down)" }}>
                        {n >= 0 ? "+" : "−"}
                        {full(Math.abs(n))}
                      </span>
                    );
                  },
                  sortValue: (r) => r.additions - r.deletions,
                },
              ]}
            />
          }
        >
          <ReadingChart
            state={reading}
            rows={series}
            series={LINE_SERIES}
            valueLabel="lines"
            metricLabel="Lines"
            height={300}
          >
            <DivergingWeekly data={series} height={300} />
          </ReadingChart>
        </ChartCard>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ChartCard
          title={byRepos ? "Lines changed by repository" : "Lines changed by person"}
          subtitle={
            byRepos
              ? "Top 12 by additions plus deletions"
              : "Top 12 by additions plus deletions. Co-authors each get full credit"
          }
          loading={changed.isFetching}
          actions={<BySwitch label="Rank lines changed by" value={by} onChange={setBy} />}
          table={
            <DataTable
              rows={changed.data ?? []}
              maxHeight={340}
              rowKey={(r) => r.key}
              initialSort={{ key: "churn", dir: "desc" }}
              columns={[
                {
                  key: "name",
                  header: byRepos ? "Repository" : "Contributor",
                  render: (r) => r.name,
                  sortValue: (r) => r.name,
                },
                {
                  key: "additions",
                  header: "Additions",
                  align: "right",
                  render: (r) => full(r.additions),
                  sortValue: (r) => r.additions,
                },
                {
                  key: "deletions",
                  header: "Deletions",
                  align: "right",
                  render: (r) => full(r.deletions),
                  sortValue: (r) => r.deletions,
                },
                {
                  key: "churn",
                  header: "Churn",
                  align: "right",
                  render: (r) => full(r.churn),
                  sortValue: (r) => r.churn,
                },
              ]}
            />
          }
        >
          <RankedBars
            valueLabel="lines changed"
            data={(changed.data ?? []).slice(0, 12).map((r) => ({
              name: r.name.split("/").pop() ?? r.name,
              value: r.churn,
            }))}
          />
        </ChartCard>

        <ChartCard
          title="Busiest weeks by churn"
          subtitle="Top 12 weeks by additions plus deletions"
          loading={weekly.isFetching}
          table={
            <DataTable
              rows={[...series].sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions)).slice(0, 12)}
              rowKey={(r) => r.week}
              columns={[
                { key: "week", header: "Week of", render: (r) => formatDate(r.week * 1000) },
                {
                  key: "churn",
                  header: "Churn",
                  align: "right",
                  render: (r) => full(r.additions + r.deletions),
                  sortValue: (r) => r.additions + r.deletions,
                },
              ]}
            />
          }
        >
          <RankedBars
            valueLabel="lines changed"
            data={[...series]
              .sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))
              .slice(0, 12)
              .map((d) => ({
                name: formatDate(d.week * 1000),
                value: d.additions + d.deletions,
              }))}
          />
        </ChartCard>
        </div>
      </div>
    </PageShell>
  );
}
