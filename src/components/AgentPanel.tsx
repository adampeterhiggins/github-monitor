import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useQuery } from "@tanstack/react-query";
import { Button, Callout, Card, CardHeader } from "./ui";

interface AgentInfo {
  listening: boolean;
  executable: string;
  installed: string | null;
  mcp: { command: string; args: string[]; claudeCode: string; codex: string };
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
        <CardHeader title="MCP server" subtitle="Gives an agent the same commands as tools. Run one of these once." />
        <div className="flex flex-col gap-3">
          <CopyRow label="Claude Code" text={data.mcp.claudeCode} />
          <CopyRow label="Codex" text={data.mcp.codex} />
          <CopyRow
            label="Anything else"
            text={JSON.stringify({ mcpServers: { "github-monitor": { command: data.mcp.command, args: data.mcp.args } } }, null, 2)}
          />
        </div>
      </Card>
      <Card>
        <CardHeader title="What agents can do" />
        <p className="text-[12px] leading-relaxed text-ink-secondary">
          Read every page's numbers, run read-only SQL on the analytics database, take screenshots of this window, open
          pages, change the filters, start or cancel a sync, and read or change every setting, including organisations,
          themes, chart colours, saved selections and contributor mappings. They can also back up, update and restart the
          app, and clear the cache. They cannot see or change your GitHub token, or restore a backup. Only programs running
          as you on this Mac can connect.
        </p>
      </Card>
    </>
  );
}
