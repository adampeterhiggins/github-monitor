/**
 * Backing up the whole app to one file, and restoring it on another machine.
 *
 * The file is a SQLite snapshot of the live database, taken with `VACUUM INTO`
 * so a sync writing at the same time cannot leave it half-written, plus a
 * `backup_meta` table holding what lives outside the database: the organisation
 * list, the paused owners, the signed-in login, every `github-monitor.*`
 * preference, and the token only when asked for.
 *
 * File handling lives in Rust (src-tauri/src/backup.rs): the page never names a
 * path. A restore is staged and swapped in at the next launch, since the
 * database cannot be replaced while it is open; the one it replaces is kept
 * beside it as `github-monitor.db.before-restore`.
 */
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import Database from "@tauri-apps/plugin-sql";
import { relaunch } from "@tauri-apps/plugin-process";
import { getDb } from "./db";
import { SCHEMA_VERSION } from "./db/schema";
import {
  getLogin,
  getOrgs,
  getPausedOrgs,
  getToken,
  normaliseOrgs,
  setLogin,
  setOrgs,
  setPausedOrgs,
  setToken,
} from "./auth";

/** Bumped when the meta layout changes in a way an older reader would misread. */
const BACKUP_FORMAT = 1;
const PREFERENCE_PREFIX = "github-monitor.";
/** Relative to the app's config directory, where the Rust side stages it. */
const EXPORT_DB = "sqlite:backup-export.db";
const IMPORT_DB = "sqlite:backup-import.db";

export interface BackupSettings {
  orgs: string[];
  pausedOrgs: string[];
  login: string | null;
  /** Present only when the backup was made with the token included. */
  token?: string;
}

export interface BackupSummary {
  /** The file's name, as chosen in the dialog. */
  fileName: string;
  createdAt: string | null;
  appVersion: string | null;
  settings: BackupSettings;
  preferences: Record<string, string>;
  repoCount: number;
  /** Repositories per owner, for the confirmation. */
  owners: Array<{ owner: string; repos: number }>;
}

function readPreferences(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFERENCE_PREFIX)) continue;
      const value = localStorage.getItem(key);
      if (value != null) out[key] = value;
    }
  } catch {
    // Blocked storage: the backup carries the database and settings only.
  }
  return out;
}

function writePreferences(preferences: Record<string, string>): void {
  const stale: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(PREFERENCE_PREFIX) && !(key in preferences)) stale.push(key);
  }
  for (const key of stale) localStorage.removeItem(key);
  for (const [key, value] of Object.entries(preferences)) {
    if (key.startsWith(PREFERENCE_PREFIX)) localStorage.setItem(key, value);
  }
}

function backupFileName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `github-monitor-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.ghmbackup`;
}

/**
 * Snapshot the database and settings, then ask where to save them. Resolves to
 * the saved path, or null when the dialog was cancelled.
 */
export async function exportBackup(options: { includeToken: boolean }): Promise<string | null> {
  await stageBackup(options);
  return invoke<string | null>("save_backup", { defaultName: backupFileName() });
}

