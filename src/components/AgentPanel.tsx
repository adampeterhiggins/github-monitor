import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Callout, Card, CardHeader, Spinner } from "./ui";

interface AgentInfo {
  listening: boolean;
  executable: string;
  installed: string | null;
  mcp: { command: string; args: string[]; claudeCode: string; codex: string };
}

interface AgentClient {
  id: string;
  name: string;
  /** Its command line is on this Mac. */
  found: boolean;
  /** `elsewhere`: it has a github-monitor server, but not one that is this app. */
  state: "none" | "connected" | "elsewhere";
  command: string | null;
}

function clientStatus({ found, state, command }: AgentClient): string {
  if (!found) return "Not found on this Mac";
  if (state === "connected") return "Connected in every project. Sessions opened from now on have it";
  if (state === "elsewhere") return command ? `Set up to run ${command}, which is not this app` : "Has a different server called github-monitor";
  return "Not connected";
}

/** Connects the coding agents on this Mac, which each keep their own list of MCP servers. */
function ConnectCard({ manual }: { manual: React.ReactNode }) {
  const queryClient = useQueryClient();
  const clients = useQuery({ queryKey: ["agent-clients"], queryFn: () => invoke<AgentClient[]>("agent_clients") });
  const change = useMutation({
    mutationFn: (to: { client: string; connected: boolean }) => invoke<AgentClient[]>("agent_set_connected", to),
    onSuccess: (now) => queryClient.setQueryData(["agent-clients"], now),
    // It may have got half way, such as removing an old entry.
    onError: () => void clients.refetch(),
  });
  const error = change.error ?? clients.error;

  return (
    <Card>
      <CardHeader title="Connect an agent" subtitle="Gives it this app's data and settings as tools, over MCP" />
      {error ? (
        <div className="mb-3">
          <Callout tone="critical">{(error as Error)?.message ?? String(error)}</Callout>
        </div>
      ) : null}
      {clients.isPending ? (
        <p className="flex items-center gap-2 text-[12px] text-ink-muted">
          <Spinner /> Looking for Claude Code and Codex
        </p>
      ) : null}
      <div className="flex flex-col gap-3">
        {clients.data?.map((client) => (
          <div key={client.id} className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[12px] font-medium text-ink">{client.name}</p>
              <p className="text-[12px] break-words text-ink-muted">{clientStatus(client)}</p>
            </div>
            {client.found ? (
              <Button
                variant={client.state === "connected" ? "default" : "primary"}
                disabled={change.isPending}
                onClick={() => change.mutate({ client: client.id, connected: client.state !== "connected" })}
              >
                {change.isPending && change.variables.client === client.id ? <Spinner /> : null}
                {client.state === "connected" ? "Disconnect" : client.state === "elsewhere" ? "Replace" : "Connect"}
              </Button>
            ) : null}
          </div>
        ))}
      </div>
      <details className="mt-4">
        <summary className="cursor-pointer text-[12px] text-ink-secondary">Set up by hand, or in another agent</summary>
        <div className="mt-3 flex flex-col gap-3">{manual}</div>
      </details>
    </Card>
  );
}

function CopyRow({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div>
      <p className="mb-1 text-[12px] font-medium text-ink">{label}</p>
      <div className="flex items-start gap-2">
        <pre className="min-w-0 flex-1 overflow-x-auto rounded-md bg-wash px-2.5 py-1.5 text-[11.5px] text-ink">{text}</pre>
        <Button onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</Button>
      </div>
    </div>
  );
}

/** Setting up the command line and the MCP server, which are both this app's own binary. */
export function AgentPanel() {
  const info = useQuery({ queryKey: ["agent-info"], queryFn: () => invoke<AgentInfo>("agent_info") });
  const [error, setError] = useState<string | null>(null);
  const install = async () => {
    setError(null);
    try {
      await invoke("agent_install_command");
      await info.refetch();
    } catch (err) {
      setError((err as Error)?.message ?? String(err));
    }
  };
  const data = info.data;
  if (!data) return null;

  return (
    <>
      {!data.listening ? (
        <Callout tone="warning">
          Agents cannot reach this window. Another copy of the app is probably answering them; quit it and open this one again.
        </Callout>
      ) : null}
      <ConnectCard
        manual={
          <>
            <CopyRow label="Claude Code" text={data.mcp.claudeCode} />
            <CopyRow label="Codex" text={data.mcp.codex} />
            <CopyRow
              label="Anything else"
              text={JSON.stringify({ mcpServers: { "github-monitor": { command: data.mcp.command, args: data.mcp.args } } }, null, 2)}
            />
          </>
        }
      />
      {error ? <Callout tone="critical">{error}</Callout> : null}
      <Card>
        <CardHeader
          title="Command line"
          subtitle={data.installed ? `Installed at ${data.installed}` : "Adds a github-monitor command to ~/.local/bin"}
          actions={<Button onClick={() => void install()}>{data.installed ? "Reinstall" : "Install command"}</Button>}
        />
        <CopyRow label="Try it" text={data.installed ? "github-monitor page scorecard --period 3m" : "github-monitor help"} />
      </Card>
      <Card>
        <CardHeader title="What agents can do" />
        <p className="text-[12px] leading-relaxed text-ink-secondary">
          Read every page's numbers, run read-only SQL on the analytics database, take screenshots of this window, save
          charts as images, open pages, change the filters, start or cancel a sync, and read or change every setting, including organisations,
          themes, chart colours, saved selections and contributor mappings. They can also back up, restore, update and
          restart the app, and clear the cache. They cannot see or change your GitHub token. Only programs running as you on
          this Mac can connect.
        </p>
      </Card>
    </>
  );
}
