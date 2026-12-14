import { useState } from "react";
import { useApp } from "../lib/state/app";
import { discardBackup, exportBackup, openBackup, restoreBackup, type BackupSummary } from "../lib/backup";
import { Button, Callout, Card, CardHeader, Checkbox, Spinner, full } from "./ui";

type Notice = { tone?: "critical"; text: string } | null;

function errorText(err: unknown): string {
  return (err as Error)?.message ?? String(err);
}

/** Save everything the app holds to one file. */
export function BackupExportCard() {
  const syncing = useApp((s) => s.syncing);
  const [includeToken, setIncludeToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

  const run = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const saved = await exportBackup({ includeToken });
      if (saved) setNotice({ text: `Backup saved to ${saved}.` });
    } catch (err) {
      setNotice({ tone: "critical", text: `Could not make the backup: ${errorText(err)}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="Back up"
        subtitle="One file holding the cached analytics, line ownership history, saved selections, contributor mappings, organisations and preferences"
      />
      {notice ? (
        <div className="mb-3">
          <Callout tone={notice.tone}>{notice.text}</Callout>
        </div>
      ) : null}
      <p className="mb-3 text-[12px] leading-relaxed text-ink-secondary">
        Restore it here or on another Mac to carry on with the same history, including data GitHub no longer
        serves, such as traffic older than 14 days. Cloned repositories used to compute line ownership are not
        included; they are fetched again when ownership next syncs.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" onClick={() => void run()} disabled={busy || syncing}>
          {busy ? <Spinner /> : null} Save backup…
        </Button>
        <Checkbox
          label="Include the GitHub token (anyone with the file can use it)"
          checked={includeToken}
          onChange={setIncludeToken}
        />
      </div>
      {syncing ? <p className="mt-2 text-[11px] text-ink-muted">Available once the sync finishes.</p> : null}
    </Card>
  );
}

/** Replace this machine's data with a backup. Offered at first-run setup too. */
export function BackupRestoreCard({ firstRun = false }: { firstRun?: boolean }) {
  const syncing = useApp((s) => s.syncing);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [opened, setOpened] = useState<BackupSummary | null>(null);

  const choose = async () => {
    setBusy(true);
    setNotice(null);
    try {
      setOpened(await openBackup());
    } catch (err) {
      setNotice({ tone: "critical", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setOpened(null);
    await discardBackup().catch(() => undefined);
  };

  const restore = async () => {
    if (!opened) return;
    setBusy(true);
    setNotice(null);
    try {
      await restoreBackup(opened);
    } catch (err) {
      setNotice({ tone: "critical", text: `Could not restore: ${errorText(err)}` });
      setBusy(false);
    }
  };

  const created = opened?.createdAt ? new Date(opened.createdAt).toLocaleString() : null;

  return (
    <Card>
      <CardHeader
        title={firstRun ? "Restore from a backup" : "Restore"}
        subtitle={
          firstRun
            ? "Coming from another Mac? Start from a backup made there"
            : "Replace everything here with a backup. The app restarts to finish"
        }
      />
      {notice ? (
        <div className="mb-3">
          <Callout tone={notice.tone}>{notice.text}</Callout>
        </div>
      ) : null}
      {opened ? (
        <div className="space-y-3">
          <div className="rounded-md border border-hairline p-2.5 text-[12px] text-ink-secondary">
            <div className="font-medium text-ink">{opened.fileName}</div>
            <div>
              {created ? `Made ${created}` : "Date unknown"}
              {opened.appVersion ? ` with version ${opened.appVersion}` : ""}
            </div>
            <div>
              {full(opened.repoCount)} repositories
              {opened.owners.length
                ? `: ${opened.owners.map((o) => `${o.owner} (${full(o.repos)})`).join(", ")}`
                : ""}
            </div>
            {opened.settings.pausedOrgs.length ? (
              <div>Sync paused for {opened.settings.pausedOrgs.join(", ")}</div>
            ) : null}
            <div>
              {opened.settings.token
                ? "Includes a GitHub token, which replaces the one stored here."
                : "No token included; the one stored here is kept."}
            </div>
          </div>
          {firstRun ? null : (
            <Callout tone="warning">
              Cached analytics, selections and preferences on this Mac are replaced. The current database is kept
              beside the restored one as github-monitor.db.before-restore.
            </Callout>
          )}
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => void restore()} disabled={busy || syncing}>
              {busy ? <Spinner /> : null} Restore and restart
            </Button>
            <Button variant="ghost" onClick={() => void cancel()} disabled={busy}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button onClick={() => void choose()} disabled={busy || syncing}>
          {busy ? <Spinner /> : null} Choose backup…
        </Button>
      )}
    </Card>
  );
}
