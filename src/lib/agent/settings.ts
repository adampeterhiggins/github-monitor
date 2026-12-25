import { AGGREGATIONS } from "../agg/reading";
import { METRICS } from "../agg/metrics";
import { ownershipEngine, setOwnershipEngine } from "../ownershipEvents";
import { ALL_ENDPOINTS } from "../ingest/sync";
import { queryClient } from "../queryClient";
import { useApp } from "../state/app";
import { setColorMode, useEntityColorStore } from "../state/entityColors";
import { refreshViews } from "../state/nav";
import { storedEndpoints, storedIncludeArchived, storeEndpoints, storeIncludeArchived } from "../state/syncRun";
import { DEFAULT_THEME_ID, getCustomThemes } from "../theme/palette";
import { COLOR_MODES } from "../viz/entityColors";

/**
 * Every setting that is a single value or a list, for agents to read and change.
 *
 * Settings that live in a store are changed through it, so they do whatever the
 * app's own controls do. The rest are how one chart is drawn, which that chart
 * alone remembers: see `VIEWS`. `npm run test:agent` fails when the app stores a
 * preference that is not here.
 *
 * The filters themselves (repositories, people, period) belong to set_filters. The
 * GitHub token is left out on purpose: status says who is signed in, and only a
 * person can change that.
 */

export type SettingValue = string | number | boolean | string[];

export interface Setting {
  name: string;
  group: string;
  about: string;
  type: "choice" | "switch" | "number" | "list";
  /** What a choice or a list can hold. Absent for a list of anything. */
  options?: () => readonly string[];
  min?: number;
  max?: number;
  /** What it starts as, for `reset`. */
  initial: SettingValue;
  read: () => SettingValue;
  write: (value: never) => unknown;
}

const app = () => useApp.getState();
/** Case-insensitive, as GitHub logins are. */
const spelled = (values: readonly string[], known: readonly string[]) =>
  values.map((v) => known.find((k) => k.toLowerCase() === v.toLowerCase()) ?? v);

