import { isBot, matchesPattern } from "../bots";
import { NO_CONTRIBUTORS } from "../contributorSelection";
import type { RepoRow, SavedFilter } from "../db/queries";
import { PERIODS, parseDayInput, type PeriodId } from "../agg/weeks";

/**
 * Turning what an agent types into the ids and logins the app filters by.
 *
 * Anything that matches nothing is an error naming near misses, never an empty
 * filter: an empty contributor filter means everyone, so quietly dropping a
 * misspelt login would answer a different question with convincing numbers.
 */

const SAVED = "saved:";

function nearMisses(term: string, names: readonly string[]): string {
  const wanted = term.toLowerCase().replace(/\*/g, "").split("/").pop() ?? "";
  const close = wanted.length < 2 ? [] : names.filter((n) => n.toLowerCase().includes(wanted) || wanted.includes(n.toLowerCase())).slice(0, 5);
  return close.length ? ` Did you mean ${close.join(", ")}?` : "";
}

function savedValues(term: string, kind: SavedFilter["kind"], saved: readonly SavedFilter[]): Array<number | string> {
  const name = term.slice(SAVED.length).trim().toLowerCase();
  const ofKind = saved.filter((s) => s.kind === kind);
  const found = ofKind.find((s) => s.name.toLowerCase() === name);
  if (found) return found.values;
  const what = kind === "repos" ? "repositories" : "people";
  throw new Error(
    `No saved selection of ${what} called "${term.slice(SAVED.length)}".` +
      (ofKind.length ? ` There is ${ofKind.map((s) => s.name).join(", ")}.` : ""),
  );
}

export function resolveRepos(terms: readonly string[], repos: readonly RepoRow[], saved: readonly SavedFilter[]): number[] {
  const out = new Set<number>();
  for (const term of terms) {
    if (term.toLowerCase() === "all") {
      repos.forEach((r) => out.add(r.id));
      continue;
    }
    if (term.toLowerCase().startsWith(SAVED)) {
      const known = new Set(repos.map((r) => r.id));
      savedValues(term, "repos", saved).forEach((id) => known.has(Number(id)) && out.add(Number(id)));
      continue;
    }
    // A name with an owner is exact; without one it is that name in any owner.
    const matches = repos.filter((r) => matchesPattern(term.includes("/") ? r.full_name : r.name, term));
    if (!matches.length) {
      throw new Error(`No repository matches "${term}".${nearMisses(term, repos.map((r) => r.full_name))} Use list_repositories to look.`);
    }
    matches.forEach((r) => out.add(r.id));
  }
  if (!out.size) throw new Error("That selection has no repositories in it");
  return [...out];
}

export interface PeopleContext {
  /** Every login with commits in the cache. */
  known: readonly string[];
  /** The signed-in user. */
  me: string | null;
  saved: readonly SavedFilter[];
  botPatterns: readonly string[];
}

/** Logins to filter by; empty means everyone, as it does in the app. */
export function resolvePeople(terms: readonly string[], ctx: PeopleContext): string[] {
  const out = new Map<string, string>();
  const add = (login: string) => out.set(login.toLowerCase(), login);
  for (const term of terms) {
    if (term.toLowerCase() === "all") return [];
    if (term.toLowerCase() === "me") {
      if (!ctx.me) throw new Error("The app does not know which GitHub login is yours. Name it instead.");
      add(ctx.me);
      continue;
    }
    if (term.toLowerCase().startsWith(SAVED)) {
      savedValues(term, "contributors", ctx.saved).forEach((login) => add(String(login)));
      continue;
    }
    const matches = ctx.known.filter((login) => matchesPattern(login, term));
    if (!matches.length) {
      throw new Error(`Nobody in the synced data matches "${term}".${nearMisses(term, ctx.known)} Use list_people to look.`);
    }
    matches.forEach(add);
  }
  return [...out.values()];
}

/** Drop bots from a selection, writing "everyone" out so that there is something to drop them from. */
export function withoutBots(selected: readonly string[], ctx: PeopleContext): string[] {
  const base = selected.length ? selected : ctx.known;
  const people = base.filter((login) => !isBot(login, ctx.botPatterns));
  return people.length ? people : [NO_CONTRIBUTORS];
}

export interface PeriodChoice {
  period: PeriodId;
  customFrom: number | null;
  customTo: number | null;
}

/** The period asked for, or null when none was. */
export function resolveDates(params: { period?: string; from?: string; to?: string }, now = Date.now()): PeriodChoice | null {
  if (params.from == null && params.to == null) {
    if (params.period == null) return null;
    const known = PERIODS.find((p) => p.id === params.period);
    if (!known) throw new Error(`Unknown period "${params.period}". Use one of ${PERIODS.map((p) => p.id).join(", ")}, or from and to.`);
    return { period: known.id, customFrom: null, customTo: null };
  }
  if (params.period != null) throw new Error("Give either period or from and to, not both");
  if (params.from == null) throw new Error("to needs from as well");
  const from = parseDayInput(params.from);
  const to = params.to == null ? now : parseDayInput(params.to, true);
  if (from == null || to == null) throw new Error("Dates are YYYY-MM-DD");
  if (from > to) throw new Error("from is after to");
  return { period: "custom", customFrom: from, customTo: to };
}
