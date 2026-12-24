# pairrun

See what a pull request changes when your app actually runs.

On every pull request, pairrun runs your app's real user flows on the base branch and on the PR, side by side on the same machine. It compares page speed, network calls, errors, database queries and memory, and posts one comment naming the line that caused each problem.

**Status:** it works end to end on GitHub ([demo pull requests](https://github.com/abhinav077/pairrun-playground/pulls)). In a study that compared one app (umami) with itself on GitHub's machines, using pairrun 1.1.0, 1 of 1,158 runs got a false block ([numbers and raw data](https://github.com/abhinav077/pairrun-aa-study/blob/data/REPORT.md)). Your app may be noisier, so pairrun starts warn-only.

## Quick start

```bash
npx pairrun init      # writes pairrun.yml, six workflow files and a starter flow
npx pairrun doctor    # optional: checks the setup and tries a run here
```

Commit the new files and open a pull request. The first PR gets a quick result and a comment within a few minutes; from the next PR on, every PR gets the full comparison. [Getting started](guide/getting-started.md) walks through it, including how to write a real flow.

**No config file?** pairrun also works without `pairrun.yml`: it works a setup out from your app's files, opens up to 5 pages and counts requests, errors and queries. [Trying it without a config file](guide/getting-started.md#trying-it-without-a-config-file) shows the two workflow files that takes.

## What it checks

- **Page speed** (LCP, FCP, TTFB, CLS, CPU time) with paired statistics: a regression must be clearly beyond the noise, and a "pass" means the change is provably small, not just "nothing found".
- **Requests and errors** per flow step: new and duplicate requests, N+1 API calls, bigger downloads, large render-blocking files, lost caching, new console errors and exceptions.
- **Database queries** (Postgres): more queries, N+1 queries and slower queries per step, with the line of your code that sent them (Node apps on `pg`); a query that lost its index shows as a full scan in Postgres's plan.
- **Server spans** (OpenTelemetry): N+1 queries in other databases (MySQL, SQLite, MongoDB, Redis…) and N+1 calls from your server to other services. Node apps need no setup, except for MongoDB; apps in other languages send their usual OpenTelemetry traces.
- **Memory** that grows each time a flow repeats, in the browser and on a Node server, with the function that allocated what stayed and what holds it.
- **The function that got slower** when CPU time grows, from V8's CPU profiles in the browser and on a Node server; in other languages, the request handler that got slower, from the app's own OpenTelemetry spans.
- **Under load** (optional, `load: on`): the API calls your flows' pages made, sent by 8 connections at once, base and PR taking turns. It warns when the PR is slower under load or fails more requests, the kind of problem one user never sees.
- **The cause:** the changed line behind each problem, from stack traces, source maps and coverage, or the package a dependency update bumped.
- **The commit** (when you ask): `/pairrun bisect` finds which commit of the PR introduced each regression, by measuring a few of them.

The result is a PR comment and a `pairrun` status, plus the run's summary page, notes on the changed lines, and `pairrun-report.html` with a chart of every run. [How pairrun measures](guide/how-it-measures.md) explains each check.

## Commands

| Command                                            | What it does                                                                                                                                                    |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pairrun init`                                     | Sets pairrun up: works out how your app builds and starts, writes `pairrun.yml`, the workflows and a starter flow. `--from-lhci` reuses a Lighthouse CI config. |
| `pairrun doctor`                                   | Checks the setup and tries a run of your working tree. Every problem has a [code and a fix](guide/errors.md).                                                   |
| `pairrun compare --base main`                      | Builds and compares two commits here, like the GitHub run. `--quick` for counts only, `--json` for scripts.                                                     |
| `pairrun compare --base-url … --pr-url … --flow …` | Compares two running copies of an app, like two preview deploys.                                                                                                |
| `pairrun bisect --base main`                       | Finds the commit that introduced a regression, by measuring a few of the PR's commits. `--from <result>` starts from a result you already have.                 |
| `pairrun calibrate-report <folder>`                | How noisy each metric is, from A/A runs. `--write` puts the calibration into `pairrun.yml`; `calibrate-check` says when it needs redoing.                       |
| `pairrun dismissals`                               | How often each kind of problem was dismissed with `/pairrun dismiss` on recent PRs (`--repo`, `--prs`, `--bot-login`, `--json`).                                |
| `pairrun mcp`                                      | Lets an AI coding agent run pairrun: an MCP server with quick, compare, doctor and last-result tools ([AI agents](guide/agents.md)).                            |
| `pairrun uninstall`                                | Removes the files and the required `pairrun` check.                                                                                                             |

Exit codes: 0 pass or warnings, 1 blocking regression, 2 inconclusive, 3 pairrun error, 4 setup problem, 130 stopped. Local runs need Node 22.18+, Chrome, and Docker when the app or its database runs in Compose.

## pairrun.yml

```yaml
version: 1
app:
  build: npm ci && npm run build
  start: npm start # must listen on $PORT
  ready: /healthz # polled until it answers 200
  services: docker-compose.db.yml # backing services only (the database)
  seed: npm run seed
  database:
    service: db # Postgres 15+, MySQL or MariaDB
flows:
  - perf/checkout.spec.ts # plain Playwright tests; each test.step is measured
  - url: /pricing # or a single page
auth:
  setup: perf/login.setup.ts # logs in once per side
blocking: off # warn-only until you've measured the noise
```

To run the whole app with Docker Compose, use `compose: docker-compose.yml`, `service: web` and `port: 3000` instead of `build`, `start` and `services`. Editors autocomplete every key from [the JSON Schema](schema/pairrun.schema.json); `init` adds the line that links it. The [example shop's file](examples/shop/pairrun.yml) is a complete one.

A few settings for apps with more moving parts:

```yaml
app:
  # The seed runs once the app answers, with the same $PORT, so it can fill the app through
  # its own API: curl -X POST localhost:$PORT/api/...
  seed: node scripts/seed.mjs
  # The app's SQLite file, if it has one: put back before every run, like a database service.
  sqlite: data/app.sqlite3
  # The app's database is put back before every run. Other services keep their state unless you
  # give them a command, run in their container before every run:
  reset:
    redis: redis-cli FLUSHALL
  # More rows, so slow queries show: the seed gets PAIRRUN_SEED_SCALE=200 and decides what it means.
  seed_scale: 200
# If your Playwright config sets testIdAttribute, say the same here (init copies it):
test_id_attribute: data-test
```

- **`app.otel: false`** turns off pairrun's OpenTelemetry receiver and the spans its Node preload makes (see [How pairrun measures](guide/how-it-measures.md#server-spans-opentelemetry)).
- **`app.seed_scale`** passes a number to the seed so it can make more rows; **`app.database.explain: false`** stops pairrun reading Postgres's query plans (see [How pairrun measures](guide/how-it-measures.md#slower-queries-and-query-plans)).
- **`app.query_source: off`** stops pairrun adding its query-source file to the app's `NODE_OPTIONS` (it names the line that sent each database query; see [How pairrun measures](guide/how-it-measures.md#database-queries)).
- **`app.reset`** runs while the app is paused, after the database reset. If login sessions live in that service, delete only what a run changes (cache keys, queues), or the saved login stops working.
- **`load: on`** adds a load run after the others (see [How pairrun measures](guide/how-it-measures.md#under-load)). It only warns. `load: { connections: 16, seconds: 5, pairs: 8, writes: false }` changes its settings; `writes: true` loads POST, PUT, PATCH and DELETE calls too, so only use it when repeating them is harmless.
- **`network.third_party: replay`** replays other sites instead of blocking them: their answers are recorded once in the warm-up runs and served to both sides, so a PR that adds a third-party script shows what it costs (see [How pairrun measures](guide/how-it-measures.md#other-sites)).
- **`run: { bisect: auto }`** looks for the commit behind every regression, in the same job, without anyone asking ([Which commit did it](guide/how-it-measures.md#which-commit-did-it)). It takes more runner minutes, so the default is `on-request`. With several `machines`, ask with `/pairrun bisect` instead.
- **The saved login** (`auth.setup`) keeps cookies, localStorage and IndexedDB, and every run starts from it. Data in the browser's private file system (OPFS) can't be saved: pairrun says so after logging in, and the flows must set that data up themselves.

More on each of these, and on which `pairrun.yml` a pull request uses: [Settings for real apps](guide/real-apps.md).

## On GitHub

pairrun runs as three workflows on pull requests, plus three on your default branch:

- **measure** (on every pull request) runs your flows on the PR's merge base and on the PR, alternating on one GitHub machine. It writes the full result to the run's summary page, puts a note on each changed line that caused a problem, and uploads the raw files (samples, traces, network files, screenshots) as the `pairrun-results` artifact. It runs the PR's code, so on fork PRs it only gets a read-only token.
- **report** (when measure finishes) runs from your default branch and never runs the PR's code. It writes one comment on the PR and sets the `pairrun` commit status. It works for fork PRs too.
- **command** (when someone comments on a PR) answers `/pairrun` commands: dismiss a problem, measure again with every flow, or find the commit behind a regression. It runs from your default branch, never runs the PR's code, and only acts for people with write access. See [Talking to pairrun on the PR](#talking-to-pairrun-on-the-pr).
- **calibrate** (weekly, and when `pairrun.yml` or a flow changes on the default branch) measures how noisy your app is and opens a PR that writes it into `pairrun.yml`. See [Warn-only, then blocking](#warn-only-then-blocking).
- **warm** (on every push to the default branch) builds that commit and records which of your files each flow loads, so PRs build only their own side and run only the flows they reach. See [Faster PRs](#faster-prs).
- **trend** (every Monday) compares your last release with the default branch, every flow, and writes the result to one tracking issue. See [Slow creep across PRs](#slow-creep-across-prs).

`pairrun init` writes the six files into `.github/workflows/`. They call pairrun's own reusable workflows:

```yaml
# .github/workflows/pairrun-measure.yml
name: pairrun measure
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  workflow_dispatch:
    inputs:
      mode:
        description: 'aa: compare this commit with itself, to measure noise'
        type: choice
        options: [aa]
permissions:
  contents: read
  # Only used on the PR that adds pairrun, which posts its own comment.
  pull-requests: write
  statuses: write
concurrency:
  group: pairrun-${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: true
jobs:
  measure:
    uses: abhinav077/pairrun/.github/workflows/measure.yml@v1
    with:
      mode: ${{ inputs.mode }}
    secrets: inherit
```

```yaml
# .github/workflows/pairrun-report.yml
name: pairrun report
on:
  workflow_run:
    workflows: [pairrun measure]
    types: [completed]
permissions:
  pull-requests: write
  statuses: write
  actions: read
  contents: read
  # Reads the weekly release check's tracking issue for the comment (pairrun-trend.yml).
  issues: read
concurrency:
  group: pairrun-report-${{ github.event.workflow_run.head_repository.full_name }}-${{ github.event.workflow_run.head_branch }}
jobs:
  report:
    uses: abhinav077/pairrun/.github/workflows/report.yml@v1
```

```yaml
# .github/workflows/pairrun-calibrate.yml
# Measures how much your app's numbers move when nothing changes, and opens a PR
# that writes it into pairrun.yml. Runs the 20 comparisons only when needed.
name: pairrun calibrate
on:
  schedule:
    - cron: '17 3 * * 1' # Mondays: recalibrates only if the calibration is old
  push:
    paths: ['pairrun.yml', 'perf/**']
  workflow_dispatch:
    inputs:
      force:
        description: Calibrate even if the current calibration still fits
        type: boolean
        default: false
permissions:
  contents: write
  pull-requests: write
  statuses: write
concurrency:
  group: pairrun-calibrate
jobs:
  calibrate:
    # Pushes count only on the default branch.
    if: github.event_name != 'push' || github.ref_name == github.event.repository.default_branch
    uses: abhinav077/pairrun/.github/workflows/calibrate.yml@v1
    with:
      force: ${{ inputs.force || false }}
    secrets: inherit
```

```yaml
# .github/workflows/pairrun-warm.yml
# Gets each new commit of your default branch ready for pairrun: builds it and
# records which files each flow loads, so PRs build less and run fewer flows.
name: pairrun warm
on:
  push:
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: pairrun-warm
jobs:
  warm:
    # Only the default branch: its caches are the ones every PR can read.
    if: github.ref_name == github.event.repository.default_branch
    uses: abhinav077/pairrun/.github/workflows/warm.yml@v1
    secrets: inherit
```

```yaml
# .github/workflows/pairrun-command.yml
# Answers /pairrun commands in PR comments (dismiss, run full, bisect, help), for
# people with write access. Runs from your default branch and never runs the PR's code.
name: pairrun command
on:
  issue_comment:
    types: [created]
permissions:
  pull-requests: write
  issues: write
  statuses: write
  actions: write
  contents: read
concurrency:
  group: pairrun-command-${{ github.event.issue.number }}
jobs:
  command:
    if: github.event.issue.pull_request && contains(github.event.comment.body, '/pairrun') && github.event.comment.user.type != 'Bot'
    uses: abhinav077/pairrun/.github/workflows/command.yml@v1
```

```yaml
# .github/workflows/pairrun-trend.yml
# Every Monday, compares your last release with the default branch, every flow,
# to catch slow creep no single PR showed. The result goes to one tracking issue.
name: pairrun trend
on:
  schedule:
    - cron: '17 4 * * 1'
  workflow_dispatch:
    inputs:
      base:
        description: 'The release to compare with (a tag or commit). Default: the latest release.'
        type: string
        default: ''
permissions:
  contents: read
  issues: write
concurrency:
  group: pairrun-trend
jobs:
  trend:
    if: github.ref_name == github.event.repository.default_branch
    uses: abhinav077/pairrun/.github/workflows/trend.yml@v1
    with:
      base: ${{ inputs.base }}
    secrets: inherit
```

`@v1` is a tag that moves with every 1.x release, so fixes arrive without editing these files; pin a commit SHA instead if you'd rather update by hand.

Measure's inputs are `config`, `mode` (`quick`, `full` or `aa`), `pairs`, `memory`, `all-flows`, `fail-on-regression`, `retention-days`, `cache`, `runs-on`, `timeout-minutes` and `machines` ([several machines at once](#several-machines)). Without `pairs`, a full run checks its results after 20, 30 and 40 pairs and stops as soon as the answer is clear, and always 10 minutes before `timeout-minutes` (see [how many pairs](guide/how-it-measures.md#how-many-pairs)). With `cache` on (the default) it keeps package downloads, Playwright's browser and base's build between runs, so a new push to the same PR doesn't build base again; Compose apps use Docker's build cache in GitHub's cache. Both workflows install the pairrun release that matches the `@v1` tag from npm, rather than building pairrun on every run.

[pairrun-playground](https://github.com/abhinav077/pairrun-playground) runs both on real pull requests.

### Faster PRs

**Only the flows a PR reaches.** Every full comparison, and every warm-up, records which of your own source files each flow's pages load in the browser (from the source maps), and keeps it in GitHub's cache as the commit's _coverage_. The next PR then runs only the flows that load a file it changed: a PR that changes `LoginForm.tsx` runs the login flow and leaves the checkout flow alone. The comment says which flows ran and why the others didn't.

pairrun runs **every** flow when it can't be sure:

- a changed file isn't in the coverage: styles (`globals.css`), config, a new file, a rename;
- a changed file is imported by server code that isn't covered (pairrun follows the imports up to a `'use client'` file);
- a changed server line runs when its module loads, ran in no flow, or ran during the build (a page rendered at build time);
- there's no coverage yet (the first PRs), or `all-flows: true` is set.

**Server code** of a Node app started with plain commands is covered too: during the runs that record coverage, pairrun also records which of your server functions each flow ran (V8's own coverage), and the build's. A PR that changes a line inside a function only the browse flow ran runs only browse. When it can't be sure, the comment names the line (`src/lib/money.ts:2 runs when the module loads`). Docker Compose apps and apps not on Node run every flow for a server change.

**Not covered.** When every changed file is known and no flow loads any of them, pairrun builds and runs nothing: the status passes with "not covered", and the comment lists the files no flow tests, so you can see where a flow is missing. A PR that only changes files in `pairrun.yml`'s `ignore` list (docs, tests by default) is **skipped**: status only, no comment.

**Warm-up.** GitHub's cache is per branch: a PR can read what its own runs saved and what the default branch saved, not other PRs' caches. So the warm workflow builds each new default-branch commit, saves the build, and runs each flow twice to record its coverage. A PR that branches from it then builds only its own side, about half the build time. It's one job of a few minutes per push: free on public repositories, from your free minutes on private ones. Without it, pairrun still works, and each PR records the coverage of its own merge base for the next push. The warm workflow's inputs are `config`, `runs-on` (the machines your PRs run on), `timeout-minutes` (30) and `pairrun-version`.

<a id="several-machines"></a>

**Several machines.** `machines: 4` in the measure workflow splits a full run's pairs over 4 GitHub machines working at the same time, so the result comes sooner:

```yaml
jobs:
  measure:
    uses: abhinav077/pairrun/.github/workflows/measure.yml@v1
    with:
      machines: 4 # 1 to 4; the default is 1
    secrets: inherit
```

Each machine builds base and the PR and runs its own pairs, and a last job puts them together, so it's still one comment and one `pairrun` status. It's faster, not more accurate, and it costs more: every machine builds the app twice, and the run can't stop early. That's free on public repositories; on a private one, expect up to 4 times the minutes. [How the machines are put together](guide/how-it-measures.md#several-machines).

On your laptop: `pairrun warm` does the same for a commit (`--ref main`), and `pairrun compare --all-flows` runs every flow.

### The comment and the status

The comment is quiet by default: it's posted only when there's a regression, a warning or a flow that failed, and once it exists it's kept up to date. `comment: always` in `pairrun.yml` posts on every PR; `comment: never` leaves only the status and the summary page. On a private repo the comment also says roughly what the run cost in Actions minutes.

The `pairrun` status is set on every PR, skipped runs and pairrun's own errors included. pairrun's own failure never blocks a merge. A push that replaces a running measure cancels it, and the older run writes nothing.

### Talking to pairrun on the PR

Every ⛔ and ⚠️ row in the comment has an id in its last column, like `lcp-3fa2c1`. Answer pairrun in a PR comment, one command per line:

- **`/pairrun dismiss lcp-3fa2c1 the hero image is bigger on purpose`** dismisses that problem. It moves to a **Dismissed** section that says who dismissed it and why, and it no longer counts in the headline or the status: a dismissed ⛔ turns a `blocking: on` check green. `/pairrun dismiss lcp` dismisses every LCP problem, and `/pairrun dismiss all` everything. The dismissal sticks to the problem, so it still applies after the next push as long as the same problem shows up.
- **`/pairrun undismiss lcp-3fa2c1`** brings it back. For each problem, the latest command that names it wins.
- **`/pairrun run full`** measures the PR again with every flow, in full mode. It adds the label `pairrun: full`, which later pushes keep until you remove it, and re-runs the newest measure run (a running one is cancelled first). Adding the label by hand works too, from the next push or re-run.
- **`/pairrun bisect`** finds the commit of the PR that introduced each ⛔ ([how](guide/how-it-measures.md#which-commit-did-it)). It re-runs the measure run, which starts from the result that's already there and measures about 3 of 6 commits, or 7 of 100; the comment then names the commit. It adds the label `pairrun: bisect` and takes it off when it's done. When there's nothing to find, it says so and starts nothing. On a private repository its minutes count like any run's.
- **`/pairrun help`** lists the commands.

pairrun answers with a 👍 (👀 while a measurement is still running: its report applies the command), or with a reply when it can't act. Only people with **write** access or more can use the commands; `commands: maintain` or `commands: admin` in `pairrun.yml` asks for more, and `commands: off` turns them off. The commands themselves are the record: each report reads the PR's comments again and checks each commenter's access, so deleting a comment undoes it.

**Notes on the changed lines.** When a problem's likely cause is a line in the PR's diff, the report workflow also leaves a review comment on that line (once; at most 10 lines). When the problem goes away or is dismissed, the note says so. `review_comments: off` in `pairrun.yml` turns them off; `comment: never` does too.

**How often is pairrun wrong?** `pairrun dismissals` reads pairrun's comments on your recent PRs and counts, per kind of problem, how many were shown and how many were dismissed. A kind that people keep dismissing is noise for your app: calibrate again, or leave those files out with `ignore`.

### Comments from your own bot

pairrun comments as `github-actions[bot]`. To use a bot account instead, give the report, command and trend stubs its token and its user name:

```yaml
jobs:
  report:
    uses: abhinav077/pairrun/.github/workflows/report.yml@v1
    with:
      bot-login: my-bot
    secrets:
      report-token: ${{ secrets.MY_BOT_TOKEN }}
```

The token needs the permissions the stub lists. (A GitHub App's token lasts an hour, so it can't be stored as a secret: make one in a job of your own, call `abhinav077/pairrun/report` there, and set `bot-login: my-app[bot]`.) pairrun finds its own comment by that name, so set both, and the same in all three stubs. The trend stub keeps `secrets: inherit` (its app may need them): there, name the secret `PAIRRUN_REPORT_TOKEN` instead.

### Slow creep across PRs

A metric can creep up a little with every PR, each time too little to call. pairrun watches for that in two ways, both warn-only:

- **History in the comment.** Each pairrun comment keeps its timing results in a hidden line. When a PR is reported, pairrun reads those lines from the last 20 PRs merged into your default branch and adds up their changes for each flow and metric. When the sum is clearly above zero and at least the metric's threshold, the comment says so: "📈 Slow creep: `browse` LCP +8.1% over the last 12 merged PRs together". The full table is folded below. Only PRs with a pairrun comment count, so set `comment: always` for a fair sum: by default a PR with nothing to report has no comment. `history: 0` in `pairrun.yml` turns it off; `history: 50` looks further back.
- **The weekly release check.** `pairrun-trend.yml` (written by `init`) compares your last release with the default branch every Monday, every flow, in full, and writes the result to one tracking issue, "pairrun: main vs the last release". A new ⛔ gets a comment on the issue, so people watching it hear about it, and every PR comment links the latest result. The last release is GitHub's latest release, else the newest tag; run it by hand with another `base` to compare with any commit. It is one run a week: free on public repositories, about 15 to 30 minutes of a private repository's free minutes.

### The first PR

`workflow_run` workflows only run once they're on the default branch, so the PR that adds pairrun can't get a comment from the report workflow. On that PR, measure uses the PR's own `pairrun.yml` (or works a setup out when there is none), runs in quick mode, and posts the comment and status itself (same-repo PRs only). From the next PR on, the report workflow takes over, and the two `write` permissions in the measure file can be removed.

### Warn-only, then blocking

pairrun starts warn-only: a regression (⛔) shows in the comment and the status description, but the status passes. Before it may block, pairrun needs to know how much your app's numbers move when nothing changes, measured on GitHub's machines: its **calibration**.

**The calibration workflow does it for you.** Once `pairrun-calibrate.yml` is on the default branch, it compares the default branch with itself 20 times (A/A), each on its own GitHub machine, 5 at a time (about 20 jobs of 12 to 15 minutes; free on public repositories, from your free minutes on private ones). Then it opens a PR, **pairrun: calibration from 20 A/A comparisons**, that:

- writes a `noise:` block (how much each flow's numbers spread) and a `calibration:` block (the date and a fingerprint of the setup it measured) into `pairrun.yml`;
- says whether `blocking: on` is safe: 20 comparisons finished, none of them got a false ⛔, every flow has a calibrated LCP, and on private repositories (2-CPU machines) LCP moves 10% or less from run to run. 20 runs measure the noise; they can't prove a false-alarm rate: 0 false alarms in 20 only shows it's below about 14%;
- updates the badge file `.github/pairrun-badge.json`.

The merge that adds pairrun starts the first calibration (it adds `pairrun.yml`); you can also start one by hand: Actions tab → pairrun calibrate → Run workflow (or `gh workflow run pairrun-calibrate.yml`). After that it checks every Monday and whenever `pairrun.yml` or a flow changes on the default branch, and only runs the 20 comparisons when the calibration is missing, 28 days old, or was made on other flows or another app setup. If a calibration PR is already open and still fits, it waits for you to merge it. PRs opened by Actions start no workflows, so the calibration PR sets the `pairrun` status itself. The repository must let Actions open PRs (Settings → Actions → General → Allow GitHub Actions to create and approve pull requests); if it doesn't, the workflow pushes the branch `pairrun/calibration` and gives the link to open the PR yourself.

**Merge the PR, then decide.** pairrun then sets the smallest change it reports from the calibration, the same in every run, instead of from each run's own pairs, which wobble more; the comment says when it did, and adds a ⚠️ line when the calibration is more than 30 days old or the flows or app setup changed after it. The `noise:` block is read from the default branch's newest commit, so open PRs use it straight away; the rest of `pairrun.yml` comes from where each PR branched. If the PR says blocking is safe and you're happy with it, set `blocking: on` in `pairrun.yml` and require the `pairrun` status in Settings → Branches (or rulesets). A blocking regression in LCP, CLS, a new uncaught exception or N+1 queries then fails the status. pairrun never turns blocking on by itself.

The workflow's inputs are `config`, `comparisons` (20), `parallel` (5), `pairs` (20), `max-age-days` (28), `force`, `badge`, `runs-on` (calibrate on the machines your PRs run on), `timeout-minutes` and `pairrun-version`.

**The badge.** For public repositories, this README line shows "pairrun: calibrated <date>", green when blocking is safe and yellow when not (`pairrun init` prints it with your repository's name filled in):

```markdown
![pairrun](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2F<owner>%2F<repo>%2Fmain%2F.github%2Fpairrun-badge.json)
```

**By hand** (without the workflow, or to check it): run pairrun measure with `mode: aa` 20 times (`for i in $(seq 20); do gh workflow run pairrun-measure.yml -f mode=aa; done`), download the 20 `pairrun-results` artifacts into a folder, and run `pairrun calibrate-report <folder>`. It prints how much each metric moves from run to run, the smallest change a run could catch, and how many verdicts were wrong. With `--write` it also writes `noise:` and `calibration:` into `pairrun.yml` (`--badge` and `--pr` write the badge and the PR text too); without it, it ends with a `noise:` block to paste. `pairrun calibrate-check` says whether the calibration still fits.

If the report workflow itself fails, no status is set, and a required `pairrun` check would wait forever. Remove the requirement if you remove pairrun.

### App secrets

If the app needs secrets to build or run (an API key, say), add them as Actions secrets and name them in `pairrun.yml`:

```yaml
app:
  secrets: [STRIPE_TEST_KEY]
```

Both sides get them as environment variables, and the app never sees the repository's other secrets. For Compose apps, also list them under the service's `environment:` with no value. Fork PRs get no secrets (GitHub's rule), so the app runs without them there.

When the app doesn't start and its log says a variable is missing, the comment names it. Without a `pairrun.yml` there's nowhere to list names, so pairrun passes on only secrets whose names start with `PAIRRUN_ENV_`, without the prefix: `PAIRRUN_ENV_APP_SECRET` reaches the app as `APP_SECRET`. Your other secrets, which may be production's, stay out of it.

### What's safe and what isn't

- The report workflow never runs the PR's code. It downloads only `report.json` (refused above 5 MB), checks every field's type and length, and builds the comment itself with all text escaped, so a PR can't forge the comment's marker, ping people, or add links or HTML.
- The command workflow never checks out or runs code. It checks each commenter's access with GitHub's API before acting, ignores bots, and reads only the `/pairrun` lines of a comment (not quoted ones or code blocks); a dismissal's reason is escaped like everything else.
- A PR that changes `.github/workflows/pairrun*` or `pairrun.yml` is marked **not trusted**: its comment shows no numbers, and with `blocking: on` its status fails until a maintainer reviews the change. The exception is a PR that adds the first `pairrun.yml` and changes none of the workflows: there's no check yet to weaken, so its result is shown.
- **pairrun is not a security gate.** The measure job runs the PR's code, so a hostile PR could change its own numbers. The checks above stop it from doing more than that.
- App logs never go into comments or summaries, only the run log, and run logs are public on public repos.

You can also use the Action directly (`uses: abhinav077/pairrun@v1` after `actions/checkout` with `fetch-depth: 0`) to get the summary page and line notes without the comment.

### Two preview deploys

If every PR already gets a preview deploy, the Action can compare two running copies instead of building anything. There's no database probe, and the two apps may not run on the same machine, so expect more noise:

```yaml
- uses: actions/checkout@v6
- uses: abhinav077/pairrun@v1
  with:
    base-url: https://main.preview.example.com
    pr-url: ${{ steps.deploy.outputs.url }}
    flow: perf/checkout.spec.ts
```

`allow` lists third-party hosts not to block. For dependency-update PRs, see [Dependabot and Renovate](guide/dependabot.md).

## Example apps

[`examples/shop`](examples/shop) is a small Next.js and Postgres shop with nine performance bugs planted in it, each switched on with an environment variable: a slow image, a layout shift, a slow click, a duplicate request, N+1 queries, a console error, an uncaught error, a memory leak and a third-party script. pairrun's tests and demos run against it; [its README](examples/shop/README.md) explains how to run it and how to see each bug in DevTools.

Set the shop up with [the plain commands in its README](examples/shop/README.md#with-plain-commands): it needs a build, a seeded database and `examples/shop/.env`. Then run a clean copy and one with the slow image, and compare them:

```bash
cd examples/shop
PORT=3011 npm start &
PORT=3012 PLANT=slow-image npm start &
cd ../..

pnpm pairrun compare --base-url http://localhost:3011 --pr-url http://localhost:3012 \
  --flow examples/shop/perf/browse.spec.ts --pairs 20
```

It prints `⛔ LCP regression in "browse"`, and lists the swapped image requests.

Five smaller ones show other back ends, each with an N+1 and a slow page you can plant: [`examples/express-library`](examples/express-library) (Express and Postgres), [`examples/django-tasks`](examples/django-tasks) (Django and Postgres), [`examples/laravel-recipes`](examples/laravel-recipes) (Laravel and Postgres; needs PHP with `pdo_pgsql`, and Composer), [`examples/rails-events`](examples/rails-events) (Rails and Postgres; needs Ruby 3.4 with Bundler) and [`examples/spring-trails`](examples/spring-trails) (Spring Boot and Postgres; needs Java 21). With Docker running:

```bash
git switch -c slow-page
(cd examples/django-tasks && python3 plant.py slow-handler)
git commit -am "Rank the projects"
pnpm pairrun compare --base main --pr slow-page --config examples/django-tasks/pairrun.yml
```

## More

- [Getting started](guide/getting-started.md)
- [How pairrun measures](guide/how-it-measures.md)
- [Flows: using your Playwright tests](guide/flows.md)
- [Settings for real apps](guide/real-apps.md)
- [Django apps](guide/django.md)
- [Laravel apps](guide/laravel.md)
- [Rails apps](guide/rails.md)
- [Spring Boot apps](guide/spring.md)
- [Error codes and exit codes](guide/errors.md)
- [AI coding agents (MCP)](guide/agents.md)
- [pairrun, Lighthouse CI and perfgate](guide/comparison.md)
- [A page with all your results](guide/results-page.md)
- [Dependabot and Renovate](guide/dependabot.md)

## Development

Needs Node 22.18+ and pnpm.

```bash
pnpm install
pnpm check         # Prettier, ESLint, TypeScript, Vitest
pnpm build:npm     # the npm package, in .npm-package/
```

## License

[MIT](LICENSE)