const STORED: Setting[] = [
  {
    name: "appearance", group: "Appearance", type: "choice", initial: "system",
    about: "Light, dark, or whatever macOS is set to.",
    options: () => ["system", "light", "dark"], read: () => app().theme, write: (v) => app().setTheme(v),
  },
  {
    name: "theme", group: "Appearance", type: "choice", initial: DEFAULT_THEME_ID,
    about: "The colour theme, by id. The themes tool adds and removes them.",
    options: () => [DEFAULT_THEME_ID, ...getCustomThemes().map((t) => t.id)], read: () => app().themeId, write: (v) => app().setThemeId(v),
  },
  {
    name: "colour-mode", group: "Chart colours", type: "choice", initial: "fixed",
    about: `How charts give out colours. ${COLOR_MODES.map((m) => `${m.value}: ${m.title}`).join(" ")}`,
    options: () => COLOR_MODES.map((m) => m.value), read: () => useEntityColorStore.getState().mode, write: (v) => setColorMode(v),
  },
  {
    name: "organisations", group: "Organisations", type: "list", initial: [],
    about: "Organisations and users whose repositories are listed and synced. Adding one lists its repositories from GitHub at once; removing one hides them and keeps their cache.",
    read: () => app().orgs,
    write: async (v: string[]) => {
      if (app().syncing) throw new Error("Organisations cannot change while a sync is running");
      if (!v.length) throw new Error("At least one organisation or user is needed");
      await app().setOrgs(v);
      await queryClient.invalidateQueries();
    },
  },
  {
    name: "paused-organisations", group: "Organisations", type: "list", initial: [],
    about: "Organisations left out of syncs. Their cached analytics stay in every page.",
    options: () => app().orgs,
    read: () => spelled(app().pausedOrgs, app().orgs),
    write: async (v: string[]) => {
      if (app().syncing) throw new Error("Organisations cannot be paused while a sync is running");
      const wanted = new Set(v.map((o) => o.toLowerCase()));
      for (const org of app().orgs) {
        if (app().pausedOrgs.includes(org.toLowerCase()) !== wanted.has(org.toLowerCase())) await app().setOrgPaused(org, !app().pausedOrgs.includes(org.toLowerCase()));
      }
    },
  },
  {
    name: "hidden-organisations", group: "Filters", type: "list", initial: [],
    about: "Organisations switched off in the organisation filter: out of every page, but still synced.",
    options: () => app().orgs, read: () => spelled(app().hiddenOrgs, app().orgs), write: (v) => app().setHiddenOrgs(v),
  },
  {
    name: "exclude-forks", group: "Filters", type: "switch", initial: false,
    about: "Leave forks out of repository lists. Turning it on takes forks out of the repository selection too.",
    read: () => app().excludeForks, write: (v) => app().setExcludeForks(v),
  },
  {
    name: "pr-only", group: "Filters", type: "switch", initial: false,
    about: "Count only commits that a merged pull request introduced, on every page that can.",
    read: () => app().prOnly, write: (v) => app().setPrOnly(v),
  },
  {
    name: "period-filters-values", group: "Filters", type: "switch", initial: false,
    about: "Count only what falls inside the period in running totals and shares. Off, the period moves the chart's window and the totals cover all history.",
    read: () => app().periodFilterValues, write: (v) => app().setPeriodFilterValues(v),
  },
  {
    name: "bot-patterns", group: "Filters", type: "list", initial: [],
    about: "Extra login patterns to treat as bots, with * for anything, on top of the built-in ones.",
    read: () => app().botPatterns, write: (v) => app().setBotPatterns(v),
  },
  {
    name: "sync-data", group: "Sync", type: "list", initial: [...ALL_ENDPOINTS],
    about: "The kinds of data a sync fetches.",
    options: () => ALL_ENDPOINTS, read: storedEndpoints,
    write: (v: string[]) => {
      if (!v.length) throw new Error("A sync needs at least one kind of data");
      storeEndpoints(ALL_ENDPOINTS.filter((id) => v.includes(id)));
      refreshViews();
    },
  },
  {
    name: "sync-archived", group: "Sync", type: "switch", initial: false,
    about: "Refresh archived repositories in a normal sync, even ones already complete.",
    read: storedIncludeArchived, write: (v) => { storeIncludeArchived(v); refreshViews(); },
  },
  {
    name: "ownership-engine", group: "Sync", type: "choice", initial: "replay",
    about: "How line ownership history is worked out. blame is slower and the reference; changing it rebuilds history on the next sync.",
    options: () => ["replay", "blame"], read: ownershipEngine, write: (v) => { setOwnershipEngine(v); refreshViews(); },
  },
  {
    name: "metric", group: "Contributors page", type: "choice", initial: "commits",
    about: "What the page counts. Goes back to commits when the app restarts.",
    options: () => METRICS.map((m) => m.id), read: () => app().metric, write: (v) => app().setMetric(v),
  },
];

/* ── How each chart is drawn ──────────────────────────────────────────────── */

interface View {
  name: string;
  /** After "github-monitor.". */
  key: string;
  about: string;
  initial: string | number | boolean;
  options?: readonly string[];
  min?: number;
  max?: number;
  /** Values the app stores under another name than its label. */
  stored?: Record<string, string>;
}

const READINGS = AGGREGATIONS.map((a) => a.value as string);
const LIMITS = [...Array.from({ length: 12 }, (_, i) => String(i + 1)), "all"];
const SHAPES = ["bar", "area", "line"];
const GRAINS = ["day", "week", "month", "quarter"];

