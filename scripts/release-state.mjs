#!/usr/bin/env node
/**
 * What GitHub already has for a version, so nothing is published twice and an
 * older release never takes over from a newer one.
 *
 *   GH_TOKEN=… node scripts/release-state.mjs --tag v0.2.0 [--wait 90]
 *
 * Prints lines that work as GitHub Actions outputs and as shell assignments:
 *
 *   published=true       the release is public and has all its files
 *   newer=0.2.1          a higher version is published (empty when none is)
 *   dmg_sha256=<hex>     the published .dmg's checksum (empty when there is none)
 *
 * --wait keeps asking for up to that many seconds until the version is published.
 */

import { pathToFileURL } from "node:url";

const FILES = [".app.tar.gz", ".app.tar.gz.sig", ".dmg"];
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

export function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => VERSION.exec(v).slice(1).map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** Public, with every file uploaded. A release still missing some may be completed. */
export const isPublished = (release) =>
  !!release && !release.draft &&
  FILES.every((end) => release.assets.some((a) => a.name.endsWith(end) && a.state === "uploaded"));

export function releaseState(tag, releases) {
  const release = releases.find((r) => r.tag_name === tag);
  const newer = releases
    .filter((r) => VERSION.test(r.tag_name) && !r.prerelease && isPublished(r) && compareVersions(r.tag_name, tag) > 0)
    .map((r) => r.tag_name.replace(/^v/, ""))
    .sort(compareVersions)
    .at(-1);
  const digest = release?.assets.find((a) => a.name.endsWith(".dmg"))?.digest ?? "";
  return {
    published: isPublished(release),
    newer: newer ?? "",
    dmg_sha256: /^sha256:([0-9a-f]{64})$/.exec(digest)?.[1] ?? "",
  };
}

async function main() {
  const args = process.argv.slice(2);
  const argOf = (name, fallback = null) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const tag = argOf("--tag");
  const repo = argOf("--repo", process.env.GITHUB_REPOSITORY ?? "adampeterhiggins/github-monitor");
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (!VERSION.test(tag ?? "") || !token) {
    console.error("usage: GH_TOKEN=… node scripts/release-state.mjs --tag vX.Y.Z [--wait seconds]");
    process.exit(2);
  }

  const get = async (route) => {
    const res = await fetch(`https://api.github.com/repos/${repo}${route}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub ${res.status} on ${route}: ${await res.text()}`);
    return res.json();
  };
  const read = async () => {
    // Fetched by tag as well, since an old version may be off the first page.
    const [release, listed] = await Promise.all([get(`/releases/tags/${tag}`), get("/releases?per_page=100")]);
    if (!listed) throw new Error(`Could not list the releases of ${repo}.`);
    return releaseState(tag, [...(release ? [release] : []), ...listed]);
  };

  const until = Date.now() + Number(argOf("--wait", "0")) * 1000;
  let state = await read();
  while (!state.published && Date.now() < until) {
    await new Promise((done) => setTimeout(done, 5000));
    state = await read();
  }
  for (const [key, value] of Object.entries(state)) console.log(`${key}=${value}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
