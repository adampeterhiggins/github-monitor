#!/usr/bin/env node
/**
 * Query-layer tests.
 *
 *   npm run test:queries
 *
 * Runs the real query functions against a real SQLite database built from the real
 * schema, using Node's built-in `node:sqlite`. No GitHub access and no Tauri
 * runtime needed: `queries.ts` only type-imports the SQL plugin, so it can be
 * bundled and driven with a thin adapter.
 *
 * This exists because two classes of bug are invisible to `tsc`:
 *   - SQL that is syntactically fine but references a column that does not exist;
 *   - filters that parse and run but return the wrong rows.
 * Both have already been caught here: a schema statement severed by a semicolon
 * inside a comment, and a contributor list that split one person across two rows
 * when login casing differed.
 */

import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const work = mkdtempSync(join(tmpdir(), "gm-test-"));

// getDb() is never reached, so the plugin only needs to resolve.
const stub = join(work, "stub.mjs");
writeFileSync(stub, "export default { load: async () => ({}) };\n");

// Tauri's fetch is the only way out to the network, so routing it at a global lets
// the ingestion code run against a fake GitHub without touching the code itself.
const httpStub = join(work, "http.mjs");
writeFileSync(
  httpStub,
  "export const fetch = (...args) => globalThis.__ghFetch(...args);\n",
);

async function bundle(entry, out) {
  const file = join(work, out);
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: file,
    logLevel: "error",
    alias: { "@tauri-apps/plugin-sql": stub, "@tauri-apps/plugin-http": httpStub },
  });
  return require(file);
}

const q = await bundle("src/lib/db/queries.ts", "queries.cjs");
const sync = await bundle("src/lib/ingest/sync.ts", "sync.cjs");
const pulse = await bundle("src/lib/ingest/pulse.ts", "pulse.cjs");
const stacks = await bundle("src/lib/agg/stacks.ts", "stacks.cjs");
const series = await bundle("src/lib/agg/series.ts", "series.cjs");
const reading = await bundle("src/lib/agg/reading.ts", "reading.cjs");
const weeksLib = await bundle("src/lib/agg/weeks.ts", "weeks.cjs");
const entityColors = await bundle("src/lib/viz/entityColors.ts", "entity-colors.cjs");
const entityColorsDb = await bundle("src/lib/db/entityColors.ts", "entity-colors-db.cjs");
const vizPalette = await bundle("src/lib/viz/palette.ts", "viz-palette.cjs");
const colorMath = await bundle("src/lib/viz/colorMath.ts", "color-math.cjs");
const metrics = await bundle("src/lib/agg/metrics.ts", "metrics.cjs");
const concentration = await bundle("src/lib/agg/concentration.ts", "concentration.cjs");
const { splitStatements } = await bundle("src/lib/db/index.ts", "dbindex.cjs");
const { SCHEMA_SQL } = await bundle("src/lib/db/schema.ts", "schema.cjs");

const sqlite = new DatabaseSync(":memory:");
for (const stmt of splitStatements(SCHEMA_SQL)) sqlite.exec(stmt);

let failures = 0;
const T = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

{
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name)
    .filter((n) => !n.startsWith("sqlite_"));
  const expected = [
    "author_repo_probe", "branches", "code_frequency", "commit_activity", "commit_log", "community",
    "contributor_weeks", "contributors", "dependabot_alerts", "dependencies", "entity_colors", "forks",
    "issues", "meta", "participation", "public.repos", "pull_requests", "punchcard",
    "repo_selection", "repos", "saved_filters", "sync_state", "traffic_daily",
    "traffic_paths", "traffic_referrers", "workflow_runs",
  ].filter((t) => t !== "public.repos");
  const missing = expected.filter((t) => !tables.includes(t));
  T(
    "schema applies cleanly",
    missing.length === 0,
    missing.length ? `missing: ${missing.join(", ")}` : `${tables.length} tables`,
  );
}

/* ── Fixtures ──────────────────────────────────────────────────────────────── */

sqlite.exec(`INSERT INTO repos (id,owner,name,full_name) VALUES
  (1,'o','a','o/a'),(2,'o','b','o/b'),(3,'o','c','o/c')`);

const W = 1745107200; // a Sunday 00:00 UTC
const W2 = W + 604800;

// 'Claude' and 'claude' are the same GitHub account. The cache's primary key is
// case-sensitive, so the read layer has to merge them.
const weeks = [
  [1, "Claude", W, 10, 100, 10],
  [1, "adampeterhiggins", W, 5, 50, 5],
  [1, "someoneelse", W, 2, 20, 2],
  [2, "claude", W2, 7, 70, 7],
  [2, "adampeterhiggins", W2, 3, 30, 3],
  [3, "someoneelse", W, 1, 10, 1],
];
const insWeek = sqlite.prepare(
  "INSERT INTO contributor_weeks (repo_id,login,week,commits,additions,deletions) VALUES (?,?,?,?,?,?)",
);
for (const r of weeks) insWeek.run(...r);

// Repo-wide line counts differ from the sum of attributed contributors on purpose.
sqlite.exec(`INSERT INTO code_frequency (repo_id,week,additions,deletions) VALUES (1,${W},999,99)`);

sqlite.exec(`INSERT INTO pull_requests (repo_id,number,author,title,state,created_at,merged_at)
  VALUES (1,1,'claude','x','MERGED','2026-05-02T00:00:00Z','2026-05-03T00:00:00Z'),
         (1,2,'someoneelse','y','OPEN','2026-05-04T00:00:00Z',NULL)`);

/* ── Adapter: the plugin's async API over node:sqlite ─────────────────────── */

/**
 * `$1` is a *named* SQLite parameter, and several queries reference the same one
 * more than once (a date bound reused across CASE arms, say). Rewriting each
 * occurrence to a positional `?` would wrongly create one parameter per mention,
 * so bind by name — which is also how sqlx binds them in the real app.
 */
const named = (params) => Object.fromEntries(params.map((v, i) => [String(i + 1), v ?? null]));

const db = {
  select: async (sql, params = []) => sqlite.prepare(sql).all(named(params)),
  execute: async (sql, params = []) => {
    sqlite.prepare(sql).run(named(params));
    return { rowsAffected: 0 };
  },
};

const IDS = [1, 2, 3];
const sum = (rows, key = "commits") => rows.reduce((a, r) => a + Number(r[key]), 0);

/* ── Contributor filter semantics ─────────────────────────────────────────── */

T("unfiltered totals include everyone", sum(await q.contributorWeeklyTotals(db, IDS, 0, W2 + 1)) === 28);

T(
  "filter matches whatever casing is stored",
  sum(await q.contributorWeeklyTotals(db, IDS, 0, W2 + 1, ["claude"])) === 17,
);

T(
  "the supplied login is case-insensitive too",
  sum(await q.contributorWeeklyTotals(db, IDS, 0, W2 + 1, ["CLAUDE"])) === 17,
);

T(
  "multi-login filter sums both people",
  sum(await q.contributorWeeklyTotals(db, IDS, 0, W2 + 1, ["claude", "adampeterhiggins"])) === 25,
);

// The asymmetry with the repo filter: no contributors chosen must mean everyone.
T(
  "an empty login list means unfiltered, not empty",
  sum(await q.contributorWeeklyTotals(db, IDS, 0, W2 + 1, [])) === 28,
);
T(
  "a null login list means unfiltered",
  sum(await q.contributorWeeklyTotals(db, IDS, 0, W2 + 1, null)) === 28,
);

T(
  "repo and contributor filters compose",
  sum(await q.contributorWeeklyTotals(db, [1], 0, W2 + 1, ["claude"])) === 10,
);
T(
  "no repositories selected yields nothing",
  sum(await q.contributorWeeklyTotals(db, [], 0, W2 + 1, ["claude"])) === 0,
);

/* ── Commit extent, for the "All commits" period ──────────────────────────── */

{
  const all = await q.commitWeekBounds(db, IDS);
  T(
    "commit bounds span the first and last week with commits",
    all.firstWeek === W && all.lastWeek === W2,
    JSON.stringify(all),
  );

  // Repo 1 only has rows in the first week; repo 2 only in the second.
  const one = await q.commitWeekBounds(db, [1]);
  T("bounds narrow to the selected repositories", one.firstWeek === W && one.lastWeek === W, JSON.stringify(one));

  const claude = await q.commitWeekBounds(db, IDS, ["claude"]);
  T(
    "bounds respect the contributor filter, casing and all",
    claude.firstWeek === W && claude.lastWeek === W2,
    JSON.stringify(claude),
  );
  const oneOnly = await q.commitWeekBounds(db, IDS, ["someoneelse"]);
  T("a contributor with one week gets a single-week span",
    oneOnly.firstWeek === W && oneOnly.lastWeek === W, JSON.stringify(oneOnly));

  T("no repositories selected has no bounds", (await q.commitWeekBounds(db, [])) === null);
  T("an unknown contributor has no bounds",
    (await q.commitWeekBounds(db, IDS, ["nobody"])) === null);

  // A zero-commit row must not extend the span, or the range claims history that
  // has no commits in it.
  sqlite.exec(
    `INSERT INTO contributor_weeks (repo_id,login,week,commits,additions,deletions)
     VALUES (1,'quiet',${W2 + 604800},0,0,0)`,
  );
  const afterZero = await q.commitWeekBounds(db, IDS);
  T("a week with no commits does not extend the span", afterZero.lastWeek === W2, JSON.stringify(afterZero));
  sqlite.exec(`DELETE FROM contributor_weeks WHERE login = 'quiet'`);
}

/* ── Per-contributor extents, for the card action ──────────────────────────── */

// This drives "set the period to all their commits", so a span that is short by a
// week silently hides commits the card was opened to look at.
{
  const rows = await q.contributorWeekBounds(db, IDS);
  const byLogin = new Map(rows.map((r) => [r.login.toLowerCase(), r]));

  T("one row per contributor, not per repository", rows.length === 3, `${rows.length} rows`);
  T(
    "casings merge into one span",
    Number(byLogin.get("claude").first_week) === W && Number(byLogin.get("claude").last_week) === W2,
    JSON.stringify(byLogin.get("claude")),
  );
  T(
    "a contributor with one week spans that week",
    Number(byLogin.get("someoneelse").first_week) === W &&
      Number(byLogin.get("someoneelse").last_week) === W,
    JSON.stringify(byLogin.get("someoneelse")),
  );

  // Scoped to the selected repositories, like everything else on the page.
  const repo2 = await q.contributorWeekBounds(db, [2]);
  T(
    "extents narrow to the selected repositories",
    repo2.every((r) => Number(r.first_week) === W2),
    JSON.stringify(repo2.map((r) => [r.login, r.first_week])),
  );
  T("no repositories selected yields no extents", (await q.contributorWeekBounds(db, [])).length === 0);

  // The span the menu applies has to reach the end of the last week with commits.
  const span = weeksLib.weekSpan({
    firstWeek: Number(byLogin.get("claude").first_week),
    lastWeek: Number(byLogin.get("claude").last_week),
  });
  T(
    "the applied span covers the whole of the last week",
    span.from === W * 1000 && span.to === (W2 + 604800) * 1000 - 1,
    `${new Date(span.from).toISOString()} to ${new Date(span.to).toISOString()}`,
  );
}

/* ── Per-contributor repositories, for the card action ─────────────────────── */

// This one has to see past the current selection, since selecting a wider set is
// the whole point of it.
{
  const rows = await q.contributorRepoIds(db);
  const byLogin = new Map();
  for (const r of rows) {
    const key = r.login.toLowerCase();
    byLogin.set(key, [...(byLogin.get(key) ?? []), Number(r.repo_id)]);
  }

  T(
    "casings merge, so one person is one entry",
    byLogin.size === 3,
    [...byLogin.keys()].join(", "),
  );
  T(
    "a contributor spanning two repositories gets both",
    byLogin.get("claude").sort().join(",") === "1,2",
    JSON.stringify(byLogin.get("claude")),
  );
  T(
    "a contributor is listed under every repository they touched",
    byLogin.get("adampeterhiggins").sort().join(",") === "1,2",
    JSON.stringify(byLogin.get("adampeterhiggins")),
  );
  T(
    "someoneelse is in the two repositories they committed to",
    byLogin.get("someoneelse").sort().join(",") === "1,3",
    JSON.stringify(byLogin.get("someoneelse")),
  );
  T("no repository is listed twice for one person",
    [...byLogin.values()].every((ids) => new Set(ids).size === ids.length));

  // A row referencing a repository that is no longer in the cache must not come
  // back as something to select: the selection has a foreign key to repos.
  sqlite.exec(
    `INSERT INTO contributor_weeks (repo_id,login,week,commits,additions,deletions)
     VALUES (999,'claude',${W},5,5,5)`,
  );
  const after = await q.contributorRepoIds(db);
  T(
    "a repository missing from the cache is left out",
    after.every((r) => Number(r.repo_id) !== 999),
    after.filter((r) => Number(r.repo_id) === 999).length + " dangling rows",
  );
  sqlite.exec("DELETE FROM contributor_weeks WHERE repo_id = 999");
}

/* ── Identity merging ─────────────────────────────────────────────────────── */

const contribs = await q.listContributors(db, IDS);
T(
  "listContributors merges login casings into one person",
  contribs.length === 3 && Number(contribs[0].commits) === 17,
  contribs.map((c) => `${c.login}:${c.commits}`).join(", "),
);
T(
  "listContributors counts distinct repositories per person",
  Number(contribs.find((c) => c.login.toLowerCase() === "adampeterhiggins").repos) === 2,
);

const cards = await q.contributorWeeklyByLogin(db, IDS, 0, W2 + 1);
T(
  "contributor cards merge casings but keep weeks separate",
  [...new Set(cards.map((c) => c.login.toLowerCase()))].length === 3 &&
    sum(cards.filter((c) => c.login.toLowerCase() === "claude")) === 17,
);

/* ── Source switching on Code frequency ───────────────────────────────────── */

const cfAll = await q.codeFrequencyWeekly(db, IDS, 0, W2 + 1);
T(
  "unfiltered code frequency reads GitHub's repo-wide series",
  cfAll.length === 1 && Number(cfAll[0].additions) === 999,
);
const cfMine = await q.codeFrequencyWeekly(db, IDS, 0, W2 + 1, ["claude"]);
T(
  "filtered code frequency reads per-contributor line counts",
  sum(cfMine, "additions") === 170,
  `got ${sum(cfMine, "additions")}, expected 100+70`,
);

/* ── Author probe: the cold-cache path ────────────────────────────────────── */

// This is the table that makes "repositories I've committed in" work before any
// sync. Reading synced stats instead would be circular: the cache is only
// populated by syncing, but the point of choosing repositories is to avoid
// syncing all of them.
await q.saveAuthorProbe(db, "adampeterhiggins", [
  { repoId: 1, commits: 383, readable: true },
  { repoId: 2, commits: 0, readable: true },
  { repoId: 3, commits: 0, readable: false },
]);

const probe = await q.getAuthorProbe(db, "adampeterhiggins");
T("author probe round-trips", probe.length === 3);
T(
  "probe distinguishes zero commits from unreadable",
  Number(probe.find((r) => r.repo_id === 2).readable) === 1 &&
    Number(probe.find((r) => r.repo_id === 3).readable) === 0,
);
T(
  "probe is case-insensitive on login",
  (await q.getAuthorProbe(db, "ADAMPETERHIGGINS")).length === 3,
);

// Re-probing must update in place, not accumulate duplicate rows.
await q.saveAuthorProbe(db, "adampeterhiggins", [{ repoId: 1, commits: 400, readable: true }]);
const reprobed = await q.getAuthorProbe(db, "adampeterhiggins");
T(
  "re-probing updates in place",
  reprobed.length === 3 && Number(reprobed.find((r) => r.repo_id === 1).commits) === 400,
);

T("probe for another account is separate", (await q.getAuthorProbe(db, "someoneelse")).length === 0);

/* ── Repo presets ─────────────────────────────────────────────────────────── */

T("reposContributedTo is case-insensitive", (await q.reposContributedTo(db, "ADAMPETERHIGGINS")).length === 2);
T("an unknown login yields no repositories", (await q.reposContributedTo(db, "nobody")).length === 0);
T("repoActivity covers every repository with commits", (await q.repoActivity(db)).length === 3);

/* ── Pulse ────────────────────────────────────────────────────────────────── */

const pulseAll = await q.pulseSummary(db, IDS, "2026-05-01T00:00:00Z", "2026-06-01T00:00:00Z", 0, W2 + 1);
T("pulse counts all authors when unfiltered", pulseAll.prsOpened === 2 && pulseAll.prsMerged === 1);

const pulseMine = await q.pulseSummary(
  db, IDS, "2026-05-01T00:00:00Z", "2026-06-01T00:00:00Z", 0, W2 + 1, ["claude"],
);
T(
  "pulse honours the contributor filter",
  pulseMine.prsOpened === 1 && pulseMine.prsMerged === 1,
  `opened=${pulseMine.prsOpened} merged=${pulseMine.prsMerged}`,
);

/* ── Resume accounting ────────────────────────────────────────────────────── */

// sync_state is what makes an interrupted sync resumable, so the arithmetic that
// decides "already done" versus "still to do" needs to be right — skipping
// something unfinished would leave a permanent hole in the data.
const EPS = ["contributors", "commit_activity", "traffic"];
sqlite.exec(`INSERT INTO sync_state (repo_id, endpoint, status, last_attempt_at, attempts) VALUES
  (1,'contributors','ok','2026-08-11T00:00:00Z',1),
  (1,'commit_activity','pending','2026-08-11T00:00:00Z',1),
  (1,'traffic','forbidden','2026-08-11T00:00:00Z',1),
  (2,'contributors','error','2026-08-11T00:00:00Z',1),
  (2,'commit_activity','empty','2026-08-11T00:00:00Z',1)`);

const w = await q.outstandingWork(db, [1, 2, 3], EPS);
T(
  "complete counts ok, empty and forbidden",
  w.complete === 3,
  `got ${w.complete} (ok + empty + forbidden)`,
);
T("pending is counted separately", w.pending === 1, `got ${w.pending}`);
T("errored is counted separately", w.errored === 1, `got ${w.errored}`);
// 3 repos x 3 endpoints = 9 expected; 5 have a row, so 4 were never attempted.
T("never-attempted is inferred from the expected total", w.never === 4, `got ${w.never}`);
T(
  "outstanding is what a resume would fetch",
  w.outstanding === 6 && w.outstanding === w.pending + w.errored + w.never,
  `got ${w.outstanding}`,
);
T("resumable when there is both finished and unfinished work", w.resumable === true);

