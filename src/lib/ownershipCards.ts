import { bucketNextStart, bucketStart } from "./agg/series";
import { isCumulative, type Reading } from "./agg/reading";
import { ownershipReadingRows, type OwnershipPeriod } from "./lineOwnership";
import { personEvents, totalEvents, type HistoryIdentity, type NormalizedRepoHistory, type OwnershipLevelEvents } from "./ownershipHistory";
import { personEntity } from "./ownershipIdentity";
import type { EntityRef } from "./viz/entityColors";

/**
 * Ownership history as small multiples: one card per person, split by
 * repository, or one per repository, split by person.
 *
 *   indexOwnershipCards       when the histories, people, selection or side change
 *   summarizeOwnershipCards   when the visible window changes
 *   ownershipCardChart        per drawn card, when the window or the reading changes
 *
 * Lines are a stock that only moves on days with commits, so a card keeps those
 * days alone and reads its level at the end of each bucket. Two dozen cards then
 * cost a lookup per plotted point rather than a row per calendar day each.
 */

const DAY = 86_400;

/** Whether the cards are one per person or one per repository. */
export type OwnershipCardSide = "people" | "repos";

/** A level that holds from each of `days` until the next. UTC day starts, ascending. */
export interface LevelTrack {
  days: number[];
  levels: number[];
}

export interface OwnershipCardPart {
  key: string;
  label: string;
  entity: EntityRef;
  track: LevelTrack;
}

export interface OwnershipCardSource {
  /** The person's key, or the repository id as text. */
  id: string;
  kind: OwnershipCardSide;
  name: string;
  entity: EntityRef;
  /** The GitHub login of a matched person. */
  login: string | null;
  /** A person's credited lines, or a repository's physical lines. */
  total: LevelTrack;
  /** A person's repositories or a repository's people. */
  parts: OwnershipCardPart[];
}

export interface OwnershipCardIndex {
  cards: OwnershipCardSource[];
  /** Physical lines with a selected person on them, across every repository. */
  total: LevelTrack;
  /** First and last recorded day. */
  firstDay: number;
  lastDay: number;
}

/** The buckets on screen, by the start of the first and of the last. */
export interface CardWindow {
  from: number;
  to: number;
}

export interface OwnershipCardPartSummary {
  key: string;
  label: string;
  lines: number;
  change: number;
}

export interface OwnershipCardSummary {
  source: OwnershipCardSource;
  /** Lines at the end of the window. */
  lines: number;
  /** Lines when the window opened. */
  before: number;
  change: number;
  /** Of all the selected lines at the end of the window. */
  share: number;
  /** Repositories or people holding lines at the end, or that lost their last in the window. Largest first. */
  parts: OwnershipCardPartSummary[];
  /** How many of those still hold lines at the end. */
  held: number;
}

export interface OwnershipCardChart {
  series: Array<{ key: string; label: string; slot: number | null; entity?: EntityRef }>;
  keys: string[];
  split: boolean;
  data: Array<Record<string, number>>;
}

/** Sums level changes from any number of repositories into one track. */
class TrackBuilder {
  private readonly deltas = new Map<number, number>();
  add(day: number, delta: number) {
    this.deltas.set(day, (this.deltas.get(day) ?? 0) + delta);
  }
  build(): LevelTrack {
    const track: LevelTrack = { days: [], levels: [] };
    let level = 0;
    for (const day of [...this.deltas.keys()].sort((a, b) => a - b)) {
      const delta = this.deltas.get(day)!;
      if (delta === 0) continue;
      level += delta;
      track.days.push(day);
      track.levels.push(level);
    }
    return track;
  }
}

/** The level in force at the end of `day`; zero before the first change. */
export function levelAt(track: LevelTrack, day: number): number {
  let low = 0;
  let high = track.days.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (track.days[mid] <= day) low = mid + 1;
    else high = mid;
  }
  return low === 0 ? 0 : track.levels[low - 1];
}