/** A chart with a Reading button: see `useReading`. */
const reading = (page: string, id: string, grain: "day" | "week", options = READINGS): View[] => [
  { name: `${page}.reading`, key: `reading.${id}`, about: "What each point means: that period alone, a running total, or a rate of change.", initial: "period", options },
  {
    name: `${page}.window`, key: `rateWindow.${id}`, about: `Trailing window of the rate readings, in ${grain}s.`,
    initial: grain === "day" ? 7 : 8, min: 2, max: grain === "day" ? 60 : 26,
  },
];
/** A switch between people and repositories: see `useBy`. */
const by = (name: string, id: string, initial: "people" | "repos", what: string): View => ({
  name, key: `by.${id}`, about: `Whether ${what} per person or per repository.`, initial, options: ["people", "repos"],
});

const VIEWS: Record<string, View[]> = {
  "Every page": [
    { name: "hide-inactive", key: "hideInactive", about: "Leave out people and repositories with nothing in the period.", initial: true },
    { name: "repository-menu.sort", key: "repoSort", about: "Order of the repository filter's list.", initial: "commits", options: ["commits", "name", "pushed"] },
    { name: "repository-menu.hide-inactive", key: "repoHideInactive", about: "Leave quiet repositories out of the filter's list.", initial: true },
    { name: "people-menu.sort", key: "userSort", about: "Order of the contributor filter's list.", initial: "commits", options: ["commits", "name", "repos"] },
    { name: "people-menu.hide-inactive", key: "userHideInactive", about: "Leave quiet people out of the filter's list.", initial: true },
  ],
  "Contributors page": [
    { name: "contributors.shape", key: "shape", about: "How the main chart is drawn.", initial: "bar", options: SHAPES },
    { name: "contributors.bucket", key: "granularity", about: "How much time each point covers.", initial: "week", options: GRAINS },
    { name: "contributors.reading", key: "reading", about: "What each point means: that period alone, a running total, or a rate of change.", initial: "period", options: READINGS },
    { name: "contributors.window", key: "rateWindow", about: "Trailing window of the rate readings, in buckets.", initial: 8, min: 2, max: 26 },
    { name: "contributors.stacking", key: "stackMode", about: "Whether several series are stacked or overlaid.", initial: "stacked", options: ["stacked", "overlaid"] },
    { name: "contributors.values", key: "valueMode", about: "Totals, or each series' share.", initial: "total", options: ["total", "share"] },
    { name: "contributors.y-axis", key: "yAxis", about: "Start the axis at zero, or fit it to the data.", initial: "full", options: ["full", "fit"] },
    { name: "contributors.series", key: "seriesLimit", about: "How many series are drawn before the rest fold into Other.", initial: "8", options: LIMITS },
    { name: "contributors.hide-other", key: "hideOther", about: "Leave the Other band undrawn. It still counts.", initial: false },
    by("contributors.by", "contributors", "people", "the cards are one"),
    { name: "contributors.card-split", key: "cardSplit", about: "Whether each card is split into its repositories or people.", initial: "none", options: ["none", "split"], stored: { split: "repository" } },
    { name: "contributors.card-scale", key: "cardScale", about: "One y scale for every card, or its own for each.", initial: "shared", options: ["shared", "own"] },
  ],
  "Line ownership page": [
    { name: "line-ownership.shape", key: "ownership.shape", about: "How the main chart is drawn.", initial: "area", options: SHAPES },
    { name: "line-ownership.split", key: "ownership.split", about: "What the main chart is split by.", initial: "people", options: ["people", "repository", "total"] },
    { name: "line-ownership.bucket", key: "ownership.period", about: "How much time each point covers.", initial: "day", options: GRAINS },
    { name: "line-ownership.reading", key: "ownership.reading", about: "What each point means: lines owned, or lines gained and how fast.", initial: "cumulative", options: READINGS },
    { name: "line-ownership.window", key: "ownership.rateWindow", about: "Trailing window of the rate readings, in buckets.", initial: 8, min: 2, max: 26 },
    { name: "line-ownership.stacking", key: "ownership.stackMode", about: "Whether several series are stacked or overlaid.", initial: "stacked", options: ["stacked", "overlaid"] },
    { name: "line-ownership.values", key: "ownership.valueMode", about: "Totals, or each series' share.", initial: "total", options: ["total", "share"] },
    { name: "line-ownership.y-axis", key: "ownership.yAxis", about: "Start the axis at zero, or fit it to the data.", initial: "full", options: ["full", "fit"] },
    { name: "line-ownership.series", key: "ownership.seriesLimit", about: "How many series are drawn before the rest fold into Other.", initial: "8", options: LIMITS },
    { name: "line-ownership.hide-other", key: "ownership.hideOther", about: "Leave the Other band undrawn. It still counts.", initial: false },
    { name: "line-ownership.repository-names", key: "ownership.repoLabel", about: "Label repositories owner/name or by name only.", initial: "full", options: ["full", "name"] },
    by("line-ownership.cards-by", "line-cards", "people", "the cards are one"),
    { name: "line-ownership.card-split", key: "ownership.cardSplit", about: "Whether each card is split into its repositories or people.", initial: "none", options: ["none", "split"] },
    { name: "line-ownership.card-scale", key: "ownership.cardScale", about: "One y scale for every card, or its own for each.", initial: "own", options: ["shared", "own"] },
    by("line-ownership.owners-by", "line-owners", "people", "the top owners are"),
    by("line-ownership.concentration-by", "line-concentration", "repos", "concentration is"),
    { name: "line-ownership.inspect-split", key: "inspect.split", about: "What one repository's lines are split by.", initial: "person", options: ["person", "language", "directory", "file", "age"] },
    { name: "line-ownership.inspect-chart", key: "inspect.form", about: "How one repository's split is drawn.", initial: "donut", options: ["donut", "bars", "treemap"] },
  ],
  "Other pages": [
    ...reading("pulse", "pull-requests", "day"),
    ...reading("traffic", "traffic", "day"),
    ...reading("commits", "commits", "week"),
    by("commits.by", "commits", "repos", "the ranking is"),
    ...reading("code-frequency", "code-frequency", "week"),
    by("code-frequency.by", "code-frequency", "repos", "lines changed are"),
    ...reading("actions-usage", "actions-runs", "day"),
    ...reading("ownership", "concentration", "week", ["period", "trend", "change"]),
    by("ownership.share-by", "ownership-share", "people", "commit share is"),
    by("ownership.concentration-by", "ownership-concentration", "repos", "the concentration table is"),
    ...reading("people", "person-commits", "week"),
    by("people.by", "people", "people", "the page describes one"),
    ...reading("roster", "arrivals", "week"),
  ],
};