const wNone = await q.outstandingWork(db, [], EPS);
T("no repositories selected means nothing outstanding", wNone.outstanding === 0 && !wNone.resumable);

// Narrowing the endpoint selection must narrow the accounting with it.
const wNarrow = await q.outstandingWork(db, [1], ["contributors"]);
T(
  "accounting respects the endpoint selection",
  wNarrow.complete === 1 && wNarrow.outstanding === 0 && !wNarrow.resumable,
  `complete=${wNarrow.complete} outstanding=${wNarrow.outstanding}`,
);

/* ── The skip decision itself ─────────────────────────────────────────────── */

// Skipping something that did not finish would leave a hole no later resume fills.
const { shouldSkip } = sync;
T("full mode never skips, even finished work", !shouldSkip("ok", "full"));
T("resume skips ok", shouldSkip("ok", "resume"));
T("resume skips empty (a repo with no commits still has none)", shouldSkip("empty", "resume"));
T("resume skips forbidden (no access will not change)", shouldSkip("forbidden", "resume"));
T("resume RETRIES pending (GitHub was still computing)", !shouldSkip("pending", "resume"));
T("resume RETRIES error", !shouldSkip("error", "resume"));
T("resume attempts never-recorded pairs", !shouldSkip(undefined, "resume"));
T("full mode redoes everything", ["ok","empty","forbidden","pending","error"].every((st) => !shouldSkip(st, "full")));
T("incremental mode does not use resume's terminal-status shortcut", !shouldSkip("ok", "incremental"));

/* Incremental refresh decisions */
const quietRepo = {
  pushed_at: "2026-08-10T00:00:00Z",
  updated_at: "2026-08-10T00:00:00Z",
};
const changedRepo = {
  pushed_at: "2026-08-12T00:00:00Z",
  updated_at: "2026-08-12T00:00:00Z",
};
const okCheckpoint = {
  status: "ok",
  lastOkAt: "2026-08-11T00:00:00Z",
  lastAttemptAt: "2026-08-11T00:00:00Z",
};
T(
  "incremental stats skip a repository with no pushes since its checkpoint",
  !sync.shouldFetchIncrementally("contributors", okCheckpoint, quietRepo),
);
T(
  "incremental stats refresh a repository pushed since its checkpoint",
  sync.shouldFetchIncrementally("contributors", okCheckpoint, changedRepo),
);
T(
  "incremental metadata refreshes after the repository update timestamp",
  sync.shouldFetchIncrementally("community", okCheckpoint, changedRepo),
);
T(
  "incremental traffic, Actions and pulse are sampled on every run",
  ["traffic", "actions", "pulse"].every((e) =>
    sync.shouldFetchIncrementally(e, okCheckpoint, quietRepo)),
);
T(
  "incremental refresh retries failed work",
  sync.shouldFetchIncrementally(
    "contributors",
    { ...okCheckpoint, status: "error" },
    quietRepo,
  ),
);
T(
  "incremental refresh leaves forbidden work for an explicit full sync",
  !sync.shouldFetchIncrementally(
    "contributors",
    { ...okCheckpoint, status: "forbidden" },
    changedRepo,
  ),
);
{
  const everyEndpoint = sync.ALL_ENDPOINTS;
  const archived = { ...quietRepo, archived: true };
  T("incremental refresh leaves a fully synced archived repository alone",
    everyEndpoint.every((e) => !sync.shouldFetchIncrementally(e, okCheckpoint, archived)));
  T("incremental refresh leaves an empty archived repository alone",
    everyEndpoint.every((e) => !sync.shouldFetchIncrementally(
      e, { status: "empty", lastOkAt: null, lastAttemptAt: okCheckpoint.lastAttemptAt }, archived)));
  T("a repository pushed to and archived since its checkpoint gets one final refresh",
    everyEndpoint.every((e) => sync.shouldFetchIncrementally(e, okCheckpoint, { ...changedRepo, archived: true })));
  const archivedOnly = { ...changedRepo, pushed_at: quietRepo.pushed_at, archived: true };
  const due = everyEndpoint.filter((e) => sync.shouldFetchIncrementally(e, okCheckpoint, archivedOnly));
  T("archiving alone does not refetch what only a push can change",
    JSON.stringify([...due].sort()) === JSON.stringify(["actions", "community", "forks", "pulse", "traffic"]),
    due.join(", "));
  T("incremental refresh still finishes outstanding work on an archived repository",
    everyEndpoint.every((e) =>
      sync.shouldFetchIncrementally(e, undefined, archived) &&
      sync.shouldFetchIncrementally(e, { ...okCheckpoint, status: "error" }, archived) &&
      sync.shouldFetchIncrementally(e, { ...okCheckpoint, status: "pending" }, archived)));
}
T(
  "incremental refresh fetches never-recorded work",
  sync.shouldFetchIncrementally("contributors", undefined, quietRepo),
);
T(
  "commit history keeps the ten-minute overlap on an incremental refresh",
  sync.commitHistorySince({
    mode: "incremental",
    checkpoint: "2026-08-11T12:00:00Z",
  }) === "2026-08-11T11:50:00.000Z",
);
T(
  "commit history is not cut off on a first sync",
  sync.commitHistorySince({ mode: "incremental", checkpoint: null }) === null,
);
T(
  "a full re-sync and a backfill walk the whole default branch",
  sync.commitHistorySince({ mode: "full", checkpoint: "2026-08-11T12:00:00Z" }) === null &&
    sync.commitHistorySince({
      mode: "incremental",
      checkpoint: "2026-08-11T12:00:00Z",
      backfill: true,
    }) === null,
);

/* Fair polling checks every pending item before any item gets a second poll. */
{
  const seen = [];
  const attempts = new Map();
  const unfinished = await sync.pollInRounds(["slow-a", "slow-b", "ready"], {
    limit: 2,
    deadline: Number.MAX_SAFE_INTEGER,
    retryDelay: () => 0,
    poll: async (item) => {
      seen.push(item);
      const count = (attempts.get(item) ?? 0) + 1;
      attempts.set(item, count);
      return item === "ready" || count === 2;
    },
  });
  T("fair stats polling eventually completes every item", unfinished.length === 0);
  T(
    "fair stats polling checks later items before retrying slow ones",
    seen.indexOf("ready") < seen.lastIndexOf("slow-a") &&
      seen.indexOf("ready") < seen.lastIndexOf("slow-b"),
    seen.join(","),
  );

  const expired = await sync.pollInRounds(["still-pending"], {
    limit: 1,
    deadline: Date.now() - 1,
    poll: async () => false,
  });
  T(
    "fair stats polling returns deadline-expired work with its attempt count",
    expired.length === 1 && expired[0].attempts === 1,
  );
}

