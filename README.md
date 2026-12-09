# pairrun

See what a pull request changes when your app actually runs.

On every pull request, pairrun runs your app's real user flows on the base branch and on the PR, side by side on the same machine. It compares page speed, network calls, errors, database queries and memory, and posts one comment naming the line that caused each problem.

**Status:** early development. Not ready to use yet.

## Try it: compare two URLs

The first working piece compares two running copies of a page. It needs Chrome: either Playwright's Chromium (`npx playwright install chromium`) or Google Chrome.

```bash
pnpm install
pnpm build

# Two copies of a tiny test page; the second one holds its main image back by 300 ms.
PORT=3001 node examples/test-page/server.js &
PORT=3002 DELAY_MS=300 node examples/test-page/server.js &

pnpm pairrun compare --base-url http://localhost:3001 --pr-url http://localhost:3002 \
  --flow examples/test-page/flow.ts --pairs 20
```

It prints `⛔ LCP regression … +300 ms`. Point both URLs at identical copies and it prints `✅ Pass` with the smallest change it could have caught. `node examples/test-page/aa-check.js` runs 50 identical comparisons and counts false alarms.

A flow is a plain Playwright test file. Each `test(...)` is one flow. Flows can use `test`, `test.step`, `test.describe`, `test.use({ storageState })`, `expect`, and the `page`, `context`, `browser` and `baseURL` fixtures. The same file still runs with `npx playwright test`.

Requests to any other site get an empty answer, so a slow ad or widget can't make one side look slower; the comment lists the blocked sites. To let one through, add `--allow fonts.googleapis.com` (or `--allow '*.example.com'`); repeat it for more.

Exit codes: 0 pass, 1 blocking regression, 2 inconclusive, 3 pairrun error, 4 bad options, 130 stopped with Ctrl-C. Raw samples go to `.pairrun/`.

## Try it: compare two commits

pairrun can also build two commits itself and run them side by side, as the GitHub Action does. The app needs a `pairrun.yml` that says how to build, start and seed it; the example shop has one. You need Docker and Chrome.

```bash
pnpm install && pnpm build
pnpm pairrun compare --base main --pr my-branch --config examples/shop/pairrun.yml
```

Base is where `my-branch` split off `main` (their merge base). pairrun checks both commits out into its cache folder, builds and starts each with its own database, runs the flows on both, and cleans up. The shop's README shows [the whole demo](examples/shop/README.md#compare-two-commits-with-pairrun), with a planted slow image.

## Requests and errors, and quick mode

Besides page speed, pairrun counts what each flow step does on the network and which errors its pages raise, and reports what the PR changed:

- new, removed and duplicate requests, and N+1 API calls (5 or more `fetch` or XHR requests to one URL in a step where base made at most 1);
- a step that downloads clearly more, text responses sent without compression, and a lost `Cache-Control` or `ETag` header;
- new third-party domains;
- new console errors, uncaught exceptions, unhandled promise rejections, 4xx and 5xx responses, and failed requests.

These are exact counts, not statistics. Every `test.step` waits until the network has been quiet for half a second, so each request lands in the same step on every run. A finding is reported only if it shows in every PR run and in no base run (a new error: in at least half of the PR runs and no base run). N+1 API calls and uncaught exceptions block (⛔, exit code 1); the rest are warnings.

`--quick` does only this: 3 runs per side, counts only, no timing. It takes about 2 minutes on the example shop, where a full run takes longer and also measures page speed.

```bash
pnpm pairrun compare --base main --pr my-branch --config examples/shop/pairrun.yml --quick
```

`run: { mode: quick }` in `pairrun.yml` makes quick the default, and `--full` overrides it. In quick mode each run's network file (HAR) is saved under `.pairrun/…/network/`; a full run saves them for its diagnostic runs. Cookies, `Authorization` headers, and any header or query parameter whose name contains `token`, `key`, `secret`, `session` or `auth` are removed (from URLs inside `Referer` and `Location` too), and bodies are never saved.

## Memory growth

After a full run, pairrun checks whether the PR keeps more JavaScript memory than base each time a flow repeats. It takes the flow marked `memory: true` in `pairrun.yml`, or else the first flow, and runs it 6 times in one page, 5 runs per side. Between loops it goes back to the start page by clicking the app's own link there, because a full page load would throw the memory away. After each loop it collects garbage and reads the JS heap. The growth per loop is the slope over loops 2 to 6.

It only warns (⚠️), and only when the PR grows more than base in every pair, by at least 0.5 MB per loop. A PR growing less than 0.1 MB per loop always passes. If the flow can't stay in one page (no link back to where it starts, or a reload), the check is skipped with a note. `--no-memory` turns it off; quick mode skips it.

## On GitHub

pairrun runs as two workflows:

