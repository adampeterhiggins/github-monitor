import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { getVersion } from "@tauri-apps/api/app";

/**
 * In-app updates.
 *
 * The release repository is public, so the updater works anonymously, without
 * Rust. The manifest is `latest.json` on the `releases` branch (a stable URL,
 * unlike per-release asset ids) and points the download at the asset's
 * `api.github.com/.../releases/assets/<id>` URL.
 *
 * It is read through GitHub's API, which is at most a minute behind, and from
 * `raw.githubusercontent.com`, which can be five, if the API refuses.
 */

/** Makes the API send the file itself rather than a description of it. */
const READ_FILE = { Accept: "application/vnd.github.raw+json" };
/** Has to replace READ_FILE, which would get a description of the asset. */
const DOWNLOAD_FILE = { Accept: "application/octet-stream" };

export type UpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "up-to-date"
  | "downloading"
  | "ready"
  | "installing"
  | "error";

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string | null;
  availableVersion: string | null;
  /** Release notes from the manifest, when present. */
  notes: string | null;
  publishedAt: string | null;
  /** 0..1 while downloading, null when unknown (no Content-Length). */
  progress: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  error: string | null;
  lastCheckedAt: string | null;
}

export const initialUpdateState: UpdateState = {
  phase: "idle",
  currentVersion: null,
  availableVersion: null,
  notes: null,
  publishedAt: null,
  progress: null,
  downloadedBytes: 0,
  totalBytes: null,
  error: null,
  lastCheckedAt: null,
};

export async function currentVersion(): Promise<string> {
  return getVersion();
}

export interface CheckOutcome {
  update: Update | null;
  state: Partial<UpdateState>;
}

/**
 * Look for a newer release. Returns the `Update` handle so the caller can hand it
 * back to `installUpdate` without re-checking.
 */
export async function checkForUpdate(): Promise<CheckOutcome> {
  const version = await currentVersion();

  const update = await check({ timeout: 30_000, headers: READ_FILE });
  const lastCheckedAt = new Date().toISOString();

  if (!update) {
    return {
      update: null,
      state: {
        phase: "up-to-date",
        currentVersion: version,
        availableVersion: null,
        notes: null,
        error: null,
        lastCheckedAt,
      },
    };
  }

  return {
    update,
    state: {
      phase: "available",
      currentVersion: update.currentVersion ?? version,
      availableVersion: update.version,
      notes: update.body ?? null,
      publishedAt: update.date ?? null,
      error: null,
      lastCheckedAt,
    },
  };
}

/**
 * Download and install, reporting progress. Does not relaunch — the caller decides
 * when to restart, so the user is never interrupted mid-task.
 */
export async function installUpdate(
  update: Update,
  onProgress: (patch: Partial<UpdateState>) => void,
): Promise<void> {
  let downloaded = 0;
  let total: number | null = null;

  onProgress({ phase: "downloading", downloadedBytes: 0, totalBytes: null, progress: null });

  await update.downloadAndInstall(
    (event) => {
      switch (event.event) {
        case "Started":
          total = event.data.contentLength ?? null;
          onProgress({ totalBytes: total, downloadedBytes: 0, progress: total ? 0 : null });
          break;
        case "Progress":
          downloaded += event.data.chunkLength;
          onProgress({
            downloadedBytes: downloaded,
            progress: total ? Math.min(1, downloaded / total) : null,
          });
          break;
        case "Finished":
          onProgress({ phase: "ready", progress: 1 });
          break;
      }
    },
    { headers: DOWNLOAD_FILE },
  );

  onProgress({ phase: "ready", progress: 1 });
}

const messageOf = (err: unknown) => (err as Error)?.message ?? String(err);

/** The manifest was readable, but the file it links to is gone from the release. */
export const isMissingDownload = (err: unknown) =>
  /download request failed with status: 404/i.test(messageOf(err));

export const sameDownload = (a: Update, b: Update) =>
  JSON.stringify(a.rawJson.platforms) === JSON.stringify(b.rawJson.platforms);

export async function restartToApply(): Promise<void> {
  await relaunch();
}

/**
 * Format the manifest's publish date for display.
 *
 * Tauri serialises `Update.date` from a Rust `OffsetDateTime`, which comes out like
 * `2026-08-11 15:00:00.0 +00:00:00` — not something `new Date()` parses. Rendering
 * it directly would show "Invalid Date", so normalise first and give up quietly if
 * it still will not parse.
 */
export function formatPublished(raw: string | null): string | null {
  if (!raw) return null;
  const candidates = [
    raw,
    // Space-separated date/time -> ISO, and drop the seconds-precision offset tail.
    raw.replace(" ", "T").replace(/ \+00:00:00$/, "Z").replace(/ ([+-]\d{2}):(\d{2}):\d{2}$/, "$1:$2"),
  ];
  for (const c of candidates) {
    const d = new Date(c);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
    }
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  return mb < 1 ? `${Math.round(bytes / 1024)} KB` : `${mb.toFixed(1)} MB`;
}

/**
 * Turn an updater failure into something a person can act on. The common ones are
 * all configuration or access problems rather than bugs.
 */
export function describeUpdateError(err: unknown): string {
  const message = messageOf(err);

  if (isMissingDownload(err)) {
    return "GitHub no longer has this download, usually because the release was just replaced. Wait a minute, press Check now, then install again.";
  }
  if (/could not fetch a valid release json/i.test(message)) {
    return "Could not read the list of updates from GitHub. Try again in a few minutes.";
  }
  if (/401|403|unauthor|forbidden/i.test(message)) {
    return "GitHub rejected the update check. Rate limits reset hourly — try again later.";
  }
  if (/signature|minisign|pubkey/i.test(message)) {
    return (
      "The downloaded update failed signature verification. It was not installed. " +
      "This usually means the release was signed with a different key than this build trusts."
    );
  }
  return message;
}