function viewSetting(group: string, view: View): Setting {
  const key = `github-monitor.${view.key}`;
  const { name, about, initial, options, min, max } = view;
  return {
    name, group, about, initial, min, max,
    type: typeof initial === "boolean" ? "switch" : typeof initial === "number" ? "number" : "choice",
    options: options && (() => options),
    read: () => {
      const raw = localStorage.getItem(key);
      if (typeof initial === "boolean") return raw === "true" || raw === "false" ? raw === "true" : initial;
      if (typeof initial === "number") {
        const n = Number(raw);
        return Number.isInteger(n) && n >= min! && n <= max! ? n : initial;
      }
      return options!.find((o) => (view.stored?.[o] ?? o) === raw) ?? initial;
    },
    write: (value: string | number | boolean) => {
      localStorage.setItem(key, view.stored?.[String(value)] ?? String(value));
      // The chart read this when it was mounted, and has to be mounted again.
      refreshViews();
    },
  };
}

export const SETTINGS: readonly Setting[] = [
  ...STORED,
  ...Object.entries(VIEWS).flatMap(([group, views]) => views.map((view) => viewSetting(group, view))),
];

export function describeSetting({ name, about, type, options, min, max, read }: Setting) {
  return { name, value: read(), type, ...(options ? { options: options() } : {}), ...(min != null ? { min, max } : {}), about };
}