/* Pull requests and issues have independent cursors, so neither should wait for the other. */
{
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const pulseRun = pulse.syncPulse({
    client: {
      graphql: async (query) => {
        const kind = query.includes("pullRequests") ? "prs" : "issues";
        started.push(kind);
        await gate;
        return {
          repository: {
            [kind === "prs" ? "pullRequests" : "issues"]: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        };
      },
    },
    db: { execute: async () => ({ rowsAffected: 0 }), select: async () => [] },
    repos: [{ id: 1, owner: "o", name: "a", fullName: "o/a" }],
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  T(
    "Pulse starts PR and issue pagination concurrently",
    started.includes("prs") && started.includes("issues"),
    started.join(","),
  );
  release();
  await pulseRun;
}

/* ── Saved selections ─────────────────────────────────────────────────────── */

{
  await q.saveFilter(db, "repos", "Core services", [1, 2]);
  await q.saveFilter(db, "contributors", "Platform team", ["claude", "adampeterhiggins"]);

  let saved = await q.listSavedFilters(db);
  T("saved selections round-trip", saved.length === 2);
  T(
    "values decode to the right types",
    saved.find((f) => f.kind === "repos").values.every((v) => typeof v === "number") &&
      saved.find((f) => f.kind === "contributors").values.every((v) => typeof v === "string"),
  );
  T("listing can be scoped to one kind", (await q.listSavedFilters(db, "repos")).length === 1);

  // Saving over a name updates rather than creating a near-identical twin.
  await q.saveFilter(db, "repos", "Core services", [1, 2, 3]);
  saved = await q.listSavedFilters(db, "repos");
  T(
    "saving over an existing name replaces it",
    saved.length === 1 && saved[0].values.length === 3,
    `count=${saved.length} values=${saved[0]?.values.length}`,
  );

  // The same name under the other kind is a different selection.
  await q.saveFilter(db, "contributors", "Core services", ["someoneelse"]);
  T("the same name may exist per kind", (await q.listSavedFilters(db)).length === 3);

  const repoFilter = (await q.listSavedFilters(db, "repos"))[0];
  await q.renameSavedFilter(db, repoFilter.id, "  Core platform  ");
  T(
    "renaming trims whitespace",
    (await q.listSavedFilters(db, "repos"))[0].name === "Core platform",
  );

  await q.updateSavedFilterValues(db, repoFilter.id, [3]);
  T("values can be replaced in place", (await q.listSavedFilters(db, "repos"))[0].values.length === 1);

  let threw = false;
  try {
    await q.saveFilter(db, "repos", "   ", [1]);
  } catch {
    threw = true;
  }
  T("an empty name is rejected", threw);

  // A malformed payload must not take the whole list down with it.
  sqlite.exec(
    "INSERT INTO saved_filters (kind, name, payload) VALUES ('repos', 'broken', 'not json')",
  );
  const withBroken = await q.listSavedFilters(db, "repos");
  T(
    "a malformed payload degrades to empty rather than throwing",
    withBroken.length === 2 && withBroken.find((f) => f.name === "broken").values.length === 0,
  );

  await q.deleteSavedFilter(db, repoFilter.id);
  T("deleting removes just that one", (await q.listSavedFilters(db, "repos")).length === 1);
}

/* ── Filter dropdown data ─────────────────────────────────────────────────── */

// The dropdowns show period figures and hide people with none, but must still
// LIST someone quiet — otherwise they could never be selected to look at their
// history, which is the one thing you would open the filter to do.
{
  // W2 only: 'someoneelse' committed in W and not W2.
  const windowed = await q.listContributors(db, IDS, W2, W2);
  const quiet = windowed.find((c) => c.login === "someoneelse");
  T("a contributor with no commits in the period is still listed", quiet !== undefined);
  T("their period commits are zero", quiet && Number(quiet.commits) === 0, `commits=${quiet?.commits}`);
  T(
    "but their all-time total is retained so they can be found",
    quiet && Number(quiet.commits_all) === 3,
    `all=${quiet?.commits_all}`,
  );

  const active = windowed.find((c) => c.login.toLowerCase() === "claude");
  T("period commits reflect the window, not all time", active && Number(active.commits) === 7,
    `period=${active?.commits} all=${active?.commits_all}`);
  T("all-time still available alongside", active && Number(active.commits_all) === 17);
  T(
    "repos counts distinct repositories touched in the window",
    active && Number(active.repos) === 1,
    `repos=${active?.repos}`,
  );

  // Unbounded call must behave exactly as before.
  const unbounded = await q.listContributors(db, IDS);
  T(
    "omitting the period aggregates over all time",
    unbounded.find((c) => c.login.toLowerCase() === "claude").commits === 17,
  );

  // Repository counts for the repo dropdown come from the same period scoping.
  const repoTotals = await q.commitsByRepo(db, IDS, W2, W2);
  T(
    "repository totals are period-scoped too",
    repoTotals.length === 1 && Number(repoTotals[0].commits) === 10,
    `rows=${repoTotals.length}`,
  );
}

/* ── Per person or per repository ─────────────────────────────────────────── */

// The People | Repositories switch reads one side or the other of the same rows,
// so the two sides have to add up to the same thing.
{
  const sum = (rows, k = "commits") => rows.reduce((a, r) => a + Number(r[k]), 0);
  const people = await q.commitsByPerson(db, IDS, 0, W2);
  const repos = await q.commitsByRepo(db, IDS, 0, W2);
  T("people and repositories total the same commits and lines",
    sum(people) > 0 && ["commits", "additions", "deletions"].every((k) => sum(people, k) === sum(repos, k)),
    `${sum(people)} / ${sum(repos)}`);
  const claude = people.filter((r) => r.login.toLowerCase() === "claude");
  T("a person's casings merge into one row", claude.length === 1 && Number(claude[0].commits) === 17, JSON.stringify(people));
  T("people are ranked by commits", people.every((r, i) => i === 0 || Number(people[i - 1].commits) >= Number(r.commits)));
  T("person totals are period-scoped", sum(await q.commitsByPerson(db, IDS, W2, W2)) === 10);
  T("person totals honour the contributor filter",
    (await q.commitsByPerson(db, IDS, 0, W2, ["CLAUDE"])).map((r) => Number(r.commits)).join() === "17");
  for (const repo of repos) {
    T(`the people of repository ${repo.id} add up to its commits`,
      sum(await q.commitsByPerson(db, [repo.id], 0, W2)) === Number(repo.commits));
  }

  const bounds = await q.repoWeekBounds(db, IDS);
  const first = bounds.find((r) => Number(r.repo_id) === 2);
  T("a repository's extent covers its own weeks only",
    Number(first?.first_week) === W2 && Number(first?.last_week) === W2, JSON.stringify(bounds));
  T("one extent per repository", new Set(bounds.map((r) => r.repo_id)).size === bounds.length);
  T("no repositories selected yields no repository extents", (await q.repoWeekBounds(db, [])).length === 0);

  const listed = await q.listRepoSummaries(db, IDS, W2, W2);
  const busy = listed.find((r) => r.id === 2);
  const quiet = listed.find((r) => r.id === 1);
  T("a repository's summary counts its period and its people",
    Number(busy?.commits) === 10 && Number(busy?.people) === (await q.commitsByPerson(db, [2], W2, W2)).length && listed[0] === busy,
    JSON.stringify(listed));
  T("a repository quiet in the period is still listed, with its all-time commits",
    Number(quiet?.commits) === 0 && Number(quiet?.people) === 0 && Number(quiet?.commits_all) === 17, JSON.stringify(quiet));
  T("repository summaries honour the contributor filter",
    sum(await q.listRepoSummaries(db, IDS, 0, W2, ["claude"])) === 17);
}

/* ── Breakdown queries ────────────────────────────────────────────────────── */

const repoWeeks = await q.weeklyByRepo(db, IDS, 0, W2 + 1);
// Grouped by (repo, week): (1,W)=17, (2,W2)=10, (3,W)=1.
T(
  "weeklyByRepo splits totals by repository and week",
  repoWeeks.length === 3 && sum(repoWeeks) === 28,
  `rows=${repoWeeks.length} commits=${sum(repoWeeks)}`,
);
T(
  "weeklyByRepo carries the repository name for labelling",
  repoWeeks.every((r) => typeof r.full_name === "string" && r.full_name.includes("/")),
);
T(
  "weeklyByRepo honours the contributor filter",
  sum(await q.weeklyByRepo(db, IDS, 0, W2 + 1, ["claude"])) === 17,
);
T(
  "contributorWeeklyByRepo scopes to one person",
  sum(await q.contributorWeeklyByRepo(db, "claude", IDS, 0, W2 + 1)) === 17,
);
T(
  "contributorWeeklyByRepo is case-insensitive and splits by repo",
  (await q.contributorWeeklyByRepo(db, "CLAUDE", IDS, 0, W2 + 1)).length === 2,
);

// One query serves every contributor card's repository split, so it must return
// the same totals as the per-contributor query it replaced.
const allRepoWeeks = await q.contributorRepoWeeklyAll(db, IDS, 0, W2 + 1);
T(
  "contributorRepoWeeklyAll totals match the whole dataset",
  sum(allRepoWeeks) === 28,
  `commits=${sum(allRepoWeeks)}`,
);
T(
  "contributorRepoWeeklyAll agrees with the single-contributor query",
  sum(allRepoWeeks.filter((r) => r.login.toLowerCase() === "claude")) ===
    sum(await q.contributorWeeklyByRepo(db, "claude", IDS, 0, W2 + 1)),
);
T(
  "contributorRepoWeeklyAll merges login casings",
  new Set(allRepoWeeks.map((r) => r.login.toLowerCase())).size === 3 &&
    allRepoWeeks.filter((r) => r.login.toLowerCase() === "claude").length === 2,
);
T(
  "contributorRepoWeeklyAll honours the contributor filter",
  sum(await q.contributorRepoWeeklyAll(db, IDS, 0, W2 + 1, ["claude"])) === 17,
);

/* ── Windowed card charts ─────────────────────────────────────────────────── */

// The contributor cards build only the buckets they show and carry earlier
// history in as a starting total. That must draw exactly what building all of
// history, accumulating, and slicing used to.
{
  const { buildStacks } = stacks;
  const { rollUp, toCumulative, sliceAxisRows, bucketStart, bucketNextStart, downsampleRows } = series;
  const DAY = 86_400;
  const start = Date.UTC(2025, 0, 1) / 1000;
  const weeks = Array.from({ length: 120 }, (_, i) => start + i * 7 * DAY);
  const rows = [];
  for (const [i, w] of weeks.entries()) {
    rows.push({ w, k: "r1", v: (i % 5) + 1 });
    if (i % 3 === 0) rows.push({ w, k: "r2", v: 2 });
    if (i % 7 === 0) rows.push({ w, k: "r3", v: 1 });
  }
  const spec = { weekOf: (r) => r.w, keyOf: (r) => r.k, labelOf: (r) => r.k, valueOf: (r) => r.v, maxSeries: 2 };
  const fromMs = Date.UTC(2025, 6, 15);
  const toMs = Date.UTC(2026, 1, 10);

  for (const granularity of ["week", "month", "quarter"]) {
    const full = buildStacks({ rows, weeks, ...spec });
    const keys = full.series.map((x) => x.key);
    const expected = sliceAxisRows(toCumulative(rollUp(full.data, keys, granularity), keys), fromMs, toMs, granularity);

    const keep = (w) => {
      const b = bucketStart(w, granularity);
      return b * 1000 <= toMs && bucketNextStart(b, granularity) * 1000 > fromMs;
    };
    const first = weeks.findIndex(keep);
    let last = first;
    while (last + 1 < weeks.length && keep(weeks[last + 1])) last++;
    const windowed = buildStacks({ rows, weeks: weeks.slice(first, last + 1), ...spec, baselineBefore: weeks[first] });
    const got = sliceAxisRows(
      toCumulative(rollUp(windowed.data, keys, granularity), keys, windowed.baseline),
      fromMs,
      toMs,
      granularity,
    );
    T(
      `windowed cumulative stacks match full history sliced (${granularity})`,
      JSON.stringify(got) === JSON.stringify(expected) &&
        JSON.stringify(windowed.series) === JSON.stringify(full.series),
      `${JSON.stringify(got.slice(0, 2))} vs ${JSON.stringify(expected.slice(0, 2))}`,
    );
  }

  // Thinning keeps real rows: the last of each stretch for running totals,
  // the busiest for per-period values.
  const daily = Array.from({ length: 1000 }, (_, i) => ({ week: i, a: i === 437 ? 50 : 1, b: 0 }));
  const peaks = downsampleRows(daily, ["a", "b"], 100, "peak");
  T("peak thinning fits the width", peaks.length <= 100, `len=${peaks.length}`);
  T("peak thinning keeps the spike", peaks.some((r) => r.week === 437 && r.a === 50));
  T("thinned rows are the original rows", peaks.every((r) => daily[r.week] === r));
  const levels = downsampleRows(toCumulative(daily, ["a"]), ["a"], 100, "level");
  T(
    "level thinning starts and ends on the real totals",
    levels[0].week === 0 && levels[levels.length - 1].week === 999 && levels[levels.length - 1].a === 1049,
    `last=${JSON.stringify(levels[levels.length - 1])}`,
  );
  T("short series are left alone", downsampleRows(daily.slice(0, 50), ["a"], 100, "peak").length === 50);
}

/* ── Stacked breakdowns ───────────────────────────────────────────────────── */

// The palette has eight categorical slots assigned in fixed order and never
// cycled, so a ninth series must fold into "Other" rather than take an invented
// colour. Totals must survive the fold, or the stack silently under-reports.
{
  const { buildStacks, OTHER_KEY } = stacks;
  const WEEKS = [100, 200, 300];
  const rows = [];
  // 12 entities, descending totals, so 8 take slots and 4 fold.
  for (let i = 0; i < 12; i++) {
    for (const w of WEEKS) rows.push({ w, k: `e${i}`, v: (12 - i) * 10 });
  }
  const built = buildStacks({
    rows,
    weeks: WEEKS,
    weekOf: (r) => r.w,
    keyOf: (r) => r.k,
    labelOf: (r) => r.k,
    valueOf: (r) => r.v,
  });

  T("stack emits one row per requested week", built.data.length === WEEKS.length);
  T(
    "at most eight slots, plus a single Other band",
    built.series.length === 9 && built.series.filter((x) => x.slot != null).length === 8,
    `series=${built.series.length}`,
  );
  T("Other is the last band and has no slot", built.series[8].key === OTHER_KEY && built.series[8].slot === null);
  T("folded count is reported", built.foldedCount === 4, `folded=${built.foldedCount}`);
  T(
    "slots are assigned in rank order, highest total first",
    built.series[0].key === "e0" && built.series[7].key === "e7",
  );

  // Nothing may be lost in the fold.
  const grand = rows.reduce((a, r) => a + r.v, 0);
  const stacked = built.data.reduce(
    (a, row) => a + Object.entries(row).filter(([k]) => k !== "week").reduce((x, [, v]) => x + v, 0),
    0,
  );
  T("the fold conserves the total", stacked === grand, `stacked=${stacked} grand=${grand}`);

  // Weeks with no data still need a row, or the axis develops holes.
  const sparse = buildStacks({
    rows: [{ w: 100, k: "a", v: 5 }],
    weeks: [100, 200, 300],
    weekOf: (r) => r.w,
    keyOf: (r) => r.k,
    labelOf: (r) => r.k,
    valueOf: (r) => r.v,
  });
  T(
    "weeks without data appear as zeroes",
    sparse.data.length === 3 && sparse.data[1].a === 0 && sparse.data[2].a === 0,
  );
  T("no Other band when nothing folds", sparse.series.length === 1 && sparse.foldedCount === 0);

  // Ties must not reorder between renders, or colours flicker.
  const tie = () =>
    buildStacks({
      rows: [
        { w: 1, k: "b", v: 5 },
        { w: 1, k: "a", v: 5 },
      ],
      weeks: [1],
      weekOf: (r) => r.w,
      keyOf: (r) => r.k,
      labelOf: (r) => r.k,
      valueOf: (r) => r.v,
    });
  T("ties break deterministically", tie().series[0].key === tie().series[0].key && tie().series[0].key === "a");

  // Zero-valued rows must not create a phantom series.
  const zeros = buildStacks({
    rows: [{ w: 1, k: "ghost", v: 0 }, { w: 1, k: "real", v: 3 }],
    weeks: [1],
    weekOf: (r) => r.w,
    keyOf: (r) => r.k,
    labelOf: (r) => r.k,
    valueOf: (r) => r.v,
  });
  T("entities with no activity are omitted", zeros.series.length === 1 && zeros.series[0].key === "real");
}

/* ── Timeline reshaping ───────────────────────────────────────────────────── */

// Both of these still draw a plausible curve when wrong, so they are checked
// directly: a cumulative series that dips, or a roll-up that loses a bucket, looks
// like data rather than a bug.
{
  const { rollUp, toCumulative, bucketStart } = series;
  const WEEK = 604800;
  // 10 consecutive weeks from 5 Jan 2026 (a Monday-ish anchor is irrelevant; the
  // function keys off the week start it is given).
  const first = Math.floor(Date.UTC(2026, 0, 4) / 1000);
  const rows = Array.from({ length: 10 }, (_, i) => ({ week: first + i * WEEK, a: i + 1, b: 1 }));

  const cum = toCumulative(rows, ["a", "b"]);
  T("cumulative ends at the sum", cum[9].a === 55 && cum[9].b === 10, `a=${cum[9].a} b=${cum[9].b}`);
  T("cumulative never decreases", cum.every((r, i) => i === 0 || r.a >= cum[i - 1].a));
  T("cumulative keeps the same number of rows", cum.length === rows.length);

  // A gap must plateau, not drop to zero.
  const gapped = [
    { week: first, a: 5 },
    { week: first + WEEK, a: 0 },
    { week: first + 2 * WEEK, a: 3 },
  ];
  const gapCum = toCumulative(gapped, ["a"]);
  T(
    "a quiet bucket plateaus rather than dropping",
    gapCum[1].a === 5 && gapCum[2].a === 8,
    gapCum.map((r) => r.a).join(","),
  );

  // Roll-up must conserve totals and reduce bucket count.
  const monthly = rollUp(rows, ["a", "b"], "month");
  const sumOf = (rs, k) => rs.reduce((acc, r) => acc + r[k], 0);
  T("monthly roll-up conserves the total", sumOf(monthly, "a") === 55, `got ${sumOf(monthly, "a")}`);
  T("monthly roll-up reduces bucket count", monthly.length < rows.length && monthly.length >= 2,
    `buckets=${monthly.length}`);
  T("roll-up output is ordered by time", monthly.every((r, i) => i === 0 || r.week > monthly[i - 1].week));

  const quarterly = rollUp(rows, ["a", "b"], "quarter");
  T("quarterly conserves the total too", sumOf(quarterly, "a") === 55);
  T("quarterly buckets are fewer than monthly", quarterly.length <= monthly.length);

  T("weekly roll-up is a no-op", rollUp(rows, ["a"], "week") === rows);

  // Bucket keys must be real month/quarter starts, or the axis lies.
  const jan = bucketStart(Math.floor(Date.UTC(2026, 0, 20) / 1000), "month");
  T("month buckets anchor to the first of the month",
    new Date(jan * 1000).toISOString().startsWith("2026-01-01"), new Date(jan * 1000).toISOString());
  const q = bucketStart(Math.floor(Date.UTC(2026, 4, 20) / 1000), "quarter");
  T("quarter buckets anchor to the quarter start",
    new Date(q * 1000).toISOString().startsWith("2026-04-01"), new Date(q * 1000).toISOString());

  // Order of operations matters: rolling up then accumulating must equal
  // accumulating then sampling at bucket ends.
  const rolledThenCum = toCumulative(rollUp(rows, ["a"], "month"), ["a"]);
  T(
    "roll-up then cumulative reaches the same grand total",
    rolledThenCum[rolledThenCum.length - 1].a === 55,
  );

  /* Brush window mapping. A wrong answer here zooms the cards to the wrong dates
     while still looking like a legitimate window, so each case is pinned. */
  const { weekWindow } = series;
  const weeks = rows.map((r) => r.week);

  T(
    "weekly buckets map straight through",
    JSON.stringify(weekWindow(rows, weeks, 2, 5)) === JSON.stringify({ start: 2, end: 5 }),
    JSON.stringify(weekWindow(rows, weeks, 2, 5)),
  );

  // 10 weeks from 4 Jan 2026 span January, February and (one week of) March.
  T("monthly roll-up gives three buckets here", monthly.length === 3, `got ${monthly.length}`);
  const janOnly = weekWindow(monthly, weeks, 0, 0);
  T(
    "one monthly bucket selects only that month's weeks",
    weeks.slice(janOnly.start, janOnly.end + 1).every((w) => new Date(w * 1000).getUTCMonth() === 0),
    JSON.stringify(janOnly),
  );
  T("a month window starts at the first week", janOnly.start === 0, JSON.stringify(janOnly));

  const febOn = weekWindow(monthly, weeks, 1, 2);
  T(
    "a window ending at the last bucket reaches the final week",
    febOn.end === weeks.length - 1,
    JSON.stringify(febOn),
  );
  T(
    "consecutive bucket windows meet without a gap or overlap",
    febOn.start === janOnly.end + 1,
    `${JSON.stringify(janOnly)} then ${JSON.stringify(febOn)}`,
  );

  T("the whole range maps to every week",
    JSON.stringify(weekWindow(monthly, weeks, 0, monthly.length - 1)) ===
      JSON.stringify({ start: 0, end: weeks.length - 1 }));

  // Rows covering a slice of the axis still resolve against the whole axis, which
  // is what happens when a breakdown redraws the chart over an existing window.
  const tail = weekWindow(rows.slice(6), weeks, 0, 1);
  T("a sliced chart still maps onto the full axis",
    JSON.stringify(tail) === JSON.stringify({ start: 6, end: 7 }), JSON.stringify(tail));

  T("a stale index yields no window", weekWindow(monthly, weeks, 99, 99) === null);
  T("an empty chart yields no window", weekWindow([], weeks, 0, 0) === null);

  /* X-axis-only slicing: preserves cumulative totals and shares computed over all history. */
  const { bucketNextStart, sliceAxisRows, toShares } = series;
  const fullMonthlyCum = toCumulative(rollUp(rows, ["a", "b"], "month"), ["a", "b"]);
  // Slice to mid-February through end of March: February's bucket overlaps the start
  // and keeps its full cumulative total from January + February rather than resetting.
  const slicedMonths = sliceAxisRows(
    fullMonthlyCum,
    Date.UTC(2026, 1, 15),
    Date.UTC(2026, 2, 31, 23, 59, 59, 999),
    "month",
  );
  T(
    "x-axis slice keeps overlapping start month and drops earlier months",
    slicedMonths.length === 2 &&
      new Date(slicedMonths[0].week * 1000).toISOString() === "2026-02-01T00:00:00.000Z" &&
      new Date(slicedMonths[1].week * 1000).toISOString() === "2026-03-01T00:00:00.000Z",
    slicedMonths.map((r) => new Date(r.week * 1000).toISOString()).join(", "),
  );
  T(
    "x-axis slice preserves cumulative values from earlier history",
    slicedMonths[0].a === fullMonthlyCum[1].a &&
      slicedMonths[0].b === fullMonthlyCum[1].b &&
      slicedMonths[1].a === 55 &&
      slicedMonths[1].b === 10,
    JSON.stringify(slicedMonths),
  );
  const fullShares = toShares(fullMonthlyCum, ["a", "b"]);
  const slicedShares = toShares(slicedMonths, ["a", "b"]);
  T(
    "cumulative shares on a sliced x-axis match the unsliced shares exactly",
    slicedShares[0].a === fullShares[1].a &&
      slicedShares[0].b === fullShares[1].b &&
      slicedShares[1].a === fullShares[2].a &&
      slicedShares[1].b === fullShares[2].b,
  );
  // Year rollover for month and quarter buckets.
  T(
    "December month bucket ends on 1 January next year",
    new Date(bucketNextStart(Date.UTC(2026, 11, 1) / 1000, "month") * 1000).toISOString() ===
      "2027-01-01T00:00:00.000Z",
  );
  T(
    "Q4 quarter bucket ends on 1 January next year",
    new Date(bucketNextStart(Date.UTC(2026, 9, 1) / 1000, "quarter") * 1000).toISOString() ===
      "2027-01-01T00:00:00.000Z",
  );
  // Window entirely after all data yields empty rather than leaking the last bucket.
  T(
    "x-axis slice after all data returns empty",
    sliceAxisRows(fullMonthlyCum, Date.UTC(2027, 0, 1), Date.UTC(2027, 11, 31), "month").length === 0,
  );
  // Daily boundary inclusivity.
  const dayRows = [
    { week: Date.UTC(2026, 4, 18) / 1000, a: 10 },
    { week: Date.UTC(2026, 4, 19) / 1000, a: 25 },
    { week: Date.UTC(2026, 4, 20) / 1000, a: 40 },
  ];
  const singleDay = sliceAxisRows(
    dayRows,
    Date.UTC(2026, 4, 19),
    Date.UTC(2026, 4, 19, 23, 59, 59, 999),
    "day",
  );
  T(
    "daily x-axis slice includes only the exact matching day",
    singleDay.length === 1 && singleDay[0].a === 25,
    JSON.stringify(singleDay),
  );
}

/* ── Bot detection ─────────────────────────────────────────────────────────── */

// A false positive here removes a colleague from every chart on every page, so the
// built-ins are pinned against names that only look like automation.
{
  const bots = await bundle("src/lib/bots.ts", "bots.cjs");
  const { isBot, botLogins, matchesPattern } = bots;

  for (const login of [
    "dependabot[bot]",
    "github-actions[bot]",
    "renovate[bot]",
    "my-release-bot",
    "some_bot",
    "bot-runner",
    "dependabot-preview",
    "snyk-bot",
    "imgbot",
    "web-flow",
  ]) {
    T(`${login} is detected`, isBot(login) === true);
  }

  // Real logins that share a substring with automation, or are simply people.
  for (const login of [
    "adampeterhiggins",
    "botticelli",
    "abbott",
    "robotnik",
    "elliot",
    "sbotond",
  ]) {
    T(`${login} is left alone`, isBot(login) === false);
  }

  T("detection ignores casing", isBot("Dependabot[BOT]") === true);

  // AI agents are deliberately not built in: every one of those names is also a
  // person's username, and the user's list is where that judgement belongs.
  T("agents are not guessed at", isBot("claude") === false && isBot("codex") === false);
  T("a user pattern picks them up", isBot("claude", ["claude"]) === true);
  T("a user glob works too", isBot("claude-code-agent", ["claude*"]) === true);
  T(
    "a user pattern does not widen the built-ins",
    isBot("abbott", ["claude"]) === false,
  );

  T(
    "botLogins returns just the automation",
    botLogins(["adampeterhiggins", "dependabot[bot]", "claude"], ["claude"]).join(",") ===
      "dependabot[bot],claude",
  );

  // The pattern language: `*` spans anything, everything else is literal.
  T("a bare pattern is an exact match", matchesPattern("claude", "claude") === true);
  T("a bare pattern is not a substring match", matchesPattern("claudette", "claude") === false);
  T("a trailing star matches a prefix", matchesPattern("claudette", "claude*") === true);
  T("regex characters in a pattern are literal", matchesPattern("a+b", "a+b") === true);
  T("an empty pattern matches nothing", matchesPattern("anyone", "  ") === false);
}

/* ── Contribution metrics ─────────────────────────────────────────────────── */

{
  const { metricValue, metricCanBeNegative, METRICS } = metrics;
  // SQLite hands big integers back as strings, and the cache has gaps.
  const row = { commits: 12, additions: "5000", deletions: 1200 };

  T("a stored metric reads its own column", metricValue(row, "commits") === 12);
  T("a string column is still a number", metricValue(row, "additions") === 5000);
  T("net is additions minus deletions", metricValue(row, "net") === 3800);
  T(
    "net goes negative when more was removed than added",
    metricValue({ additions: 10, deletions: 400 }, "net") === -390,
  );
  T("a missing column reads as zero, not NaN", metricValue({ commits: 1 }, "net") === 0);
  T("no row at all reads as zero", metricValue(null, "commits") === 0);
  T("only net is signed",
    metricCanBeNegative("net") === true && METRICS.filter((m) => metricCanBeNegative(m.id)).length === 1);
}

/* ── Signed shares, for the normalised view ───────────────────────────────── */

// The divisor is the point that matters: a mixed row's signed sum is nowhere near
// the movement it actually contains, and dividing by it reports shares over 100%.
{
  const { toShares } = series;
  const at = (rows, i, k) => Number(rows[i][k].toFixed(4));

  const positive = toShares([{ week: 1, a: 100, b: 500 }], ["a", "b"]);
  T("shares of a positive row sum to one",
    at(positive, 0, "a") === 0.1667 && at(positive, 0, "b") === 0.8333,
    JSON.stringify(positive[0]));

  const mixed = toShares([{ week: 1, a: 300, b: -400 }], ["a", "b"]);
  T("a mixed row divides by the churn, not the signed sum",
    at(mixed, 0, "a") === 0.4286 && at(mixed, 0, "b") === -0.5714,
    JSON.stringify(mixed[0]));
  T("mixed shares still fill one unit of axis",
    Math.abs(mixed[0].a) + Math.abs(mixed[0].b) === 1);

  const allNegative = toShares([{ week: 1, a: -200, b: -600 }], ["a", "b"]);
  T("an all-negative row sits entirely below the baseline",
    at(allNegative, 0, "a") === -0.25 && at(allNegative, 0, "b") === -0.75,
    JSON.stringify(allNegative[0]));

  // The signed sum is zero here: dividing by it would be a division by zero, and
  // the shares are still perfectly well defined.
  const cancelling = toShares([{ week: 1, a: 500, b: -500 }], ["a", "b"]);
  T("a row that cancels out still has shares",
    at(cancelling, 0, "a") === 0.5 && at(cancelling, 0, "b") === -0.5,
    JSON.stringify(cancelling[0]));

  const empty = toShares([{ week: 1, a: 0, b: 0 }], ["a", "b"]);
  T("an empty row stays at zero rather than dividing by it",
    empty[0].a === 0 && empty[0].b === 0);

  T("keys outside the series list are left alone",
    toShares([{ week: 7, a: 10 }], ["a"])[0].week === 7);
}

/* ── Shared y bounds across small multiples ───────────────────────────────── */

// The failure here is silent: a floor of zero draws a week that deleted 5,000
// lines as nothing, and the card still looks like a chart.
{
  const { chartBounds } = series;
  const chart = (keys, rows) => ({ keys, data: rows });

  const positive = [chart(["a"], [{ week: 1, a: 40 }]), chart(["a"], [{ week: 1, a: 120 }])];
  T(
    "positive charts keep a zero floor",
    JSON.stringify(chartBounds(positive, true)) === JSON.stringify({ floor: 0, ceiling: 120 }),
    JSON.stringify(chartBounds(positive, true)),
  );

  const signed = [
    chart(["a"], [{ week: 1, a: 200 }, { week: 2, a: -5000 }]),
    chart(["a"], [{ week: 1, a: 80 }]),
  ];
  T(
    "a negative week pushes the floor below zero",
    JSON.stringify(chartBounds(signed, true)) === JSON.stringify({ floor: -5000, ceiling: 200 }),
    JSON.stringify(chartBounds(signed, true)),
  );

  // Mixed signs in one row: stacked bands grow in both directions at once, and
  // summing them against each other would understate both ends.
  const mixed = [chart(["a", "b"], [{ week: 1, a: 300, b: -400 }])];
  T(
    "stacked mixed signs measure each direction separately",
    JSON.stringify(chartBounds(mixed, true)) === JSON.stringify({ floor: -400, ceiling: 300 }),
    JSON.stringify(chartBounds(mixed, true)),
  );
  T(
    "overlaid mixed signs take the extremes, not the sums",
    JSON.stringify(chartBounds([chart(["a", "b"], [{ week: 1, a: 300, b: 500 }])], false)) ===
      JSON.stringify({ floor: 0, ceiling: 500 }),
    JSON.stringify(chartBounds([chart(["a", "b"], [{ week: 1, a: 300, b: 500 }])], false)),
  );
  T(
    "stacked positives do sum",
    chartBounds([chart(["a", "b"], [{ week: 1, a: 300, b: 500 }])], true).ceiling === 800,
  );

  T("an empty set still has a scale to draw against",
    JSON.stringify(chartBounds([], true)) === JSON.stringify({ floor: 0, ceiling: 1 }));
}

/* ── How many series are drawn before "Other" ─────────────────────────────── */

// The band has to keep totalling the same whatever the limit, or the chart changes
// its story depending on how many colours it was allowed.
{
  const entities = Array.from({ length: 12 }, (_, i) => ({
    k: `repo-${String(i).padStart(2, "0")}`,
    w: W,
    v: 1200 - i * 100,
  }));
  const input = {
    rows: entities,
    weeks: [W],
    weekOf: (r) => r.w,
    keyOf: (r) => r.k,
    labelOf: (r) => r.k,
    valueOf: (r) => r.v,
  };
  const grandTotal = entities.reduce((a, e) => a + e.v, 0);
  const drawn = (result) => result.series.reduce((a, s) => a + s.total, 0);

  const four = stacks.buildStacks({ ...input, maxSeries: 4 });
  T("a limit of four draws four plus Other", four.series.length === 5, `${four.series.length} series`);
  T("the folded count says how many went in", four.foldedCount === 8, `${four.foldedCount} folded`);
  T("folding conserves the total", drawn(four) === grandTotal, `${drawn(four)} of ${grandTotal}`);

  const eight = stacks.buildStacks({ ...input, maxSeries: 8 });
  T("the default eight leaves four in Other", eight.foldedCount === 4, `${eight.foldedCount} folded`);
  T("eight also conserves the total", drawn(eight) === grandTotal);

  // "All": no Other band at all, and every entity is a series of its own.
  const all = stacks.buildStacks({ ...input, maxSeries: Number.POSITIVE_INFINITY });
  T("showing all draws every entity", all.series.length === 12, `${all.series.length} series`);
  T("showing all folds nothing", all.foldedCount === 0);
  T("no Other band exists when nothing is folded",
    all.series.every((s) => s.slot !== null));
  T("showing all conserves the total too", drawn(all) === grandTotal);
  T(
    "ranks keep counting past eight",
    all.series[8].slot === 8 && all.series[11].slot === 11,
    all.series.map((s) => s.slot).join(","),
  );

  // Fewer entities than the limit must not invent an empty Other band.
  const few = stacks.buildStacks({
    ...input,
    rows: entities.slice(0, 3),
    maxSeries: 8,
  });
  T("a short list has no Other band", few.series.length === 3 && few.foldedCount === 0);
}

/* ── Slot ranking for a signed metric ─────────────────────────────────────── */

// Under net lines, the repository that deleted the most is as interesting as the
// one that added the most; ranking by the signed total buries it in "Other".
{
  const rows = [
    { k: "adds-a-lot", w: W, v: 900 },
    { k: "adds-some", w: W, v: 500 },
    { k: "deletes-a-lot", w: W, v: -8000 },
  ];
  const input = {
    rows,
    weeks: [W],
    weekOf: (r) => r.w,
    keyOf: (r) => r.k,
    labelOf: (r) => r.k,
    valueOf: (r) => r.v,
    maxSeries: 2,
  };

  const signed = stacks.buildStacks(input);
  T(
    "by signed total, the big deletion folds away",
    signed.series.map((s) => s.key).join(",") === "adds-a-lot,adds-some,__other__",
    signed.series.map((s) => s.key).join(","),
  );

  const byMagnitude = stacks.buildStacks({ ...input, rankBy: Math.abs });
  T(
    "by magnitude, the big deletion takes a slot",
    byMagnitude.series.map((s) => s.key).join(",") === "deletes-a-lot,adds-a-lot,__other__",
    byMagnitude.series.map((s) => s.key).join(","),
  );
  T(
    "folding still sums the signed totals",
    byMagnitude.series.find((s) => s.key === "__other__").total === 500,
  );
}

/* ── Leaving out who was quiet ────────────────────────────────────────────── */
{
  const { seriesSpan } = reading;
  const DAY = 86_400;
  const axis = [10, 11, 12].map((d) => d * DAY);
  const all = { from: 0, to: 13 * DAY };
  const rows = [
    { d: 1, k: "past", v: 50 },
    { d: 2, k: "now", v: 3 },
    { d: 11, k: "now", v: 4 },
    { d: 20, k: "later", v: 9 },
  ];
  const stack = (aggregation, hide) => stacks.buildStacks({
    rows, weeks: axis, weekOf: (r) => r.d * DAY, keyOf: (r) => r.k, labelOf: (r) => r.k, valueOf: (r) => r.v,
    baselineBefore: axis[0], ...seriesSpan(axis, DAY, aggregation, hide, all),
  });
  const keys = (s) => s.series.map((x) => x.key).join();
  T("each period lists only who has something in it, whatever the setting",
    keys(stack("period", true)) === "now" && keys(stack("period", false)) === "now");
  T("a running total draws the quiet when they are not hidden", keys(stack("cumulative", false)) === "past,now");
  const hidden = stack("cumulative", true);
  T("hidden, their past moves into Other so the height is unchanged",
    keys(hidden) === "now,__other__" && hidden.baseline.__other__ === 50 && hidden.baseline.now === 3, JSON.stringify(hidden));
  T("an empty period lists nobody",
    stacks.buildStacks({
      rows, weeks: [], weekOf: (r) => r.d * DAY, keyOf: (r) => r.k, labelOf: (r) => r.k, valueOf: (r) => r.v,
      ...seriesSpan([], DAY, "period", true, undefined),
    }).series.length === 0);
}

/* ── The bounds commits are counted over ──────────────────────────────────── */
{
  const r = weeksLib.resolvePeriod("custom", { customFrom: Date.UTC(2026, 11, 14), customTo: Date.UTC(2026, 11, 24) - 1 });
  const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
  T("the daily log covers exactly the period's days",
    weeksLib.commitBounds(r, true).map(day).join() === "2026-12-14,2026-12-23");
  T("the weekly stats cover the weeks it falls in",
    weeksLib.commitBounds(r, false).map(day).join() === "2026-12-13,2026-12-20");
}

/* ── Ranking by what is drawn ─────────────────────────────────────────────── */

// With all-time calculation and a short x-axis, ranking over all time filled the
// legend with repositories that had nothing on screen.
{
  const { drawnSpan } = reading;
  const DAY = 86_400;
  const days = Array.from({ length: 400 }, (_, i) => Date.UTC(2025, 0, 1) / 1000 + i * DAY);
  const visible = { fromMs: days[380] * 1000, toMs: (days[389] + DAY) * 1000 - 1 };
  const span = (aggregation, granularity = "day", window = 7) =>
    drawnSpan(days, visible, granularity, { aggregation, window });

  T("each period ranks by the days on screen", span("period").from === days[380] && span("period").to === days[390]);
  T("a running total reaches back to the start", span("cumulative").from === days[0] && span("withRate").from === days[0]);
  T("a trailing average reaches back as far as it averages", span("trend").from === days[374]);
  T("its change reaches back over two windows", span("change").from === days[367]);
  T("growth reaches back one period", span("growth").from === days[379]);
  T("a reach past the start stops at it", span("change", "day", 300).from === days[0]);
  T(
    "a month that straddles the window counts whole",
    span("period", "month").from === Date.UTC(2026, 0, 1) / 1000 && span("period", "month").to === Date.UTC(2026, 1, 1) / 1000,
  );
  T("with no window everything counts", drawnSpan(days, null, "day", { aggregation: "period", window: 7 }).from === days[0]);
  T("an empty axis has no span", drawnSpan([], visible, "day", { aggregation: "period", window: 7 }) === undefined);

  const rows = [
    { w: days[10], k: "was-busy", v: 1000 },
    { w: days[383], k: "quiet", v: 2 },
    { w: days[384], k: "busy-now", v: 9 },
    { w: days[385], k: "cancels-out", v: 5 },
    { w: days[386], k: "cancels-out", v: -5 },
  ];
  const input = {
    rows, weeks: days, weekOf: (r) => r.w, keyOf: (r) => r.k, labelOf: (r) => r.k, valueOf: (r) => r.v, entity: "repo",
  };
  const keys = (r) => r.series.map((s) => s.key).join(",");
  const now = stacks.buildStacks({ ...input, rankWithin: span("period") });
  T("a repository with nothing on screen is left out", keys(now) === "busy-now,quiet,cancels-out", keys(now));
  T("series name the entity whose colour they wear", now.series[0].entity.kind === "repo" && now.series[0].entity.key === "busy-now");
  const running = stacks.buildStacks({ ...input, rankWithin: span("cumulative") });
  T("a running total keeps it, since its band is drawn", running.series[0].key === "was-busy", keys(running));
  const folded = stacks.buildStacks({ ...input, maxSeries: 1, rankWithin: span("period") });
  T("Other counts only what is on screen", folded.series[1].label === "Other (2)", folded.series[1].label);
}

/* ── Entity colours ───────────────────────────────────────────────────────── */

{
  const { assignSlots, fallbackSlot, entityKey, chartSlots, parsePalette, nextColorId, BUILT_IN_COLORS } = entityColors;
  const ranked = Array.from({ length: 10 }, (_, i) => ({ key: `e${i}`, weight: 100 - i * 10 }));
  const four = [0, 1, 2, 3];

  const first = assignSlots(new Map(), ranked, four);
  T("the busiest get a colour each", new Set(["e0", "e1", "e2", "e3"].map((k) => first.get(k))).size === 4);
  T("sharing pairs the busiest with the quietest", first.get("e4") === first.get("e3") && first.get("e7") === first.get("e0"));
  const uses = [0, 0, 0, 0];
  for (const slot of first.values()) uses[slot]++;
  T("no colour is shared more than it has to be", Math.max(...uses) - Math.min(...uses) <= 1, uses.join(","));

  const reversed = [...ranked].reverse().map((r, i) => ({ key: r.key, weight: 1000 - i }));
  T("a new order gives nothing out again", assignSlots(first, reversed, four).size === 0);
  T("only the newcomer is given one", [...assignSlots(first, [{ key: "new", weight: 1 }, ...ranked], four).keys()].join() === "new");
  T("an added colour goes to the next newcomer", assignSlots(first, [{ key: "new", weight: 1 }, ...ranked], [...four, 40]).get("new") === 40);
  // Colour 0 has one busy holder, colour 1 three quiet ones.
  const uneven = new Map([["busy", 0], ["q1", 1], ["q2", 1], ["q3", 1]]);
  const joins = (weight) => assignSlots(uneven, [{ key: "busy", weight: 90 }, { key: "new", weight }, ...["q1", "q2", "q3"].map((key) => ({ key, weight: 2 }))], [0, 1]).get("new");
  T("a busy newcomer joins the quiet ones, not its rival", joins(80) === 1);
  T("a quiet one goes where there are fewer", joins(1) === 0);
  T("a login's casing does not matter", entityKey({ kind: "person", key: "Alice" }) === "alice");

  const names = Array.from({ length: 300 }, (_, i) => `someone-${i}`);
  const ids = BUILT_IN_COLORS.map((c) => c.id);
  T("an unsaved entity always falls to the same colour", names.every((n) => fallbackSlot(n, ids) === fallbackSlot(n, ids)));
  T("and they spread over all of them", new Set(names.map((n) => fallbackSlot(n, ids))).size === ids.length);
  T("adding a colour moves only those it takes", names.every((n) => [fallbackSlot(n, ids), 24].includes(fallbackSlot(n, [...ids, 24]))));

  // Within one chart. a, b and c are in legend order; a and b both go by colour 1.
  const refs = ["a", "b", "c"].map((key) => ({ kind: "repo", key }));
  const goesBy = { a: 1, b: 1, c: 2 };
  const slots = (mode, { chosen = [], seed, order = refs, palette = four } = {}) => {
    const map = chartSlots({ refs: order, mode, ids: palette, seed, own: (r) => goesBy[r.key], picked: (r) => chosen.includes(r.key) });
    return ["a", "b", "c"].map((k) => map.get(`repo:${k}`)).join(",");
  };
  T("fixed colours stand even when shared", slots("fixed") === "1,1,2", slots("fixed"));
  T("no repeats: the smaller borrows a free one", slots("distinct") === "1,0,2", slots("distinct"));
  T("by order: colours go down the legend", slots("ranked") === "0,1,2", slots("ranked"));
  T("by order: a new order moves them", slots("ranked", { order: [...refs].reverse() }) === "2,1,0");
  T("a chosen colour is worn in every mode", slots("distinct", { chosen: ["b"] }) === "0,1,2" && slots("ranked", { chosen: ["b"] }) === "0,1,2");
  T("a chosen colour is kept out of the order", slots("ranked", { chosen: ["c"] }) === "0,1,2" && slots("ranked", { chosen: ["b"], order: [refs[1], refs[2], refs[0]] }) === "2,1,0");
  T("a chart keeps what its page settled", slots("ranked", { seed: new Map([["repo:a", 3], ["repo:c", 0]]) }) === "3,1,0", slots("ranked", { seed: new Map([["repo:a", 3], ["repo:c", 0]]) }));
  T("a short palette repeats rather than running out", slots("distinct", { palette: [1] }) === "1,1,2" && slots("ranked", { palette: [1] }) === "1,1,1", slots("ranked", { palette: [1] }));

  T("no saved palette means the built-in one", parsePalette(null) === BUILT_IN_COLORS && parsePalette("") === BUILT_IN_COLORS);
  T("a damaged one too", parsePalette("{") === BUILT_IN_COLORS && parsePalette("[]") === BUILT_IN_COLORS && parsePalette('[{"id":1,"light":"red","dark":"red"}]') === BUILT_IN_COLORS);
  const custom = [...BUILT_IN_COLORS.slice(2), { id: 24, name: "Mine", light: "#123456", dark: "#abcdef" }];
  T("a saved palette reads back as it was", JSON.stringify(parsePalette(JSON.stringify(custom))) === JSON.stringify(custom));
  T("a new colour's id is never a built-in's", nextColorId(BUILT_IN_COLORS.slice(0, 3)) === 24 && nextColorId(custom) === 25);

  // Against the database: what is saved stays, whatever happens to the data.
  const { ensureEntityColors, listEntityColors, saveEntityColor, savePalette, loadPalette, clearGivenColors, clearPickedColors } = entityColorsDb;
  const before = await ensureEntityColors(db);
  const activeRepos = sqlite.prepare("SELECT repo_id FROM contributor_weeks UNION SELECT repo_id FROM commit_log").all().length;
  T("every repository with commits has a colour", before.repo.size === activeRepos && activeRepos > 0, `${before.repo.size} of ${activeRepos}`);
  T("people are keyed by lowercase login", before.person.size > 0 && [...before.person.keys()].every((k) => k === k.toLowerCase()));

  const [repo, given] = [...before.repo][0];
  const picked = (given.slot + 5) % 24;
  await saveEntityColor(db, "repo", repo, { ...given, picked });
  sqlite.prepare("INSERT INTO contributor_weeks (repo_id, login, week, commits) VALUES (987654, 'Newcomer', 1767225600, 5000)").run();
  const after = await ensureEntityColors(db);
  T("a chosen colour survives the next sync", after.repo.get(repo).picked === picked);
  T("nobody's own colour moved", [...before.repo].every(([k, c]) => after.repo.get(k).slot === c.slot));
  T("a new repository and person are given one", after.repo.has("987654") && after.person.has("newcomer"));
  T("and it is saved", (await listEntityColors(db)).person.get("newcomer").slot === after.person.get("newcomer").slot);

  // Take the chosen colour, and one that was given, out of the palette.
  const lost = after.repo.get("987654").slot;
  const smaller = BUILT_IN_COLORS.filter((c) => c.id !== picked && c.id !== lost);
  await savePalette(db, smaller);
  const cut = await ensureEntityColors(db, await loadPalette(db));
  const wearing = [...cut.repo.values(), ...cut.person.values()].flatMap((c) => [c.slot, c.picked ?? c.slot]);
  T("nothing wears a colour that was removed", !wearing.includes(picked) && !wearing.includes(lost));
  T("whoever lost a chosen one goes back to its own", cut.repo.get(repo).picked === null);
  T("everyone else keeps theirs", [...after.repo, ...after.person].every(([k, c]) => [picked, lost].includes(c.slot) || (cut.repo.get(k) ?? cut.person.get(k)).slot === c.slot));
  await savePalette(db, null);
  T("the built-in palette can be restored", JSON.stringify(await loadPalette(db)) === JSON.stringify(BUILT_IN_COLORS));

  await saveEntityColor(db, "repo", repo, { ...cut.repo.get(repo), picked });
  await clearGivenColors(db);
  const fresh = await ensureEntityColors(db);
  T("sharing out again keeps the chosen ones", fresh.repo.get(repo).picked === picked && fresh.repo.size === after.repo.size);
  T("and starts again from the busiest", fresh.repo.get("987654").slot === (picked === 0 ? 1 : 0), String(fresh.repo.get("987654").slot));
  await clearPickedColors(db);
  T("chosen colours can all be reset", [...(await listEntityColors(db)).repo.values()].every((c) => c.picked === null));
  sqlite.prepare("DELETE FROM contributor_weeks WHERE repo_id = 987654").run();
  sqlite.prepare("DELETE FROM entity_colors").run();
  sqlite.prepare("DELETE FROM meta WHERE key = 'chart_palette'").run();
}

// The palette editor's advice.
{
  const { suggestColor, colorDistance, tooClose, parseHex, counterpart, contrast } = colorMath;
  const { ENTITY_COLORS } = vizPalette;
  T("hex codes are read in any form", parseHex("ABC") === "#aabbcc" && parseHex(" #A1b2C3 ") === "#a1b2c3" && parseHex("#12") === null && parseHex("red") === null);
  T("black on white is 21 to 1", Math.abs(contrast("#000000", "#ffffff") - 21) < 0.01);
  T("no built-in colour is said to be too close to another", ["light", "dark"].every((m) =>
    ENTITY_COLORS.every((c) => !tooClose(c[m], ENTITY_COLORS.filter((o) => o !== c), (o) => o[m]))));
  T("a near copy is", tooClose("#2b79d7", ENTITY_COLORS, (o) => o.light)?.item.name === "Blue");
  const eight = ENTITY_COLORS.slice(0, 8);
  const next = suggestColor(eight);
  const gap = (m) => Math.min(...eight.map((c) => colorDistance(c[m], next[m]).normal));
  T("a suggestion stands apart in both themes", gap("light") >= 10 && gap("dark") >= 10, `${gap("light").toFixed(1)}, ${gap("dark").toFixed(1)}`);
  const t0 = performance.now();
  suggestColor(ENTITY_COLORS);
  T("and is quick enough to make on a click", performance.now() - t0 < 200, `${Math.round(performance.now() - t0)} ms`);
  T("a counterpart is a colour, lighter for dark", /^#[0-9a-f]{6}$/.test(counterpart("#254c85", "dark")) && contrast(counterpart("#254c85", "dark"), "#000000") > contrast("#254c85", "#000000"));
}

// Any two entity colours can end up touching, so every pair is held apart, not only
// neighbours. ΔE is OKLab distance ×100, simulated as in Machado et al. 2009.
{
  const { ENTITY_COLORS } = vizPalette;
  const linear = (hex) => [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const oklab = ([r, g, b]) => {
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  };
  const see = {
    normal: (c) => c,
    protan: (c) => [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]]
      .map((r) => Math.min(1, Math.max(0, r[0] * c[0] + r[1] * c[1] + r[2] * c[2]))),
    deutan: (c) => [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]]
      .map((r) => Math.min(1, Math.max(0, r[0] * c[0] + r[1] * c[1] + r[2] * c[2]))),
  };
  const closest = (hexes, vision) => {
    const labs = hexes.map((h) => oklab(see[vision](linear(h))));
    let worst = Infinity;
    for (let i = 0; i < labs.length; i++) for (let j = 0; j < i; j++) {
      worst = Math.min(worst, 100 * Math.hypot(...labs[i].map((v, k) => v - labs[j][k])));
    }
    return worst;
  };
  for (const mode of ["light", "dark"]) {
    const hexes = ENTITY_COLORS.map((c) => c[mode]);
    const normal = closest(hexes, "normal");
    const cvd = Math.min(closest(hexes, "protan"), closest(hexes, "deutan"));
    T(`every pair of ${mode} entity colours is distinct`, normal >= 10 && cvd >= 4.5, `normal ${normal.toFixed(1)}, CVD ${cvd.toFixed(1)}`);
    T(`the first eight ${mode} ones clearly so`, closest(hexes.slice(0, 8), "normal") >= 15, closest(hexes.slice(0, 8), "normal").toFixed(1));
  }
  T("entity colours have distinct names", new Set(ENTITY_COLORS.map((c) => c.name)).size === ENTITY_COLORS.length);
}

/* ── Period resolution ────────────────────────────────────────────────────── */

// A wrong range here dates every number on the page while still looking entirely
// reasonable, so the custom bounds and the presets are pinned against each other.
{
  const { resolvePeriod, parseDayInput } = weeksLib;
  const now = new Date("2026-08-12T09:30:00Z");
  const jan1 = Date.UTC(2026, 0, 1);
  const mar15End = Date.UTC(2026, 2, 15, 23, 59, 59, 999);

  const custom = resolvePeriod("custom", { now, customFrom: jan1, customTo: mar15End });
  T("a custom period uses both bounds",
    custom.fromMs === jan1 && custom.toMs === mar15End,
    new Date(custom.fromMs).toISOString() + " to " + new Date(custom.toMs).toISOString());

  // The dates are remembered while a preset is selected; a preset must ignore them.
  const week = resolvePeriod("1w", { now, customFrom: jan1, customTo: mar15End });
  T("a preset ends now, not at a remembered custom end",
    week.toMs === now.getTime(),
    new Date(week.toMs).toISOString());
  T("a preset starts its own span back from now",
    week.fromMs === now.getTime() - 7 * 86_400_000,
    new Date(week.fromMs).toISOString());

  const ytd = resolvePeriod("ytd", { now, customFrom: jan1, customTo: mar15End });
  T("year to date still starts on 1 January",
    new Date(ytd.fromMs).toISOString().startsWith("2026-01-01") && ytd.toMs === now.getTime());

  const all = resolvePeriod("all", { now, customTo: mar15End });
  T("all time still ends now", all.toMs === now.getTime() && all.fromMs === 0);

  // "custom" with no dates must not silently claim a bound it does not have.
  const bare = resolvePeriod("custom", { now });
  T("custom without dates falls back to a span ending now", bare.toMs === now.getTime());

  T("a date input parses as UTC midnight", parseDayInput("2026-01-01") === jan1);
  T("an end date parses as the last millisecond of the day",
    parseDayInput("2026-03-15", true) === mar15End);
  T("a half-typed date is not a date", parseDayInput("2026-03") === null);
}

/* ── No manual transactions anywhere ──────────────────────────────────────── */

// Real transactions are unavailable through the plugin's connection pool, so a
// stray BEGIN/COMMIT is a bug that only shows up under concurrent sync.
const seen = [];
const spy = {
  select: async (sql, params = []) => {
    seen.push(sql);
    return db.select(sql, params);
  },
  execute: async (sql, params = []) => {
    seen.push(sql);
    return db.execute(sql, params);
  },
};
await q.setRepoSelection(spy, [{ repoId: 1, included: true }]);
await q.listRepos(spy, ["o"]);
T(
  "no query issues BEGIN/COMMIT/ROLLBACK",
  !seen.some((s) => /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(s)),
);
T(
  "setRepoSelection persists as a single upsert",
  Number(sqlite.prepare("SELECT included FROM repo_selection WHERE repo_id = 1").get().included) === 1,
);

/* ── Pre-sync commit counts ───────────────────────────────────────────────── */

// These are what the sync targets get chosen from, so "unreadable" has to stay
// distinguishable from "read it, there is nothing there" all the way to the table.
{
  const since = "2026-01-01T00:00:00.000Z";
  await q.saveRepoStats(db, [
    { repoId: 1, commits: 4200, recentCommits: 130, since, readable: true },
    { repoId: 2, commits: 0, recentCommits: 0, since, readable: true },
    { repoId: 3, commits: null, recentCommits: null, since, readable: false },
  ]);

  const rows = await q.getRepoStats(db);
  const byId = new Map(rows.map((r) => [r.repo_id, r]));
  T("pre-sync counts round-trip", rows.length === 3, `${rows.length} rows`);
  T(
    "a counted repository keeps both figures",
    Number(byId.get(1).commits) === 4200 && Number(byId.get(1).recent_commits) === 130,
    JSON.stringify(byId.get(1)),
  );
  T(
    "an empty repository is zero, not unknown",
    byId.get(2).commits === 0 && byId.get(2).readable === 1,
    JSON.stringify(byId.get(2)),
  );
  T(
    "an unreadable repository is null, not zero",
    byId.get(3).commits === null && byId.get(3).readable === 0,
    JSON.stringify(byId.get(3)),
  );
  T("the window is recorded alongside the count", byId.get(1).since === since);
  T("every row is stamped", rows.every((r) => typeof r.checked_at === "string"));

  // Re-counting must correct a row rather than add a second one for the same repo.
  await q.saveRepoStats(db, [
    { repoId: 1, commits: 4300, recentCommits: 230, since, readable: true },
  ]);
  const after = await q.getRepoStats(db);
  T(
    "re-counting updates in place",
    after.length === 3 && Number(after.find((r) => r.repo_id === 1).commits) === 4300,
    `${after.length} rows`,
  );
}

/* ── The pre-sync sweep, against a fake GitHub ────────────────────────────── */

/*
 * Driven through the real client, so the Link rel="last" trick the whole feature
 * rests on is exercised rather than assumed. What is being checked is the request
 * accounting: the point of a pre-sync is that it costs far less than a sync, and an
 * extra request per repository would quietly undo that.
 */
{
  const presync = await bundle("src/lib/ingest/presync.ts", "presync.cjs");

  const requests = [];
  const reply = (body, headers = {}) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json", ...headers },
    });

  globalThis.__ghFetch = async (url) => {
    const path = String(url);
    requests.push(path);
    // o/a: 1,204 commits, 12 of them inside the window.
    if (path.includes("/repos/o/a/commits")) {
      const page = path.includes("since=") ? 12 : 1204;
      return reply([{}], {
        link: `<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=${page}>; rel="last"`,
      });
    }
    // o/b: readable, single page, no commits at all.
    if (path.includes("/repos/o/b/commits")) return reply([]);
    // o/c: no access.
    if (path.includes("/repos/o/c/commits")) {
      return new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "4999" } });
    }
    throw new Error(`unexpected request: ${path}`);
  };

  sqlite.exec("DELETE FROM repo_stats");
  const repos = [
    { id: 1, owner: "o", name: "a", full_name: "o/a" },
    { id: 2, owner: "o", name: "b", full_name: "o/b" },
    { id: 3, owner: "o", name: "c", full_name: "o/c" },
  ];
  const progress = [];
  const result = await presync.runPreSync({
    db,
    token: "t",
    repos,
    sinceDays: 365,
    onProgress: (p) => progress.push({ ...p }),
  });

  T(
    "the Link rel=last page number is the commit count",
    result.stats.get(1).commits === 1204 && result.stats.get(1).recentCommits === 12,
    JSON.stringify(result.stats.get(1)),
  );
  T(
    "a readable repository with no commits counts zero",
    result.stats.get(2).commits === 0 && result.stats.get(2).recentCommits === 0,
    JSON.stringify(result.stats.get(2)),
  );
  T("an inaccessible repository is reported unreadable", result.unreadable.includes(3));

  // Two per countable repository, one for the unreadable one: asking it again for a
  // window it cannot show us would be a wasted request.
  T(
    "an unreadable repository costs one request, not two",
    result.requestsMade === 5,
    `${result.requestsMade} requests for ${repos.length} repositories`,
  );
  T(
    "the window is applied to the recent count only",
    requests.filter((r) => r.includes("since=")).length === 2,
    requests.filter((r) => r.includes("since=")).length + " windowed requests",
  );
  T("every request asks for a single item", requests.every((r) => r.includes("per_page=1")));

  const persisted = await q.getRepoStats(db);
  T(
    "the sweep persists what it found, unreadable rows included",
    persisted.length === 3 &&
      Number(persisted.find((r) => r.repo_id === 1).commits) === 1204 &&
      persisted.find((r) => r.repo_id === 3).readable === 0,
    JSON.stringify(persisted.map((r) => [r.repo_id, r.commits, r.readable])),
  );
  T("progress is reported for every repository", progress.at(-1).done === 3);

  // A sweep stopped part way must still leave behind what it managed to learn.
  sqlite.exec("DELETE FROM repo_stats");
  const controller = new AbortController();
  const partial = await presync.runPreSync({
    db,
    token: "t",
    repos,
    onProgress: (p) => {
      if (p.done >= 1) controller.abort();
    },
    signal: controller.signal,
  });
  T("a cancelled sweep says so", partial.cancelled === true);
  T(
    "a cancelled sweep still persists its partial results",
    (await q.getRepoStats(db)).length >= 1,
    `${(await q.getRepoStats(db)).length} rows`,
  );

  delete globalThis.__ghFetch;
}

