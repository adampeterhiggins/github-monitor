#!/usr/bin/env node
/**
 * Release tests: which releases may be published over, and how the app recovers
 * when a download it was offered has gone.
 *
 *   npm run test:releases
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { compareVersions, releaseState } from "./release-state.mjs";

const pass = (name) => console.log(`PASS  ${name}`);

{
  const sha = "a".repeat(64);
  const release = (version, over = {}) => ({
    tag_name: `v${version}`, draft: false, prerelease: false,
    assets: [".app.tar.gz", ".app.tar.gz.sig", ".dmg"].map((end) => ({
      name: `app_${version}${end}`, state: "uploaded", digest: `sha256:${sha}`,
    })),
    ...over,
  });
  const partial = (version) => release(version, { assets: release(version).assets.slice(0, 2) });

  assert.ok(compareVersions("0.2.10", "v0.2.9") > 0);
  assert.deepEqual(releaseState("v0.2.10", [release("0.2.10"), release("0.2.9")]), { published: true, newer: "", dmg_sha256: sha });
  assert.deepEqual(releaseState("v0.2.11", [release("0.2.10")]), { published: false, newer: "", dmg_sha256: "" });
  pass("a version is published once it is public with all its files");

  assert.equal(releaseState("v0.2.10", [partial("0.2.10")]).published, false);
  assert.equal(releaseState("v0.2.10", [release("0.2.10", { draft: true })]).published, false);
  pass("a draft or half-uploaded release can still be completed");

  assert.equal(releaseState("v0.2.9", [release("0.2.9"), release("0.2.11"), release("0.2.10")]).newer, "0.2.11");
  const notYet = [release("0.3.0", { draft: true }), release("0.3.1", { prerelease: true }), partial("0.3.2"), release("0.3.3", { tag_name: "nightly" })];
  assert.equal(releaseState("v0.2.9", notYet).newer, "");
  pass("only a finished, stable release counts as newer");
}

// The real path, since that is what require.cache is keyed by.
const work = realpathSync(mkdtempSync(join(tmpdir(), "gm-releases-")));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const stub = join(work, "stub.mjs");
writeFileSync(stub, `
  export const check = (options) => globalThis.updater.check(options);
  export const getVersion = async () => "0.2.36";
  export const relaunch = async () => {};
`);
const outfile = join(work, "updates.cjs");
await build({
  entryPoints: ["src/lib/state/updates.ts"], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "error",
  alias: { "@tauri-apps/plugin-updater": stub, "@tauri-apps/plugin-process": stub, "@tauri-apps/api/app": stub },
});

/** A fresh store. `links` is what each check finds; only the `live` one downloads. */
const app = (links, live) => {
  const seen = { checks: [], downloads: [] };
  globalThis.updater = {
    check: async ({ headers }) => {
      const link = links[Math.min(seen.checks.length, links.length - 1)];
      seen.checks.push(headers.Accept);
      if (link === "unreadable") throw "Could not fetch a valid release JSON from the remote";
      return link && {
        version: "0.2.38", currentVersion: "0.2.36", rawJson: { platforms: { "darwin-aarch64": { url: link } } },
        downloadAndInstall: async (_onEvent, options) => {
          seen.downloads.push([link, options.headers.Accept]);
          if (link !== live) throw "Download request failed with status: 404 Not Found";
        },
      };
    },
  };
  const require = createRequire(import.meta.url);
  delete require.cache[outfile];
  return { seen, store: require(outfile).useUpdates };
};
const file = "application/octet-stream";

{
  const { seen, store } = app(["old", "new"], "new");
  await store.getState().check(true);
  await store.getState().download();
  assert.deepEqual(seen.downloads, [["old", file], ["new", file]]);
  assert.equal(store.getState().phase, "ready");
  assert.equal(store.getState().busy, false);
  assert.ok(seen.checks.every((accept) => accept === "application/vnd.github.raw+json"));
  pass("a replaced download is found again and installed");
}
{
  const { seen, store } = app(["old"], "new");
  await store.getState().check(true);
  await store.getState().download();
  assert.equal(seen.downloads.length, 1);
  assert.equal(store.getState().phase, "error");
  assert.match(store.getState().error, /no longer has this download/);
  pass("the same dead link is not tried twice, and the error says it is the download");
}
{
  const { store } = app(["old", null], "new");
  await store.getState().check(true);
  await store.getState().download();
  assert.equal(store.getState().phase, "up-to-date");
  assert.equal(store.getState().availableVersion, null);
  pass("a withdrawn release is no longer offered");
}
{
  const { store } = app(["unreadable"]);
  await store.getState().check(true);
  assert.match(store.getState().error, /list of updates/);
  pass("an unreadable update list says so");
}
