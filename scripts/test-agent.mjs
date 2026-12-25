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
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const work = mkdtempSync(join(tmpdir(), "gm-agent-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const stub = join(work, "stub.mjs");
writeFileSync(stub, `
  const kept = new Map();
  export class LazyStore {
    get = async (k) => kept.get(k); set = async (k, v) => void kept.set(k, v); delete = async (k) => kept.delete(k); save = async () => {};
  }
  export default { load: async (name) => globalThis.stagedDatabases?.[name] ?? {} };
  export const fetch = () => { throw new Error("no network"); };
  export const invoke = async (command) => (globalThis.invoked ?? fetch()).push(command);
  export const relaunch = async () => (globalThis.invoked ?? fetch()).push("relaunch");
  export { fetch as check, fetch as getVersion, fetch as Command };
  export class Channel {}
  export class Resource {}
`);

// What the stores read as they load.
const stored = new Map();
globalThis.localStorage = {
  getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, String(v)), removeItem: (k) => void stored.delete(k),
  key: (i) => [...stored.keys()][i] ?? null, get length() { return stored.size; },
};
globalThis.window = Object.assign(new EventTarget(), { localStorage, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
const style = { setProperty() {}, removeProperty() {} };
globalThis.document = { documentElement: { style, dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, removeAttribute() {} }, querySelector: () => null };

const entry = join(work, "entry.ts");
const src = (path) => JSON.stringify(join(process.cwd(), "src/lib", path));
writeFileSync(entry, `
  export { PAGE_READERS } from ${src("agent/pages.ts")};
  export * from ${src("agent/select.ts")};
  export { SETTINGS, changeSetting, parseSetting, readSettings } from ${src("agent/settings.ts")};
  export { chartColours, maintenance, prepareRestore, savedSelections, themes } from ${src("agent/manage.ts")};
  export { useApp } from ${src("state/app.ts")};
  export { getOrgs, getToken, setToken } from ${src("auth.ts")};
  export { useNav } from ${src("state/nav.ts")};
  export { loadEntityColors } from ${src("state/entityColors.ts")};
  export { chartFileName, pickChart, settleMedia } from ${src("chartImage.ts")};
  export { checkArguments } from ${src("agent/validate.ts")};
  export { buildScope } from ${src("scope.ts")};
  export { splitStatements } from ${src("db/index.ts")};
  export { SCHEMA_SQL } from ${src("db/schema.ts")};
  export { NAV, SETTINGS_GROUPS } from ${src("state/nav.ts")};
  export { weekStart } from ${src("agg/weeks.ts")};
`);
const outfile = join(work, "agent.cjs");
await build({
  entryPoints: [entry], bundle: true, platform: "node", mainFields: ["module", "main"], format: "cjs", outfile, logLevel: "error", nodePaths: [join(process.cwd(), "node_modules")],
  alias: { "@tauri-apps/plugin-sql": stub, "@tauri-apps/plugin-http": stub, "@tauri-apps/api/core": stub, "@tauri-apps/api/app": stub,
    "@tauri-apps/plugin-store": stub, "@tauri-apps/plugin-process": stub, "@tauri-apps/plugin-updater": stub, "@tauri-apps/plugin-shell": stub },
});
const lib = require(outfile);
const tools = JSON.parse(readFileSync("src/lib/agent/tools.json", "utf8"));

const sqlite = new DatabaseSync(":memory:");
for (const statement of lib.splitStatements(lib.SCHEMA_SQL)) sqlite.exec(statement);
const db = {
  select: async (sql, values = []) =>
    sqlite.prepare(sql.replace(/\$(\d+)/g, "?$1")).all(...values).map((row) => ({ ...row })),
  execute: async (sql, values = []) => {
    const { changes, lastInsertRowid } = sqlite.prepare(sql.replace(/\$(\d+)/g, "?$1")).run(...values);
    return { rowsAffected: Number(changes), lastInsertId: Number(lastInsertRowid) };
  },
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
  assert.deepEqual([...offered("save_chart")].sort(), [...pages].sort());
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

{
  const names = ["Commits over time", "ada", "Ada-Lovelace", "Pull requests opened"];
  assert.equal(lib.pickChart(names, "ADA"), 1, "a whole name beats a part of one");
  assert.equal(lib.pickChart(names, "opened"), 3);
  assert.throws(() => lib.pickChart(names, "o"), /More than one chart/);
  assert.throws(() => lib.pickChart(names, "merged"), /Charts on this page: Commits over time; ada/);
  assert.throws(() => lib.pickChart(names, " "), /No chart matches/);
  assert.throws(() => lib.pickChart([], "x"), /no charts/);
  const on = new Date("2026-01-31T12:00:00Z");
  assert.equal(lib.chartFileName("People × repositories", on), "people-repositories-2026-01-31.png");
  assert.equal(lib.chartFileName("../acme/api", on), "acme-api-2026-01-31.png");
  assert.equal(lib.chartFileName("…", on), "chart-2026-01-31.png");
  assert.equal(
    lib.settleMedia("a{b:c}@media (min-width: 9px){a{b:d}}.x{@media (hover: hover) {b:e}}", (q) => q === "(min-width: 9px)"),
    "a{b:c}@media all{a{b:d}}.x{@media not all{b:e}}",
  );
  pass("charts by name, and what a saved one is called");
}

/* ── Settings ─────────────────────────────────────────────────────────────── */

lib.useApp.setState({
  db, booted: true, token: "t", login: "ada", orgs: ["acme", "Other"], repos, selectedRepoIds: [1, 2],
});
const get = (name) => lib.SETTINGS.find((s) => s.name === name).read();
const change = (name, value, how) => lib.changeSetting({ name, value, how });

{
  /** Where the preferences that belong to a store or a filter can be changed. */
  const elsewhere = {
    theme: "appearance", "theme-id": "theme", themes: "themes", colorMode: "colour-mode", excludeForks: "exclude-forks", onlyPrCommits: "pr-only",
    periodFilterValues: "period-filters-values", hiddenOrgs: "hidden-organisations", botPatterns: "bot-patterns", syncEndpoints: "sync-data",
    syncRefreshArchived: "sync-archived", "ownership.engine": "ownership-engine", period: "set_filters", customRange: "set_filters", logins: "set_filters",
    // What settings used to be stored as, read once to carry them over.
    stacked: null, cumulative: null, "ownership.timeline": null, syncEndpointsKnown: null,
    // Not preferences: the database, and a file format.
    db: null, "db.before-restore": null, "contributor-mappings": null,
  };
  const names = new Set([...lib.SETTINGS.map((s) => s.name), ...tools.map((t) => t.name)]);
  for (const target of Object.values(elsewhere)) assert.ok(target == null || names.has(target), target);

  const used = new Set();
  for (const file of globSync("src/**/*.{ts,tsx}")) {
    if (file.startsWith("src/lib/agent/")) continue;
    const text = readFileSync(file, "utf8");
    for (const [, key] of text.matchAll(/["'`]github-monitor\.([\w.-]*\w)(?=[:"'`]|\.?\$\{|\.["'`])/g)) if (!["by", "reading", "rateWindow"].includes(key) || !text.includes(`github-monitor.${key}.\${`)) used.add(key);
    for (const [, id] of text.matchAll(/useBy\("([\w-]+)"/g)) used.add(`by.${id}`);
    for (const [, id] of text.matchAll(/useReading\("([\w-]+)"/g)) used.add(`reading.${id}`).add(`rateWindow.${id}`);
  }
  assert.ok(used.size > 60, `only found ${used.size}`);

  // Writing each one says which key it is kept under.
  const reachable = new Set();
  for (const setting of lib.SETTINGS) {
    const before = new Set(stored.keys());
    if (!["organisations", "paused-organisations", "theme"].includes(setting.name)) {
      await setting.write(setting.read());
      for (const key of stored.keys()) if (!before.has(key)) reachable.add(key.slice("github-monitor.".length));
    }
  }
  const missed = [...used].filter((key) => !reachable.has(key) && !(key in elsewhere));
  assert.deepEqual(missed, [], "stored preferences that agents cannot reach: add them to src/lib/agent/settings.ts");
  const dead = [...reachable].filter((key) => !used.has(key) && !(key in elsewhere));
  assert.deepEqual(dead, [], "settings nothing in the app reads");
  pass(`every stored preference can be read and changed (${lib.SETTINGS.length} settings)`);
}
{
  stored.clear();
  for (const setting of lib.SETTINGS) {
    assert.equal(lib.SETTINGS.filter((s) => s.name === setting.name).length, 1, setting.name);
    assert.ok(setting.about.endsWith("."), setting.name);
    if (setting.type === "choice" && setting.name !== "theme") {
      for (const option of setting.options()) {
        await change(setting.name, option);
        assert.equal(setting.read(), option, setting.name);
      }
    }
    if (setting.type === "switch") for (const v of [true, false]) assert.equal((await change(setting.name, String(v))).value, v, setting.name);
    if (setting.type === "number") {
      for (const v of [setting.min, setting.max]) assert.equal((await change(setting.name, String(v))).value, v);
      await assert.rejects(change(setting.name, setting.max + 1), /whole number/);
      await assert.rejects(change(setting.name, " "), /whole number/);
    }
    if (setting.name !== "organisations") assert.deepEqual((await change(setting.name, undefined, "reset")).value, setting.initial, setting.name);
  }
  pass("every setting takes each of its values and goes back to its default");
}
{
  const stamp = lib.useNav.getState().viewStamp;
  assert.deepEqual(await change("contributors.shape", "LINE"), { name: "contributors.shape", was: "bar", value: "line" });
  assert.equal(lib.useNav.getState().viewStamp, stamp + 1, "the page is built again to pick it up");
  await change("contributors.card-split", "split");
  assert.equal(stored.get("github-monitor.cardSplit"), "repository");
  assert.deepEqual((await change("bot-patterns", "a*, b", "add")).value, ["a*", "b"]);
  assert.deepEqual((await change("bot-patterns", ["*[x]"], "add")).value, ["a*", "b", "*[x]"]);
  assert.deepEqual((await change("bot-patterns", "A*", "remove")).value, ["b", "*[x]"]);
  assert.deepEqual((await change("bot-patterns", '["c"]')).value, ["c"]);
  assert.deepEqual((await change("bot-patterns", "[bot]")).value, ["[bot]"]);
  await assert.rejects(change("bot-patterns", "zz", "remove"), /does not have zz/);
  assert.deepEqual((await change("paused-organisations", "ACME", "add")).value, ["acme"]);
  assert.deepEqual((await change("paused-organisations", "other")).value, ["Other"]);
  await assert.rejects(change("paused-organisations", "nobody"), /Use acme, Other/);
  await assert.rejects(change("organisations", ""), /At least one/);
  await assert.rejects(change("organisations", undefined, "reset"), /no default/);
  assert.deepEqual((await change("organisations", "other", "remove")).value, ["acme"]);
  lib.useApp.setState({ orgs: ["acme", "Other"], repos, selectedRepoIds: [1, 2] });
  await assert.rejects(change("sync-data", ""), /at least one/);
  assert.deepEqual((await change("sync-data", "traffic", "remove")).value.includes("traffic"), false);
  await assert.rejects(change("theme", "nope"), /Use default/);
  await assert.rejects(change("shape", "bar"), /Did you mean contributors.shape/);
  await assert.rejects(change("pr-only"), /needs a value/);
  await assert.rejects(change("pr-only", true, "add"), /one value/);
  assert.ok(!JSON.stringify(lib.readSettings({})).includes('"value":"t"'), "never the token");
  assert.deepEqual(Object.keys(lib.readSettings({ search: "archived" }).settings), ["Sync"]);
  pass("lists, mistakes and undo");
}
{
  const { selections } = await lib.savedSelections({ action: "save", kind: "repos", name: "APIs", members: ["api"] });
  assert.deepEqual(selections, [{ kind: "repos", name: "APIs", size: 2, members: ["acme/api", "other/api"] }]);
  await lib.savedSelections({ action: "save", kind: "people", name: "Me", members: ["me"] });
  await assert.rejects(lib.savedSelections({ action: "save", kind: "people", name: "All", members: ["all"] }), /Everyone/);
  await lib.savedSelections({ action: "rename", kind: "repos", name: "apis", new_name: "Core" });
  assert.deepEqual((await lib.savedSelections({ action: "delete", kind: "people", name: "Me" })).selections.map((s) => s.name), ["Core"]);
  await assert.rejects(lib.savedSelections({ action: "delete", kind: "people", name: "Me" }), /No saved selection/);
  pass("saved selections");
}
{
  await lib.loadEntityColors(db);
  const { palette } = await lib.chartColours({ action: "list" });
  const added = await lib.chartColours({ action: "add", colour: "Brand", light: "#123456", position: 1 });
  assert.equal(added.palette.length, palette.length + 1);
  assert.deepEqual([added.palette[0].name, added.palette[0].light], ["Brand", "#123456"]);
  assert.match(added.palette[0].dark, /^#[0-9a-f]{6}$/);
  const given = await lib.chartColours({ action: "give", colour: "brand", repo: "acme/api" });
  assert.deepEqual(given.chosen, [{ kind: "repo", name: "acme/api", colour: "Brand" }]);
  assert.equal((await lib.chartColours({ action: "give", colour: "brand", person: "ADA" })).chosen.length, 2);
  assert.equal((await lib.chartColours({ action: "take-back", repo: "acme/api" })).chosen.length, 1);
  assert.equal((await lib.chartColours({ action: "edit", colour: "Brand", new_name: "Ours", dark: "#fff" })).palette[0].dark, "#ffffff");
  await assert.rejects(lib.chartColours({ action: "edit", colour: "Ours", light: "blue" }), /not a hex colour/);
  await assert.rejects(lib.chartColours({ action: "add", new_name: palette[0].name }), /already has/);
  const back = await lib.chartColours({ action: "restore-palette" });
  assert.deepEqual([back.palette, back.chosen], [palette, []]);
  pass("chart colours");
}
{
  // A backup file: a snapshot of the database, and what lives outside it.
  const backup = (settings, schema = "1") => {
    const file = new DatabaseSync(":memory:");
    file.exec("CREATE TABLE meta (key TEXT, value TEXT); CREATE TABLE repos (owner TEXT); CREATE TABLE backup_meta (key TEXT, value TEXT)");
    file.exec("INSERT INTO repos VALUES ('acme'), ('acme')");
    file.prepare("INSERT INTO meta VALUES ('schema_version', ?)").run(schema);
    const meta = { format: "1", created_at: "2026-01-02T03:04:05Z", app_version: "9.9.9", settings: JSON.stringify(settings), preferences: JSON.stringify({ "github-monitor.period": "1y" }) };
    for (const [key, value] of Object.entries(meta)) file.prepare("INSERT INTO backup_meta VALUES (?, ?)").run(key, value);
    globalThis.stagedDatabases = { "sqlite:backup-import.db": { select: async (sql) => file.prepare(sql).all().map((row) => ({ ...row })), close: async () => {} } };
    globalThis.invoked = [];
  };
  const before = { state: lib.useApp.getState(), stored: new Map(stored) };
  const restore = (confirm) => lib.prepareRestore({ file: "old-mac.ghmbackup", confirm });
  const restarted = () => new Promise((done) => setTimeout(done, 900));

  // A new Mac: no token, no organisations.
  lib.useApp.setState({ token: null, orgs: [], repos: [] });
  await lib.setToken("");
  backup({ orgs: ["acme"], pausedOrgs: [], login: "me", token: "ghp_secret" });
  stored.set("github-monitor.stale", "x");
  const look = await restore();
  assert.deepEqual([look.restored, look.backup.repositories, look.backup.organisations], [false, 2, ["acme"]]);
  assert.ok(!JSON.stringify(look).includes("ghp_secret"));
  assert.deepEqual([invoked, stored.get("github-monitor.stale")], [[], "x"], "looking changed something");
  const done = await restore(true);
  assert.ok(done.restored && !JSON.stringify(done).includes("ghp_secret"));
  await restarted();
  assert.deepEqual(invoked, ["stage_restore", "relaunch"]);
  assert.deepEqual([await lib.getToken(), await lib.getOrgs()], ["ghp_secret", ["acme"]]);
  assert.deepEqual([stored.get("github-monitor.period"), stored.has("github-monitor.stale")], ["1y", false]);

  // A Mac in use keeps its own token.
  lib.useApp.setState({ token: "mine" });
  await lib.setToken("mine");
  backup({ orgs: ["acme"], token: "ghp_secret" });
  assert.match((await restore(true)).githubToken, /kept/);
  await restarted();
  assert.equal(await lib.getToken(), "mine");

  lib.useApp.setState({ syncing: true });
  await assert.rejects(restore(true), /while a sync is running/);
  lib.useApp.setState({ syncing: false });
  backup({}, "99999");
  await assert.rejects(restore(true), /newer version/);
  assert.deepEqual(invoked, ["discard_backup"]);
  globalThis.stagedDatabases = { "sqlite:backup-import.db": { select: async () => { throw "error returned from database: (code: 26) file is not a database"; }, close: async () => {} } };
  await assert.rejects(restore(true), /old-mac.ghmbackup is not a GitHub Monitor backup/);

  delete globalThis.invoked;
  lib.useApp.setState(before.state);
  stored.clear();
  for (const [key, value] of before.stored) stored.set(key, value);
  pass("restoring a backup");
}
{
  const json = JSON.stringify({ name: "Night Test", type: "dark", colors: { "editor.background": "#101010", "editor.foreground": "#eeeeee", "button.background": "#3366ff" } });
  const { added: [id] } = await lib.themes({ action: "import", json });
  await change("theme", id);
  assert.equal(get("theme"), id);
  assert.deepEqual((await lib.themes({ action: "import", json: (await lib.themes({ action: "export", id })).json })).added, [id], "an export imports as itself");
  assert.equal((await lib.themes({ action: "remove", id })).inUse, "default");
  await assert.rejects(lib.themes({ action: "import", json: "{" }), /not JSON/);
  pass("themes");
}
{
  await assert.rejects(lib.maintenance({ action: "clear-cache" }), /Pass confirm/);
  assert.equal((await db.select("SELECT count(*) n FROM contributor_weeks"))[0].n, 5, "nothing went without confirm");
  lib.useApp.setState({ syncing: true });
  await assert.rejects(lib.maintenance({ action: "clear-cache", confirm: true }), /while a sync/);
  await assert.rejects(change("organisations", "x", "add"), /while a sync/);
  lib.useApp.setState({ syncing: false });
  assert.deepEqual((await lib.maintenance({ action: "sync-problems" })).problems, []);
  assert.equal((await lib.maintenance({ action: "retry-sync-problems" })).started, false);
  await lib.maintenance({ action: "clear-cache", confirm: true });
  assert.equal((await db.select("SELECT count(*) n FROM contributor_weeks"))[0].n, 0);
  assert.equal((await lib.savedSelections({ action: "list" })).selections.length, 1, "what the user made is kept");
  pass("maintenance");
}
