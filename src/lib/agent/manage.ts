import { relaunch } from "@tauri-apps/plugin-process";
import { applyBackup, readStagedBackup, stageBackup } from "../backup";
import { clearAnalytics } from "../db";
import {
  allOwnershipReports, deleteManualMapping, listManualMappings, ownershipAccountIndex,
} from "../db/lineOwnership";
import {
  deleteSavedFilter, listSavedFilters, renameSavedFilter, saveFilter, syncProblems, type SavedFilterKind,
} from "../db/queries";
import type { EndpointId } from "../ingest/sync";
import { mapSource, verifyAccount } from "../ownershipAccounts";
import { publishOwnership } from "../ownershipEvents";
import { normalizeEmail, normalizeName } from "../ownershipIdentity";
import { mappingInventory, statusLabel, type InventoryRow } from "../ownershipMappings";
import { queryClient } from "../queryClient";
import { useApp } from "../state/app";
import { changePalette, pickEntityColor, resetPickedColors, shareColorsOut, useEntityColorStore } from "../state/entityColors";
import { startSync, syncableRepoIds } from "../state/syncRun";
import { useUpdates } from "../state/updates";
import { importOpenVsxThemeExtension, searchOpenVsxThemes } from "../theme/openVsx";
import {
  DEFAULT_THEME, getCustomThemes, getStoredCustomThemeCollection, getThemeModes, installCustomTheme, parseThemeFile,
  removeCustomTheme, replaceCustomThemeCollection, serializeThemeFile, updateCustomTheme, type ThemeDefinition,
} from "../theme/palette";
import { isVsCodeThemeFile, parseVsCodeThemeFile } from "../theme/vscodeImport";
import { counterpart, parseHex, suggestColor } from "../viz/colorMath";
import { nextColorId, type ChartColor, type EntityRef } from "../viz/entityColors";
import { peopleContext, ready } from "./context";
import { resolvePeople, resolveRepos } from "./select";

/** The settings that are collections of things rather than single values: see settings.ts for those. */

function need<T>(value: T | undefined, name: string, action: string): T {
  if (value == null || value === "") throw new Error(`${action} needs ${name}`);
  return value;
}

/* ── Saved selections ─────────────────────────────────────────────────────── */

interface SelectionParams { action?: string; kind?: string; name?: string; members?: string[]; new_name?: string }

export async function savedSelections(params: SelectionParams) {
  const { db, app } = ready();
  const action = params.action ?? "list";
  const names = new Map(app.repos.map((r) => [r.id, r.full_name]));
  const list = async () => {
    const saved = await listSavedFilters(db);
    return {
      selections: saved.map((s) => ({
        kind: s.kind === "repos" ? "repos" : "people", name: s.name, size: s.values.length,
        members: s.values.map((v) => (s.kind === "repos" ? names.get(Number(v)) ?? `repository ${v}` : String(v))),
      })),
    };
  };
  if (action === "list") return list();

  const kind: SavedFilterKind = need(params.kind, "kind", action) === "repos" ? "repos" : "contributors";
  const name = need(params.name?.trim(), "name", action);
  if (action === "save") {
    const values = kind === "repos"
      ? params.members ? resolveRepos(params.members, app.repos, await listSavedFilters(db, "repos")) : app.selectedRepoIds
      : params.members ? resolvePeople(params.members, await peopleContext(db)) : app.selectedLogins;
    if (!values.length) throw new Error("There is nobody in that selection. Everyone is not a selection; name the people.");
    await saveFilter(db, kind, name, values);
  } else {
    const saved = (await listSavedFilters(db, kind)).find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (!saved) throw new Error(`No saved selection of ${params.kind} called "${name}"`);
    if (action === "rename") {
      const wanted = need(params.new_name?.trim(), "new_name", action);
      if ((await listSavedFilters(db, kind)).some((s) => s.id !== saved.id && s.name === wanted)) throw new Error(`There is already one called "${wanted}"`);
      await renameSavedFilter(db, saved.id, wanted);
    } else {
      await deleteSavedFilter(db, saved.id);
    }
  }
  await queryClient.invalidateQueries({ queryKey: ["saved-filters"] });
  return list();
}

/* ── Contributor mappings ─────────────────────────────────────────────────── */

interface MappingParams {
  action?: string; email?: string; git_name?: string; repo?: string; login?: string; accept_conflict?: boolean;
  search?: string; all?: boolean; limit?: number;
}

const NEEDS_ATTENTION = new Set<InventoryRow["status"]>(["unmatched", "conflict", "superseded"]);

