import type Database from "@tauri-apps/plugin-sql";
import { listContributors, listSavedFilters } from "../db/queries";
import { useApp } from "../state/app";
import type { PeopleContext } from "./select";

/** The database and the app's state, once there is something to answer with. */
export function ready(): { db: Database; app: ReturnType<typeof useApp.getState> } {
  const app = useApp.getState();
  if (app.bootError) throw new Error(`The app could not start: ${app.bootError}`);
  if (!app.db) throw new Error("The app has not opened its database yet");
  if (!app.token || !app.orgs.length) {
    const wanted = app.orgs.length ? "a GitHub token, which only the user can give it" : "a GitHub token and an organisation. A backup from another Mac can be restored first";
    throw new Error(`GitHub Monitor is not set up yet. Its window asks for ${wanted}.`);
  }
  return { db: app.db, app };
}

export async function peopleContext(db: Database): Promise<PeopleContext> {
  const app = useApp.getState();
  const [everyone, saved] = await Promise.all([listContributors(db, app.repos.map((r) => r.id)), listSavedFilters(db)]);
  return { known: everyone.map((p) => p.login), me: app.login, saved, botPatterns: app.botPatterns };
}
