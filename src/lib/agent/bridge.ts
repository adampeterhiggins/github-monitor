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

/** Asked by the app itself on the way to a screenshot, with the arguments of `screenshot`. */
const PREPARE = "prepare_screenshot";

async function answer({ id, method, params }: AgentRequest): Promise<void> {
  try {
    const args = checkArguments(method === PREPARE ? "screenshot" : method, params);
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
