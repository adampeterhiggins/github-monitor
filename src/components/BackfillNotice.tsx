import { useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useApp, useSyncableRepoIds, useSyncOrgs } from "../lib/state/app";
import { commitLogBackfillRepoIds, historyBackfillRepoIds } from "../lib/db/queries";
import { beginSync, cancelSync, finishSync, runSync, type BackfillKind } from "../lib/ingest/sync";
import { Button, Callout, full } from "./ui";

const KINDS: readonly BackfillKind[] = ["commits", "pulse", "actions"];

const BUTTONS: Record<BackfillKind, string> = {
  commits: "Backfill daily commits",
  pulse: "Backfill pull requests & issues",
  actions: "Backfill Actions runs",
};

/**
 * Offers to fill in history that is missing from the cache, without repeating
 * unrelated endpoints. `kinds` is what the page around it reads.
 */
export function BackfillNotice({ repoIds: shown, kinds = KINDS }: { repoIds: readonly number[]; kinds?: readonly BackfillKind[] }) {
  const db = useApp((s) => s.db);
  const token = useApp((s) => s.token);
  const orgs = useSyncOrgs();
  // A paused owner's repositories cannot be backfilled, so they are not offered.
  const repoIds = useSyncableRepoIds(shown);
  const syncing = useApp((s) => s.syncing);
  const sync = useApp((s) => s.sync);
  const setSync = useApp((s) => s.setSync);
  const setSyncing = useApp((s) => s.setSyncing);
  const reloadSyncTime = useApp((s) => s.reloadSyncTime);
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);

  const needed = useQuery({
    // Keyed by `syncing` so that it reflects a sync that has just finished or been cancelled.
    queryKey: ["backfill", kinds.join(","), repoIds.join(","), syncing],
    enabled: db != null && repoIds.length > 0,
    placeholderData: keepPreviousData,
    queryFn: async () => ({
      commits: kinds.includes("commits") ? await commitLogBackfillRepoIds(db!, repoIds) : [],
      pulse: kinds.includes("pulse") ? await historyBackfillRepoIds(db!, "pulse", repoIds) : [],
      actions: kinds.includes("actions") ? await historyBackfillRepoIds(db!, "actions", repoIds) : [],
    }),
  });

  const missing: Record<BackfillKind, number[]> = needed.data ?? { commits: [], pulse: [], actions: [] };
  const { commits, pulse, actions } = missing;
  const ids = [...new Set([...commits, ...pulse, ...actions])];
  if (ids.length === 0) return null;
  const behind = KINDS.filter((kind) => missing[kind].length > 0);

  const run = async () => {
    if (!db || !token || !orgs.length || syncing) return;
    const controller = beginSync();
    setError(null);
    setStarted(true);
    setSyncing(true);
    try {
      const result = await runSync({
        db,
        token,
        orgs,
        backfill: behind,
        // The page can include an archived repository the bulk sync would skip.
        repoIds: ids,
        includeArchived: true,
        signal: controller.signal,
        onProgress: setSync,
      });
      await reloadSyncTime();
      await queryClient.invalidateQueries();
      if (!result.cancelled && result.errors.length > 0) {
        const first = result.errors.slice(0, 2).map((item) => `${item.repo}: ${item.message}`).join(" ");
        setError(
          `Some repositories did not finish. ${first} Backfill again to continue with the ones still missing.`,
        );
      }
    } catch (err) {
      setError((err as Error)?.message ?? String(err));
    } finally {
      finishSync(controller);
      setSyncing(false);
      setStarted(false);
    }
  };

  const repositories = (count: number) => (count === 1 ? "one repository" : `${full(count)} repositories`);

  return (
    <div className="mb-3">
      <Callout tone="warning">
        {pulse.length > 0 ? (
          <p>
            Older pull requests and issues are missing for {repositories(pulse.length)}, so counts for
            earlier periods are too low.
          </p>
        ) : null}
        {actions.length > 0 ? (
          <p>
            Actions runs are missing for {repositories(actions.length)}, so run counts and minutes are
            too low.
          </p>
        ) : null}
        {commits.length > 0 ? (
          <p>
            Daily commits for {repositories(commits.length)} are missing or need refreshing to include
            PR associations and line counts.
          </p>
        ) : null}
        <p>
          The next sync reads the whole history, or backfill now to read it for just these
          repositories, including archived ones a sync skips.
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            disabled={syncing || !token || orgs.length === 0}
            title="Read the whole history for just these repositories. Nothing else is synced, and one that is interrupted can be continued."
            onClick={() => void run()}
          >
            {behind.length > 1 ? "Backfill history" : BUTTONS[behind[0]]}
          </Button>
          {syncing && started ? (
            <Button variant="ghost" onClick={cancelSync}>
              Cancel
            </Button>
          ) : null}
        </div>
        {syncing && started && sync ? (
          <p className="mt-1.5 text-[11px] text-ink-muted">
            {sync.label}
            {sync.current ? ` — ${sync.current}` : ""}
            {sync.total > 0 ? ` · ${full(sync.done)} / ${full(sync.total)}` : ""}
          </p>
        ) : null}
        {error ? <p className="mt-1.5 text-[11px] text-ink">{error}</p> : null}
      </Callout>
    </div>
  );
}