/** Write the snapshot to the staging file, for the Rust side to put where it belongs. */
export async function stageBackup(options: { includeToken: boolean }): Promise<void> {
  const db = await getDb();
  const target = await invoke<string>("backup_export_path");
  await db.execute("VACUUM INTO $1", [target]);

  const [orgs, pausedOrgs, login, token, appVersion] = await Promise.all([
    getOrgs(),
    getPausedOrgs(),
    getLogin(),
    options.includeToken ? getToken() : Promise.resolve(null),
    getVersion().catch(() => null),
  ]);
  const settings: BackupSettings = { orgs, pausedOrgs, login, ...(token ? { token } : {}) };
  const meta: Record<string, string> = {
    format: String(BACKUP_FORMAT),
    created_at: new Date().toISOString(),
    app_version: appVersion ?? "",
    settings: JSON.stringify(settings),
    preferences: JSON.stringify(readPreferences()),
  };

  const staged = await Database.load(EXPORT_DB);
  try {
    await staged.execute("CREATE TABLE backup_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    for (const [key, value] of Object.entries(meta)) {
      await staged.execute("INSERT INTO backup_meta (key, value) VALUES ($1, $2)", [key, value]);
    }
    // Fold the journal into the file, so the copy that is saved is complete.
    await staged.execute("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    await staged.close(staged.path);
  }
}

function parseJson<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

/**
 * Ask for a backup and read what it holds, without changing anything. Resolves
 * to null when the dialog was cancelled. Throws, and discards the copy, for a
 * file that is not a backup or comes from a newer version of the app.
 */
export async function openBackup(): Promise<BackupSummary | null> {
  const fileName = await invoke<string | null>("open_backup");
  return fileName == null ? null : readStagedBackup(fileName);
}

/** What the backup in the staging file holds. Throws, and discards it, for one that cannot be restored. */
export async function readStagedBackup(fileName: string): Promise<BackupSummary> {
  let summary: BackupSummary;
  try {
    const staged = await Database.load(IMPORT_DB);
    try {
      const tables = await staged.select<Array<{ name: string }>>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('backup_meta', 'meta', 'repos')",
      );
      if (tables.length < 3) throw new Error(`${fileName} is not a GitHub Monitor backup.`);

      const metaRows = await staged.select<Array<{ key: string; value: string }>>("SELECT key, value FROM backup_meta");
      const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
      if (Number(meta.format) > BACKUP_FORMAT) {
        throw new Error(`${fileName} was made by a newer version of the app. Update, then restore it.`);
      }
      const schema = await staged.select<Array<{ value: string }>>("SELECT value FROM meta WHERE key = 'schema_version'");
      if (Number(schema[0]?.value ?? 0) > SCHEMA_VERSION) {
        throw new Error(`${fileName} was made by a newer version of the app. Update, then restore it.`);
      }

      const rawSettings = parseJson<Partial<BackupSettings>>(meta.settings, {});
      const settings: BackupSettings = {
        orgs: normaliseOrgs(asStrings(rawSettings.orgs)),
        pausedOrgs: asStrings(rawSettings.pausedOrgs),
        login: typeof rawSettings.login === "string" ? rawSettings.login : null,
        ...(typeof rawSettings.token === "string" && rawSettings.token ? { token: rawSettings.token } : {}),
      };
      const rawPreferences = parseJson<Record<string, unknown>>(meta.preferences, {});
      const preferences = Object.fromEntries(
        Object.entries(rawPreferences).filter(
          (entry): entry is [string, string] => entry[0].startsWith(PREFERENCE_PREFIX) && typeof entry[1] === "string",
        ),
      );
      const owners = await staged.select<Array<{ owner: string; repos: number }>>(
        "SELECT owner, COUNT(*) AS repos FROM repos GROUP BY owner ORDER BY COUNT(*) DESC",
      );
      summary = {
        fileName,
        createdAt: meta.created_at || null,
        appVersion: meta.app_version || null,
        settings,
        preferences,
        repoCount: owners.reduce((sum, o) => sum + Number(o.repos), 0),
        owners: owners.map((o) => ({ owner: o.owner, repos: Number(o.repos) })),
      };
    } finally {
      await staged.close(staged.path);
    }
  } catch (err) {
    await invoke("discard_backup").catch(() => undefined);
    // What SQLite says of any other kind of file.
    if (/file is not a database/i.test(String((err as Error)?.message ?? err))) {
      throw new Error(`${fileName} is not a GitHub Monitor backup.`);
    }
    throw err;
  }
  return summary;
}

/** Forget a backup that was opened but not restored. */
export async function discardBackup(): Promise<void> {
  await invoke("discard_backup");
}

/**
 * Replace this machine's data with the opened backup, then relaunch to swap the
 * database in. The token is replaced only when the backup carries one.
 */
export async function restoreBackup(summary: BackupSummary): Promise<void> {
  await applyBackup(summary);
  await relaunch();
}

/** All of a restore but the relaunch, which has to follow. */
export async function applyBackup(summary: BackupSummary): Promise<void> {
  const { settings } = summary;
  await invoke("stage_restore");
  await setOrgs(settings.orgs);
  await setPausedOrgs(settings.pausedOrgs);
  if (settings.login) await setLogin(settings.login);
  if (settings.token) await setToken(settings.token);
  writePreferences(summary.preferences);
}
