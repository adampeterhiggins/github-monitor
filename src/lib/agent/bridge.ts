import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useApp } from "../state/app";
import { HANDLERS, respond } from "./handlers";
import { checkArguments } from "./validate";

interface AgentRequest {
  id: number;
  method: string;
  params: unknown;
}

/** What the app itself asks for on the way to an answer, and the tool whose arguments it passes on. */
const INTERNAL: Record<string, string | null> = { prepare_screenshot: "screenshot", prepare_chart: "save_chart", prepare_backup: null, prepare_restore: "restore" };

async function answer({ id, method, params }: AgentRequest): Promise<void> {
  try {
    const schema = method in INTERNAL ? INTERNAL[method] : method;
    const args = schema ? checkArguments(schema, params) : {};
    const result = await HANDLERS[method](args);
    await respond(id, { result: result ?? null });
  } catch (err) {
    await respond(id, { error: (err as Error)?.message ?? String(err) });
  }
}

function booted(): Promise<void> {
  if (useApp.getState().booted) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = useApp.subscribe((s) => {
      if (!s.booted) return;
      stop();
      resolve();
    });
  });
}

let started = false;

/**
 * Answer requests from the command line and the MCP server, which reach the page
 * through src-tauri/src/agent. Lives as long as the page does.
 */
export function startAgentBridge(): void {
  if (started) return;
  started = true;
  void (async () => {
    await listen<AgentRequest>("agent-request", (event) => void answer(event.payload));
    await booted();
    // `booted` is set just before the repositories are read.
    if (useApp.getState().db) await useApp.getState().refreshRepos();
    await invoke("agent_ready");
  })().catch((err) => console.error("Agent access could not start", err));
}
