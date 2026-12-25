import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import type Database from "@tauri-apps/plugin-sql";
import { isBot } from "../bots";
import { captureChart, chartCards, pickChart } from "../chartImage";
import { NO_CONTRIBUTORS } from "../contributorSelection";
import { dayKey, WEEK_SECONDS } from "../agg/weeks";
import { commitLogBackfillRepoIds, listContributors, listSavedFilters, historyBackfillRepoIds, syncProblems } from "../db/queries";
import { cancelSync, type SyncMode } from "../ingest/sync";
import { queryClient } from "../queryClient";
import { buildScope, orgVisibleRepos, scopedRepoIds } from "../scope";
import { useApp } from "../state/app";
import { NAV, SETTINGS_GROUPS, useNav, type ContentPageId } from "../state/nav";
import { startSync, syncableRepoIds, useSyncFailure } from "../state/syncRun";
import { PAGE_READERS } from "./pages";
import { peopleContext, ready } from "./context";
import { chartColours, contributorMappings, maintenance, prepareBackup, prepareRestore, savedSelections, themes } from "./manage";
import { resolveDates, resolvePeople, resolveRepos, withoutBots } from "./select";
import { changeSetting, readSettings } from "./settings";

/** What agents can ask of the page. The names are the tool names in tools.json. */

interface ScopeParams {
  repos?: string[];
  people?: string[];
  period?: string;
  from?: string;
  to?: string;
  exclude_bots?: boolean;
  pr_only?: boolean;
}

/** Where to find these in the database: dates are stored three ways. */
const DATABASE_NOTES = [
  "week and day columns in contributor_weeks, code_frequency, commit_activity, participation and commit_log are Unix seconds at 00:00 UTC (weeks start on Sunday): date(week, 'unixepoch').",
  "day columns in traffic_daily and snapshot_day are YYYY-MM-DD. created_at, merged_at and other *_at columns are ISO 8601 text.",
  "Join on repos.id = repo_id. repo_selection.included is 1 for repositories selected in the app; a repository with no row counts as selected.",
  "Logins can differ in case between tables: compare LOWER(login).",
  "commit_log has one row per credited account, so count DISTINCT sha for commits. contributor_weeks is per person, repository and week.",
  "sync_state says how each kind of data last fared for each repository.",
  "pull_requests, issues and workflow_runs go all the way back only where history_state has complete = 1 for that repository and kind; elsewhere older ones are missing. GitHub itself drops old workflow runs.",
];

async function logins(db: Database, params: ScopeParams, current: string[]): Promise<string[]> {
  if (!params.people && !params.exclude_bots) return current;
  const ctx = await peopleContext(db);
  const chosen = params.people ? resolvePeople(params.people, ctx) : current;
  return params.exclude_bots ? withoutBots(chosen, ctx) : chosen;
}

function visibleRepoIds(): number[] {
  const { repos, orgs, hiddenOrgs, selectedRepoIds } = useApp.getState();
  return scopedRepoIds(selectedRepoIds, orgVisibleRepos(repos, orgs.length, hiddenOrgs), repos);
}

/** The app's current filters, with any of them replaced. */
async function scopeFor(db: Database, params: ScopeParams) {
  const app = useApp.getState();
  const dates = resolveDates(params);
  return buildScope({
    db,
    repoIds: params.repos ? resolveRepos(params.repos, app.repos, await listSavedFilters(db, "repos")) : visibleRepoIds(),
    selectedLogins: await logins(db, params, app.selectedLogins),
    period: dates?.period ?? app.period,
    customFrom: dates ? dates.customFrom : app.customFrom,
    customTo: dates ? dates.customTo : app.customTo,
    xAxisOnly: !app.periodFilterValues,
    nowMs: Date.now(),
  });
}

/** The first few of a list, and how many there are: a filter can hold hundreds. */
function some(names: readonly string[], most = 8) {
  return names.length <= most ? names : [...names.slice(0, most), `and ${names.length - most} more`];
}

function describeFilters(scope: Awaited<ReturnType<typeof scopeFor>>, period: string, prOnly: boolean) {
  const names = new Map(useApp.getState().repos.map((r) => [r.id, r.full_name]));
  const people = scope.logins?.filter((l) => l !== NO_CONTRIBUTORS);
  return {
    period,
    from: scope.range.fromMs === 0 ? "the beginning" : scope.fromDay,
    to: scope.toDay,
    repositoryCount: scope.repoIds.length,
    repositories: some(scope.repoIds.map((id) => names.get(id) ?? String(id))),
    peopleCount: people?.length,
    people: people ? some(people) : "everyone",
    prOnly,
  };
}