/* ── Concentration (bus factor) ───────────────────────────────────────────── */

{
  const empty = concentration.concentration([]);
  T("an empty bag of counts is all zeroes", empty.total === 0 && empty.top1 === 0 && empty.contributors === 0);

  const one = concentration.concentration([10]);
  T("a single person holds the lot", one.top1 === 1 && one.top3 === 1 && one.contributors === 1);

  const split = concentration.concentration([50, 30, 10, 10]);
  T(
    "top-K shares are of the positive total",
    split.top1 === 0.5 && split.top3 === 0.9 && split.top5 === 1 && split.contributors === 4,
    JSON.stringify(split),
  );
  T("zero counts do not count as people", concentration.concentration([8, 0, 2]).contributors === 2);

  const units = concentration.allocateUnits([50, 30, 20], 100);
  T("a clean split allocates exactly", units.join(",") === "50,30,20");
  T(
    "leftover cells go to the largest remainders and still sum",
    concentration.allocateUnits([1, 1, 1], 10).reduce((a, n) => a + n, 0) === 10,
  );
  T("a zero total does not invent a uniform split", concentration.allocateUnits([0, 0], 100).join(",") === "0,0");
  T("a zero weight stays zero", concentration.allocateUnits([10, 0], 7)[1] === 0);

  const weeks = [new Map([["a", 9], ["b", 1]]), new Map(), new Map([["b", 10]])];
  const rolled = concentration.rollingConcentration(weeks, 2);
  T("rolling concentration pools the window before sharing",
    rolled[1].top1 === 0.9 && rolled[2].top1 === 1 && rolled[2].contributors === 1, JSON.stringify(rolled));
  T("a quiet week does not drag the pooled share to zero", rolled[1].total === 10);
  const wide = concentration.rollingConcentration(weeks, 3)[2];
  T("pooling over the window counts everyone in it", wide.top1 === 11 / 20 && wide.contributors === 2, JSON.stringify(wide));
}

