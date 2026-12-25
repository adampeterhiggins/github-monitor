#!/usr/bin/env node
/**
 * Agent access tests: the data readers, the selection parsing and the schema
 * checks, against a real SQLite database.
 *
 *   npm run test:agent
 *
 * The command line, the MCP server and the read-only SQL are Rust, tested with
 * `cargo test`.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const work = mkdtempSync(join(tmpdir(), "gm-agent-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const stub = join(work, "stub.mjs");
writeFileSync(stub, "export default { load: async () => ({}) }; export const fetch = () => { throw new Error('no network'); }; export const invoke = fetch;\n");

const entry = join(work, "entry.ts");
const src = (path) => JSON.stringify(join(process.cwd(), "src/lib", path));
writeFileSync(entry, `
  export { PAGE_READERS } from ${src("agent/pages.ts")};
  export * from ${src("agent/select.ts")};
  export { checkArguments } from ${src("agent/validate.ts")};
  export { buildScope } from ${src("scope.ts")};
  export { splitStatements } from ${src("db/index.ts")};
  export { SCHEMA_SQL } from ${src("db/schema.ts")};
  export { NAV, SETTINGS_GROUPS } from ${src("state/nav.ts")};
  export { weekStart } from ${src("agg/weeks.ts")};
`);
const outfile = join(work, "agent.cjs");
await build({
  entryPoints: [entry], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "error", nodePaths: [join(process.cwd(), "node_modules")],
  alias: { "@tauri-apps/plugin-sql": stub, "@tauri-apps/plugin-http": stub, "@tauri-apps/api/core": stub },
});
const lib = require(outfile);
const tools = JSON.parse(readFileSync("src/lib/agent/tools.json", "utf8"));

const sqlite = new DatabaseSync(":memory:");
for (const statement of lib.splitStatements(lib.SCHEMA_SQL)) sqlite.exec(statement);
const db = {
  select: async (sql, values = []) =>
    sqlite.prepare(sql.replace(/\$(\d+)/g, "?$1")).all(...values).map((row) => ({ ...row })),
};
const insert = (table, rows) => {
  for (const row of rows) {
    const keys = Object.keys(row);
    sqlite.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...Object.values(row));
  }
};

const now = Date.now();
const ago = (days) => new Date(now - days * 86_400_000).toISOString();
const thisWeek = lib.weekStart(now);
const longAgo = thisWeek - 60 * 7 * 86_400;

insert("repos", [
  { id: 1, owner: "acme", name: "api", full_name: "acme/api" },
  { id: 2, owner: "acme", name: "web", full_name: "acme/web" },
  { id: 3, owner: "other", name: "api", full_name: "other/api" },
]);
insert("contributor_weeks", [
  { repo_id: 1, login: "Ada", week: thisWeek, commits: 8, additions: 80, deletions: 8 },
  { repo_id: 1, login: "bob", week: thisWeek, commits: 2, additions: 20, deletions: 2 },
  { repo_id: 2, login: "ada", week: thisWeek, commits: 1, additions: 10, deletions: 1 },
  { repo_id: 2, login: "dependabot[bot]", week: thisWeek, commits: 5, additions: 5, deletions: 5 },
  { repo_id: 3, login: "cy", week: longAgo, commits: 4, additions: 4, deletions: 0 },
]);
insert("pull_requests", [
  { repo_id: 1, number: 1, author: "ada", title: "Merged", state: "MERGED", created_at: ago(3), merged_at: ago(2), additions: 5 },
  { repo_id: 1, number: 2, author: "bob", title: "Old", state: "OPEN", created_at: ago(40) },
  { repo_id: 2, number: 3, author: "bob", title: "New", state: "OPEN", created_at: ago(1) },
]);
insert("workflow_runs", [10, 20, 30].map((seconds, i) => ({
  repo_id: 1, run_id: i, name: "CI", status: "completed", conclusion: i ? "success" : "failure",
  created_at: ago(1), started_at: ago(1), updated_at: ago(1), duration_ms: seconds * 1000,
})));
const credit = (count, name) => ({ lines: count, people: [{ name, email: `${name}@users.noreply.github.com` }] });
insert("line_ownership", [{
  repo_id: 1, revision: "abc", calculated_at: ago(1), checked_at: ago(1), snapshot: "",
  report: JSON.stringify({ repo: "acme/api", revision: "abc", credits: [credit(75, "ada"), credit(25, "bob")], authors: [], totalLines: 100 }),
}]);

const context = (over = {}) => ({
  db, prOnly: false, limit: 50, ...over,
  scope: lib.buildScope({
    db, repoIds: [1, 2, 3], selectedLogins: [], period: "3m", customFrom: null, customTo: null, xAxisOnly: true, nowMs: now, ...over.scope,
  }),
});
const read = (page, over) => lib.PAGE_READERS[page](context(over));
const pass = (name) => console.log(`PASS  ${name}`);

{
  const pages = lib.NAV.map((p) => p.id);
  const settings = lib.SETTINGS_GROUPS.flatMap((g) => g.items).map((s) => `settings/${s.id}`);
  const offered = (name) => tools.find((t) => t.name === name).input.properties.page.enum;
  assert.deepEqual([...offered("read_page")].sort(), [...pages].sort());
  for (const name of ["open_page", "screenshot"]) assert.deepEqual([...offered(name)].sort(), [...pages, ...settings].sort());
  pass("tools.json offers exactly the app's pages");
}

for (const [label, over] of [["", {}], [" for PR commits only", { prOnly: true }], [" for one person", { scope: { selectedLogins: ["ADA"] } }]]) {
  for (const page of lib.NAV.map((p) => p.id)) {
    const data = await read(page, over);
    assert.ok(data.notes.length && Object.keys(data.summary).length, page);
    for (const [name, table] of Object.entries(data.tables)) {
      assert.ok(table.rows.length <= table.total && table.rows.length <= 50, `${page}.${name}`);
    }
    // What is sent is JSON, where NaN silently becomes null.
    JSON.stringify(data, (key, value) => {
      assert.ok(typeof value !== "number" || Number.isFinite(value), `${page}: ${key} is ${value}`);
      return value;
    });
  }
  pass(`every page reads${label}`);
}

{
  const { summary, tables } = await read("contributors");
  assert.equal(summary.commits, 16);
  assert.deepEqual([summary.activePeople, summary.quietPeople], [3, 1]);
  assert.deepEqual([tables.people.rows[0].commits, tables.people.rows[0].repositories], [9, 2], "login casings merge");
  const one = await read("contributors", { scope: { selectedLogins: ["bob"] } });
  assert.deepEqual([one.summary.commits, one.tables.people.total], [2, 1]);
  const short = await read("contributors", { limit: 1 });
  assert.equal(short.tables.people.total, 3);
  assert.equal(short.tables.people.rows.length, 1);
  assert.ok(short.tables.people.showing);
  pass("contributors: totals, filters, and what a limit left out");
}
{
  const { summary, tables } = await read("pulse");
  assert.deepEqual([summary.prsMerged, summary.openPullRequests, summary.openOver30Days, summary.hoursToMerge.p50], [1, 2, 1, 24]);
  assert.equal(tables.openPullRequests.rows[0].title, "Old");
  pass("pulse: merge time and the oldest open pull request first");
}
{
  const { tables } = await read("ownership");
  const api = tables.repositories.rows.find((r) => r.repository === "acme/api");
  assert.deepEqual([api.people, api.topPerson, api.topPersonPercent], [2, "Ada", 80]);
  const card = (await read("scorecard")).tables.repositories.rows.find((r) => r.repository === "acme/api");
  assert.deepEqual([card.commits, card.topPersonPercent, card.openPullRequests, card.hoursToMergeP50], [10, 80, 1, 24]);
  pass("ownership and scorecard agree on concentration");
}
{
  const { summary, tables } = await read("line-ownership");
  assert.deepEqual([summary.survivingLines, summary.repositoriesWithData, summary.repositoriesWithout], [100, 1, 2]);
  assert.deepEqual([tables.people.rows[0].person, tables.people.rows[0].percent], ["ada", 75]);
  const { summary: ci } = await read("actions-performance");
  assert.deepEqual([ci.runs, ci.failures, ci.p50Seconds, ci.totalMinutes], [3, 1, 20, 1]);
  const { summary: roster } = await read("roster");
  assert.deepEqual([roster.quiet, roster.leftARepositoryCold], [1, 1]);
  pass("line ownership, CI percentiles and roster");
}

const repos = await db.select("SELECT * FROM repos");
const saved = [{ kind: "repos", name: "Core", values: [1, 99] }, { kind: "contributors", name: "Team", values: ["ada", "bob"] }];
{
  const pick = (...terms) => lib.resolveRepos(terms, repos, saved);
  assert.deepEqual(pick("api"), [1, 3], "a bare name is that name in any owner");
  assert.deepEqual(pick("ACME/api"), [1]);
  assert.deepEqual(pick("acme/*"), [1, 2]);
  assert.deepEqual(pick("saved:core"), [1], "a repository that is gone is dropped");
  assert.deepEqual(pick("all").length, 3);
  assert.throws(() => pick("acme/api", "acme/apy"), /No repository matches "acme\/apy"/);
  assert.throws(() => pick("ap"), /Did you mean acme\/api/);
  assert.throws(() => pick("saved:Nope"), /There is Core/);
  pass("repositories by name, pattern and saved selection");
}
{
  const ctx = { known: ["Ada", "bob", "dependabot[bot]", "helper"], me: "ada", saved, botPatterns: ["helper"] };
  assert.deepEqual(lib.resolvePeople(["me", "ADA"], ctx), ["Ada"]);
  assert.deepEqual(lib.resolvePeople(["saved:team"], ctx), ["ada", "bob"]);
  assert.deepEqual(lib.resolvePeople(["bob", "all"], ctx), []);
  assert.throws(() => lib.resolvePeople(["bobb"], ctx), /Did you mean bob/);
  assert.throws(() => lib.resolvePeople(["me"], { ...ctx, me: null }), /does not know/);
  assert.deepEqual(lib.withoutBots([], ctx), ["Ada", "bob"]);
  assert.notDeepEqual(lib.withoutBots(["helper"], ctx), [], "only bots is nobody, not everybody");
  pass("people by login, me and saved selection, without bots");
}
{
  assert.equal(lib.resolveDates({}), null);
  assert.equal(lib.resolveDates({ period: "6m" }).period, "6m");
  const range = lib.resolveDates({ from: "2026-01-01", to: "2026-01-31" });
  assert.deepEqual([range.period, new Date(range.customTo).toISOString()], ["custom", "2026-01-31T23:59:59.999Z"]);
  for (const bad of [{ to: "2026-01-01" }, { from: "1 Jan" }, { from: "2026-02-01", to: "2026-01-01" }, { period: "3m", from: "2026-01-01" }]) {
    assert.throws(() => lib.resolveDates(bad));
  }
  pass("periods and dates");
}
{
  const check = lib.checkArguments;
  assert.deepEqual(check("read_page", { page: "pulse", limit: 5, repos: null }), { page: "pulse", limit: 5 });
  assert.deepEqual(check("status", undefined), {});
  assert.throws(() => check("read_page", {}), /needs page/);
  assert.throws(() => check("read_page", { page: "nope" }), /Use one of/);
  assert.throws(() => check("read_page", { page: "pulse", person: "ada" }), /no argument "person"/);
  assert.throws(() => check("read_page", { page: "pulse", repos: "acme/api" }), /list of strings/);
  assert.throws(() => check("read_page", { page: "pulse", limit: 0 }), /between 1 and 1000/);
  assert.throws(() => check("toString", {}), /Unknown request/);
  pass("arguments are held to the schema");
}