async function status() {
  const { db, app } = ready();
  const scope = await scopeFor(db, {});
  const nav = useNav.getState();
  const [version, problems, commitGaps, pulseGaps, actionsGaps, people] = await Promise.all([
    getVersion(),
    syncProblems(db),
    commitLogBackfillRepoIds(db, app.selectedRepoIds),
    historyBackfillRepoIds(db, "pulse", app.selectedRepoIds),
    historyBackfillRepoIds(db, "actions", app.selectedRepoIds),
    listContributors(db, app.repos.map((r) => r.id)),
  ]);
  return {
    version,
    login: app.login,
    organisations: app.orgs.map((org) => ({ name: org, syncPaused: app.pausedOrgs.includes(org.toLowerCase()) })),
    repositories: { known: app.repos.length, selected: app.selectedRepoIds.length },
    people: people.length,
    showing: nav.page === "settings" ? `settings/${nav.settingsSub}` : nav.page,
    filters: describeFilters(scope, app.period, app.prOnly),
    lastSync: app.lastSyncAt,
    sync: {
      running: app.syncing,
      ...(app.syncing && app.sync
        ? { label: app.sync.label, current: app.sync.current, done: app.sync.done, total: app.sync.total, mode: app.sync.mode }
        : {}),
      ...(useSyncFailure.getState().failure ? { failed: useSyncFailure.getState().failure } : {}),
      unfinishedItems: problems.length,
      // Selected repositories whose older data is missing. A sync that names them fills it in, archived or not.
      incompleteHistory: { dailyCommits: commitGaps.length, pullRequestsAndIssues: pulseGaps.length, actionsRuns: actionsGaps.length },
    },
  };
}

async function readPage(params: ScopeParams & { page?: string; limit?: number }) {
  const { db, app } = ready();
  // The schema's list of pages has already been applied.
  const reader = PAGE_READERS[params.page as ContentPageId];
  const scope = await scopeFor(db, params);
  if (!scope.repoIds.length) throw new Error("No repositories are selected. Pass repos, for example all.");
  const prOnly = params.pr_only ?? app.prOnly;
  const limit = Math.min(1000, Math.max(1, params.limit ?? 50));
  const data = await reader({ db, scope, prOnly, limit });
  const notes = [...data.notes];
  // The page shows a banner for this. Without it the counts are just quietly low.
  if (prOnly) {
    const behind = await commitLogBackfillRepoIds(db, scope.repoIds);
    if (behind.length) notes.push(`${behind.length} of these repositories have no complete daily log yet, so PR-only counts miss some of their commits.`);
  }
  if (["pulse", "people", "scorecard"].includes(params.page ?? "")) {
    const behind = await historyBackfillRepoIds(db, "pulse", scope.repoIds);
    if (behind.length) notes.push(`${behind.length} of these repositories are missing older pull requests and issues, so counts for earlier periods are too low. Syncing them fills the gap.`);
  }
  if (params.page?.startsWith("actions-")) {
    const behind = await historyBackfillRepoIds(db, "actions", scope.repoIds);
    if (behind.length) notes.push(`${behind.length} of these repositories are missing Actions runs, so counts and minutes are too low. Syncing them fills the gap.`);
  }
  return {
    page: params.page,
    title: NAV.find((p) => p.id === params.page)?.label,
    lastSync: app.lastSyncAt,
    filters: describeFilters(scope, params.from ? "custom" : params.period ?? app.period, prOnly),
    ...data,
    notes,
  };
}

function listRepositories(params: { search?: string; selected?: boolean; limit?: number }) {
  const { app } = ready();
  const search = params.search?.toLowerCase();
  const selected = new Set(app.selectedRepoIds);
  const found = app.repos.filter(
    (r) => (!search || r.full_name.toLowerCase().includes(search)) && (params.selected == null || selected.has(r.id) === params.selected),
  );
  return {
    total: found.length,
    repositories: found.slice(0, params.limit ?? 200).map((r) => ({
      name: r.full_name, selected: selected.has(r.id), private: r.private === 1, archived: r.archived === 1, fork: r.fork === 1,
      language: r.language, pushed: r.pushed_at?.slice(0, 10) ?? null, description: r.description,
    })),
  };
}

async function listPeople(params: { search?: string; limit?: number }) {
  const { db, app } = ready();
  const search = params.search?.toLowerCase();
  const found = (await listContributors(db, app.repos.map((r) => r.id)))
    .filter((p) => !search || p.login.toLowerCase().includes(search))
    .sort((a, b) => Number(b.commits_all) - Number(a.commits_all));
  return {
    total: found.length,
    people: found.slice(0, params.limit ?? 200).map((p) => ({
      login: p.login, commitsAllTime: Number(p.commits_all),
      lastWeek: p.last_week == null ? null : dayKey(Number(p.last_week) * 1000),
      weeksQuiet: p.last_week == null ? null : Math.max(0, Math.floor((Date.now() / 1000 - Number(p.last_week)) / WEEK_SECONDS)),
      bot: isBot(p.login, app.botPatterns),
    })),
  };
}