/* ── Ownership matrix ─────────────────────────────────────────────────────── */

{
  const cells = await q.ownershipCells(db, IDS, 0, W2 + 1);
  const claude = cells.filter((r) => r.login.toLowerCase() === "claude");
  T(
    "ownership merges login casings into one person per repository",
    claude.length === 2 && claude.reduce((a, r) => a + Number(r.commits), 0) === 17,
    claude.map((r) => `${r.full_name}:${r.commits}`).join(", "),
  );
  T(
    "ownership honours the contributor filter, casing and all",
    (await q.ownershipCells(db, IDS, 0, W2 + 1, ["CLAUDE"])).every(
      (r) => r.login.toLowerCase() === "claude",
    ),
  );
  T("no repositories selected yields no ownership cells", (await q.ownershipCells(db, [], 0, W2 + 1)).length === 0);
  T(
    "a week with no commits is dropped from the matrix",
    (await q.ownershipCells(db, IDS, W2 + 604800, W2 + 604800 * 2)).length === 0,
  );
}

/* ── PR scatter ───────────────────────────────────────────────────────────── */

sqlite.exec(`UPDATE pull_requests SET additions = 40, deletions = 10, comments = 2, reviews = 1 WHERE number = 1`);
sqlite.exec(`INSERT INTO pull_requests (repo_id,number,author,title,state,created_at,merged_at,additions,deletions,comments,reviews)
  VALUES (2,3,'adampeterhiggins','z','MERGED','2026-05-02T00:00:00Z','2026-05-04T12:00:00Z',200,50,0,0)`);

{
  const points = await q.mergedPrScatter(db, IDS, "2026-05-01T00:00:00Z", "2026-05-10T00:00:00Z");
  T("scatter includes every merged PR in the window", points.length === 2, `${points.length} points`);
  const claude = points.find((p) => p.author === "claude");
  T(
    "scatter hours are created-to-merged, and size is stored not summed here",
    claude && Number(claude.hours) === 24 && Number(claude.additions) === 40 && Number(claude.deletions) === 10,
    JSON.stringify(claude),
  );
  T(
    "scatter respects the contributor filter",
    (await q.mergedPrScatter(db, IDS, "2026-05-01T00:00:00Z", "2026-05-10T00:00:00Z", ["claude"])).length === 1,
  );
  T(
    "an open PR is not a scatter point",
    points.every((p) => p.number !== 2),
  );
}

/* ── Roster (arrivals, last-seen, repos left cold) ───────────────────────── */

{
  const all = await q.rosterRows(db, IDS, W, W2);
  const byLogin = new Map(all.map((r) => [r.login.toLowerCase(), r]));
  T("roster merges login casings into one person", all.length === 3, `${all.length} rows`);
  T(
    "first and last week span every week with commits",
    Number(byLogin.get("claude").first_week) === W && Number(byLogin.get("claude").last_week) === W2,
    JSON.stringify(byLogin.get("claude")),
  );

  const late = await q.rosterRows(db, IDS, W2, W2);
  const lateBy = new Map(late.map((r) => [r.login.toLowerCase(), r]));
  T(
    "a person with no commits in the window is still listed, with zero period commits",
    Number(lateBy.get("someoneelse").commits) === 0 && Number(lateBy.get("someoneelse").last_week) === W,
    JSON.stringify(lateBy.get("someoneelse")),
  );
  T(
    "someoneelse left o/c cold — they were the only committer in its last week",
    Number(lateBy.get("someoneelse").left_repos) === 1,
    JSON.stringify(lateBy.get("someoneelse")),
  );
  T(
    "a shared last week is not left cold",
    Number(lateBy.get("claude").left_repos) === 0,
    JSON.stringify(lateBy.get("claude")),
  );
  T(
    "roster honours the contributor filter, casing and all",
    (await q.rosterRows(db, IDS, W, W2, ["CLAUDE"])).every((r) => r.login.toLowerCase() === "claude"),
  );
  T("no repositories selected yields no roster", (await q.rosterRows(db, [], W, W2)).length === 0);
}

/* ── Open pull requests ───────────────────────────────────────────────────── */