export async function contributorMappings(params: MappingParams) {
  const { db, app } = ready();
  const action = params.action ?? "list";
  const names = new Map(app.repos.map((r) => [r.id, r.full_name]));

  if (action === "list") {
    const [index, reports] = await Promise.all([ownershipAccountIndex(db), allOwnershipReports(db)]);
    const search = params.search?.toLowerCase();
    const rows = mappingInventory(reports.map((r) => ({ repoId: r.repoId, report: r.report, legacyHistory: r.history.kind === "legacy" })), index)
      .filter((r) => params.all || NEEDS_ATTENTION.has(r.status) || r.status === "manual")
      .filter((r) => !search || [...r.names, r.email ?? "", r.login ?? ""].some((v) => v.toLowerCase().includes(search)))
      .sort((a, b) => b.lines - a.lines);
    return {
      total: rows.length,
      authors: rows.slice(0, params.limit ?? 50).map((r) => ({
        gitNames: r.names, email: r.email, login: r.login, match: statusLabel(r), survivingLines: r.lines,
        // A name is only mapped within the one repository it appears in.
        repositories: r.repoIds.slice(0, 5).map((id) => names.get(id) ?? String(id)), repositoryCount: r.repoIds.length,
      })),
    };
  }

  const source = params.email
    ? { kind: "email" as const, value: normalizeEmail(params.email), repoId: null }
    : {
        kind: "repo_name" as const,
        value: normalizeName(need(params.git_name, "email, or git_name and repo,", action)),
        repoId: resolveRepos([need(params.repo, "repo with git_name", action)], app.repos, [])[0],
      };
  if (action === "map") {
    const index = await ownershipAccountIndex(db);
    const conflicts = source.kind === "email" ? index.conflicts.get(source.value) : undefined;
    if (conflicts?.length && !params.accept_conflict) {
      throw new Error(`GitHub matches ${source.value} to ${conflicts.length} accounts. Pass accept_conflict to settle on this one.`);
    }
    const account = await verifyAccount(need(params.login, "login", action), index, app.token);
    await mapSource(db, source, account, Boolean(conflicts?.length));
  } else {
    const saved = (await listManualMappings(db)).find((m) => m.matchKind === source.kind && m.matchValue === source.value && m.repoId === source.repoId);
    if (!saved) throw new Error(`Nothing is mapped by hand for ${source.value}`);
    await deleteManualMapping(db, saved.mappingId);
  }
  publishOwnership({ kind: "mappings" });
  publishOwnership({ kind: "accounts" });
  await queryClient.invalidateQueries({ queryKey: ["ownership-account-revision"] });
  return {
    mappings: (await listManualMappings(db)).map((m) => ({
      ...(m.matchKind === "email" ? { email: m.matchValue } : { gitName: m.matchValue, repository: names.get(m.repoId!) ?? m.repoId }), login: m.loginAtSave,
    })),
  };
}

/* ── Chart colours ────────────────────────────────────────────────────────── */

interface ColourParams {
  action?: string; colour?: string; light?: string; dark?: string; new_name?: string; position?: number;
  repo?: string; person?: string; referrer?: string;
}