async function describeDatabase(params: { table?: string }) {
  const { db } = ready();
  const tables = await db.select<Array<{ name: string; sql: string }>>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  if (params.table) {
    const table = tables.find((t) => t.name.toLowerCase() === params.table!.toLowerCase());
    if (!table) throw new Error(`No table called ${params.table}. Tables: ${tables.map((t) => t.name).join(", ")}.`);
    return { table: table.name, sql: table.sql, notes: DATABASE_NOTES };
  }
  const columns = await db.select<Array<{ table_name: string; columns: string }>>(
    `SELECT m.name AS table_name, group_concat(c.name, ', ') AS columns
     FROM sqlite_master m JOIN pragma_table_info(m.name) c
     WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' GROUP BY m.name ORDER BY m.name`,
  );
  return { tables: Object.fromEntries(columns.map((c) => [c.table_name, c.columns])), notes: DATABASE_NOTES };
}

/** The page's own part of the window: the sidebar is the same everywhere. */
const mainElement = () => document.querySelector("main");

function readScreen() {
  const nav = useNav.getState();
  const main = mainElement();
  // Settings covers the page it returns to, which stays mounted underneath.
  const parts = main ? [...main.children].filter((el) => !(el as HTMLElement).inert) : [document.body];
  const text = parts.map((el) => (el as HTMLElement).innerText).join("\n").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  return { showing: main ? (nav.page === "settings" ? `settings/${nav.settingsSub}` : nav.page) : "setup", text };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Wait for the page to finish loading, so what comes next sees it. Polled rather
 * than tied to animation frames, which stop while the window is hidden.
 */
async function settled(): Promise<void> {
  const deadline = Date.now() + 20_000;
  let quiet = 0;
  while (quiet < 3 && Date.now() < deadline) {
    await sleep(100);
    quiet = queryClient.isFetching() ? 0 : quiet + 1;
  }
}

function showPage(page: string) {
  const nav = useNav.getState();
  const sub = SETTINGS_GROUPS.flatMap((g) => g.items).find((item) => `settings/${item.id}` === page);
  if (sub) return nav.openSettings(sub.id);
  const content = NAV.find((item) => item.id === page);
  if (!content) throw new Error(`Unknown page "${page}"`);
  nav.navigate(content.id);
}

async function openPage(params: { page?: string }) {
  ready();
  showPage(params.page ?? "");
  await settled();
  return { showing: params.page };
}

/**
 * Bring every running animation to its end, so a picture never catches a chart
 * half drawn. Waiting is not enough: WebKit slows a covered window's animations.
 */
async function finishAnimations() {
  // Twice, because a chart measures itself and draws only after the first paint.
  for (let i = 0; i < 2; i++) {
    await sleep(150);
    for (const animation of document.getAnimations()) {
      // A spinner has no end to go to.
      if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish();
    }
    for (const svg of document.querySelectorAll("svg")) svg.setCurrentTime(svg.getCurrentTime() + 60);
  }
  await sleep(50);
}

/** The app's side of `screenshot`: show what was asked for, then say it is ready. */
async function prepareScreenshot(params: { page?: string; at?: string }) {
  if (params.page != null) showPage(params.page);
  await settled();
  if (params.at) {
    const wanted = params.at.toLowerCase();
    const headings = [...(mainElement()?.querySelectorAll<HTMLElement>("h1, h2, h3, h4") ?? [])].filter((h) => !h.closest("[inert]"));
    const heading = headings.find((h) => h.innerText.toLowerCase().includes(wanted));
    if (!heading) {
      throw new Error(`No heading contains "${params.at}". Headings: ${headings.map((h) => h.innerText.trim()).filter(Boolean).join("; ")}.`);
    }
    heading.scrollIntoView({ block: "start", behavior: "instant" });
    // Charts further down draw only once they are scrolled near.
    await settled();
  }
  await finishAnimations();
  const nav = useNav.getState();
  return {
    showing: nav.page === "settings" ? `settings/${nav.settingsSub}` : nav.page,
    // The web view can be taller than the page, reaching under the title bar.
    width: window.innerWidth,
    height: window.innerHeight,
  };
}

/** Have a card draw what it leaves until it is scrolled near, then put the page back where it was. */
async function drawAll(card: HTMLElement) {
  if (!card.querySelector("[data-pending]")) return;
  const scroller = card.closest<HTMLElement>(".overflow-y-auto");
  const at = scroller?.scrollTop ?? 0;
  card.scrollIntoView({ block: "center", behavior: "instant" });
  for (let i = 0; i < 50 && card.querySelector("[data-pending]"); i++) await sleep(100);
  await settled();
  if (scroller) scroller.scrollTop = at;
}

/** The app's side of `save_chart`: the charts on a page, or one of them drawn. The app writes the file. */
async function prepareChart(params: { page?: string; chart?: string }) {
  ready();
  if (params.page != null) showPage(params.page);
  await settled();
  const { page } = useNav.getState();
  if (page === "settings") throw new Error("The app is showing Settings, which has no charts. Pass a page.");
  const charts = chartCards(mainElement() ?? document);
  const names = charts.map((c) => c.name);
  if (params.chart == null) return { page, charts: names };
  const { card } = charts[pickChart(names, params.chart)];
  await drawAll(card);
  // Charts measure themselves before they draw.
  await finishAnimations();
  const { name, ...image } = await captureChart(card);
  return { page, chart: name, ...image };
}

async function changeSettingAndSettle(params: Parameters<typeof changeSetting>[0]) {
  ready();
  const changed = await changeSetting(params);
  await settled();
  return changed;
}

async function setFilters(params: ScopeParams) {
  const { db, app } = ready();
  // Everything is worked out before anything changes, so a mistake in one leaves all alone.
  const dates = resolveDates(params);
  const repoIds = params.repos ? resolveRepos(params.repos, app.repos, await listSavedFilters(db, "repos")) : null;
  const selected = await logins(db, params, app.selectedLogins);
  if (repoIds) {
    await app.setSelectedRepos(repoIds);
    // An organisation switched off in the filter would hide what was just chosen.
    const chosen = new Set(repoIds);
    const owners = new Set(app.repos.filter((r) => chosen.has(r.id)).map((r) => r.owner.toLowerCase()));
    if (app.hiddenOrgs.some((org) => owners.has(org))) app.setHiddenOrgs(app.hiddenOrgs.filter((org) => !owners.has(org)));
  }
  if (params.people || params.exclude_bots) app.setSelectedLogins(selected);
  if (dates) {
    app.setPeriod(dates.period, dates.customFrom != null && dates.customTo != null ? { from: dates.customFrom, to: dates.customTo } : undefined);
  }
  if (params.pr_only != null) app.setPrOnly(params.pr_only);
  await settled();
  const now = useApp.getState();
  return { filters: describeFilters(await scopeFor(db, {}), now.period, now.prOnly) };
}

async function sync(params: { action?: string; mode?: string; repos?: string[] }) {
  const { db, app } = ready();
  if (params.action === "cancel") {
    if (!app.syncing) return { cancelled: false, reason: "No sync was running" };
    cancelSync();
    return { cancelled: true };
  }
  if (params.action != null && params.action !== "start") throw new Error(`Unknown action "${params.action}"`);
  if (app.syncing) throw new Error("A sync is already running. Follow it with status, or cancel it first.");
  const mode = params.mode ?? "incremental";
  if (!["incremental", "resume", "full"].includes(mode)) throw new Error(`Unknown mode "${mode}"`);
  const wanted = params.repos ? resolveRepos(params.repos, app.repos, await listSavedFilters(db, "repos")) : app.selectedRepoIds;
  const repoIds = syncableRepoIds(wanted);
  if (!repoIds.length) throw new Error("Nothing to sync: no repositories selected, or syncing is paused for all of them");
  // Not awaited: a sync takes minutes. Repositories named outright are fetched even when archived.
  void startSync({ mode: mode as SyncMode, repoIds, ...(params.repos ? { includeArchived: true } : {}) });
  return { started: true, mode, repositories: repoIds.length };
}

/** Arguments are checked against tools.json before they get here. */
export const HANDLERS: Record<string, (params: any) => unknown> = {
  status,
  read_page: readPage,
  list_repositories: listRepositories,
  list_people: listPeople,
  describe_database: describeDatabase,
  read_screen: readScreen,
  open_page: openPage,
  prepare_screenshot: prepareScreenshot,
  prepare_chart: prepareChart,
  set_filters: setFilters,
  read_settings: (params) => (ready(), readSettings(params)),
  change_setting: changeSettingAndSettle,
  saved_selections: savedSelections,
  contributor_mappings: contributorMappings,
  chart_colours: chartColours,
  themes,
  maintenance,
  prepare_backup: prepareBackup,
  prepare_restore: prepareRestore,
  sync,
};

export const respond = (id: number, answer: { result: unknown } | { error: string }) => invoke("agent_respond", { id, ...answer });
