# GitHub Monitor

A native macOS app that gives you GitHub's **Insights** analytics across a whole
organisation — or several at once — instead of one repository at a time. Every page GitHub offers per repo
is here, with **repository turned into a filter** you slice by — plus a
**contributor filter**, which GitHub has no equivalent of.

Tauri v2 shell (real `.app`, WKWebView, ~10 MB) with analytics in TypeScript and local Git scanning in Rust.

## Install

```bash
brew install --cask adampeterhiggins/tap/github-monitor
```

The build is unsigned, so installing via Homebrew is the easy path — it skips the quarantine attribute. If you download the `.dmg` from a [release](https://github.com/adampeterhiggins/github-monitor/releases) directly instead, macOS will refuse to open it; either allow it in **System Settings → Privacy & Security** after the first failed launch, or run:

```bash
xattr -dr com.apple.quarantine "/Applications/GitHub Monitor.app"
```

## Setup

```bash
npm install
npm run tauri dev      # develop
npm run tauri build    # produce .app + .dmg in src-tauri/target/release/bundle (see below for worktrees)
```

### Working in worktrees

In a linked git worktree, builds go out of the worktree's way, so worktrees
stay small and can be deleted without losing anything
(`scripts/worktree-scratch.mjs` decides). Cargo's intermediate artifacts, the
gigabytes, go to `~/Library/Caches/github-monitor/cargo-build`, which every
worktree shares, so a new worktree reuses the dependencies another one already
compiled. The built app and bundles stay in the worktree under
`node_modules/.cache/github-monitor/target/`. T3 Code's automatic worktree
cleanup (**Settings → Storage**) skips any worktree holding ignored files other
than `node_modules`. For the same reason Tauri's `src-tauri/gen/schemas` is
committed, and the frontend builds into `node_modules/.cache/github-monitor/dist`
in every checkout rather than `dist/`.

Cargo reads this from `node_modules/.cache/github-monitor/cargo.toml`, which the
committed `.cargo/config.toml` includes when it exists, so `cargo` and
`npm run tauri` follow it as well as `make`. `npm install` and every `make`
write that file in a linked worktree and remove it anywhere else.

The main checkout and the release worktree keep `src-tauri/target`. Worktrees
building at once wait on each other for the shared cache's lock.
`make clean-shared` empties the cache when it has grown, and the next build
starts cold.

On first launch the app asks for a GitHub token. If you have the `gh` CLI
authenticated, **Import from gh CLI** lifts the token straight out of it; otherwise
paste a PAT. It is stored via `tauri-plugin-store` in the app's data directory.

Then choose one or more organisations or user accounts. Every page aggregates
across the selected repositories of all of them, and repository pickers show
`owner/name` once more than one owner is in play. Add or remove them later under
**Settings & sync → Organisations & users**; adding one lists its repositories
straight away, and removing one hides them while keeping their cached analytics
on disk. Your own account includes its private repositories; another user's
account lists only their public ones, since GitHub offers no more.

**Pause sync** on an organisation or user keeps it in the list and its cached
analytics in every page, but leaves it out of syncs, repository probes and
backfills. Use it for an owner the token can no longer read: a sync stops when
any owner's repositories cannot be listed, and pausing keeps the history
without removing the owner.

### Backup & restore

**Settings & sync → Backup & restore** saves everything the app holds to one
`.ghmbackup` file: a `VACUUM INTO` snapshot of the SQLite database (cached
analytics, traffic history GitHub no longer serves, line ownership history,
saved selections, contributor mappings) with a `backup_meta` table carrying the
organisation list, paused owners, signed-in login and every `github-monitor.*`
preference. The token goes in only when asked for. Cloned repositories under the
cache directory are left out; line ownership fetches them again when it next
syncs.

Restoring is offered there and on the first-run screen. The file is checked and
summarised before anything changes; confirming applies the settings, stages the
snapshot as `github-monitor.db.restore` and relaunches, and the app swaps it in
at startup before the database is opened. The replaced database is kept as
`github-monitor.db.before-restore`. A backup from a newer schema is refused.

### Token scopes

| Scope | Needed for |
|---|---|
| `repo` | private repository statistics |
| `read:org` | listing organisation repositories |
| push access per repo | **Traffic** only — GitHub's own requirement |
| `security_events` | Dependabot alerts (optional) |

A token without push access still works; Traffic simply stays empty for those repos
and the app says so rather than rendering blank charts.

## Pages

| Page | Source | Notes |
|---|---|---|
| Pulse | GraphQL PRs + issues | Derived — GitHub has no Pulse API. Adds size vs time-to-merge and open-PR age. |
| Contributors | `stats/contributors`, GraphQL commit history | Stacked breakdowns, daily commits and line counts, and an optional PR-only commit filter |
| Community | `community/profile` | Health score + checklist coverage matrix |
| Traffic | `traffic/*` | 14-day GitHub limit; accumulates locally, including referrer share |
| Commits | `stats/commit_activity`, `stats/contributors` | Day-level detail covers 52 weeks |
| Code frequency | `stats/code_frequency` | Additions/deletions around a zero baseline, and lines changed per person or repository |
| Punch card | `stats/punch_card` | **All-time only** — no date dimension exists |
| Dependency graph | `dependency-graph/sbom` + Dependabot alerts | Sharing, version drift, and open alerts joined to drift |
| Network | `branches`, `forks` | Branch/fork topology, not a commit graph |
| Forks | `forks` | |
| Actions usage | `actions/runs` | Wall-clock elapsed, not billable minutes |
| Actions performance | `actions/runs` | p50/p90/p99 duration, failure rates |
| Ownership | `contributor_weeks` | Bus factor, concentration over time, people × repositories matrix — no GitHub equivalent |
| Line ownership | Synced `git blame` snapshots | Org-wide surviving lines, history per person and repository, co-author credit and identity merging; incremental Git-backed sync |
| People | `contributor_weeks` + PRs | One person across the org, not across all of GitHub, or one repository and the people in it |
| Roster | `contributor_weeks` | Arrivals, last-seen, and repositories left cold |
| Scorecard | several | One ranked table joining concentration, health, alerts, open PRs, lead time, views |

## Letting agents use the app

Coding agents can read and drive the app from the command line or over
[MCP](https://modelcontextprotocol.io). Both are the app's own binary, so there is
nothing else to install. **Settings & sync → Agents** connects Claude Code and Codex
with a button each (through their own `mcp add`, for every project), installs the
command, and has the lines to copy for any other agent. Or from a terminal:

```bash
"/Applications/GitHub Monitor.app/Contents/MacOS/github-monitor" install
# puts github-monitor in ~/.local/bin and prints the claude / codex "mcp add" lines
```

```bash
github-monitor status                       # what is synced, the filters, a running sync
github-monitor page scorecard --period 3m   # any page's numbers, as JSON
github-monitor page contributors --repos 'my-org/api-*' --exclude-bots
github-monitor query "SELECT full_name, pushed_at FROM repos LIMIT 5"
github-monitor screenshot pulse --out pulse.png
github-monitor save-chart pulse             # the charts on a page
github-monitor save-chart pulse "Most active authors" authors.png
github-monitor filter --period 6m --people me
github-monitor settings contributors        # settings, their values and choices
github-monitor set contributors.shape line  # change one; prints what it was before
github-monitor set bot-patterns 'ci-*' --how add
github-monitor help                         # everything else, and help <command>
```

`github-monitor mcp` serves the same commands as MCP tools. They are defined once, in
`src/lib/agent/tools.json`, which the command line, the MCP server and the page's
argument checks all read.

Commands talk to the running app, and start it in the background if it isn't
running. `page` applies the app's own filters unless given others, and passing some
never changes what you see; `open`, `filter`, `screenshot <page>` and
`save-chart <page>` do move the window. All of it works while the window is hidden or covered, which is why
`tauri.conf.json` turns off `backgroundThrottling`: WebKit otherwise suspends a hidden
page, sometimes halfway through an answer. Repositories and people can be named, matched with `*`, or taken from a
saved selection (`saved:<name>`); `me` is your own login and `all` clears a filter.

**Settings.** Agents can read and change everything in Settings & sync and every
chart's options. `settings` and `set` cover the ones that are a value or a list, and
the rest have their own commands: `selections`, `mappings`, `colours`, `themes`,
`maintain` (unfinished syncs, updates, restart, clearing the cache), `backup` and
`restore`. A
change takes effect at once, as if made in the app. They are listed in
`src/lib/agent/settings.ts`, and `npm run test:agent` fails when the app stores a
preference that is missing from it.

**Moving to a new Mac.** An agent can carry everything over but the GitHub token:

```bash
github-monitor backup ~/Desktop/today.ghmbackup             # on the old Mac
brew install --cask adampeterhiggins/tap/github-monitor     # on the new one
app="/Applications/GitHub Monitor.app/Contents/MacOS/github-monitor"
"$app" restore ~/Desktop/today.ghmbackup                    # says what it holds; changes nothing
"$app" restore ~/Desktop/today.ghmbackup --confirm          # restores it and restarts the app
```

The app's window then asks for a token. A token already on the Mac is kept, even when
the backup carries one.

**What agents can't do:** see or change the GitHub token, or write to
the database with SQL (`query` opens it read-only, with a time limit). `sync` does spend
GitHub API budget. The app listens on a Unix socket, `agent.sock` in its data directory, that
only your own macOS user can open; there is no network port.
`GITHUB_MONITOR_SOCKET` moves the socket, for running a development build beside the
installed app.

## Line ownership

Line ownership is included in **Settings & sync → Sync now / Sync changes** by
default. It runs for the same selected repositories as the other analytics, and
likewise skips archived ones it has finished. **Full re-sync** rebuilds all selected
ownership snapshots, and **Resume** retries unfinished repositories.

The first sync downloads full Git history using the saved GitHub token. Subsequent
syncs fetch only missing Git objects and inspect the new default-branch head. Each
repository’s exact commit SHA, calculation/check timestamps, report, and per-file
attribution cache are saved together in one atomic SQLite upsert. The page reads
these saved results across the selected repositories, including after app restarts.
A failure or cancellation retains the previous complete snapshot and checkpoint.

Incremental calculation reuses untouched files, recalculates files touched by the
intervening history and removes deleted files. It examines every intervening commit,
not just the final tree diff: a change followed by a revert can restore identical
content with different attribution. Rewritten history, a missing/incompatible cache,
changes to `.mailmap`, and full re-sync trigger a complete calculation. New co-author
trailers are loaded only for commits not already cached. An unchanged head requires
no new blame work. Git transfers and blame run independently of the API sync queue.

The **Line ownership** page shows surviving-line credit across the selected
repositories, with Person/Email/Name grouping, the shared contributor selector and CSV/JSON export.
**Ownership over time** charts the lines owned on each day of history, and under it are
the same cards Contributors has: one per person or one per repository, switched with
*People / Repositories*, with a table of all of them below. Each gives the lines held at
the end of the period, the change since it began, the share of all selected lines, and
how many repositories or people are behind it. The cards follow the chart's reading,
period, shape and zoom, and can be split by repository or by person, put on a shared
scale, expanded, or opened out with *Numbers*. They start on their own scales, because
one large holding would flatten the rest. Someone who held no lines at any point in the
period has no card. A repository's figure counts a co-authored line once, so its people
can add up to more than it.
Ranked bars show the top owners and repository concentration. A people × repositories
heatmap switches between credited lines and share within each repository, with
expand controls, hover details and complete table alternatives. All charts use the
same grouping and contributor selection as the totals; co-author shares remain based on unique
surviving lines rather than being normalized into a 100% stack.
Identity merging happens across the entire selection before co-author credit is
counted, so connected aliases cannot credit the same line twice. Contributor
selections are shared with other pages and can be saved, searched or cleared.
**Deselect bots** uses the same built-in rules and saved patterns to remove detected
bots from the selection; it is not a separate filter. Names, email usernames and
aliases are checked, so a configured `claude` alias also identifies `Claude Fable 5`
when they share an email. GitHub noreply addresses link Git authors to their logins;
other authors remain selectable by name or email. Selection applies to every alias
before Person/Email/Name grouping, and changes take effect without re-syncing.
Each distinct selected co-author gets full credit, so shares can sum above 100%.
Lines with no selected authors leave the share base. Generated files, binary files,
symlinks and submodules are skipped, and attribution ignores whitespace-only edits.

Repository snapshots show the calculated commit and timestamp, including stale
saved results when a refresh fails. The period applies to Ownership over time and its
cards; everything else on the page describes the latest snapshot. The existing
**Ownership** page continues to measure commit concentration.

Managed bare clones live under the app’s cache directory in `line-ownership/`.
Credentials are passed only to the Git process, never stored in clone config.
Git must be installed; cancellation stops after the current Git operation. Clearing
the analytics cache clears ownership snapshots and forces a fresh calculation on
the next sync, while existing clones can be reused.

Run the native Git-fixture tests with
`cargo test --locked --manifest-path src-tauri/Cargo.toml --lib`.
`npm run test:line-ownership` tests sync integration, durable checkpoints, failure
recovery, org-wide aggregation and exports against a real SQLite database.

## Releasing and updating

Modelled on t3code's release flow — preflight resolves the version, build produces
artifacts, release publishes them, a final job updates the update manifest — but
implemented for Tauri rather than Electron, and **stable channel only**.

### One-time setup

The signing key is what the app uses to prove an update is genuinely yours; without
it, an update cannot be installed.

```bash
# 1. Generate a keypair (already done if .updater/ exists — it is gitignored)
npx tauri signer generate -w .updater/signing.key -p ""

# 2. Give CI the private key
gh secret set TAURI_SIGNING_PRIVATE_KEY < .updater/signing.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --body ""

# 3. Let CI update the Homebrew tap — create a fine-grained PAT with
#    contents:write on adampeterhiggins/homebrew-tap only, then:
gh secret set HOMEBREW_TAP_TOKEN --repo adampeterhiggins/github-monitor
```

The **public** key lives in `src-tauri/tauri.conf.json` and is committed — that is
what each build trusts. **Back up `.updater/signing.key`.** Lose it and existing
installs can never be updated again; they would need replacing by hand.

### Cutting a release

```bash
make release          # gate, bump if needed, check, commit, tag, push, watch CI, verify
make release-0.3.0    # release exactly 0.3.0
make release YES=1    # no prompts
make release PUSH=0   # rehearse: stops after tagging, pushes nothing
```

`make` on its own lists everything. `make doctor` checks the prerequisites (tooling,
the universal-build target, the signing key, the repo secret, git state) before you
find out the hard way.

The chain is: `npm run check` → version gate → bump → commit → tag → push →
follow the CI run → **verify the published manifest is actually installable**.
That last step reads the same URL the app polls, so a green CI run with a broken
manifest still fails.

| Knob | Effect |
|---|---|
| `FORCE=1` | skip the version gate (rebuild the same version) |
| `YES=1` | accept prompts; required in a non-interactive shell |
| `PUSH=0` | stop after tagging |
| `WATCH=0` | don't follow the CI run |

Other useful targets: `make version` (reports drift across the three files),
`make set-version-0.3.0`, `make app` (build and install into `/Applications`,
verifying the installed version), `make runs`, `make watch`
and `make verify-release`.

If CI is unavailable, `make release-local` does the whole release from your
machine, of the commit this checkout is on. Nothing newer is pulled from
origin, so pull first if you want the latest `main`. The commit must already be
on `main`, and it is built in a worktree of its own under
`~/Library/Caches/github-monitor/`, so this checkout is never touched and other
work in it carries on. There it runs the checks, bumps the patch version past
the latest tag, commits the bump on top of the commit and tags it, builds the
signed universal bundle, pushes the tag, publishes the GitHub release, writes
the manifest, updates the Homebrew tap and verifies the manifest. The bump
stays off `main`: only the tag points at it, so nothing is pushed to `main` and
PRs merging mid-release cannot get in the way. `REF=abc1234` releases another
merged commit instead, leaving out anything after it. `PUSH=0` stops after the
build. If a run stops partway, it prints a `REF=vX.Y.Z` to retry with.
`make local-release-0.3.0` releases an exact version in place, and
`make manifest-X.Y.Z` regenerates the manifest for an existing release.

The equivalent long-hand, if you prefer:

```bash
npm run release:prepare -- 0.2.0    # bumps package.json, tauri.conf.json, Cargo.toml
git commit -am "chore(release): 0.2.0"
git tag v0.2.0
git push origin main --tags
```

The workflow then builds a signed **universal** macOS bundle, publishes a GitHub
Release with the `.dmg`, `.app.tar.gz` and `.app.tar.gz.sig`, updates the
`github-monitor` cask in
[adampeterhiggins/homebrew-tap](https://github.com/adampeterhiggins/homebrew-tap),
and commits a `latest.json` to the `releases` branch. The running app picks it up
on its next check — 15 seconds after launch, then every 6 hours — or immediately
via **Settings → Updates → Check now**.

`workflow_dispatch` with a version input does the same thing without a local tag.

Preflight **fails deliberately** if `tauri.conf.json`'s version disagrees with the
tag. That mismatch is silent but nasty: the updater compares against the config
version, so the app would either re-offer a version it already runs or never offer
it at all.

### One version is published once

Pushing a tag starts the workflow, including the tag `make release-local`
pushes. Building the same version twice would replace files people are already
downloading, and the app's link to the old ones would return a 404. So:

- **the workflow skips a version that is already published** with all its files.
  It asks before building, and again before publishing. If `release-local` fails
  after pushing its tag, the workflow finds nothing published and does the
  release itself;
- **`make release-local` keeps the files** of a version that is already published;
- **an older version never takes over from a newer one.** A slow run for 0.2.37
  that ends after 0.2.38 is out still publishes its own files, but the update
  manifest, Homebrew and the "Latest" badge stay on 0.2.38.

To rebuild a published version, delete its release first, or pass `FORCE=1` to
`make`. `FORCE=1` is also how `make manifest-X.Y.Z` points updates back to an
older version. The checks are in `scripts/release-state.mjs`.

### How updates reach the app

The repository is public, so the updater works anonymously — the check sends no
credentials at all. The manifest is `latest.json` on the `releases` branch (a
stable URL, unlike per-release asset ids), and points the download at the asset's
`api.github.com` URL, which honours `Accept: application/octet-stream`.

The app reads the manifest through GitHub's contents API, which is at most a
minute behind. Without a sign-in that allows 60 requests an hour from one
address, so if it refuses, the app reads `raw.githubusercontent.com` instead. If
a download has gone by the time you install it, the app reads the manifest again
and uses the new link.

**`raw.githubusercontent.com` caches** for up to five minutes, so a freshly
published manifest is not served there immediately. Measured on the v0.1.1
release: **182 seconds** between the commit landing on the `releases` branch and
raw serving it. That means:

- versions up to 0.2.38, which only read raw, will not offer a new release for a
  few minutes after the run goes green;
- **verification must not gate on raw**, or every release would look broken. Both
  the workflow and `make verify-release` check the `releases` branch through the
  contents API, which is authoritative about what was committed, and report raw's
  state for information only.

### Why no nightly channel

t3code ships stable and nightly. Tauri's JS updater API cannot switch endpoints at
runtime and there is no `{{channel}}` template variable, so a user-selectable
channel needs a custom Rust command wrapping `updater_builder().endpoints(…)`.
Stable-only keeps the whole implementation in TypeScript. Adding nightly later
means: a scheduled trigger, a second `nightly.json`, and that Rust command.

### Saved selections

Groups of repositories or contributors can be named and reused. Save from either
filter dropdown ("Save current selection…") or from **Settings → Saved
selections**, which is also where you rename them, overwrite one with whatever is
currently selected, apply, or delete.

They live in SQLite rather than the settings store, for two reasons: a repository
selection is a list of ids that only mean anything alongside the `repos` table, and
`clearAnalytics` deliberately skips the table so wiping the cache never destroys
something you authored. There is a test asserting exactly that.

Repository selections store ids, so one referencing a repository that has since
been deleted shows a **stale** count in Settings and those entries are skipped when
applied — rather than the selection quietly shrinking each time. Contributor
selections store logins and are unaffected.

## Timeline views

Modelled on fd-manager's fieldwork timeline. The Contributors chart — and every
contributor card, which follows the same controls — offers:

| Control | Options |
|---|---|
| Shape | Bars · Area · Line |
| Reading | Cumulative · Each period |
| Period | Day · Week · Month · Quarter |
| Break down | None · By contributor · By repository |
| Stacking | Stacked · Overlaid (when broken down) |

**Day** works for every metric. It reads the default branch's commit history
over GraphQL rather than the weekly stats: each commit's additions and
deletions are credited in full to the git author and every co-author, which is
how `stats/contributors` credits them, so seven days add up to that week.
A database from before line counts were stored catches up by itself: the next
sync that reads commits walks each outdated repository's whole history once,
then goes back to incremental fetches. **Backfill daily commits** does the same
straight away, for just the repositories that need it.

Enable **PR commits only** to exclude direct commits from the timeline,
contributor totals and rankings, and repository chart splits, for every
contribution metric. This works with every period and reading. The filter uses GitHub's
[`Commit.associatedPullRequests`](https://docs.github.com/en/graphql/reference/commits)
field on default-branch history, including commits introduced by squash merges.
It counts credited commits (including co-authors), rather than distinct PRs.
Additions, deletions and net lines count only those commits' lines, and so
does each card's **Numbers** breakdown by repository.

The same **PR commits only** setting applies on **Commits**, **Code frequency**
and **People**, which switch from the weekly stats to the daily commit history
while it is on. Weeks still run Sunday to Saturday, so they line up with the
unfiltered views. On Commits, *Commits by day of week* then follows the
contributor filter too and is not limited to the last 52 weeks. On Code
frequency, a co-authored commit's lines count once unless the contributor filter
splits them by person; commits GitHub could not attribute to an account are not
in the history, so totals can sit below the unfiltered view. On People, merge
times and PR counts are unchanged, since they already describe pull requests.
**Ownership** keeps counting every commit: concentration measures how widely
knowledge of the code is spread, and direct commits are part of that.

Existing caches need **Backfill daily commits**, offered on Contributors and in
Settings & sync. It re-reads the full default branch for repositories with an old
commit-log format without repeating other endpoints. Cancelled or failed
repositories remain eligible to retry. Until refreshed, unknown associations
remain visible in the unfiltered view and are excluded from PR-only counts.
Normal incremental syncs record associations for new commits but do not mark old
history as backfilled.

The legend is clickable: the first click isolates a series, further clicks add or
remove, and clearing the last one returns to showing everything. Hovering gives a
crosshair readout of every visible series at that point, totalled.

Two deliberate details. Fill opacity differs by mode — stacked bands do not
overlap so the fill *is* the encoding and reads solid, whereas overlaid series do
overlap, so there the 2px stroke carries identity and the fill is only a wash that
would otherwise hide what sits behind it. And a cumulative card drops the shared y
scale, because accumulated totals differ by an order of magnitude between the top
and bottom of the list and a shared ceiling would flatten everyone but the leader.

Roll-up and accumulation are applied last, so they compose with every breakdown
rather than each view needing its own path. Both are pure functions in
`lib/agg/series.ts` and tested directly: the failure modes — a cumulative series
that dips, a roll-up that loses a bucket or misplaces a month boundary — all still
draw a plausible curve.

## Numbers and the period

Totals, rankings, tables and lists always describe the selected period, and any zoom on
top of it, whatever the chart beside them is doing. An all-time figure only appears next
to the period's own, and says so. Counts from the daily log (*Per day*, or *PR commits
only*) cover exactly the period's days. GitHub's own stats come in whole weeks, so
otherwise the weeks a period starts and ends in count whole.

Running totals, trends and changes carry on from all earlier history, so a running total
does not restart at zero when you shorten the period. **Start running totals from this
period**, in the period menu, turns that off. It moves the lines, not the numbers.

**Hide inactive**, on Contributors and People, leaves out people and repositories with
nothing in the period. It is on to begin with, and one choice for both pages. In a split
running total their earlier work moves into **Other**, so the height of the whole stays
right. Turn it off to list the quiet ones too, after everyone else.

## Breakdowns

The cards on Contributors are one per person, or one per repository: *People /
Repositories* above the grid switches the cards and the table under them, and leaves
the org-wide chart alone. The two sides read the same rows, so they add up to the same
total. The same switch is wherever a view can be read either way, and each place
remembers its own choice:

| Page | What switches |
|---|---|
| Contributors | The cards and the table |
| Commits | The ranking and the totals table |
| Code frequency | Lines changed. Repositories add up to the chart above; people can exceed it, as co-authors each get full credit |
| Ownership | Commit share, and the concentration table |
| Line ownership | The cards and their table, top owners or largest repositories, and concentration |
| People | The list: one person's repositories, or one repository's people |

The org-wide chart on Contributors can be split **by contributor** or **by
repository** via *Break down*, and **all** the cards can be split at once via the
control above the grid: a person's *by repository*, a repository's *by person*. Both
are stacked columns over the same weekly buckets, and both follow the range
slider, so zooming rescopes the split too.

When only one person (or one repository) is behind every card, as when you filter to
yourself, a split has nothing to separate. The cards then draw in their own colours, the
ones they wear in the org-wide chart, rather than all in that one person's.

The card split is one control rather than one per card, and it is served by a
single query grouped by (contributor, repository, week) — per-card fetching would
mean a couple of dozen round trips to answer one question.

The largest contributors or repositories are drawn on their own — eight unless you
change *Show* — and the rest fold into a single muted **Other** band, which is honest
about being an aggregate rather than posing as a category. "Largest" means in the
selected period; *Numbers and the period* above says what happens to whoever was quiet
in it. The fold is total-preserving: `buildStacks` is tested to conserve the sum, to
emit a row for weeks with no data so the axis has no holes, and to break ties
deterministically so bands do not swap places between renders.

Every repository, person and referrer has **a colour of its own**, the same in every
chart and under every filter and period. Colours are handed out busiest first, saved
in the database (so a backup carries them, and clearing the cache keeps them) and
never change on their own. Click a legend swatch to choose a different one, or to add
one to the palette. With more entities than colours some share: a busy one is paired
with a quiet one rather than with its rival, and stacked bars keep a hairline between
segments.

**Colours** in a chart's Customise panel, or **Settings → Chart colours**, changes that
for every chart:

| Mode | What it does |
|---|---|
| Fixed | One colour per repository or person, everywhere. Some may share. The default |
| No repeats | The same, but where two in a chart share, the smaller borrows a free colour |
| By order | Colours follow the legend: the largest takes the first in the palette |

A colour you chose for something is worn in every mode. The settings page also edits
the palette itself: add, change, reorder and remove colours, each with a light and a
dark version. It says when one is hard to tell from another, with normal vision or a
colour vision deficiency, and suggests the ones furthest from the rest. Removing a
colour gives whatever wore it another; nothing else moves.

## Filters

**Repository.** Curate the set in **Settings → Repositories** (a checkbox list with
per-repo commit counts), or change it quickly from the dropdown on any page. Both
write the same persisted selection. Presets: select all, clear, active in the last
12 months, has any activity, and **"Repositories I've committed in"** — which reads
your own commits out of the local cache, so it is instant and costs no API quota.
It needs a sync to have run first, and says so when it hasn't.

**Contributor.** Narrows pages to specific people. Because the underlying data
varies, each page declares what it can honour rather than pretending:

| Support | Pages | Why |
|---|---|---|
| Full | Contributors, Code frequency, Pulse, Ownership, People, Roster | Per-contributor data exists |
| Partial | Commits, Forks | See below |
| Not available | Punch card, Traffic, Community, Dependency graph, Network, Actions × 2, Scorecard | GitHub supplies no per-contributor breakdown |

On **Commits**, everything respects the filter except *Commits by day of week*,
which comes from `stats/commit_activity` — day totals with no contributor
dimension. On **Forks**, a login matches the *fork owner*, which is a different
notion from a contributor. On **Scorecard**, the filter is off because the row
joins traffic, community health and alerts, which have no person dimension. Where the filter cannot apply, the control is visibly
disabled with the reason; a filter that silently changed nothing would be worse
than none.

Note the deliberate asymmetry: **no repositories selected means no data**, whereas
**no contributors selected means everyone**. Repositories are an explicit opt-in
list; the contributor filter is a narrowing applied on top, so its empty state has
to mean unfiltered or every page would start blank.

Code frequency switches source when filtered: unfiltered it uses GitHub's repo-wide
`code_frequency` series, filtered it uses `contributor_weeks`, the only table with
per-person line counts. Filtered totals can therefore sit slightly below unfiltered
ones, since the former only counts work GitHub could attribute to an account. The
page says which source is in use.

## How it works, and what to know about the numbers

**The `stats/*` endpoints are lazily computed.** A cold repository answers
`202 Accepted` with an empty body while GitHub builds the statistics in the
background, then returns `200` with data on a later request. Verified against
`focaldata`: of eight repositories probed cold, seven returned 202 and filled in on
retry. A single request is therefore never enough.

The sync exploits this rather than fighting it:

1. **Warm pass** — one request per repository/endpoint, without waiting. GitHub
   starts ~80 background jobs concurrently.
2. **Concurrent work queues** — computed statistics, ordinary REST endpoints and
   Pulse all advance through one six-request client limit. Statistics are checked
   in fair rounds: every pending endpoint gets one poll before any gets another,
   and no worker slot is held while an endpoint backs off.

This lets traffic, Actions, dependencies, pull requests and issues fill the gaps
while GitHub computes statistics. Polling each repository to completion in turn
would serialise all that waiting; merely raising the HTTP limit would invite
GitHub's secondary rate limiting instead.

### Incremental sync and resuming interrupted work

Every (repository, endpoint) pair's outcome is written to `sync_state` as it
completes — including when a run is cancelled — so an interrupted sync leaves an
accurate record of how far it got. The same record contains each endpoint's last
successful fetch, so normal refreshes do not start from scratch. **Settings →
Sync** offers:

- **Resume (N)** — fetches only the outstanding items and leaves finished work
  alone. Shown only when there is both finished and unfinished work, with a
  breakdown of what the N is made of.
- **Sync changes** — the normal refresh. Actions, pull requests and issues start
  from their own last-successful checkpoint (with a small overlap so boundary
  events cannot be missed). Commit statistics and repository snapshots are only
  downloaded for repositories changed since that endpoint last succeeded. An
  archived repository is read-only, so once an endpoint has finished for it that
  endpoint is skipped. A repository archived since its last sync gets one final
  refresh, except for data only a push can change (commit statistics, commits,
  branches, dependencies and line ownership), and unfinished or outdated data is
  still completed. Tick **Include archived repositories** (off by default) to
  refresh them like any other.
- **Full re-sync** — explicitly ignores every checkpoint and re-fetches everything.
  This is mainly for recovery and for changed token permissions.

**Pull requests, issues and Actions runs are read all the way back.** A repository's
first sync walks each list newest first, with no limit on age or number, and stores
every page as it arrives along with its place. `history_state` records when the walk
reaches the end; until then the repository counts as unfinished, however the sync
ended. One that was cancelled or failed continues from the place it had reached,
after fetching whatever changed in the meantime. The checkpoint is the time reading
began, so a change made during a long walk arrives with the next sync.

GitHub allows 5,000 requests an hour, counted separately for pull requests and issues
(GraphQL) and Actions (REST), and each returns at most 100 records. A sync that runs
out waits for the reset. A repository with hundreds of thousands of runs takes
thousands of requests the first time and again on a full re-sync, but can be
cancelled and continued.

GitHub deletes old workflow runs, so Actions history starts with the oldest it still
has. Runs already stored are kept after GitHub drops them. A run that was still going
is fetched again by the next sync, but one that finished and was re-run later is not:
its list cannot be read by update time.

Older versions stopped at a year, or at 2,000 pull requests or 300 runs, and still
called the repository finished. Nothing they stored says where that happened, so after
upgrading every repository is listed under **Incomplete data** until its history has
been read once. The next **Sync changes** does that for the selected repositories,
finished archived ones included. The backfill button, offered in Settings & sync and
on the pages that show this data, does only that.

Traffic is the intentional exception: GitHub only retains its rolling 14-day
window, so it is sampled every time (except for finished archived repositories). Once a
repository's history is complete, its pull requests and issues are read by update time
rather than creation time, so an older item that was merged, closed or commented on
after the previous sync is refreshed without walking the history again. Endpoints which GitHub only exposes as aggregate snapshots still return a
complete payload when their repository has changed, but unchanged repositories no
longer incur those downloads.

What counts as finished:

| Status | Resume | Why |
|---|---|---|
| `ok` | skip | got the data |
| `empty` | skip | a repository with no commits still has none |
| `forbidden` | skip | no access will not change without a new token |
| `pending` | **retry** | GitHub was still computing, or a history was cut short |
| `error` | **retry** | transient failures are the common case |
| *(no record)* | **attempt** | new repository, or a run that stopped early |

Because `forbidden` is treated as finished, **run a full re-sync after changing
the token** — both resume and incremental sync keep skipping repositories the old
token could not read.

The resume and refresh decisions are exported as small pure functions and tested
directly. Skipping something that had not actually finished is the one way this
feature could quietly lose data, so it is worth isolating. The per-endpoint poll budget is 7 minutes because a
very active repository (`focaldata/orchestra`) was observed returning 202
continuously for over 20 minutes — constant bot pushes appear to keep invalidating
GitHub's cache. Such repositories land in `pending` and are retried; **Settings →
Incomplete data** lists them.

### Why there is no commit-history fallback

An obvious workaround for a perpetually-202 repository is to aggregate commits
directly from GraphQL history instead. That was tried and **deliberately rejected**:
aggregating `orchestra`'s default branch over the same window produced materially
different figures from the website — `claude` (282 commits) and `cursoragent` (179)
did not appear in the branch history at all, and `adampeterhiggins` came out at 134
against the website's 247. Whatever attribution `stats/contributors` applies, a
commit walk does not reproduce it.

Since the whole point is parity with GitHub, a fallback that silently disagrees is
worse than an honest "still computing". The `stats/*` endpoints stay the single
source of truth for commit analytics.

Everything lands in SQLite (`github-monitor.db`) because ~80 repositories is far
too many round trips to make per page view, and because **traffic data expires from
GitHub after 14 days** — the local table is the only way to build longer history.

### Caveats worth knowing

- Commit/contributor figures cover the **default branch and exclude merge
  commits** — GitHub's definition, inherited by using its endpoints.
- `stats/contributors` caps at **100 contributors per repository**.
- Contributors are shown by **raw login**: no bot classification, no alias merging.
  `claude`, `claude[bot]` and `cursoragent` therefore appear as separate
  contributors alongside humans, exactly as GitHub reports them.
- **Pulse definitions are ours**, not GitHub's: "merged" counts PRs whose merge fell
  inside the period regardless of when they opened.
- Actions durations are **wall-clock**, not billable minutes (GitHub rounds up per
  job and multiplies by runner type). The sync caps at 3 pages of runs per repo, so
  very busy repositories may be undercounted — the page says so.
- Punch card has **no date dimension** in GitHub's API, so that page ignores the
  period filter and says so.

## Why there are no database transactions

`tauri-plugin-sql` connects with sqlx's `Pool::connect`, whose default is
**`max_connections = 10`**. Every `db.execute()` borrows an arbitrary connection, so
a transaction opened by `execute("BEGIN")` is invisible to the next call if it lands
elsewhere. Issuing `BEGIN`/`COMMIT` as separate calls produced two failures under
concurrent sync:

- `cannot start a transaction within a transaction` — two `BEGIN`s on one connection
- `cannot commit - no transaction is active` — `COMMIT` on a connection that never saw the `BEGIN`

Multi-statement atomicity therefore isn't available. Instead each write is a single
statement (`bulkInsert` batches many rows into one multi-row `INSERT` for exactly
this reason), and delete-then-repopulate pairs run under `withWriteLock` so they
stay adjacent and concurrent writers don't interleave. A failed write is recorded in
`sync_state` and retried. `scripts/test-queries.mjs` asserts no query emits
`BEGIN`/`COMMIT`/`ROLLBACK`, so the class of bug cannot come back unnoticed.

## Testing

```bash
npm run check   # typecheck + query tests
```

`npm run test:queries` runs the real query functions against a real SQLite database
built from the real schema, via Node's built-in `node:sqlite`. No GitHub access and
no Tauri runtime: `queries.ts` only type-imports the SQL plugin, so it can be
bundled and driven with a thin adapter.

This exists because two classes of bug are invisible to `tsc`, and both have already
been caught by it:

- a schema statement severed by a semicolon **inside a comment**, which meant the
  `code_frequency` table silently failed to be created;
- `listContributors` splitting one person across two rows when login casing differed,
  while the filter matched both case-insensitively.

`npm run test:agent` does the same for what agents read: every page, the filters they
can pass, and that `tools.json` offers exactly the pages the app has. The command line,
the MCP server and the read-only SQL are covered by `cargo test`.

```bash
GH_TOKEN=$(gh auth token) npm run verify:aggregation -- focaldata/fd-core-respondent
```

GitHub returns a `total` per contributor alongside the weekly buckets, so it will
grade our arithmetic for us. The script checks four things, and a wrong bucketing
convention (off-by-one week, local time instead of UTC, Monday instead of Sunday)
fails the first two:

| Check | Result on `fd-core-respondent` |
|---|---|
| Week keys align to Sunday 00:00 UTC | 1,216 buckets, 0 misaligned |
| `sum(weeks[].c)` equals GitHub's `total` | 16/16 contributors agree |
| Dropping all-zero weeks is lossless | 227 kept, 989 pruned — 81% saved, 0 lost |
| A date window partitions totals exactly | 407 + 303 = 710 |

Exact card-for-card comparison against the website was attempted on
`focaldata/orchestra` but could not be completed: that repository returned 202
continuously for over 20 minutes, so GitHub never served the numbers to compare
against. The checks above verify the aggregation itself; parity of the underlying
figures follows from using the same endpoint the website does.

## Architecture

```
src/
  lib/
    github/client.ts     202 polling, rate + secondary limits, ETags, pagination
    github/endpoints.ts  typed endpoint wrappers
    db/schema.ts         SQLite DDL
    db/queries.ts        aggregation in SQL, always scoped by repo id list
    ingest/sync.ts       warm -> collect -> extras -> pulse orchestrator
    ingest/pulse.ts      GraphQL PR/issue ingestion
    agent/               what agents can ask for (the Rust half is src-tauri/src/agent)
    agg/weeks.ts         week bucketing (Sunday 00:00 UTC, matching GitHub)
    viz/palette.ts       validated series palette, light + dark
  components/
    charts.tsx           chart primitives with fixed mark specs
    ui.tsx               surfaces, tables, stat tiles, chart/table toggle
    RepoFilter.tsx       the multi-select that makes this org-wide
  pages/                 one per Insights page, plus Ownership, People, Roster, Scorecard
```

Aggregation happens in SQL, not JavaScript — summing ~300k weekly rows in the
renderer per page view would be needlessly slow. Weekly rows where every measure is
zero are dropped on write, since GitHub pads its series with empty weeks.

### Charts

**Saving one.** The arrow at the top of a chart's card saves it as a PNG, at twice its
size on screen, with its title and legend and without its controls. An expanded chart
saves at its expanded size. `src/lib/chartImage.ts` draws a copy of the card rather than
photographing the window, so a chart scrolled partly out of view comes out whole. Agents
use the same code through `save-chart`.

Colors come from palettes validated with a CVD/contrast checker rather than picked by
eye, and there are two. Fixed measures (opened and merged, views and clones) use eight
slots checked between neighbours: adjacent-pair worst CVD ΔE 9.1 light / 8.4 dark,
normal-vision ΔE 19.6 / 19.3. Repositories and people start with 24 checked on every pair,
since any two can touch: worst normal-vision ΔE 11.8 light / 10.3 dark, worst CVD ΔE
5.5 / 4.7. That many cannot all clear the CVD target of 8, and some light slots sit
below 3:1 contrast, which obligates a relief channel — so the legend and tooltip name
every series and **every chart ships a table view** via the Chart/Table toggle. Dark
mode is a separately selected palette, not a lightness flip.

## License

[MIT](LICENSE)
