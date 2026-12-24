# How pairrun measures

## One run, end to end

1. pairrun checks out the PR's merge base ("base") and the PR into two folders, builds both, and starts both apps on the same machine, each with its own database.
2. It seeds each database once, logs in once per side (`auth.setup`), and saves the seeded database. Before every run the database is put back from that copy (Postgres, MySQL, MariaDB, or the app's SQLite file).
3. It runs every flow on both sides, alternating: base, PR, PR, base, base, PR… The side that isn't running is paused, so it can't steal CPU. The first run of each side is a warm-up and is thrown away.
4. Requests to any site other than the app fail, the same on both sides, so a slow ad or widget can't make one side look slower. The comment lists the blocked sites; `network.allow` lets some through, and `network.third_party: replay` replays them instead ([Other sites](#other-sites)).
5. It compares the two sides with paired statistics and writes the comment, `result.json` (every sample) and `pairrun-report.html` (the comment, a chart of every run, and screenshots).

## How many pairs

pairrun doesn't always run the same number of pairs. It looks at the results after 20 pairs, and again after 30 and 40 only if it needs to (16 and 24 on private repositories, whose machines have 2 CPUs):

- **It stops at 20** when every blocking metric (LCP and CLS of every flow) already has an answer: a clear regression or a clear pass. Before the last check a regression needs very strong evidence (p < 0.001), so looking early doesn't add false alarms.
- **It stops as soon as a blocking regression is found** (a much slower page at p < 0.001, an N+1, an uncaught error): the PR fails anyway, so more pairs would only add detail about other metrics.
- **It stops at 20 with "too noisy today"** when a metric is so noisy that even 40 pairs couldn't make it pass. The comment names it.
- **Otherwise it keeps going** to 30, then 40: that's the borderline case, where more pairs can still settle it.
- **It stops early to stay within its time budget** when the next checkpoint wouldn't fit. The Action takes the job's `timeout-minutes` as `job-timeout-minutes` and keeps pairrun's run 10 minutes inside it (the reusable workflow passes it for you); locally, `--time-budget <minutes>` does the same.

The comment says how many pairs ran and why it stopped ("30 pairs (checked at 20 and 30: stopped to stay within the 40-minute time budget)"). `--pairs <n>` (the Action's `pairs` input) fixes the count instead, and the comment says "(fixed with --pairs)". The Action knows from the pull request whether the repository is private; locally, `--private` uses the private checkpoints (16 and 24).

## Several machines

With `machines: 2` to `4` in the measure workflow, that many GitHub machines each build both sides and run a share of the pairs (about 40 in all, 24 on private repositories) at the same time. Both runs of a pair are always on the same machine, so a slow machine slows both sides alike. Then one job puts the pairs together:

- **All pairs are judged once.** The machines can't see each other's results while they run, so there's no early stop.
- **Every second machine starts with the PR.** The run that starts a pair can be a little slower, whatever the code. Half the machines start with base and half with the PR, so that cancels out.
- **Machines that disagree make pairrun more careful.** If one machine says "20% slower" and three say "no change", that's a sign the difference comes from the machine. When the machines differ by more than chance explains, the margin of error and the smallest change pairrun reports both get wider by as much as they disagree, so one odd machine can't fail your PR, and can't be quietly averaged into a pass. The comment names it.
- **A pass is judged by this run's own noise** when that's larger than your calibration's, because there's no second look with more pairs. The comment shows the change it could have caught. What it takes to fail a PR doesn't change.
- **A machine that's lost** (GitHub stopped it, or the app didn't start there) is named too, and the others' pairs are used. If the PR's app failed on one machine and ran on the others, the result is inconclusive.
- Machine 1 also takes the traces and screenshots, and machine 2 runs the memory check.

Quick mode and `/pairrun bisect` use one machine. By hand: `pairrun compare --base main --machine 1/2` and `--machine 2/2`, then `pairrun combine <folder with both results>`.

## Page speed

Per flow: LCP, FCP and TTFB of the flow's first page load, CLS over the whole flow, the main thread's CPU time, and the app server's CPU time (Linux). Each base/PR pair is compared (the change, as a ratio), and the median change gets a confidence interval. A regression must be clearly beyond a minimum change: the larger of a floor per metric (`thresholds:` in `pairrun.yml`) and what the measured noise allows. A "pass" means the whole interval is below that; otherwise the result is inconclusive, never a silent pass.

**Very fast pages.** On a page that shows in 50 ms, 5% is 2.5 ms, less than one run moves by itself. So LCP also passes when the whole interval is below 8 ms slower and nothing suggests a slowdown. The comment names the flows that passed this way. It doesn't change what counts as a regression. If you set your own `thresholds: lcp:`, only your number counts.

LCP and CLS can block. The rest warn. (INP is planned.) When the page loads inside a `test.step`, LCP ends with that step: a script that scrolls in a later step can't bring in a larger element and make it the page's LCP.

## Requests and errors, and quick mode

Besides page speed, pairrun counts what each flow step does on the network and which errors its pages raise, and reports what the PR changed:

- new, removed and duplicate requests, and N+1 API calls (5 or more `fetch` or XHR requests to one URL in a step where base made at most 1);
- a step that downloads clearly more, text responses sent without compression, and a lost `Cache-Control` or `ETag` header;
- new third-party domains;
- a large render-blocking file: a stylesheet or script in the page's `<head>` that the browser waits for before it paints anything, at least 50 KB in every PR run, new or grown by 10% and 10 KB (files with a hashed name count together, as `/_next/static/chunks/:hash.css`);
- new console errors, uncaught exceptions, unhandled promise rejections, 4xx and 5xx responses, and failed requests.

These are exact counts, not statistics. Every `test.step` waits until the network has been quiet for half a second, so each request lands in the same step on every run. A finding is reported only if it shows in every PR run and in no base run (a new error: in at least half of the PR runs and no base run). N+1 API calls and uncaught exceptions block (⛔, exit code 1); the rest are warnings.

**Quick mode** (`--quick`, or `run: { mode: quick }`) does only this: 3 runs per side, counts only, no timing. It takes about 2 minutes on the example shop. `--full` overrides it.

In quick mode each run's network file (HAR) is saved under `network/`; a full run saves them for its diagnostic runs. Cookies, `Authorization` headers, and any header or query parameter whose name contains `token`, `key`, `secret`, `session` or `auth` are removed (from URLs inside `Referer`, `Location` and `Link` too), and bodies are never saved. A part of a URL's path that looks like a token is replaced by `:secret`: a long random-looking piece, a JWT, or whatever follows `/token/`, `/reset/`, `/verify/`, `/invite/`, `/magic-link/` and the like. A URL inside a query value (`?next=%2Freset%2F…`) is cleaned the same way.

The diagnostic runs' Playwright traces (`traces/`) are cleaned right after each run, before anything reads them: the same rules for URLs and headers, cookies emptied, request bodies removed, response bodies kept only for styles, scripts, images and fonts (what the trace viewer needs), and anything a flow typed (`fill`, `type`) removed everywhere it shows. A trace that can't be cleaned is deleted.

## Database queries

With `app.database` set (Postgres 15+), pairrun adds logging flags to the database's command and counts each step's queries by their shape (the SQL with values removed). It reports more queries, new query shapes, and N+1 queries: the same shape run many more times in the PR. N+1 queries block. Parameters are never logged.

For a Node app that uses node-postgres (`pg`, and what runs on it: Drizzle, Kysely, knex, Prisma's `@prisma/adapter-pg`), pairrun also learns which line of your code sent each query. It adds a small file to the app's `NODE_OPTIONS` (`--require`, at start only, not during the build or seed) that puts the caller's file and line in a comment in front of each query, mapped through your server source maps. Comments don't change a query's shape, so the counts are the same. With Compose the file is mounted into the app's service. `app.query_source: off` turns it off. Another tool (or another language's driver) can write the same comment itself: `/*pairrun_source='<lines>',pairrun_packages='<names>'*/ ` in front of the query, where `<lines>` is the URL-encoded list of `path:line`, one per line, innermost first, paths relative to the repository, and `<names>` the URL-encoded, comma-separated npm packages.

Limits: a query built as an object and awaited (`await db.select()…` in Drizzle or knex) loses its caller in V8, so for those pairrun keeps the stack of one promise in four once it sees the first one. A query that runs a few times (an N+1, or one in every run) still gets its line; it costs about 1 ms per page on the example shop, the same on both sides. postgres.js, `pg-native` and Prisma's own engine aren't covered, and Next.js server code needs server source maps for the lines to point at your `src/` files: Next 16's Turbopack build writes them without any setting (as on the example shop), a webpack build needs `experimental.serverSourceMaps: true`. Without them the cause falls back to the words a query shares with a changed hunk.

### Slower queries and query plans

In a full run pairrun also times each query shape **per execution** (its own run time in the database, divided by how many times it ran), on every pair, like page timings. A shape is **slower** when, over at least 5 pairs that both ran it, its time per execution is at least 50% longer at the lower end of the 95% interval, and the PR's runs spend at least 2 ms more on it. Running a fast query more often isn't "slower": that's what the query counts above are for. Quick mode has no pairs, so no slower queries.

For Postgres, pairrun then asks the database how it would run each shape that may have got slower (at most 10), on both sides, after the last run: `EXPLAIN` of the latest text the app sent (`GENERIC_PLAN` for queries with `$1` parameters, which needs Postgres 16; `EXPLAIN` never runs the query). Only the tables, the indexes and the kind of scan are kept, never the text or its values. A slower query whose plan now reads a table **in full** where base used an index blocks (⛔), and the cause is the line that dropped the index (`DROP INDEX`, `dropIndex`, `remove_index`) when the PR has one, else the line that sent the query. Any other plan change is shown on the warning. To keep plans the same on both sides, each side runs `ANALYZE` after the seed and the login, before saving the database's copy. `app.database.explain: false` turns plans and that `ANALYZE` off.

A full scan costs nothing on a tiny database, so a seed with a few rows can't show one. `app.seed_scale` (below, in the real-apps guide) lets the seed make more rows.

## Server spans (OpenTelemetry)

Each side gets its own OpenTelemetry receiver, a small listener in pairrun, and the app gets the standard variables that point at it (`OTEL_EXPORTER_OTLP_ENDPOINT` and the rest), so an app that already sends traces sends them to pairrun with no change. It accepts OTLP over HTTP and gRPC on one port; with Docker Compose the containers reach it through `host.docker.internal`.

For Node apps pairrun's preload (the same file that names the line behind each Postgres query) makes the spans itself, with no OpenTelemetry packages: queries through `mysql2`, `mysql`, `better-sqlite3`, `sqlite3`, `node:sqlite` and `pg`, and the server's outgoing calls through `http`, `https` and `fetch`. Each span carries the caller's file and line, so a finding names the line, as for Postgres. If the app sends its own spans for a database or for its calls, those are used and pairrun's are dropped, so nothing counts twice. Postgres queries still come from the database's log when it's on; with `app.database.queries: false` they come from spans instead.

Queries from spans follow the database rules above (more queries, N+1 queries per step), and the comment names the database: "N+1 queries (SQLite)". The server's calls are counted per step by method, host and path, with ids and the query string taken out (`GET api.github.com/users/:id`); calls to the app itself and to services on this machine are keyed without their port, which differs between the sides. **N+1 server calls** (the same call many more times than base) block, like N+1 queries, once there are 2 pairs; **more server calls** only warn. When one side sent spans for a database and the other didn't (an OpenTelemetry setup that changed in the PR), that database isn't compared and a note says so. The "How this was measured" part of the comment says where the spans came from.

**Slower request handlers.** When the app sends spans for its own requests (its OpenTelemetry setup does; pairrun's preload doesn't), pairrun compares how long each route took per request. When a page or the server got slower, the comment names the route that did, if it took at least 5 ms and 20% longer, and its file and line when the span has them (how, for [Django](django.md#the-line-behind-a-finding), [Laravel](laravel.md#the-line-behind-a-finding), [Rails](rails.md#the-line-behind-a-finding) and [Spring Boot](spring.md#the-line-behind-a-finding)). It explains a slowdown the paired statistics found; it never makes a verdict.

A handler that only **waits** (for a timer, a file or another service) uses no CPU, so no profile shows it. In a plain Express app the spans carry no line either: pairrun then finds the slower page and names the route, if spans are set up, but not the line.

`app.otel: false` turns all of it off. Limits: spans are read during the run plus a short wait for the last ones; an app that batches its spans for longer than 2 seconds loses its last ones. Other languages need their own OpenTelemetry setup (for Go, `otelsql` and `otelhttp`, about 40 lines).

## Memory growth

After a full run, pairrun checks whether the PR keeps more JavaScript memory than base each time a flow repeats. It takes the flow marked `memory: true` in `pairrun.yml`, or else the first flow, and runs it 6 times in one page, 5 runs per side. Between loops it goes back to the start page by clicking the app's own link there, because a full page load would throw the memory away. After each loop it collects garbage and reads the JS heap. The growth per loop is the slope over loops 2 to 6.

It only warns (⚠️), and only when the PR grows more than base in every pair, by at least 0.5 MB per loop. A PR growing less than 0.1 MB per loop always passes. If the flow can't stay in one page (no link back to where it starts, or a reload), the browser's check is skipped with a note. `--no-memory` turns it off; quick mode skips it.

**The server's memory.** For a Node app (plain commands or Docker Compose, with `app.otel` on), pairrun's preload also answers after each loop: every Node process of the app collects garbage and reports its heap, and the sum over the processes that answered every time is compared the same way, as **Server memory growth** (its own ⚠️, never blocking). A server keeps its memory across page loads, so when the app loads whole pages (a server-rendered app) the loops go on for the server alone, opening each page for real, and only the browser's check is skipped.

**Where it was allocated, and what holds it.** When the PR's memory seems to grow (the median over the 5 pairs of PR growth − base growth is at least 0.5 MB per loop), one more run per side follows, an **evidence run** whose readings never count. From loop 2 to the end it runs V8's sampling heap profiler, which keeps only the objects still alive at the end: the memory that stayed, by the stack that allocated it, mapped through the source maps to your functions. A function that keeps at least 256 KB more than on base is shown under the warning ("allocated at `buildZoomTiles` (`src/components/ProductGallery.tsx:16`), +2.4 MB kept") and becomes the warning's cause. In the browser the evidence run also takes two heap snapshots, after loop 2 and after the last loop. V8 numbers objects in the order they're made, so the objects in the second snapshot newer than everything in the first were made in between and are still alive. They're grouped by kind (`Object`, `Array`, a class name, a closure); a kind with at least 4 and 64 KB more than on base is shown with the shortest path that keeps its objects alive (the one most of them share): "kept 2,400 × `Object` (+0.9 MB), held by `Window` → `(event listener)` → `onResize` (ProductGallery.tsx:36) → … → `Array`". Snapshots are parsed in pairrun's own process, so none is taken when the page's heap is over 256 MB, and one whose text passes 512 MB is dropped, with a note. Only the groups and paths are kept (names, never values). The server gets allocation sites (plain commands only: pairrun reads its scripts from the checkout) but no snapshots, which would pause and bloat the app's own process.

## Which function got slower

The diagnostic runs (two per side, never timed) also record CPU profiles: V8 samples the stack every 250 µs, in the browser and, for a Node app started with plain commands, on the server. Each function of your code gets its self time (samples where it was running) and its total time (samples where it was on the stack, counted once even when it recurses); time in packages is added up per package. When a Main-thread CPU or Server CPU result is worse (⛔, ⚠️, or ❔ and slower), pairrun lists the functions that got slower: both PR runs spent more time in it than both base runs, by at least 5 ms and 20% ("slower: `rankNotes` (`server.js:99`) 0 ms → 62 ms", at most 3 in the comment). Two runs a side can't carry a test, so this explains a CPU result and never decides one. The diagnostic runs record coverage too, which keeps V8 from optimizing, so a function's times there are larger than in the timed runs; they're only compared with each other. Built code renames functions or drops their names, so pairrun reads each function's name from its first line in the source map's copy of your file. A slower function that contains a changed line is the result's cause, _in your diff_; then a caller that does, _called from your diff_.

## Other sites

By default the browser can't reach any site but the app: Chrome is told their names don't exist, so their requests fail at once, the same on both sides. That keeps outside noise out, but it also hides what a third-party script costs: a PR that adds an analytics or chat widget looks free, because the widget never arrives.

With `network.third_party: replay` (or `--third-party replay`), pairrun records other sites instead. It starts a small server on the machine, with a certificate it makes for that comparison and never saves, and tells Chrome to send other sites' ports 443 and 80 there and to accept that one certificate for any name. During the warm-up runs (and the login), every request the server hasn't seen is fetched once from the real site and kept in memory, compressed as it came. Every run after that gets the saved answer at once, the same bytes on both sides. A query string is matched to the saved answer with the most parameters in common, so cache-busters (`?_=1734…`) still match. A request first seen after the warm-ups gets no answer, as a blocked site would, and the comment names its host. Other ports, WebSockets and requests through a service worker stay blocked. Answers over 10 MB, or past 100 MB in all, aren't kept. Nothing about them is saved but counts per host.

What it can't do: answers come back at once, with no network delay, so the time a slow CDN takes isn't measured (only what the browser does with the script). Calls your server makes to other sites still go out for real. Each request is recorded once, in whichever side's warm-up asks first, and both sides get that answer, so a site that answers differently from minute to minute can't make the sides differ.

## Under load

With `load: on` (or `--load`), a full run ends with a load run. It loads the API calls the flows' pages made in the diagnostic runs: requests to the app's own address made with `fetch` or `XMLHttpRequest`, on both sides (a call only one side made can't be compared, and the comment says so), GET and HEAD only unless `load.writes: true`, at most 30, those made most often first. Each is sent as the page sent it: the same address, body and request headers (such as Next.js's `RSC` header or a CSRF token), with the saved login's cookies (`auth.setup`), and `Origin` and `Referer` pointed at the side being loaded.

The load comes in bursts: 8 connections (`load.connections`) each send the next call as soon as the last answer arrived, for 5 seconds (`load.seconds`). Base and PR take turns, base, PR, PR, base… for 8 pairs (`load.pairs`), after a warm-up burst each; before each burst the database is reset and the other side paused, as in the runs. pairrun times every request from sending to the last byte and keeps each burst's median and 95th percentile (p95), requests per second, and failures (5xx answers, timeouts after 10 s, refused connections; 4xx answers are counted apart and never failures).

It compares each pair's p95 like the memory check compares growth, and only warns (⚠️): when the PR is slower in the pairs, significantly, by at least 20% (or more, when the bursts are noisy) and 5 ms. Less than 5 ms slower always passes. The PR also gets a warning when at least 1% of its requests fail, more than twice as many as base (counted per request sent) plus 5. Under a warning the comment names the endpoints that got slowest ("`GET /api/cart` 3 ms → 24 ms (×8.0)"), and a cause when the PR changed a line that names one of them, or a server line that ran in the flows that made them, or else a changed line in a server file those flows loaded (code that runs once at startup, like a database pool's size, never shows as "ran"). It never blocks: on a shared machine, load numbers mostly measure the machine. The load run adds about `(pairs + 1) × 2 × seconds`, a minute and a half with the defaults.

## Which flows run

Each full comparison records which of the app's own source files each flow loaded in the browser on base (the "coverage", from the source maps), and saves it for the merge base's commit; the warm workflow does the same for every new default-branch commit. A later PR is compared only on the flows that load a file it changed. pairrun reads the coverage before it checks anything out, from the merge base's own commit or else the newest one before it; then the changes it checks are everything between that commit and the PR, so changes on the default branch since then count too.

Every flow runs when a changed file:

- isn't in the browser coverage: server code, styles, config, a new or renamed file (the reason line in the comment names it);
- is imported by a file that isn't (pairrun follows the imports with `git grep` and stops at `'use client'` files, which only run in the browser; it gives up after 200 files);

and when there's no coverage yet, the comparison is an A/A one, base has no `pairrun.yml` yet, or `--all-flows` is set. If every changed file is in the coverage and no flow loads any of them, pairrun builds nothing and says **not covered**. Files in `pairrun.yml`'s `ignore` list don't count, and a PR that only changes those is **skipped**.

**Server code.** For a Node app started with plain commands, the same runs also record which server functions each flow ran: just before each of base's coverage runs, pairrun asks the app's processes (through its preload) to start V8's own function coverage, and after the flow it takes it and maps each function back to the lines of your source file, through the server source maps. The build runs with `NODE_V8_COVERAGE`, so what it ran is known too. A changed server file is then judged by its changed lines: a line inside a function that ran reaches the flows that ran it; a line outside any function (code that runs when the module loads), in a function no flow ran, or in one the build ran (a page rendered at build time) runs every flow, with that line named. Adding only new functions, classes or types outside any function adds nothing by itself (what calls them changed elsewhere). Coverage is taken in diagnostic runs only, never in the timed runs. Docker Compose apps, and apps not on Node, keep the rule above: a server change runs every flow.

Only base's runs are recorded, and only for flows that passed every run: a flow that fails is left out, so the next PR runs it.

## Finding the cause

For each problem pairrun looks for the changed line behind it: the stack of a new error or request, mapped through the build's source maps; the lines that sent a query (see above); which changed files each step loaded (coverage); and, for N+1 queries without a stack, the words a query shares with a changed hunk ("likely"). When none of these leads to a changed line, a query problem gets the changed line nearest to the handler that answered the request ("likely"), if the app's own spans name it: some frameworks send the query only when the template needs it, far from the line you changed. A line counts as "in your diff" within 3 lines of a line the PR added or changed; for memory and CPU causes, a function counts when one of its own lines (first to last) changed. Changed front-end files that no flow loaded are listed as "not covered".

When a PR changes a lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`), pairrun reads it on both sides and lists the packages whose version changed. A bumped package on a problem's stack, or one whose code loaded in that step, is named as the cause: "→ `package.json:14` _(likely)_: **chart.js 4.4.1 → 4.5.0**". On a PR that changes nothing but `package.json` files and lockfiles (Dependabot, Renovate), every problem still without a cause points at the bump list.

## Which commit did it

`/pairrun bisect` on a PR, or `pairrun bisect --base main` in a terminal, finds the commit that introduced each blocking regression (⛔). It works like `git bisect`: measure the commit in the middle, keep the half that has the problem, and repeat. That takes about 3 of 6 commits, or 7 of 100.

- **A step is small.** One commit against the merge base, only the flows that regressed, 8 to 20 pairs (3 runs when only counts matter). The flows and `pairrun.yml` stay the same for every commit: the newest commit's flows, base's settings.
- **"It's there" means at least half of the slowdown is.** With a 300 ms slowdown, a commit counts as bad when it's clearly more than 150 ms slower than base, and as good when it's clearly less (one-sided Wilcoxon test, p < 0.005).
- **Commits that can't be measured are skipped:** merges, and commits that don't build, start, seed or log in. pairrun tries the next one. If one of them sits right before the answer, the comment names both. Commits that only change files `ignore` lists are never suspects.
- **Several commits, one slowdown.** When at least a quarter of it was there before the named commit, or came after it, the comment says how much. When a commit has clearly some of it but neither more nor less than half, the comment says so: either the slowdown came in parts, or the machine that searched shows less of it.
- **When it's too noisy** or the time runs out, the comment gives the range that's left ("after commit 3 and up to commit 6").

It never changes the verdict, the status or the exit code, also when it's cancelled or fails: it only adds a line to a result that's already red, and a folded table with each step. It doesn't bisect warnings, a PR whose app fails, a PR that sets pairrun up, or more than 500 commits. A commit that adds a slowdown, one that removes it and one that adds it again give one of the two.

On GitHub it starts from the PR's last result, kept in the PR's cache. Without that cache (older than a week, or `cache: false`) it measures the PR again first, and that new result is the one that counts. A push while it searches starts it again on the new commit. `run: { bisect: auto }` in `pairrun.yml` does all this after every regression, in the same job; then the comment comes later, and every red PR costs a few more builds. With `machines: 2` to `4` it doesn't run by itself: ask with `/pairrun bisect`.

## Slow creep: history and the release check

One PR is judged against its own merge base, so a change too small to call (an LCP 1.5% slower, inside the interval) passes, and so does the next one. Two things look across PRs, and neither changes a verdict or the status:

- **History.** Each comment's hidden data line keeps every timing result: the change (the Hodges-Lehmann shift, in log terms for times) and its 95% interval. The report reads those lines from the last `history` merged PRs (default 20) and, for each flow and metric this PR measured, adds the changes up. Each interval gives that PR's standard error (`(high − low) / 3.92`); the errors add as independent ones, so the sum's interval is `sum ± 1.96 × √(Σ se²)`. pairrun says "slow creep" when that interval is above zero and the sum is at least the metric's threshold (the floor the PR's own result used). Each PR was measured on its own machine against its own base, so this is an estimate of how far `main` moved, not a measurement of it; a PR that skipped a flow (flow selection) counts as no change. At least 3 merged PRs need a result for a flow and metric before it's added up. **Only PRs with a pairrun comment count**, and by default a PR with nothing to report gets none, so the sum leans towards "slower": set `comment: always` in `pairrun.yml` for a fair one. The [results page](results-page.md) counts every measured PR.
- **The release check.** The weekly trend workflow measures it directly: your last release against the default branch's tip, paired on one machine like a PR, every flow, with `main`'s `pairrun.yml` (`--config-from pr`), so flows added after the release still run on both. Its result is the tracking issue; the PR comment links it.

## Flows that fail

| Base                           | PR     | Result                                                      |
| ------------------------------ | ------ | ----------------------------------------------------------- |
| Passes                         | Passes | Compared                                                    |
| Passes                         | Fails  | ⚠️ "Flow failed in the PR", with the error and a screenshot |
| Fails                          | Passes | "New UI": not compared                                      |
| Fails                          | Fails  | Skipped: "flow broken"                                      |
| Fails in more than 10% of runs | —      | Inconclusive: "flaky flow"                                  |
