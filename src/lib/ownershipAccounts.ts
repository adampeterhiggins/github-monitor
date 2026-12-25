import { GitHubClient } from "./github/client";
import { saveManualMapping, writeGithubUserLookup, type ManualMappingInput } from "./db/lineOwnership";
import type { OwnershipAccountIndex } from "./ownershipIdentity";
import type { MappingSource } from "./ownershipMappings";

export interface VerifiedAccount { id: string; login: string; cached: boolean }

/** A login somebody typed, as an immutable account ID. Cached IDs work offline; new ones need GitHub. */
export async function verifyAccount(input: string, index: OwnershipAccountIndex, token: string | null): Promise<VerifiedAccount> {
  const login = input.trim().replace(/^@/, "");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) throw new Error("That is not a GitHub login");
  const cached = index.loginToId.get(login.toLowerCase());
  if (cached) return { id: cached, login: index.users.get(cached)?.login ?? login, cached: true };
  if (!token) throw new Error("Sign in to verify a login that is not cached yet");
  const response = await new GitHubClient({ token }).request<{ id: number; login: string } | null>(
    `users/${encodeURIComponent(login)}`, { allowNotFound: true },
  );
  if (!response.data?.id) throw new Error(`No GitHub account is named ${login}`);
  return { id: String(response.data.id), login: response.data.login, cached: false };
}

/** Save that `source` is `account`. `reviewed` overrides conflicting automatic matches. */
export async function mapSource(
  db: Parameters<typeof saveManualMapping>[0], source: MappingSource, account: VerifiedAccount, reviewed: boolean,
): Promise<void> {
  if (!account.cached) await writeGithubUserLookup(db, account.id, account.login);
  const input: ManualMappingInput = {
    matchKind: source.kind, matchValue: source.value, repoId: source.repoId,
    githubId: account.id, loginAtSave: account.login, reviewedAutoConflict: reviewed,
  };
  await saveManualMapping(db, input);
}