function findSetting(name: string): Setting {
  const setting = SETTINGS.find((s) => s.name === name.trim().toLowerCase());
  if (setting) return setting;
  const words = name.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2);
  const close = SETTINGS.filter((s) => words.some((w) => s.name.includes(w))).slice(0, 6);
  throw new Error(`No setting called "${name}".${close.length ? ` Did you mean ${close.map((s) => s.name).join(", ")}?` : ""} Use read_settings to see them all.`);
}

function toList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  const text = String(value).trim();
  // A client that sends everything as text sends a list as JSON.
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // A bot pattern can start with a bracket too.
    }
  }
  return text.split(",");
}

/** `value` as the setting holds it. The command line sends text, and so do some MCP clients. */
export function parseSetting(setting: Setting, value: unknown): SettingValue {
  const options = setting.options?.();
  const allowed = (v: string) => {
    if (!options) return v;
    const match = options.find((o) => o.toLowerCase() === v.toLowerCase());
    if (match == null) throw new Error(`${setting.name} cannot be "${v}". Use ${options.length ? options.join(", ") : "nothing: there are none"}.`);
    return match;
  };
  switch (setting.type) {
    case "switch": {
      const text = String(value).toLowerCase();
      if (["true", "on", "yes"].includes(text)) return true;
      if (["false", "off", "no"].includes(text)) return false;
      throw new Error(`${setting.name} is true or false, not "${String(value)}"`);
    }
    case "number": {
      const n = typeof value === "string" && !value.trim() ? NaN : Number(value);
      if (!Number.isInteger(n) || n < setting.min! || n > setting.max!) throw new Error(`${setting.name} is a whole number from ${setting.min} to ${setting.max}`);
      return n;
    }
    case "list":
      return [...new Set(toList(value).map((v) => v.trim()).filter(Boolean).map(allowed))];
    case "choice":
      return allowed(String(value).trim());
  }
}

export function readSettings(params: { search?: string }) {
  const search = params.search?.toLowerCase();
  const found = SETTINGS.filter((s) => !search || [s.name, s.group, s.about].some((t) => t.toLowerCase().includes(search)));
  if (!found.length) throw new Error(`No setting mentions "${params.search}"`);
  const groups: Record<string, ReturnType<typeof describeSetting>[]> = {};
  for (const setting of found) (groups[setting.group] ??= []).push(describeSetting(setting));
  return {
    settings: groups,
    elsewhere: "set_filters: repositories, people, period. saved_selections, contributor_mappings, chart_colours and themes have their own tools. The GitHub token can only be changed in the app.",
  };
}

export async function changeSetting(params: { name: string; value?: unknown; how?: string }) {
  const setting = findSetting(params.name);
  const how = params.how ?? "set";
  const was = setting.read();
  if (how !== "reset" && params.value == null) throw new Error(`${setting.name} needs a value`);
  let next: SettingValue;
  if (how === "reset") {
    if (setting.name === "organisations") throw new Error("organisations has no default to go back to");
    next = setting.initial;
  } else if (how === "add" || how === "remove") {
    if (setting.type !== "list") throw new Error(`${setting.name} is one value, so it can be set or reset, not added to`);
    const values = parseSetting(setting, params.value) as string[];
    const given = new Set(values.map((v) => v.toLowerCase()));
    const current = was as string[];
    const missing = values.filter((v) => !current.some((c) => c.toLowerCase() === v.toLowerCase()));
    if (how === "remove" && missing.length) throw new Error(`${setting.name} does not have ${missing.join(", ")}`);
    next = how === "add" ? [...current, ...missing] : current.filter((c) => !given.has(c.toLowerCase()));
  } else {
    next = parseSetting(setting, params.value);
  }
  await setting.write(next as never);
  return { name: setting.name, was, value: setting.read() };
}
