import { create } from "zustand";

/** Nav mirrors GitHub's Insights sidebar, in the same order. */
export const INSIGHTS = [
  { id: "pulse", label: "Pulse" },
  { id: "contributors", label: "Contributors" },
  { id: "community", label: "Community" },
  { id: "traffic", label: "Traffic" },
  { id: "commits", label: "Commits" },
  { id: "code-frequency", label: "Code frequency" },
  { id: "punch-card", label: "Punch card" },
  { id: "dependencies", label: "Dependency graph" },
  { id: "network", label: "Network" },
  { id: "forks", label: "Forks" },
  { id: "actions-usage", label: "Actions usage metrics" },
  { id: "actions-performance", label: "Actions performance metrics" },
] as const;

/** Views GitHub has no equivalent of — joins and history the website will not show. */
export const ORG_VIEWS = [
  { id: "ownership", label: "Ownership" },
  { id: "line-ownership", label: "Line ownership" },
  { id: "people", label: "People" },
  { id: "roster", label: "Roster" },
  { id: "scorecard", label: "Scorecard" },
] as const;

export const NAV = [...INSIGHTS, ...ORG_VIEWS] as const;

export type ContentPageId = (typeof NAV)[number]["id"];
export type PageId = ContentPageId | "settings";

export type SettingsSubId =
  | "repositories"
  | "sync"
  | "sync-problems"
  | "saved-selections"
  | "bots"
  | "contributor-mappings"
  | "organisation"
  | "cache"
  | "backup"
  | "appearance"
  | "chart-colours"
  | "agents"
  | "updates"
  | "about";

export const SETTINGS_GROUPS: ReadonlyArray<{
  label: string;
  items: ReadonlyArray<{ id: SettingsSubId; label: string }>;
}> = [
  {
    label: "Data & sync",
    items: [
      { id: "repositories", label: "Repositories" },
      { id: "sync", label: "Sync" },
      { id: "sync-problems", label: "Sync problems" },
    ],
  },
  {
    label: "Filtering",
    items: [
      { id: "saved-selections", label: "Saved selections" },
      { id: "bots", label: "Bots & agents" },
      { id: "contributor-mappings", label: "Contributor mappings" },
    ],
  },
  {
    label: "Organisation",
    items: [
      { id: "organisation", label: "Organisations & users" },
      { id: "cache", label: "Cache & sign-in" },
      { id: "backup", label: "Backup & restore" },
    ],
  },
  {
    label: "Application",
    items: [
      { id: "appearance", label: "Appearance" },
      { id: "chart-colours", label: "Chart colours" },
      { id: "agents", label: "Agents" },
      { id: "updates", label: "Updates" },
      { id: "about", label: "About the data" },
    ],
  },
];

interface NavState {
  page: PageId;
  settingsSub: SettingsSubId;
  /**
   * Where "Back" from settings lands — the page the user was actually on, not a
   * fixed default.
   */
  lastContentPage: ContentPageId;
  /** Counts the times a view had to be built again: see `refreshViews`. */
  viewStamp: number;
  navigate: (page: ContentPageId) => void;
  openSettings: (sub?: SettingsSubId) => void;
}

/** Which page is showing. A store so that agents can open one too. */
export const useNav = create<NavState>((set, get) => ({
  page: "contributors",
  settingsSub: "repositories",
  lastContentPage: "contributors",
  viewStamp: 0,
  navigate: (page) => set({ page, lastContentPage: page }),
  openSettings: (sub) => set({ page: "settings", settingsSub: sub ?? get().settingsSub }),
}));

/**
 * Build the page showing again, after something other than its own controls
 * changed a preference it only reads when it is mounted.
 */
export function refreshViews(): void {
  useNav.setState((s) => ({ viewStamp: s.viewStamp + 1 }));
}
