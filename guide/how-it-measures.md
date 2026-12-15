# How pairrun measures

## One run, end to end

1. pairrun checks out the PR's merge base ("base") and the PR into two folders, builds both, and starts both apps on the same machine, each with its own database.
2. It seeds each database once, logs in once per side (`auth.setup`), and saves the seeded database as a template. Before every run the database is reset from it.
3. It runs every flow on both sides, alternating: base, PR, PR, base, base, PR… The side that isn't running is paused, so it can't steal CPU. The first run of each side is a warm-up and is thrown away.
4. Requests to any site other than the app get an empty answer, so a slow ad or widget can't make one side look slower. The comment lists the blocked sites; `network.allow` lets some through.
5. It compares the two sides with paired statistics and writes the comment, `result.json` (every sample) and `pairrun-report.html` (the comment, a chart of every run, and screenshots).

## How many pairs

pairrun doesn't always run the same number of pairs. It looks at the results after 20 pairs, and again after 30 and 40 only if it needs to (16 and 24 on private repositories, whose machines have 2 CPUs):

- **It stops at 20** when every blocking metric (LCP and CLS of every flow) already has an answer: a clear regression or a clear pass. Before the last check a regression needs very strong evidence (p < 0.001), so looking early doesn't add false alarms.
- **It stops as soon as a blocking regression is found** (a much slower page at p < 0.001, an N+1, an uncaught error): the PR fails anyway, so more pairs would only add detail about other metrics.
- **It stops at 20 with "too noisy today"** when a metric is so noisy that even 40 pairs couldn't make it pass. The comment names it.
- **Otherwise it keeps going** to 30, then 40: that's the borderline case, where more pairs can still settle it.
- **It stops early to stay within its time budget** when the next checkpoint wouldn't fit. The Action takes the job's `timeout-minutes` as `job-timeout-minutes` and keeps pairrun's run 10 minutes inside it (the reusable workflow passes it for you); locally, `--time-budget <minutes>` does the same.

The comment says how many pairs ran and why it stopped. `--pairs <n>` (the Action's `pairs` input) fixes the count instead.

## Page speed

Per flow: LCP, FCP and TTFB of the flow's first page load, CLS over the whole flow, the main thread's CPU time, and the app server's CPU time (Linux). Each base/PR pair is compared (the change, as a ratio), and the median change gets a confidence interval. A regression must be clearly beyond a minimum change: the larger of a floor per metric (`thresholds:` in `pairrun.yml`) and what the measured noise allows. A "pass" means the whole interval is below that; otherwise the result is inconclusive, never a silent pass.

LCP and CLS can block. The rest warn. (INP is planned.)

## Requests and errors, and quick mode

Besides page speed, pairrun counts what each flow step does on the network and which errors its pages raise, and reports what the PR changed:

- new, removed and duplicate requests, and N+1 API calls (5 or more `fetch` or XHR requests to one URL in a step where base made at most 1);
- a step that downloads clearly more, text responses sent without compression, and a lost `Cache-Control` or `ETag` header;
- new third-party domains;
- new console errors, uncaught exceptions, unhandled promise rejections, 4xx and 5xx responses, and failed requests.

These are exact counts, not statistics. Every `test.step` waits until the network has been quiet for half a second, so each request lands in the same step on every run. A finding is reported only if it shows in every PR run and in no base run (a new error: in at least half of the PR runs and no base run). N+1 API calls and uncaught exceptions block (⛔, exit code 1); the rest are warnings.

**Quick mode** (`--quick`, or `run: { mode: quick }`) does only this: 3 runs per side, counts only, no timing. It takes about 2 minutes on the example shop. `--full` overrides it.

In quick mode each run's network file (HAR) is saved under `network/`; a full run saves them for its diagnostic runs. Cookies, `Authorization` headers, and any header or query parameter whose name contains `token`, `key`, `secret`, `session` or `auth` are removed (from URLs inside `Referer` and `Location` too), and bodies are never saved.

## Database queries

With `app.database` set (Postgres 15+), pairrun adds logging flags to the database's command and counts each step's queries by their shape (the SQL with values removed). It reports more queries, new query shapes, and N+1 queries: the same shape run many more times in the PR. N+1 queries block. Parameters are never logged.

## Memory growth

After a full run, pairrun checks whether the PR keeps more JavaScript memory than base each time a flow repeats. It takes the flow marked `memory: true` in `pairrun.yml`, or else the first flow, and runs it 6 times in one page, 5 runs per side. Between loops it goes back to the start page by clicking the app's own link there, because a full page load would throw the memory away. After each loop it collects garbage and reads the JS heap. The growth per loop is the slope over loops 2 to 6.

It only warns (⚠️), and only when the PR grows more than base in every pair, by at least 0.5 MB per loop. A PR growing less than 0.1 MB per loop always passes. If the flow can't stay in one page (no link back to where it starts, or a reload), the check is skipped with a note. `--no-memory` turns it off; quick mode skips it.

## Which flows run

Each full comparison records which of the app's own source files each flow loaded in the browser on base (the "coverage", from the source maps), and saves it for the merge base's commit; the warm workflow does the same for every new default-branch commit. A later PR is compared only on the flows that load a file it changed. pairrun reads the coverage before it checks anything out, from the merge base's own commit or else the newest one before it; then the changes it checks are everything between that commit and the PR, so changes on the default branch since then count too.

Every flow runs when a changed file:

- isn't in the browser coverage: server code, styles, config, a new or renamed file (the reason line in the comment names it);
- is imported by a file that isn't (pairrun follows the imports with `git grep` and stops at `'use client'` files, which only run in the browser; it gives up after 200 files);

and when there's no coverage yet, the comparison is an A/A one, base has no `pairrun.yml` yet, or `--all-flows` is set. If every changed file is in the coverage and no flow loads any of them, pairrun builds nothing and says **not covered**. Files in `pairrun.yml`'s `ignore` list don't count, and a PR that only changes those is **skipped**.

Only base's runs are recorded, and only for flows that passed every run: a flow that fails is left out, so the next PR runs it.

## Finding the cause

For each problem pairrun looks for the changed line behind it: the stack of a new error or request, mapped through the build's source maps; which changed files each step loaded (coverage); and, for N+1 queries, the words a query shares with a changed hunk ("likely"). A line counts as "in your diff" within 3 lines of a line the PR added or changed. Changed front-end files that no flow loaded are listed as "not covered".

## Flows that fail

| Base                           | PR     | Result                                                      |
| ------------------------------ | ------ | ----------------------------------------------------------- |
| Passes                         | Passes | Compared                                                    |
| Passes                         | Fails  | ⚠️ "Flow failed in the PR", with the error and a screenshot |
| Fails                          | Passes | "New UI": not compared                                      |
| Fails                          | Fails  | Skipped: "flow broken"                                      |
| Fails in more than 10% of runs | —      | Inconclusive: "flaky flow"                                  |