const each = (events: OwnershipLevelEvents, visit: (day: number, key: number, delta: number) => void) => {
  for (let i = 0; i < events.length; i++) visit(events.days[i], events.keys[i], events.deltas[i]);
};

/** Every person or repository with a line in the selection at any time, and what theirs is made of. */
export function indexOwnershipCards(
  histories: readonly NormalizedRepoHistory[],
  identity: HistoryIdentity,
  selection: ReadonlySet<number> | null,
  by: OwnershipCardSide,
  repoNames: ReadonlyMap<number, string>,
): OwnershipCardIndex {
  const present = histories.filter((h) => h.days.length > 0);
  const people = identity.index.people;
  const total = new TrackBuilder();
  /** Per person: their total and their track in each repository. Only for person cards. */
  const persons = new Map<number, { total: TrackBuilder; parts: OwnershipCardPart[] }>();
  const cards: OwnershipCardSource[] = [];
  let firstDay = Infinity;
  let lastDay = -Infinity;

  for (const history of present) {
    firstDay = Math.min(firstDay, history.days[0]);
    lastDay = Math.max(lastDay, history.days[history.days.length - 1]);
    const repoName = repoNames.get(history.repoId) ?? `Repository ${history.repoId}`;
    const repoEntity: EntityRef = { kind: "repo", key: String(history.repoId) };

    const repoTotal = new TrackBuilder();
    each(totalEvents(history, identity, selection, 0), (day, _key, delta) => {
      total.add(history.days[day], delta);
      repoTotal.add(history.days[day], delta);
    });

    const tracks = new Map<number, TrackBuilder>();
    each(personEvents(history, identity), (day, person, delta) => {
      if (selection && !selection.has(person)) return;
      let track = tracks.get(person);
      if (!track) tracks.set(person, track = new TrackBuilder());
      track.add(history.days[day], delta);
      if (by === "repos") return;
      let card = persons.get(person);
      if (!card) persons.set(person, card = { total: new TrackBuilder(), parts: [] });
      card.total.add(history.days[day], delta);
    });

    if (by === "repos") {
      if (tracks.size === 0) continue;
      cards.push({
        id: String(history.repoId), kind: by, name: repoName, entity: repoEntity, login: null, total: repoTotal.build(),
        parts: [...tracks].map(([person, track]) => ({
          key: people[person].key, label: people[person].label, entity: personEntity(people[person]), track: track.build(),
        })),
      });
    } else {
      for (const [person, track] of tracks) {
        persons.get(person)!.parts.push({ key: `repo:${history.repoId}`, label: repoName, entity: repoEntity, track: track.build() });
      }
    }
  }
  for (const [person, card] of persons) {
    const { key, label, login } = people[person];
    cards.push({ id: key, kind: by, name: label, entity: personEntity(people[person]), login, total: card.total.build(), parts: card.parts });
  }
  return { cards, total: total.build(), firstDay, lastDay };
}

/** The last day a bucket covers. Weeks, months and quarters run past their first. */
const lastDayOf = (bucket: number, period: OwnershipPeriod) => bucketNextStart(bucket, period) - DAY;

/** Whether the track is above zero at any point in the window, its opening level included. */
function holdsWithin(track: LevelTrack, from: number, end: number): boolean {
  if (levelAt(track, from - DAY) > 0) return true;
  return track.days.some((day, i) => day >= from && day <= end && track.levels[i] > 0);
}

/**
 * What each card says of the window, largest holding first. Anyone without a line
 * at any point in it is left out: a stock at zero throughout has nothing to draw.
 */