- **measure** (on every pull request) runs your flows on the PR's merge base and on the PR, alternating on one GitHub machine. It writes the full result to the run's summary page, puts a note on each changed line that caused a problem, and uploads the raw files (samples, traces, network files, screenshots) as the `pairrun-results` artifact. It runs the PR's code, so on fork PRs it only gets a read-only token.
- **report** (when measure finishes) runs from your default branch and never runs the PR's code. It writes one comment on the PR and sets the `pairrun` commit status. It works for fork PRs too.

Add both files to `.github/workflows/`. They call pairrun's own reusable workflows:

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
    uses: abhinav077/pairrun/.github/workflows/measure.yml@main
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
concurrency:
  group: pairrun-report-${{ github.event.workflow_run.head_repository.full_name }}-${{ github.event.workflow_run.head_branch }}
jobs:
  report:
    uses: abhinav077/pairrun/.github/workflows/report.yml@main
```

Measure's inputs are `config`, `mode` (`quick`, `full` or `aa`), `pairs`, `memory`, `fail-on-regression`, `retention-days`, `cache`, `runs-on` and `timeout-minutes`. With `cache` on (the default) it keeps package downloads, Playwright's browser and base's build between runs, so a new push to the same PR doesn't build base again; Compose apps use Docker's build cache in GitHub's cache.

[pairrun-playground](https://github.com/abhinav077/pairrun-playground) runs both on real pull requests.

### The comment and the status

The comment is quiet by default: it's posted only when there's a regression, a warning or a flow that failed, and once it exists it's kept up to date. `comment: always` in `pairrun.yml` posts on every PR; `comment: never` leaves only the status and the summary page. On a private repo the comment also says roughly what the run cost in Actions minutes.

The `pairrun` status is set on every PR, skipped runs and pairrun's own errors included. pairrun's own failure never blocks a merge. A push that replaces a running measure cancels it, and the older run writes nothing.

### The first PR

`workflow_run` workflows only run once they're on the default branch, so the PR that adds pairrun can't get a comment from the report workflow. On that PR, measure uses the PR's own `pairrun.yml`, runs in quick mode, and posts the comment and status itself (same-repo PRs only). From the next PR on, the report workflow takes over, and the two `write` permissions in the measure file can be removed.

### Warn-only, then blocking

pairrun starts warn-only: a regression (⛔) shows in the comment and the status description, but the status passes. To let it block:

1. **Measure the noise.** Actions tab → pairrun measure → Run workflow → `aa`, 20 times. Each run compares the same commit with itself, so anything it calls a regression is a false alarm. From a terminal:

   ```bash
   for i in $(seq 20); do gh workflow run pairrun-measure.yml -f mode=aa; done
   ```

2. **Read it.** Download the 20 results and run `calibrate-report` on them. It prints how much each metric moves from run to run, the smallest change a run could catch, and how many verdicts were wrong:

   ```bash
   gh run list --workflow pairrun-measure.yml --event workflow_dispatch --limit 20 \
     --json databaseId --jq '.[].databaseId' |
     while read -r id; do gh run download "$id" --name pairrun-results --dir "aa/$id"; done
   pnpm pairrun calibrate-report aa
   ```

   20 runs measure the noise; they can't prove a false-alarm rate. 0 false regressions in 20 runs only shows the rate is below about 14%.

3. **Decide.** If you're happy with it, set `blocking: on` in `pairrun.yml` on the default branch, and require the `pairrun` status in Settings → Branches (or rulesets). A blocking regression in LCP, CLS, a new uncaught exception or N+1 queries then fails the status.

If the report workflow itself fails, no status is set, and a required `pairrun` check would wait forever. Remove the requirement if you remove pairrun.

### App secrets

If the app needs secrets to build or run (an API key, say), add them as Actions secrets and name them in `pairrun.yml`:

```yaml
app:
  secrets: [STRIPE_TEST_KEY]
```

Both sides get them as environment variables, and the app never sees the repository's other secrets. For Compose apps, also list them under the service's `environment:` with no value. Fork PRs get no secrets (GitHub's rule), so the app runs without them there.

### What's safe and what isn't

- The report workflow never runs the PR's code. It downloads only `report.json` (refused above 5 MB), checks every field's type and length, and builds the comment itself with all text escaped, so a PR can't forge the comment's marker, ping people, or add links or HTML.
- A PR that changes `.github/workflows/pairrun*` or `pairrun.yml` is marked **not trusted**: its comment shows no numbers, and with `blocking: on` its status fails until a maintainer reviews the change.
- **pairrun is not a security gate.** The measure job runs the PR's code, so a hostile PR could change its own numbers. The checks above stop it from doing more than that.
- App logs never go into comments or summaries, only the run log, and run logs are public on public repos.

You can also use the Action directly (`uses: abhinav077/pairrun@main` after `actions/checkout` with `fetch-depth: 0`) to get the summary page and line notes without the comment.

## Example app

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

## Development

Needs Node 22.18+ and pnpm.

```bash
pnpm install
pnpm check
```

## License

[MIT](LICENSE)