{
  const open = await q.openPullRequests(db, IDS, "2026-05-11T00:00:00Z");
  T("open PRs exclude merged ones", open.length === 1 && Number(open[0].number) === 2, JSON.stringify(open));
  T(
    "age is created-to-asOf, so a pinned clock is testable",
    Number(open[0].age_hours) === 7 * 24,
    String(open[0].age_hours),
  );
  T(
    "open PRs honour the contributor filter",
    (await q.openPullRequests(db, IDS, "2026-05-11T00:00:00Z", ["someoneelse"])).length === 1,
  );
  T(
    "an asOf before the PR was opened excludes it",
    (await q.openPullRequests(db, IDS, "2026-05-03T00:00:00Z")).length === 0,
  );
  T("no repositories selected yields no open PRs", (await q.openPullRequests(db, [], "2026-05-11T00:00:00Z")).length === 0);
}

/* ── Referrer history ─────────────────────────────────────────────────────── */

sqlite.exec(`INSERT INTO traffic_referrers (repo_id,snapshot_day,referrer,count,uniques) VALUES
  (1,'2026-05-01','github.com',10,4),
  (1,'2026-05-08','github.com',6,3),
  (1,'2026-05-08','google.com',4,2),
  (2,'2026-05-08','github.com',5,2)`);

{
  const hist = await q.trafficReferrersOverTime(db, IDS, "2026-05-01", "2026-05-31");
  const days = [...new Set(hist.map((r) => r.day))];
  T("referrer history keeps every snapshot day, not just the latest", days.length === 2, days.join(","));
  const eighth = hist.filter((r) => r.day === "2026-05-08" && r.referrer === "github.com");
  T(
    "the same referrer on one day is summed across repositories",
    eighth.length === 1 && Number(eighth[0].count) === 11,
    JSON.stringify(eighth),
  );
  T(
    "a window that misses the snapshots is empty",
    (await q.trafficReferrersOverTime(db, IDS, "2026-06-01", "2026-06-30")).length === 0,
  );
}

/* ── Dependabot joined to drift ───────────────────────────────────────────── */

sqlite.exec(`INSERT INTO dependencies (repo_id,ecosystem,package,version) VALUES
  (1,'npm','lodash','4.17.20'),
  (2,'npm','lodash','4.17.21'),
  (1,'npm','left-pad','1.3.0')`);
sqlite.exec(`INSERT INTO dependabot_alerts (repo_id,number,severity,ecosystem,package,ghsa_id,summary,state,created_at) VALUES
  (1,1,'high','npm','lodash','GHSA-x','prototype pollution','open','2026-05-01'),
  (2,2,'low','npm','left-pad','GHSA-y','whatever','open','2026-05-02'),
  (3,3,'critical','npm','secret','GHSA-z','out of scope','open','2026-05-03')`);

{
  const rows = await q.dependabotAlertRows(db, [1, 2]);
  T("alerts outside the selected repositories are dropped", rows.every((r) => r.repo_id !== 3), `${rows.length} rows`);
  const lodash = rows.find((r) => r.package === "lodash");
  const left = rows.find((r) => r.package === "left-pad");
  T("a package pinned to two versions is marked drifting", Number(lodash?.drifting) === 1, JSON.stringify(lodash));
  T("a package on one version is not drifting", Number(left?.drifting) === 0, JSON.stringify(left));
  T(
    "severity order puts high before low",
    rows[0].package === "lodash" && rows[1].package === "left-pad",
    rows.map((r) => r.package).join(","),
  );
}

/* ── Clearing the cache must not lose user-authored content ───────────────── */

{
  const dbIndex = await bundle("src/lib/db/index.ts", "dbindex2.cjs");
  await q.saveFilter(db, "contributors", "Survives a wipe", ["claude"]);
  const before = (await q.listSavedFilters(db)).length;
  await dbIndex.clearAnalytics(db);
  const after = await q.listSavedFilters(db);
  T(
    "clearAnalytics leaves saved selections alone",
    after.length === before && after.some((f) => f.name === "Survives a wipe"),
    `before=${before} after=${after.length}`,
  );
  T(
    "clearAnalytics does wipe the analytics it is meant to",
    sqlite.prepare("SELECT count(*) n FROM contributor_weeks").get().n === 0,
  );
  // Wiping the cache is how you decide to re-sync, and these counts are what that
  // decision is made from — losing them would mean re-spending the requests first.
  T(
    "clearAnalytics keeps the pre-sync counts",
    sqlite.prepare("SELECT count(*) n FROM repo_stats").get().n === 3,
  );
}

/* ── Repositories across several organisations ────────────────────────────── */

{
  sqlite.exec(`INSERT INTO repos (id,owner,name,full_name) VALUES
    (901,'Second-Org','a','Second-Org/a'),(902,'third','z','third/z')`);
  const ids = async (owners) => (await q.listRepos(db, owners)).map((r) => r.id).sort((x, y) => x - y);
  T("listRepos for one owner leaves other organisations out", !(await ids(["o"])).some((id) => id > 900));
  const both = await ids(["o", "second-org"]);
  T(
    "listRepos unions several owners, matching case-insensitively",
    both.includes(1) && both.includes(901) && !both.includes(902),
    both.join(","),
  );
  T("listRepos with no owners lists nothing", (await ids([])).length === 0);
  T("listRepos without an owner filter lists every repository", (await ids(undefined)).includes(902));
  sqlite.exec("DELETE FROM repos WHERE id IN (901, 902)");
}

/* ── Upgrading a commit log that stored one login per SHA ─────────────────── */

{
  const legacy = new DatabaseSync(":memory:");
  legacy.exec(`
    CREATE TABLE commit_log (
      repo_id INTEGER NOT NULL,
      sha TEXT NOT NULL,
      login TEXT NOT NULL,
      day INTEGER NOT NULL,
      PRIMARY KEY (repo_id, sha)
    );
    CREATE TABLE commit_log_state (
      repo_id INTEGER PRIMARY KEY,
      format INTEGER NOT NULL
    );
  `);
  legacy.prepare("INSERT INTO commit_log (repo_id, sha, login, day) VALUES (?, ?, ?, ?)").run(1, "abc", "ada", 10);
  legacy.prepare("INSERT INTO commit_log (repo_id, sha, login, day) VALUES (?, ?, ?, ?)").run(1, "def", "claude", 20);
  const adapter = {
    select: async (sql, params = []) => legacy.prepare(sql).all(named(params)),
    execute: async (sql, params = []) => {
      legacy.prepare(sql).run(named(params));
      return { rowsAffected: 0 };
    },
  };
  const dbIndex = await bundle("src/lib/db/index.ts", "commit-log-upgrade.cjs");
  await dbIndex.upgradeLegacyCommitLog(adapter);
  const pk = legacy.prepare("PRAGMA table_info(commit_log)").all().filter((column) => column.pk > 0).map((column) => column.name);
  T("a legacy commit log keeps its rows and can store a second account",
    pk.includes("login") && legacy.prepare("SELECT count(*) n FROM commit_log").get().n === 2,
    pk.join(","));
  T("upgraded daily commits are marked for backfill",
    legacy.prepare("SELECT format FROM commit_log_state WHERE repo_id = 1").get().format === 1);
  await dbIndex.upgradeLegacyCommitLog(adapter);
  T("upgrading the commit log again leaves it in place",
    legacy.prepare("SELECT count(*) n FROM commit_log").get().n === 2);
  await dbIndex.migrate(adapter);
  T("PR association migration preserves old commits as unknown",
    legacy.prepare("SELECT count(*) n FROM commit_log WHERE is_pr IS NULL").get().n === 2);
  await dbIndex.migrate(adapter);
  T("PR association migration is repeatable", legacy.prepare("SELECT count(*) n FROM commit_log").get().n === 2);
  const lineColumns = legacy.prepare("PRAGMA table_info(commit_log)").all().map((column) => column.name);
  T("line count migration adds both columns and leaves old rows unread",
    lineColumns.includes("additions") && lineColumns.includes("deletions") &&
      legacy.prepare("SELECT count(*) n FROM commit_log WHERE additions IS NULL AND deletions IS NULL").get().n === 2,
    lineColumns.join(","));
  legacy.close();
}

/* ── Daily commits ─────────────────────────────────────────────────────────── */

/*
 * The per-day view reads its own table. What matters is that a row is an account
 * GitHub would credit — co-authors included, merges and empty commits left out —
 * and that an overlapping fetch replaces a commit's accounts instead of counting
 * them twice.
 */
{
  const writers = await bundle("src/lib/ingest/writers.ts", "writers.cjs");
  const credits = await bundle("src/lib/ingest/commitCredits.ts", "credits.cjs");
  const D = 1745107200; // a Sunday 00:00 UTC
  const DAY = 86400;
  const iso = (secs) => new Date(secs * 1000).toISOString();
  const commit = (sha, logins, secs, { merge = false, empty = false, pr = null, lines = [10, 1] } = {}) => credits.creditCommit({
    oid: sha,
    additions: lines?.[0],
    deletions: lines?.[1],
    associatedPullRequests: pr == null ? null : { totalCount: pr ? 1 : 0 },
    authoredDate: iso(secs),
    changedFilesIfAvailable: empty ? 0 : 1,
    parents: { totalCount: merge ? 2 : 1 },
    authors: { nodes: logins.map((login) => ({ user: login ? { login } : null })) },
  });

  T("a merge is not a daily commit", commit("m1", ["claude"], D, { merge: true }) === null);
  T("an empty commit credits nobody",
    commit("e1", ["claude"], D, { empty: true }).logins.length === 0);
  T("the git author and a resolved co-author are both credited, once each",
    commit("c1", ["Claude", "claude", "cursoragent"], D).logins.join(",") === "Claude,cursoragent");
  T("a commit keeps its line counts",
    commit("l1", ["claude"], D, { lines: [7, 3] }).additions === 7 &&
      commit("l1", ["claude"], D, { lines: [7, 3] }).deletions === 3);
  T("missing or invalid line counts are unknown, not zero",
    commit("l2", ["claude"], D, { lines: null }).additions === null &&
      commit("l3", ["claude"], D, { lines: [-1, Number.NaN] }).deletions === null &&
      commit("l3", ["claude"], D, { lines: [-1, Number.NaN] }).additions === null);

  const kept = (sha, logins, secs, opts) => commit(sha, logins, secs, opts);
  await writers.writeCommitHistory(db, 1, [
    kept("a1", ["Claude"], D + 3600),
    kept("a2", ["claude", "Claude"], D + DAY - 1, { pr: false }),
    kept("a3", ["claude", "cursoragent"], D + DAY, { pr: true, lines: [100, 40] }),
    kept("a4", ["adampeterhiggins", "claude"], D + 2 * DAY + 60),
    kept("e1", ["claude"], D + 2 * DAY, { empty: true }),
    kept("n1", [null], D + 2 * DAY),
  ].filter(Boolean), true);
  await writers.writeCommitHistory(db, 2, [kept("b1", ["claude"], D + DAY + 5)].filter(Boolean), true);

  const rows = sqlite.prepare("SELECT sha, login, day FROM commit_log ORDER BY sha, login").all();
  T("merges, empty commits and unresolved authors are not recorded",
    rows.length === 7 && !rows.some((r) => r.sha === "e1" || r.sha === "n1" || r.sha === "m1"),
    rows.map((r) => r.sha).join(","));
  T("a commit is bucketed by its UTC author day",
    rows.find((r) => r.sha === "a2").day === D && rows.find((r) => r.sha === "a3").day === D + DAY);
  T("one commit credits each account on its own row",
    rows.filter((r) => r.sha === "a4").map((r) => r.login).sort().join(",") === "adampeterhiggins,claude");
  T("a full fetch marks the daily log current",
    (await q.commitLogBackfillRepoIds(db, [1, 2])).length === 0 &&
      (await q.completeCommitLogRepoIds(db, [1, 2])).length === 2);

  // An incremental fetch overlaps the last one by design, and restates who is credited.
  await writers.writeCommitHistory(db, 1, [kept("a4", ["adampeterhiggins", "claude"], D + 2 * DAY + 60)], false);
  T("re-fetching a commit does not count it twice",
    sqlite.prepare("SELECT count(*) n FROM commit_log WHERE repo_id = 1 AND sha = 'a4'").get().n === 2);
  await writers.writeCommitHistory(db, 1, [kept("a4", ["adampeterhiggins"], D + 2 * DAY + 60)], false);
  T("an incremental fetch drops a co-author the commit no longer has",
    sqlite.prepare("SELECT login FROM commit_log WHERE sha = 'a4'").all().map((r) => r.login).join(",") === "adampeterhiggins");
  sqlite.exec("UPDATE commit_log_state SET format = 1 WHERE repo_id = 1");
  await writers.writeCommitHistory(db, 1, [kept("a4", ["adampeterhiggins"], D + 2 * DAY + 60)], false);
  T("an incremental fetch leaves a legacy log marked for backfill",
    (await q.commitLogBackfillRepoIds(db, [1])).join(",") === "1");

  const totals = await q.commitDailyTotals(db, IDS, D, D + 6 * DAY);
  // a4 lost claude in the incremental rewrite above, so day 2 is adam alone.
  T("daily totals count commits per day",
    totals.map((r) => `${(r.week - D) / DAY}:${r.commits}`).join(",") === "0:2,1:3,2:1",
    JSON.stringify(totals));
  // Day 1 is a2 (10/1), a3 once per co-author (100/40 each) and b1 (10/1).
  T("daily totals sum line counts, crediting each co-author with the whole commit",
    totals.map((r) => `${(r.week - D) / DAY}:${r.additions}/${r.deletions}`).join(",") === "0:20/2,1:210/81,2:10/1",
    JSON.stringify(totals));
  T("the day window is inclusive at both ends",
    sum(await q.commitDailyTotals(db, IDS, D + DAY, D + DAY)) === 3);
  T("daily totals honour the repository selection", sum(await q.commitDailyTotals(db, [2], D, D + 6 * DAY)) === 1);
  T("daily totals honour the contributor filter",
    sum(await q.commitDailyTotals(db, IDS, D, D + 6 * DAY, ["CLAUDE"])) === 4);

  const byLogin = await q.commitDailyByLogin(db, IDS, D, D + 6 * DAY);
  T("daily rows merge login casings into one person",
    byLogin.filter((r) => r.login.toLowerCase() === "claude" && r.week === D).length === 1 &&
      sum(byLogin.filter((r) => r.login.toLowerCase() === "claude")) === 4,
    JSON.stringify(byLogin));
  const cursorDay = byLogin.find((r) => r.login === "cursoragent" && r.week === D + DAY);
  T("a co-author's daily lines are the commit's",
    cursorDay?.additions === 100 && cursorDay?.deletions === 40, JSON.stringify(cursorDay));
  const byRepo = await q.commitDailyByRepo(db, IDS, D, D + 6 * DAY);
  T("daily rows split by repository with its name",
    byRepo.length === 4 && byRepo.every((r) => r.full_name.includes("/")) &&
      sum(byRepo.filter((r) => r.repo_id === 2)) === 1);
  const byLoginRepo = await q.commitDailyByLoginRepo(db, IDS, D, D + 6 * DAY);
  T("daily login × repository rows sum to the totals", sum(byLoginRepo) === sum(totals));

  const prTotals = await q.commitDailyTotals(db, IDS, D, D + 6 * DAY, null, true);
  T("PR-only totals exclude direct and unknown commits and credit both co-authors", sum(prTotals) === 2);
  T("PR-only totals count only PR commits' lines, once per co-author",
    prTotals.reduce((n, r) => n + r.additions, 0) === 200 && prTotals.reduce((n, r) => n + r.deletions, 0) === 80,
    JSON.stringify(prTotals));
  T("PR-only queries respect user, repository and day filters",
    sum(await q.commitDailyTotals(db, IDS, D, D + 6 * DAY, ["CLAUDE"], true)) === 1 &&
    sum(await q.commitDailyTotals(db, [2], D, D + 6 * DAY, null, true)) === 0 &&
    sum(await q.commitDailyTotals(db, IDS, D, D, null, true)) === 0);
  const prRepos = await q.commitDailyRepoBreakdown(db, "CURSORAGENT", IDS, D, D + 6 * DAY, true);
  T("a PR-only repository breakdown counts one person's PR commits and lines per repository",
    prRepos.length === 1 && prRepos[0].full_name.includes("/") && prRepos[0].commits === 1 &&
      prRepos[0].additions === 100 && prRepos[0].deletions === 40,
    JSON.stringify(prRepos));
  T("a PR-only repository breakdown leaves out direct and unknown commits",
    (await q.commitDailyRepoBreakdown(db, "claude", IDS, D, D + 6 * DAY, true)).reduce((n, r) => n + r.commits, 0) === 1 &&
      (await q.commitDailyRepoBreakdown(db, "claude", IDS, D, D, true)).length === 0);
  for (const query of [q.commitDailyByLogin, q.commitDailyByRepo, q.commitDailyByLoginRepo]) {
    T(`${query.name} applies the PR filter`, sum(await query(db, IDS, D, D + 6 * DAY, null, true)) === 2);
  }
  T("direct and unknown associations remain distinct in storage",
    sqlite.prepare("SELECT is_pr FROM commit_log WHERE sha = 'a1'").get().is_pr === null &&
    sqlite.prepare("SELECT is_pr FROM commit_log WHERE sha = 'a2'").get().is_pr === 0);
  sqlite.exec("UPDATE commit_log SET additions = NULL, deletions = NULL WHERE repo_id = 2");
  const unread = await q.commitDailyTotals(db, [2], D, D + 6 * DAY);
  T("rows from before line counts still count their commits and add no lines",
    sum(unread) === 1 && unread.every((r) => r.additions === 0 && r.deletions === 0), JSON.stringify(unread));
  sqlite.exec("UPDATE commit_log_state SET format = 3 WHERE repo_id = 2");
  T("a log with PR associations but no line counts needs backfill",
    (await q.commitLogBackfillRepoIds(db, [2])).join(",") === "2" &&
      (await q.completeCommitLogRepoIds(db, [2])).length === 0);
  await writers.writeCommitHistory(db, 2, [kept("b1", ["claude"], D + DAY + 5)].filter(Boolean), true);
  T("a full walk fills the line counts and marks the log current",
    (await q.commitDailyTotals(db, [2], D, D + 6 * DAY))[0]?.additions === 10 &&
      (await q.commitLogBackfillRepoIds(db, [2])).length === 0);
  sqlite.exec("UPDATE commit_log_state SET format = 2 WHERE repo_id = 1");
  T("co-author format without PR associations still needs backfill",
    (await q.commitLogBackfillRepoIds(db, [1, 2])).join(",") === "1");
  await writers.writeCommitHistory(db, 1, [kept("a3", ["claude", "cursoragent"], D + DAY, { pr: false })], false);
  T("incremental sync refreshes the association for every co-author",
    sum(await q.commitDailyTotals(db, IDS, D, D + 6 * DAY, null, true)) === 0 &&
    (await q.commitLogBackfillRepoIds(db, [1])).join(",") === "1");

  // A full fetch restates the window, so a commit rebased away must go.
  await writers.writeCommitHistory(db, 1, [kept("a1", ["claude"], D + 3600)].filter(Boolean), true);
  T("a full fetch drops commits that are no longer on the branch",
    sqlite.prepare("SELECT count(*) n FROM commit_log WHERE repo_id = 1").get().n === 1 &&
      sqlite.prepare("SELECT count(*) n FROM commit_log WHERE repo_id = 2").get().n === 1);
  T("a full fetch is what a backfill is offering to finish",
    (await q.commitLogBackfillRepoIds(db, [1, 2])).length === 0);

  // An archived repository is skipped by the bulk sync, so a daily log that was
  // never read stays missing unless the backfill offers it.
  sqlite.exec(`INSERT INTO contributor_weeks (repo_id,login,week,commits,additions,deletions) VALUES
    (2,'claude',${D},4,0,0),(3,'claude',${D},6,0,0),(4,'claude',${D},0,0,0)`);
  T("a repository with weekly commits but no daily log needs a backfill",
    (await q.commitLogBackfillRepoIds(db, [1, 2, 3, 4])).join(",") === "3");
  T("the backfill only offers selected repositories",
    (await q.commitLogBackfillRepoIds(db, [1, 2])).length === 0);
  sqlite.exec("DELETE FROM contributor_weeks WHERE repo_id IN (2, 3, 4)");

  const { axisDaysFor } = weeksLib;
  const days = axisDaysFor(D, D + 6 * DAY, [D + 2 * DAY], (D + 4 * DAY + 100) * 1000);
  T("the day axis starts at the first day with data and stops at today",
    days.length === 3 && days[0] === D + 2 * DAY && days[2] === D + 4 * DAY, days.join(","));
  T("a day axis with no data is still bounded",
    axisDaysFor(0, D, [], D * 1000).length === 366);
  T("a daily series is not rolled up again", series.rollUp(totals, ["commits"], "day") === totals);
  T("a day bucket is labelled with its date",
    series.bucketLabel(D, "day") === "Sun, 20 Apr 2025", series.bucketLabel(D, "day"));

  sqlite.exec("DELETE FROM commit_log");
}