export function summarizeOwnershipCards(index: OwnershipCardIndex, window: CardWindow, period: OwnershipPeriod): OwnershipCardSummary[] {
  const end = lastDayOf(window.to, period);
  const before = window.from - DAY;
  const everything = levelAt(index.total, end);
  return index.cards
    .filter((source) => holdsWithin(source.total, window.from, end))
    .map((source) => {
      const lines = levelAt(source.total, end);
      const opening = levelAt(source.total, before);
      const parts = source.parts
        .map((part) => {
          const now = levelAt(part.track, end);
          return { key: part.key, label: part.label, lines: now, change: now - levelAt(part.track, before) };
        })
        .filter((part) => part.lines !== 0 || part.change !== 0)
        .sort((a, b) => b.lines - a.lines || a.change - b.change || a.label.localeCompare(b.label));
      return {
        source, lines, before: opening, change: lines - opening,
        share: everything > 0 ? lines / everything : 0,
        parts, held: parts.filter((part) => part.lines > 0).length,
      };
    })
    .sort((a, b) => b.lines - a.lines || b.before - a.before || a.source.name.localeCompare(b.source.name));
}

/** Buckets a reading needs from before the window so its first point is already right. */
function warmUp({ aggregation, window }: Reading): number {
  const n = Math.max(1, Math.floor(window));
  return { cumulative: 0, withRate: 0, period: 1, trend: n, change: 2 * n, growth: 2 }[aggregation];
}

/** The start of every bucket from `reach` before the window to its end, none before the data. */
function cardBuckets(index: OwnershipCardIndex, window: CardWindow, period: OwnershipPeriod, reach: number): number[] {
  const first = bucketStart(index.firstDay, period);
  const out: number[] = [];
  for (let b = first; b <= window.to; b = bucketNextStart(b, period)) out.push(b);
  const from = out.findIndex((b) => b >= window.from);
  return from === -1 ? [] : out.slice(Math.max(0, from - reach));
}

/**
 * One card's rows, in the same buckets and reading as the chart above. "Both"
 * draws its levels: a card has no room for the trend beneath.
 */
export function ownershipCardChart(
  source: OwnershipCardSource,
  index: OwnershipCardIndex,
  window: CardWindow,
  options: { period: OwnershipPeriod; reading: Reading; split: boolean; limit: number },
): OwnershipCardChart {
  const { period, split } = options;
  const reading: Reading = isCumulative(options.reading.aggregation) ? { ...options.reading, aggregation: "cumulative" } : options.reading;
  const buckets = cardBuckets(index, window, period, warmUp(reading) + 1);
  const ends = buckets.map((b) => lastDayOf(b, period));

  let series: OwnershipCardChart["series"];
  let levels: Array<Record<string, number>>;
  if (split) {
    const drawnFrom = window.from - DAY;
    const parts = source.parts
      .map((part) => {
        const values = ends.map((day) => levelAt(part.track, day));
        // Ranked by the most they held while on screen, so a shorter period names
        // who matters in it.
        let peak = levelAt(part.track, drawnFrom);
        values.forEach((value, i) => { if (buckets[i] >= window.from && value > peak) peak = value; });
        return { part, values, peak };
      })
      .filter((p) => p.peak > 0)
      .sort((a, b) => b.peak - a.peak || a.part.label.localeCompare(b.part.label));
    const kept = parts.slice(0, options.limit);
    const rest = parts.slice(kept.length);
    series = [
      ...kept.map(({ part }, slot) => ({ key: part.key, label: part.label, slot, entity: part.entity })),
      ...(rest.length ? [{ key: "other", label: "Other", slot: null }] : []),
    ];
    levels = buckets.map((week, i) => {
      const row: Record<string, number> = { week };
      for (const { part, values } of kept) row[part.key] = values[i];
      if (rest.length) row.other = rest.reduce((sum, { values }) => sum + values[i], 0);
      return row;
    });
  } else {
    series = [{ key: "value", label: "Lines", slot: 0, entity: source.entity }];
    levels = buckets.map((week, i) => ({ week, value: levelAt(source.total, ends[i]) }));
  }
  const keys = series.map((s) => s.key);
  const data = ownershipReadingRows(levels, keys, period, reading).filter((row) => row.week >= window.from);
  return { series, keys, split, data };
}