export async function chartColours(params: ColourParams) {
  const { db, app } = ready();
  const action = params.action ?? "list";
  const { palette } = useEntityColorStore.getState();

  const find = (): ChartColor => {
    const wanted = need(params.colour, "colour", action).toLowerCase();
    const colour = palette.find((c) => c.name.toLowerCase() === wanted);
    if (!colour) throw new Error(`No palette colour called "${params.colour}". There is ${palette.map((c) => c.name).join(", ")}.`);
    return colour;
  };
  const hex = (text: string | undefined): string | undefined => {
    if (text == null) return undefined;
    const parsed = parseHex(text);
    if (!parsed) throw new Error(`"${text}" is not a hex colour such as #2878d6`);
    return parsed;
  };
  /** Both versions of a colour, working out the one that was not given. */
  const versions = () => {
    const [light, dark] = [hex(params.light), hex(params.dark)];
    if (light) return { light, dark: dark ?? counterpart(light, "dark") };
    return dark ? { light: counterpart(dark, "light"), dark } : null;
  };
  const place = (colours: ChartColor[], colour: ChartColor) => {
    if (params.position == null) return colours;
    const rest = colours.filter((c) => c.id !== colour.id);
    rest.splice(params.position - 1, 0, colour);
    return rest;
  };
  const entity = async (): Promise<EntityRef> => {
    if (params.repo) return { kind: "repo", key: String(resolveRepos([params.repo], app.repos, [])[0]) };
    if (params.person) return { kind: "person", key: resolvePeople([params.person], await peopleContext(db))[0] };
    return { kind: "referrer", key: need(params.referrer, "repo, person or referrer", action) };
  };
  const checkName = (name: string, except?: ChartColor) => {
    if (palette.some((c) => c !== except && c.name.toLowerCase() === name.toLowerCase())) throw new Error(`The palette already has a colour called ${name}`);
    return name.slice(0, 40);
  };

  switch (action) {
    case "list": break;
    case "give": await pickEntityColor(db, await entity(), find().id); break;
    case "take-back": await pickEntityColor(db, await entity(), null); break;
    case "take-back-all": await resetPickedColors(db); break;
    case "share-out": await shareColorsOut(db); break;
    case "add": {
      const added = { id: nextColorId(palette), name: checkName(need(params.new_name?.trim() || params.colour?.trim(), "colour", action)), ...(versions() ?? suggestColor(palette)) };
      await changePalette(db, place([...palette, added], added));
      break;
    }
    case "edit": {
      const old = find();
      const edited = {
        ...old,
        ...(params.new_name?.trim() ? { name: checkName(params.new_name.trim(), old) } : {}),
        light: hex(params.light) ?? old.light, dark: hex(params.dark) ?? old.dark,
      };
      await changePalette(db, place(palette.map((c) => (c === old ? edited : c)), edited));
      break;
    }
    case "remove":
      if (palette.length === 1) throw new Error("The last colour cannot go");
      await changePalette(db, palette.filter((c) => c !== find()));
      break;
    case "restore-palette": await changePalette(db, null); break;
  }

  const now = useEntityColorStore.getState();
  const nameOf = (kind: string, key: string) => (kind === "repo" ? app.repos.find((r) => String(r.id) === key)?.full_name ?? key : key);
  return {
    mode: now.mode,
    palette: now.palette.map(({ name, light, dark }) => ({ name, light, dark })),
    chosen: Object.entries(now.entities).flatMap(([kind, entities]) =>
      [...entities].flatMap(([key, c]) => (c.picked == null ? [] : [{ kind, name: nameOf(kind, key), colour: now.palette.find((p) => p.id === c.picked)?.name }]))),
  };
}

/* ── Themes ───────────────────────────────────────────────────────────────── */

interface ThemeParams { action?: string; id?: string; search?: string; json?: string }

export async function themes(params: ThemeParams) {
  const { app } = ready();
  const action = params.action ?? "list";
  const list = () => ({
    inUse: useApp.getState().themeId,
    themes: [DEFAULT_THEME, ...getCustomThemes()].map((t) => ({ id: t.id, name: t.label, appearance: getThemeModes(t), collection: t.collection?.label })),
  });
  const find = () => {
    const theme = getCustomThemes().find((t) => t.id === need(params.id, "id", action));
    if (!theme) throw new Error(`No added theme has the id "${params.id}"`);
    return theme;
  };
  const added = (all: readonly ThemeDefinition[]) => ({ added: all.map((t) => t.id), ...list() });

  switch (action) {
    case "search": {
      const found = await searchOpenVsxThemes(need(params.search, "search", action));
      return { extensions: found.map((e) => ({ id: e.id, name: e.name, publisher: e.publisher, description: e.description, downloads: e.downloadCount })) };
    }
    case "install": {
      const id = need(params.id, "id, from search,", action);
      // The registry is searched by name; its ids are publisher.name.
      const extension = (await searchOpenVsxThemes(params.search ?? id.split(".").pop()!)).find((e) => e.id.toLowerCase() === id.toLowerCase());
      if (!extension) throw new Error(`Open VSX has no theme extension "${id}". Use search to find one.`);
      const installed = getStoredCustomThemeCollection(extension.collectionId);
      return added(replaceCustomThemeCollection(extension.collectionId, await importOpenVsxThemeExtension(extension), { expectedCollection: installed }));
    }
    case "import": {
      let value: unknown;
      try {
        value = JSON.parse(need(params.json, "json", action));
      } catch (err) {
        throw new Error(`That is not JSON: ${(err as Error).message}`);
      }
      const theme = isVsCodeThemeFile(value) ? parseVsCodeThemeFile(value) : parseThemeFile(value);
      // The same name again is a new version of it.
      return added([getCustomThemes().some((t) => t.id === theme.id) ? updateCustomTheme(theme) : installCustomTheme(theme)]);
    }
    case "export": return { id: find().id, json: serializeThemeFile(find()) };
    case "remove": {
      const theme = find();
      removeCustomTheme(theme.id);
      if (app.themeId === theme.id) app.setThemeId(DEFAULT_THEME.id);
      return list();
    }
    default: return list();
  }
}