/* ── PR commits only, on the weekly pages ─────────────────────────────────── */

/*
 * Commits, Code frequency and People read the daily log when PR-only is on. Weeks
 * must line up with the stats (Sunday keys, Saturday inclusive), direct and
 * unknown commits must stay out, and Code frequency must count a co-authored
 * commit's lines once unless it is split by person.
 */
{
  const writers = await bundle("src/lib/ingest/writers.ts", "writers-pr.cjs");
  const credits = await bundle("src/lib/ingest/commitCredits.ts", "credits-pr.cjs");
  const D = 1745107200; // a Sunday 00:00 UTC
  const DAY = 86400;
  const c = (sha, logins, secs, pr, lines) => credits.creditCommit({
    oid: sha,
    authoredDate: new Date(secs * 1000).toISOString(),
    changedFilesIfAvailable: 1,
    additions: lines[0],
    deletions: lines[1],
    parents: { totalCount: 1 },
    associatedPullRequests: pr == null ? null : { totalCount: pr ? 1 : 0 },
    authors: { nodes: logins.map((login) => ({ user: { login } })) },
  });
  await writers.writeCommitHistory(db, 1, [
    c("p1", ["ada", "claude"], D + DAY, true, [10, 2]),
    c("d1", ["ada"], D + 2 * DAY, false, [100, 100]),
    c("p2", ["ada"], D + 8 * DAY, true, [5, 1]),
  ], true);
  await writers.writeCommitHistory(db, 2, [
    c("u1", ["claude"], D + 3 * DAY, null, [50, 50]),
    c("p3", ["Claude"], D + 6 * DAY + 23 * 3600, true, [7, 0]),
  ], true);
  const fmt = (rows) => rows.map((r) => `${(r.week - D) / DAY}:${r.commits}:${r.additions}/${r.deletions}`).join(",");

  const weekly = await q.prCommitWeeklyTotals(db, IDS, D, D + 13 * DAY);
  T("PR-only weekly totals key weeks by Sunday and leave out direct and unknown commits",
    fmt(weekly) === "0:3:27/4,7:1:5/1", JSON.stringify(weekly));
  T("a PR-only week runs to the end of its Saturday",
    fmt(await q.prCommitWeeklyTotals(db, IDS, D, D + 6 * DAY)) === "0:3:27/4");
  T("a PR-only period that starts and ends mid-week counts only its own days",
    fmt(await q.prCommitWeeklyTotals(db, IDS, D + 2 * DAY, D + 7 * DAY)) === "0:1:7/0" &&
      (await q.prCommitsByRepo(db, IDS, D + 2 * DAY, D + 7 * DAY)).map((r) => r.id).join() === "2");
  T("a daily breakdown by person adds up with and without PR-only",
    (await q.commitDailyPersonBreakdown(db, [1], D, D + 2 * DAY, null, false)).map((r) => `${r.login}:${r.commits}`).sort().join() === "ada:2,claude:1" &&
      (await q.commitDailyPersonBreakdown(db, [1], D, D + 2 * DAY, null, true)).map((r) => `${r.login}:${r.commits}`).sort().join() === "ada:1,claude:1");
  T("a daily breakdown by repository can include direct commits",
    (await q.commitDailyRepoBreakdown(db, "ada", IDS, D, D + 2 * DAY, false))[0].commits === 2);
  T("PR-only weekly totals honour the contributor filter",
    fmt(await q.prCommitWeeklyTotals(db, IDS, D, D + 13 * DAY, ["ADA"])) === "0:1:10/2,7:1:5/1");

  const byLogin = await q.prCommitWeeklyByLogin(db, IDS, D, D + 13 * DAY);
  const claude = byLogin.filter((r) => r.login.toLowerCase() === "claude");
  T("PR-only weekly rows merge login casings per person",
    claude.length === 1 && claude[0].commits === 2 && claude[0].additions === 17, JSON.stringify(byLogin));

  const byRepo = await q.prCommitsByRepo(db, IDS, D, D + 13 * DAY);
  T("PR-only repository totals count only PR commits",
    byRepo.map((r) => `${r.id}:${r.commits}:${r.additions}`).join(",") === "1:3:25,2:1:7", JSON.stringify(byRepo));

  const dow = await q.prCommitDayOfWeek(db, IDS, D, D + 13 * DAY);
  T("PR-only day of week puts each commit on its UTC weekday",
    dow.map((r) => `${r.dow}:${r.commits}`).join(",") === "1:3,6:1", JSON.stringify(dow));
  T("PR-only day of week honours the contributor filter",
    (await q.prCommitDayOfWeek(db, IDS, D, D + 13 * DAY, ["claude"])).map((r) => `${r.dow}:${r.commits}`).join(",") === "1:1,6:1");

  const lines = (rows) => rows.map((r) => `${(r.week - D) / DAY}:${r.additions}/${r.deletions}`).join(",");
  T("PR-only code frequency counts a co-authored commit's lines once",
    lines(await q.prCodeFrequencyWeekly(db, IDS, D, D + 13 * DAY)) === "0:17/2,7:5/1");
  T("PR-only code frequency filtered by person credits each of them",
    lines(await q.prCodeFrequencyWeekly(db, IDS, D, D + 13 * DAY, ["ada"])) === "0:10/2,7:5/1" &&
      lines(await q.prCodeFrequencyWeekly(db, IDS, D, D + 13 * DAY, ["ada", "claude"])) === "0:27/4,7:5/1");

  const people = await q.prContributorList(db, IDS, D, D + 6 * DAY);
  const ada = people.find((r) => r.login === "ada");
  const cl = people.find((r) => r.login.toLowerCase() === "claude");
  T("the PR-only contributor list counts the period and all time apart",
    ada?.commits === 1 && ada?.commits_all === 2 && ada?.additions === 10 &&
      cl?.commits === 2 && cl?.repos === 2 && people[0] === cl,
    JSON.stringify(people));
  T("the PR-only contributor list covers all time without a period",
    (await q.prContributorList(db, IDS)).find((r) => r.login === "ada")?.commits === 2);

  const repoLines = (rows) => rows.map((r) => `${r.id}:${r.additions}/${r.deletions}`).sort().join(",");
  T("PR-only lines per repository count a co-authored commit once, like the weekly chart",
    repoLines(await q.prCodeFrequencyByRepo(db, IDS, D, D + 13 * DAY)) === "1:15/3,2:7/0",
    repoLines(await q.prCodeFrequencyByRepo(db, IDS, D, D + 13 * DAY)));
  T("PR-only lines per repository credit each person when filtered",
    repoLines(await q.prCodeFrequencyByRepo(db, IDS, D, D + 13 * DAY, ["ada", "claude"])) === "1:25/5,2:7/0");
  sqlite.exec(`INSERT INTO code_frequency (repo_id, week, additions, deletions) VALUES (1, ${D}, 40, 4), (2, ${D}, 9, 1), (1, ${D + 7 * DAY}, 5, 0)`);
  const freq = await q.codeFrequencyByRepo(db, IDS, D, D + 7 * DAY);
  const freqWeeks = await q.codeFrequencyWeekly(db, IDS, D, D + 7 * DAY);
  T("lines per repository add up to the weekly chart",
    repoLines(freq) === "1:45/4,2:9/1" && freqWeeks.reduce((a, r) => a + r.additions, 0) === 54, repoLines(freq));
  sqlite.exec(`DELETE FROM code_frequency WHERE week IN (${D}, ${D + 7 * DAY})`);

  const byPerson = await q.prCommitsByPerson(db, IDS, D, D + 13 * DAY);
  T("PR-only person totals merge casings and count only PR commits",
    byPerson.map((r) => `${r.login.toLowerCase()}:${r.commits}:${r.additions}`).sort().join() === "ada:2:15,claude:2:17",
    JSON.stringify(byPerson));
  T("PR-only people of one repository are only its own",
    (await q.prCommitsByPerson(db, [2], D, D + 13 * DAY)).map((r) => `${r.login.toLowerCase()}:${r.commits}`).join() === "claude:1");
  const summaries = await q.prRepoSummaries(db, IDS, D, D + 6 * DAY);
  T("PR-only repository summaries count the period and all time apart",
    summaries.map((r) => `${r.id}:${r.commits}:${r.people}:${r.commits_all}`).join() === "1:2:2:3,2:1:1:1",
    JSON.stringify(summaries));

  sqlite.exec("DELETE FROM commit_log; DELETE FROM commit_log_state");
}

/* ── Rate-of-change readings ─────────────────────────────────────────────── */
{
  const rows = [0, 4, 8, 0, 2, 6].map((v, i) => ({ week: i, a: v, b: 10 - v }));
  const vals = (out, k) => out.map((r) => r[k]).join(",");
  const rate = series.toRollingRate(rows, ["a", "b"], 2);
  T("a trend averages the trailing window", vals(rate, "a") === "0,2,6,4,1,4", vals(rate, "a"));
  T("a trend is worked out per series", vals(rate, "b") === "5,8,4,6,9,6", vals(rate, "b"));
  T("a window of one is the period itself", vals(series.toRollingRate(rows, ["a"], 1), "a") === "0,4,8,0,2,6");
  const change = series.toRateChange(rows, ["a"], 2);
  T("change is the trend now minus one window earlier, zero before a full window",
    vals(change, "a") === "0,0,6,2,-5,0", vals(change, "a"));
  const growth = series.toGrowth(rows, ["a", "b"]);
  T("growth is percent on the previous period, and zero from nothing",
    vals(growth, "a") === "0,0,100,-100,0,200", vals(growth, "a"));
  T("growth from a negative period keeps its direction",
    series.toGrowth([{ week: 0, n: -10 }, { week: 1, n: -5 }], ["n"])[1].n === 50);
}

/* ── Readings on other charts ────────────────────────────────────────────── */
{
  const day = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 1000);
  const rows = [
    { day: "2026-03-02", views: 4, clones: 1 },
    { day: "2026-03-05", views: 2, clones: 0 },
  ];
  const dense = reading.denseDays(rows, ["views", "clones"]);
  T("dense days fill the quiet days between with zeros",
    dense.map((r) => r.views).join(",") === "4,0,0,2", JSON.stringify(dense));
  T("dense days are keyed by the day's start", dense[1].week === day("2026-03-03"));
  const bounded = reading.denseDays(rows, ["views"], "2026-03-01", "2026-03-03");
  T("bounds pad before the first row and drop days after the last",
    bounded.map((r) => r.views).join(",") === "0,4,0", JSON.stringify(bounded));
  T("no rows and no bounds is nothing to draw", reading.denseDays([], ["views"]).length === 0);
  const weeks = reading.denseWeeks([{ week: 7, value: 3 }], ["value"], [0, 7, 14]);
  T("dense weeks follow the axis", weeks.map((r) => r.value).join(",") === "0,3,0");
  const r = { aggregation: "trend", window: 2 };
  T("a reading applies its window",
    reading.applyReading(dense, ["views"], r).map((x) => x.views).join(",") === "2,2,0,1");
  T("each period leaves the rows alone",
    reading.applyReading(dense, ["views"], { aggregation: "period", window: 2 }) === dense);
}

/* ── Commit history, against a fake GitHub ────────────────────────────────── */

{
  // One bundle for both, so `instanceof GitHubError` sees the class the client throws.
  const entry = join(work, "github-entry.ts");
  writeFileSync(
    entry,
    `export * from ${JSON.stringify(join(process.cwd(), "src/lib/github/endpoints.ts"))};\n` +
      `export { GitHubClient, GitHubError } from ${JSON.stringify(join(process.cwd(), "src/lib/github/client.ts"))};\n`,
  );
  const endpoints = await bundle(entry, "github.cjs");
  const { GitHubClient, GitHubError } = endpoints;
  const bodies = [];
  const node = (oid, login, extra = {}) => ({
    oid,
    associatedPullRequests: { totalCount: oid === "a" ? 1 : 0 },
    authoredDate: "2026-01-02T00:00:00Z",
    changedFilesIfAvailable: 1,
    additions: 5,
    deletions: 2,
    parents: { totalCount: 1 },
    authors: { nodes: [{ user: { login } }] },
    ...extra,
  });
  globalThis.__ghFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const name = body.variables?.name;
    if (name === "empty") {
      return new Response(JSON.stringify({ data: { repository: { defaultBranchRef: null } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (name === "missing") {
      return new Response(JSON.stringify({
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", message: "not found" }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const page2 = body.variables?.cursor === "p2";
    const nodes = page2
      ? [node("c", "claude")]
      : [
          node("a", "ada", { authors: { nodes: [{ user: { login: "ada" } }, { user: { login: "claude" } }] } }),
          node("b", "ada", { changedFilesIfAvailable: 0 }),
          node("m", "ada", { parents: { totalCount: 2 } }),
        ];
    return new Response(JSON.stringify({
      data: {
        repository: {
          defaultBranchRef: {
            target: {
              history: {
                pageInfo: { hasNextPage: !page2, endCursor: page2 ? null : "p2" },
                nodes,
              },
            },
          },
        },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = new GitHubClient({ token: "t" });
  const listed = await endpoints.listCommitHistory(client, { owner: "o", name: "a" }, "2026-01-01T00:00:00.000Z");
  T("commit history follows every page and keeps empty commits to retract",
    listed.map((c) => c.sha).join("") === "abc", listed.map((c) => c.sha).join(","));
  T("commit history credits co-authors and drops merges and empty commits",
    listed.find((c) => c.sha === "a").logins.join(",") === "ada,claude" &&
      listed.find((c) => c.sha === "b").logins.length === 0 &&
      !listed.some((c) => c.sha === "m"));
  T("history requests PR association and carries it into credited commits",
    bodies.every((body) => body.query.includes("associatedPullRequests(first: 1)")) &&
    listed.find((c) => c.sha === "a").isPr === true && listed.find((c) => c.sha === "c").isPr === false);
  T("history requests line counts and carries them into credited commits",
    bodies.every((body) => /\badditions\b/.test(body.query) && /\bdeletions\b/.test(body.query)) &&
      listed.every((c) => c.additions === 5 && c.deletions === 2));
  T("an incremental walk passes the checkpoint, and a full walk passes none",
    bodies[0].variables.since === "2026-01-01T00:00:00.000Z" &&
      bodies.every((body) => String(body.query).includes("history(first: 50")));
  bodies.length = 0;
  await endpoints.listCommitHistory(client, { owner: "o", name: "a" }, null);
  T("a backfill asks GitHub for the whole branch", bodies[0].variables.since === null);
  T("an empty repository has no commits rather than failing",
    (await endpoints.listCommitHistory(client, { owner: "o", name: "empty" }, null)).length === 0);
  let missing = false;
  try {
    await endpoints.listCommitHistory(client, { owner: "o", name: "missing" }, null);
  } catch (err) {
    missing = err instanceof GitHubError;
  }
  T("an unreadable repository fails instead of wiping the log", missing);
  delete globalThis.__ghFetch;
}

/* ── Complete history ───────────────────────────────── */

/*
 * Whole syncs against a fake GitHub that pages the way the real one does: a
 * cursor names a record's place in the requested order, not an offset, so what
 * changes between two pages moves exactly as it would.
 */
{
  const dbIndex = await bundle("src/lib/db/index.ts", "pulse-db.cjs");
  const DAY = 86_400_000;
  const iso = (ms) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
  const daysAgo = (days) => iso(Date.now() - days * DAY);

  /** `count` records, the newest `newest` days old and each `step` days older than the last. */
  const history = (count, { newest = 1, step = 0.01 } = {}) =>
    Array.from({ length: count }, (_, i) => ({
      number: count - i, title: "before", state: "OPEN", author: { login: "ada" },
      createdAt: daysAgo(newest + i * step), updatedAt: daysAgo(newest + i * step), mergedAt: null, closedAt: null,
      additions: 1, deletions: 1, comments: { totalCount: 0 }, reviews: { totalCount: 0 },
    }));

  async function world(repos, { previous } = {}) {
    const raw = new DatabaseSync(":memory:");
    const adapter = {
      select: async (sql, params = []) => raw.prepare(sql).all(named(params)),
      execute: async (sql, params = []) => {
        raw.prepare(sql).run(named(params));
        return { rowsAffected: 0 };
      },
    };
    await dbIndex.migrate(adapter);
    const list = Object.entries(repos).map(([name, repo], i) => ({ id: i + 1, name, prs: [], issues: [], runs: [], ...repo }));
    for (const repo of list) {
      raw.prepare("INSERT INTO repos (id, owner, name, full_name, archived) VALUES (?, 'o', ?, ?, ?)")
        .run(repo.id, repo.name, `o/${repo.name}`, Number(repo.archived ?? false));
    }
    if (previous) {
      // As the last version left it: finished, whatever it had missed.
      raw.exec("DROP TABLE history_state");
      raw.exec("UPDATE meta SET value = '11' WHERE key = 'schema_version'");
      for (const repo of list) {
        for (const endpoint of ["pulse", "actions"]) {
          raw.prepare("INSERT INTO sync_state (repo_id, endpoint, status, last_ok_at, last_attempt_at) VALUES (?, ?, 'ok', ?, ?)")
            .run(repo.id, endpoint, previous, previous);
        }
      }
      await dbIndex.migrate(adapter);
    }

    const self = { raw, db: adapter, list, requests: [], onRequest: null };
    const reply = (body) => new Response(JSON.stringify(body), { status: 200 });
    /** Actions runs as GitHub lists them: by offset, and refusing to go past 1,000 filtered or 40,000 in all. */
    const runsReply = async (url) => {
      const [, name, id] = url.pathname.match(/repos\/o\/([^/]+)\/actions\/runs(?:\/(\d+))?$/);
      const repo = list.find((r) => r.name === name);
      const page = Number(url.searchParams.get("page"));
      const created = url.searchParams.get("created");
      const request = { repo: name, connection: "runs", id: id ? Number(id) : null, page, created };
      self.requests.push(request);
      const answer = await self.onRequest?.(request);
      if (answer) return answer;
      if (id) {
        const run = repo.runs.find((r) => r.id === Number(id));
        return run ? reply(run) : new Response("{}", { status: 404 });
      }
      const [from, to] = !created ? ["*", "*"] : created.startsWith(">=") ? [created.slice(2), "*"] : created.split("..");
      const at = (value) => (value === "*" ? null : Date.parse(value));
      const matches = repo.runs
        .filter((r) => (at(from) == null || Date.parse(r.created_at) >= at(from)) && (at(to) == null || Date.parse(r.created_at) <= at(to)))
        .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : b.id - a.id));
      if (page > (created ? 10 : 400)) return created ? reply({ total_count: 0, workflow_runs: [] }) : new Response("{}", { status: 422 });
      return reply({ total_count: Math.min(matches.length, created ? 2_500 : 40_000), workflow_runs: matches.slice((page - 1) * 100, page * 100) });
    };
    self.sync = (options = {}) => {
      self.requests = [];
      globalThis.__ghFetch = async (url, init) => {
        if (String(url).includes("/orgs/o/repos")) {
          return reply(list.map((repo) => ({
            id: repo.id, name: repo.name, full_name: `o/${repo.name}`, owner: { login: "o" }, size: 1,
            pushed_at: daysAgo(900), updated_at: daysAgo(900), created_at: daysAgo(3000), archived: repo.archived === true,
          })));
        }
        if (String(url).includes("/actions/runs")) return runsReply(new URL(String(url)));
        const { query, variables } = JSON.parse(init.body);
        const connection = query.includes("pullRequests") ? "pullRequests" : "issues";
        const request = { repo: variables.name, connection, cursor: variables.cursor, order: variables.orderBy.field, first: variables.first };
        self.requests.push(request);
        const answer = await self.onRequest?.(request);
        if (answer) return reply(answer);
        const by = request.order === "CREATED_AT" ? "createdAt" : "updatedAt";
        const repo = list.find((r) => r.name === variables.name);
        const key = (node) => `${node[by]}#${String(node.number).padStart(9, "0")}`;
        const sorted = repo[connection === "issues" ? "issues" : "prs"].slice().sort((a, b) => (key(a) < key(b) ? 1 : -1));
        const rest = variables.cursor ? sorted.filter((node) => key(node) < variables.cursor) : sorted;
        const nodes = rest.slice(0, variables.first);
        return reply({ data: { repository: { [connection]: {
          pageInfo: { hasNextPage: rest.length > variables.first, endCursor: nodes.length ? key(nodes.at(-1)) : null }, nodes,
        } } } });
      };
      return sync.runSync({ db: adapter, token: "t", orgs: ["o"], endpoints: ["pulse"], repoIds: list.map((r) => r.id), ...options });
    };
    self.count = (table, id = 1) => raw.prepare(`SELECT count(*) n FROM ${table} WHERE repo_id = ?`).get(id).n;
    self.state = (id = 1) => raw.prepare("SELECT * FROM sync_state WHERE repo_id = ? AND endpoint = 'pulse'").get(id);
    self.kind = (kind, id = 1) => raw.prepare("SELECT * FROM history_state WHERE repo_id = ? AND kind = ?").get(id, kind);
    self.title = (number) => raw.prepare("SELECT title FROM pull_requests WHERE repo_id = 1 AND number = ?").get(number)?.title;
    self.incomplete = (endpoint = "pulse") => q.historyBackfillRepoIds(adapter, endpoint, list.map((r) => r.id));
    return self;
  }

  /** Cancel the sync when this many pages of pull requests have been asked for. */
  const cancelAt = (w, pages, controller) => {
    let seen = 0;
    w.onRequest = ({ connection }) => {
      if (connection === "pullRequests" && ++seen === pages) controller.abort();
      return controller.signal.aborted ? new Promise((_, reject) => reject(new DOMException("Aborted", "AbortError"))) : null;
    };
  };

  {
    const w = await world({ a: { prs: history(2_350), issues: history(2_110, { newest: 400, step: 1 }) } });
    await w.sync();
    T("a first sync reads more than 20 pages of pull requests", w.count("pull_requests") === 2_350);
    T("a first sync reads issues older than a year, past 20 pages", w.count("issues") === 2_110);
    T("a finished history is recorded as complete", w.state().status === "ok" && (await w.incomplete()).length === 0);

    await w.sync();
    T("the next sync reads one page of each", w.requests.length === 2 && w.requests.every((r) => r.order === "UPDATED_AT"));

    w.raw.exec("DELETE FROM pull_requests WHERE number <= 500");
    await w.sync({ mode: "full" });
    T("a full re-sync reads the whole history again", w.count("pull_requests") === 2_350);

    for (const pr of w.list[0].prs) pr.updatedAt = daysAgo(0);
    w.list[0].prs.forEach((pr) => { pr.title = "after"; });
    await w.sync();
    T("an incremental sync has no page cap either",
      w.raw.prepare("SELECT count(*) n FROM pull_requests WHERE title = 'after'").get().n === 2_350);
  }

  {
    const last = new Date(Date.now() - 3_600_000).toISOString();
    const old = { prs: history(730, { newest: 800, step: 1 }) };
    const w = await world({ live: old, archived: { ...old, archived: true } }, { previous: last });
    T("an existing database marked ok is recognised as incomplete", (await w.incomplete()).join() === "1,2");
    T("the upgrade lists it with the unfinished data and keeps its checkpoint",
      (await q.syncProblems(w.db)).filter((p) => p.endpoint === "pulse").length === 2 && w.state().status === "pending" && w.state().last_ok_at === last);
    T("the upgrade makes it resumable", (await q.outstandingWork(w.db, [1, 2], ["pulse"])).pending === 2);
    await w.sync();
    T("an ordinary sync fills both in, archived or not",
      w.count("pull_requests", 1) === 730 && w.count("pull_requests", 2) === 730 && (await w.incomplete()).length === 0);
    await w.sync();
    T("a finished archived repository is then left alone", w.requests.every((r) => r.repo === "live"), JSON.stringify(w.requests));
  }

  {
    const w = await world({ a: { prs: history(730, { newest: 800, step: 1 }), archived: true }, b: { prs: history(5) } },
      { previous: new Date().toISOString() });
    await w.sync({ backfill: ["pulse"], repoIds: [1], includeArchived: true });
    T("a backfill fills in an archived repository", w.count("pull_requests", 1) === 730);
    await w.sync({ backfill: ["pulse"] });
    T("another backfill reads only what is still missing",
      w.requests.length === 2 && w.requests.every((r) => r.repo === "b") && (await w.incomplete()).length === 0);
  }

  {
    const w = await world({ a: { prs: history(950), issues: history(3) } });
    const controller = new AbortController();
    cancelAt(w, 5, controller);
    await w.sync({ signal: controller.signal });
    T("a cancelled walk keeps the pages it read", w.count("pull_requests") === 400);
    T("a cancelled walk is not complete",
      w.kind("pull_requests").complete === 0 && w.state().status === "pending" && (await w.incomplete()).join() === "1");
    T("a kind that did finish stays finished", w.kind("issues").complete === 1);

    // An hour passes. One record already read changes, one not yet read does, and one is new.
    w.raw.exec(`UPDATE history_state SET synced_at = '${new Date(Date.now() - 3_600_000).toISOString()}'`);
    const { prs } = w.list[0];
    for (const number of [940, 10]) Object.assign(prs.find((pr) => pr.number === number), { title: "after", updatedAt: daysAgo(0.02) });
    prs.push({ ...prs[0], number: 951, title: "after", createdAt: daysAgo(0.02), updatedAt: daysAgo(0.02) });
    w.onRequest = null;
    await w.sync();
    const walked = w.requests.filter((r) => r.connection === "pullRequests" && r.order === "CREATED_AT");
    T("the next sync continues the walk instead of repeating it", walked.length === 6 && walked[0].cursor != null, `${walked.length} pages`);
    T("a continued walk ends complete", w.count("pull_requests") === 951 && w.state().status === "ok" && (await w.incomplete()).length === 0);
    T("nothing that changed in between is lost", [940, 10, 951].every((number) => w.title(number) === "after"));
  }

  {
    // Updated while the walk is on a later page: too late for this sync, so the next must ask for it.
    const w = await world({ a: { prs: history(450) } });
    let seen = 0;
    let changedAt;
    w.onRequest = ({ connection }) => {
      if (connection !== "pullRequests" || ++seen !== 3) return null;
      changedAt = Date.now();
      Object.assign(w.list[0].prs[0], { title: "after", updatedAt: iso(changedAt) });
      return null;
    };
    await w.sync();
    T("the checkpoint is when reading began, not when it ended",
      Date.parse(w.state().last_ok_at) <= changedAt && Date.parse(w.kind("pull_requests").synced_at) <= changedAt);
    w.onRequest = null;
    await w.sync();
    T("what changed during a walk arrives with the next sync", w.title(450) === "after");
  }

  {
    const w = await world({ a: { prs: history(450) } });
    const fail = (matches, answer) => { w.onRequest = (r) => (r.connection === "pullRequests" && matches(r) ? answer : null); };
    fail((r) => r.cursor != null, { data: null, errors: [{ message: "timeout" }] });
    const failed = await w.sync();
    T("a failed walk is an error, not complete",
      failed.errors.length === 1 && w.state().status === "error" && w.state().error.includes("timeout") && (await w.incomplete()).join() === "1");
    fail(() => true, { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "gone" }] });
    await w.sync();
    T("a repository GitHub will not show is not complete", w.state().status === "error" && (await w.incomplete()).join() === "1");
    const stuck = { data: { repository: { pullRequests: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } };
    fail((r) => r.order === "CREATED_AT", stuck);
    await w.sync();
    T("a listing that stops part way is not complete", w.state().status === "error" && (await w.incomplete()).join() === "1");
    const saved = w.kind("pull_requests").place;
    fail((r) => r.cursor === saved && r.order === "CREATED_AT" && !w.refused && (w.refused = true),
      { data: { repository: null }, errors: [{ type: "INVALID_CURSOR_ARGUMENTS", message: "not a valid cursor" }] });
    await w.sync();
    T("a saved place GitHub no longer accepts starts the walk again",
      w.refused && w.count("pull_requests") === 450 && w.state().status === "ok" && (await w.incomplete()).length === 0);

    fail((r) => r.cursor != null, { data: null, errors: [{ message: "timeout" }] });
    const before = w.kind("pull_requests").synced_at;
    await w.sync({ mode: "full" });
    T("a full re-sync that fails leaves a complete history complete, at its old checkpoint",
      w.state().status === "error" && w.kind("pull_requests").complete === 1 && w.kind("pull_requests").synced_at === before);
  }

  {
    const w = await world({ a: { prs: history(450) } });
    w.onRequest = ({ first, cursor }) =>
      (cursor != null && first > 20 ? { data: null, errors: [{ message: "Something went wrong while executing your query. This may be the result of a timeout" }] } : null);
    await w.sync();
    T("a page too slow for GitHub is read in smaller pieces", w.count("pull_requests") === 450 && w.state().status === "ok", w.state().error);
  }

  /** `count` finished runs, seven to a second at times, the newest `newest` days old. */
  const runsOf = (count, { newest = 1, step = 0.01 } = {}) =>
    Array.from({ length: count }, (_, i) => {
      const at = daysAgo(newest + Math.floor(i / 7) * step);
      return { id: count - i, workflow_id: 1, name: "CI", event: "push", status: "completed", conclusion: "success", created_at: at, run_started_at: at, updated_at: at };
    });
  const actions = { endpoints: ["actions"] };

  {
    const w = await world({ a: { runs: runsOf(3_456, { step: 1 }) }, b: { runs: runsOf(1_000) }, empty: {} });
    await w.sync(actions);
    T("a first sync reads every Actions run, past 1,000 and older than a year", w.count("workflow_runs", 1) === 3_456, w.count("workflow_runs", 1));
    T("a list that fills its last page exactly is read to the end", w.count("workflow_runs", 2) === 1_000);
    T("finished Actions histories are complete, a repository without runs included",
      (await q.completeHistoryRepoIds(w.db, "actions", [1, 2, 3])).length === 3);

    // More runs than one window holds, one still going, and one that finishes after the next sync has read it.
    const { runs } = w.list[0];
    w.raw.exec(`UPDATE history_state SET synced_at = '${new Date(Date.now() - 3_600_000).toISOString()}'`);
    for (let i = 1; i <= 1_250; i++) runs.push({ ...runs[0], id: 10_000 + i, created_at: daysAgo(0.03 - Math.floor(i / 7) * 0.0001) });
    const going = runs.at(-1);
    Object.assign(going, { status: "in_progress", conclusion: null });
    await w.sync({ ...actions, repoIds: [1] });
    T("an incremental sync has no cap on runs", w.count("workflow_runs", 1) === 4_706, w.count("workflow_runs", 1));
    T("an incremental sync asks only for new runs", w.requests.length === 13 && w.requests.every((r) => r.created != null), `${w.requests.length} requests`);
    Object.assign(going, { status: "completed", conclusion: "failure" });
    w.raw.exec(`UPDATE workflow_runs SET created_at = '${daysAgo(2)}' WHERE run_id = ${going.id}`);
    going.created_at = daysAgo(2);
    runs.splice(runs.findIndex((r) => r.id === 10_001), runs.length);
    runs.push(going);
    await w.sync({ ...actions, repoIds: [1] });
    T("a run that was still going is fetched again once it finishes",
      w.raw.prepare("SELECT conclusion FROM workflow_runs WHERE run_id = ?").get(going.id).conclusion === "failure" && w.requests.length === 2,
      JSON.stringify(w.requests));
    T("runs GitHub has dropped are kept", w.count("workflow_runs", 1) === 4_706);
  }

  {
    const w = await world({ live: { runs: runsOf(700, { newest: 400 }) }, archived: { runs: runsOf(700, { newest: 400 }), archived: true } },
      { previous: new Date().toISOString() });
    T("Actions marked ok by an older version are recognised as incomplete", (await w.incomplete("actions")).join() === "1,2");
    await w.sync({ backfill: ["actions"] });
    T("a backfill fills Actions in, archived or not",
      w.count("workflow_runs", 1) === 700 && w.count("workflow_runs", 2) === 700 && (await w.incomplete("actions")).length === 0);
    T("a backfill of one kind leaves the others as they were", (await w.incomplete()).length === 2);
    await w.sync({ backfill: ["actions"] });
    T("a finished Actions backfill has nothing left to do", w.requests.length === 0);
  }

  {
    const w = await world({ a: { runs: runsOf(3_000) } });
    const controller = new AbortController();
    w.onRequest = ({ created }) => {
      if (created) controller.abort();
      return controller.signal.aborted ? Promise.reject(new DOMException("Aborted", "AbortError")) : null;
    };
    await w.sync({ ...actions, signal: controller.signal });
    T("a cancelled Actions walk keeps its runs and is not complete",
      w.count("workflow_runs") === 1_000 && (await w.incomplete("actions")).join() === "1" &&
        (await q.syncProblems(w.db)).some((p) => p.endpoint === "actions" && p.status === "pending"));
    w.onRequest = null;
    await w.sync({ ...actions, mode: "full" });
    T("retrying continues it rather than starting over", w.count("workflow_runs") === 3_000 && w.requests.every((r) => r.created != null));
    w.onRequest = () => new Response("{}", { status: 403 });
    await w.sync(actions);
    T("Actions the token cannot read are an error, not an empty list",
      (await q.syncProblems(w.db)).some((p) => p.endpoint === "actions" && p.status === "error"));
  }
  delete globalThis.__ghFetch;
}

/* ── Backup snapshots ──────────────────────────────────────────────────────── */

/*
 * A backup is the live database copied with `VACUUM INTO`, plus a backup_meta
 * table. Restoring swaps the file in and the next launch migrates it, which must
 * keep the data and drop the meta table.
 */
{
  const dbIndex = await bundle("src/lib/db/index.ts", "backup-db.cjs");
  const adapterFor = (db) => ({
    select: async (sql, params = []) => db.prepare(sql).all(named(params)),
    execute: async (sql, params = []) => {
      db.prepare(sql).run(named(params));
      return { rowsAffected: 0 };
    },
  });
  const livePath = join(work, "live.db");
  const snapshotPath = join(work, "snapshot.ghmbackup");
  const live = new DatabaseSync(livePath);
  live.exec("PRAGMA journal_mode = WAL");
  await dbIndex.migrate(adapterFor(live));
  live.prepare("INSERT INTO repos (id, owner, name, full_name) VALUES (1, 'o', 'a', 'o/a')").run();
  await adapterFor(live).execute("VACUUM INTO $1", [snapshotPath]);
  live.close();

  const snapshot = new DatabaseSync(snapshotPath);
  snapshot.exec("CREATE TABLE backup_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  snapshot.prepare("INSERT INTO backup_meta (key, value) VALUES ('format', '1')").run();
  await dbIndex.migrate(adapterFor(snapshot));
  T("a restored snapshot keeps its repositories",
    snapshot.prepare("SELECT count(*) n FROM repos").get().n === 1);
  T("a restored snapshot drops its backup metadata on first launch",
    snapshot.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'backup_meta'").get().n === 0);
  snapshot.close();
}

console.log(failures === 0 ? "\nAll query tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