/* ── Maintenance ──────────────────────────────────────────────────────────── */

/** Long enough for the answer to reach whoever asked. */
const LAST_WORD_MS = 700;

function notSyncing(what: string) {
  if (useApp.getState().syncing) throw new Error(`Cannot ${what} while a sync is running`);
}

export async function maintenance(params: { action?: string; confirm?: boolean }) {
  const { db, app } = ready();
  const updates = () => {
    const { phase, currentVersion, availableVersion, notes, error } = useUpdates.getState();
    if (phase === "error") throw new Error(error ?? "The update failed");
    return { phase, currentVersion, availableVersion, notes };
  };
  switch (params.action) {
    case "sync-problems":
      return { problems: (await syncProblems(db)).map((p) => ({ repository: p.full_name, data: p.endpoint, status: p.status, error: p.error, attempts: p.attempts, lastAttempt: p.last_attempt_at })) };
    case "retry-sync-problems": {
      notSyncing("retry");
      const problems = await syncProblems(db);
      const repoIds = syncableRepoIds([...new Set(problems.map((p) => p.repo_id))]);
      if (!repoIds.length) return { started: false, reason: "Nothing to retry" };
      const endpoints = [...new Set(problems.map((p) => p.endpoint as EndpointId))];
      // One sync, so that cancelling it stops all of it. Resume fetches only what is unfinished. Not awaited, like any sync.
      void startSync({ mode: "resume", endpoints, repoIds, includeArchived: true });
      return { started: true, items: problems.length, next: "Follow it with status." };
    }
    case "check-for-update":
      await useUpdates.getState().check(true);
      return updates();
    case "install-update":
      if (useUpdates.getState().phase !== "available") await useUpdates.getState().check(true);
      if (useUpdates.getState().phase !== "available") return updates();
      // Not awaited: a slow download would outlast the request. check-for-update leaves it alone and says how far it is.
      void useUpdates.getState().download();
      return { ...updates(), next: "Ask for check-for-update until phase is ready, then restart." };
    case "restart":
      notSyncing("restart");
      setTimeout(() => void relaunch(), LAST_WORD_MS);
      return { restarting: true };
    case "clear-cache":
      notSyncing("clear the cache");
      if (!params.confirm) throw new Error("This deletes the synced analytics, which take a full sync to fetch again. Traffic history, saved selections and mappings are kept. Pass confirm to go ahead.");
      await clearAnalytics(db);
      await queryClient.invalidateQueries();
      await app.refreshRepos();
      return { cleared: true };
    default:
      throw new Error("Say which action");
  }
}

/** The page's side of `backup`: the Rust side then puts the file where it was asked for. Never with the token. */
export async function prepareBackup() {
  ready();
  notSyncing("back up");
  await stageBackup({ includeToken: false });
  return { staged: true };
}

/**
 * The page's side of `restore`: the Rust side has copied the file to where the page can open it. Works before the
 * app is set up, since a new machine is where a backup is most often wanted.
 */
export async function prepareRestore({ file, confirm }: { file: string; confirm?: boolean }) {
  const app = useApp.getState();
  notSyncing("restore a backup");
  const backup = await readStagedBackup(file);
  const { token, orgs } = backup.settings;
  // Agents have no say over the token: one already here stays, whatever the backup carries.
  const tokenAfter = app.token ? "The one on this Mac is kept" : token ? "Comes from the backup" : "None in the backup: the app's window will ask for one";
  const about = {
    backup: { file, made: backup.createdAt, appVersion: backup.appVersion, organisations: orgs, repositories: backup.repoCount },
    replaces: { organisations: app.orgs, repositories: app.repos.length },
    githubToken: tokenAfter,
  };
  if (!confirm) {
    return { restored: false, ...about, next: "Nothing has changed. Restoring replaces all of the app's data, settings and preferences on this Mac. Pass confirm to go ahead." };
  }
  await applyBackup(app.token ? { ...backup, settings: { ...backup.settings, token: undefined } } : backup);
  setTimeout(() => void relaunch(), LAST_WORD_MS);
  return { restored: true, ...about, next: "The app is restarting to finish. The database it replaced is kept beside it as github-monitor.db.before-restore, until the next restore." };
}
