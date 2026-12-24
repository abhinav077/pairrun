# Error codes and exit codes

`pairrun doctor` gives every problem a code, a one-line fix and a link to its section here. This page also explains pairrun's exit codes and the statuses you can see on a pull request.

## Exit codes

Every `pairrun` command ends with one of these. Scripts and AI agents can rely on them; `pairrun compare --json` prints the same result as JSON.

| Code | Meaning                                                                                                           |
| ---- | ----------------------------------------------------------------------------------------------------------------- |
| 0    | Pass, or warnings only. For `doctor`: no errors (warnings are allowed).                                           |
| 1    | A blocking regression (⛔): LCP or CLS clearly worse, a new uncaught exception, or N+1 queries or API calls.      |
| 2    | Inconclusive: too noisy to tell, a flaky flow, or nothing could be measured.                                      |
| 3    | pairrun itself failed. Not your app's fault; please open an issue with the message.                               |
| 4    | A setup problem: a bad option, a `pairrun.yml` that doesn't parse, an unknown branch, or `doctor` found an error. |
| 130  | Stopped with Ctrl-C. pairrun cleaned up first (containers, checkouts).                                            |

## Statuses on a pull request

| Status                             | Meaning                                                                                                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pairrun` ✅ "pass" / "N warnings" | Nothing blocking.                                                                                                                                                                                           |
| `pairrun` ❌ "N regressions"       | Only with `blocking: on` in the default branch's `pairrun.yml`. Warn-only setups show regressions in the description but pass.                                                                              |
| "skipped"                          | A draft PR, or a PR that only changed ignored files (Markdown, `docs/`, tests).                                                                                                                             |
| "not trusted"                      | The PR changes `pairrun.yml` or the pairrun workflows. Its comment shows no numbers; a maintainer should review the change. Not for a PR that adds the first `pairrun.yml` and changes no pairrun workflow. |
| "pairrun error"                    | pairrun's own failure. It never blocks a merge. "upgrade pairrun on the default branch" means the measure and report workflows run different major versions.                                                |

When the app doesn't start and its log names a missing environment variable, the comment names it too, with where to set it: [App secrets](../README.md#app-secrets).

## Setup checks (`pairrun doctor`)

## PR001

**pairrun.yml can't be read** (error). The file is missing, isn't valid YAML, or has a setting pairrun doesn't accept. doctor lists every problem with its line and column, like `pairrun.yml:12:5: app.port must be a whole number from 1 to 65535`.

Fix each line listed, or run `npx pairrun init` to write a new file. Editors that read JSON Schemas (VS Code with the YAML extension, JetBrains IDEs) check the file as you type: `init` adds the schema line at the top.

## PR002

**Not in a git repository** (error). pairrun compares commits, so it must run inside the repository.

## PR010

**app.start runs a dev server** (warning). `next dev`, `vite`, `nodemon`, `react-scripts start`, `manage.py runserver` and the like serve an unoptimised development build with hot reload running. pairrun would measure something your users never get, and with more noise.

`php artisan serve` counts too: it puts PHP's workers in a process group of their own, so pairrun can't measure their CPU time or pause them ([what to use for Laravel](laravel.md)). So do `bin/dev`, and `rails server` without `RAILS_ENV=production` or `-e production` ([Rails](rails.md)), and `spring-boot:run` and `bootRun` ([Spring Boot](spring.md)).

Start the production build instead: `next start`, `vite preview --port $PORT`, `node server.js`, `gunicorn app.wsgi --bind 0.0.0.0:$PORT`. doctor looks behind `npm start` at the script it runs.

## PR011

**A flow file is missing** (error). A path under `flows:` doesn't exist. Paths are relative to `pairrun.yml`, and on GitHub the file must be committed.

## PR012

**The auth.setup file is missing** (error). Same as PR011, for `auth.setup`.

## PR013

**A Compose file is missing** (error). `app.compose` or `app.services` names a file that doesn't exist or isn't a Compose file. The path is relative to `pairrun.yml`.

## PR014

**A service isn't in the Compose file** (error). `app.service`, `app.database.service` or a key of `app.reset` names a service the Compose file doesn't have. doctor lists the services it does have. Files pulled in with `include:` count.

## PR015

**Postgres is older than 15** (error). pairrun resets the database between runs by copying a template (`CREATE DATABASE … STRATEGY FILE_COPY`), which needs Postgres 15 or newer. Use `postgres:15` or later in the Compose file.

## PR016

**A stateful service isn't reset between runs** (warning). pairrun resets the app's database (`app.database`, `app.sqlite`) before every run, and other services only when `pairrun.yml` says how. If the app keeps state in Redis, a queue or a search index, one run can change what the next one sees: a warm cache on one side, say. Give the service a command in `app.reset`, run in its container before every run:

```yaml
app:
  reset:
    redis: redis-cli FLUSHALL
```

If login sessions live in that service, delete only what runs change (for example `redis-cli --scan --pattern 'cache:*' | xargs -r redis-cli del`), so the saved login keeps working. Or leave the service out if the flows don't need it.

## PR020

**Docker isn't running** (error). The app or its database runs in Docker Compose. Start Docker (Docker Desktop, or `sudo systemctl start docker`), then run doctor again. GitHub's Ubuntu machines have Docker already.

## PR021

**The workflow files are missing** (warning). Without `.github/workflows/pairrun-measure.yml` and `pairrun-report.yml` nothing runs on pull requests. `npx pairrun init` writes them; the README shows them too.

## PR030

**The app doesn't build** (error). pairrun builds in a clean checkout of the commit, without files git ignores. A build that works on your laptop can fail there when it needs a `.env` file or something installed globally.

Run `app.build` yourself in a fresh clone to see why. Secrets the build needs go in `app.secrets` (they come from the repository's Actions secrets on GitHub, and from your environment locally).

## PR031

**The app doesn't start** (error). After `app.start`, pairrun polls `app.ready` (default `/`) until it answers 200, for up to 120 seconds. Common causes:

- the app listens on a fixed port instead of `$PORT` (pairrun picks a free port for each side);
- it needs a database address in a variable other than `DATABASE_URL` (set `app.database.url_env`);
- it needs a variable at start, like a secret key, and stops or answers 500 without it. Give it a test value in the start command (`start: APP_SECRET=test-only npm start`), or name a repository secret in `app.secrets`;
- `app.ready` points at a page that needs a login or redirects;
- `app.ready` points at a page that reads the database. pairrun seeds the database only after the app answers, so such a page fails until then (often with a 500). Use a health route that answers 200 without the database, like `/healthz`; `init` picks one when it finds it.

The last lines of the app's log are printed with the error (secrets removed). They never go into PR comments.

## PR032

**The seed fails** (error). `app.seed` runs once per side against a fresh, empty database. Run it yourself against an empty database to see why; migrations usually belong in the seed command too (`npm run migrate && npm run seed`).

## PR033

**The login setup fails** (error). `auth.setup` runs once per side, after the seed, and saves the browser's login state for every flow. Check that the user it logs in as is one the seed creates. If the message is only a timeout on a field or a button, the page itself may be broken: an error page, or a service the app needs for its login (often Redis) that isn't there. Start the app with the same command and open the login page yourself; pairrun doesn't save a picture of it.

## PR034

**The trial run failed** (error). pairrun itself stopped during doctor's trial run; the message says why. If Chrome is missing, install Playwright's Chromium with `npx playwright install chromium`, or install Google Chrome. Anything else that looks like a bug: please open an issue with the message.

## PR040

**A flow fails** (error). A flow failed on both copies of the app. doctor shows Playwright's error and, when it could take one, a screenshot.

Run the flow against your running app with `npx playwright test perf/home.spec.ts` (with `baseURL` set in `playwright.config`), or record it again with `npx playwright codegen`.

## PR041

**A flow fails sometimes** (warning). The flow passed on one copy and failed on the other, so it's flaky. In a real run a flow that fails in more than 10% of runs makes the result inconclusive.

Wait for what the page shows (`await expect(page.getByRole('heading')).toBeVisible()`) rather than for a fixed time, and don't depend on data that changes between runs.

## PR042

**A flow uses a Playwright feature pairrun doesn't support** (error). doctor names the file, the line and the reason, for every one it finds. Most of Playwright's test API works in flows; a few features are refused because they would change what's measured or can't work when every run starts from a reset app:

- `test.fail`: a test that is expected to fail can't be measured.
- Serial mode (`test.describe.serial`, `describe.configure({ mode: 'serial' })`): serial tests depend on the ones before them, and pairrun runs each test on its own, on a freshly reset app. Move the shared setup into a `beforeEach`.
- `test.use` options that change what's measured or which browser measures it: `javaScriptEnabled`, `offline`, `proxy`, `launchOptions`, `channel`, `browserName` other than `chromium`, `baseURL`.
- A fixture name that isn't defined (often a typo), or a fixture whose first argument isn't `{ … }`.

[flows.md](flows.md) has the full table.

## PR043

**Part of a flow file is ignored** (info). A test marked `test.skip` or `test.fixme` (or skipped by a condition) isn't a flow, and options pairrun handles itself (`trace`, `video`, `screenshot`, `headless`) are left alone. Nothing to fix unless you expected that part to run.

## PR044

**A flow file can't be loaded** (warning). doctor loads each flow file from your working tree before the trial run, so a flow that imports packages (or your app's code) needs them installed first; the trial run, which installs in a clean copy, tries again either way. pairrun loads flow files with Node (TypeScript through Node's type stripping), not with Playwright's own loader. The usual causes: an import through a TypeScript path alias (`@/lib/x`, from tsconfig `paths`), which Node doesn't know (import the file with a relative path), or syntax Node can't strip (`enum`, `namespace`, parameter properties; `.tsx`). Imports without an extension (`./helpers`) are fine.

## PR050

**Database queries aren't counted** (warning). pairrun counts queries by adding logging flags to the database service's command and reading Postgres's log. That didn't work here; doctor says why. It works with the official `postgres` images.

MySQL and MariaDB have no such log: their queries are counted from the app's OpenTelemetry spans, and this warning means that none arrived. Add the tracing file of the guide for the app's framework. A Node app needs none.

With `app.database.queries: false`, pairrun leaves Postgres's log alone and counts the queries from the app's own OpenTelemetry spans. `pairrun init` writes that for Laravel, Rails and Spring Boot apps that have the guide's tracing file. doctor then warns only if no span arrives:

- Take `queries: false` out, and the queries are counted in Postgres's log again; or
- check that the app loads its tracing file when it starts with `app.start`.

## PR051

**No source maps** (info). pairrun names the changed line behind a front-end problem (a new error, a new request) from the build's source maps. Without them it still finds the problem, but can't name the line.

- Next.js: `productionBrowserSourceMaps: true` in `next.config`.
- Vite: `build: { sourcemap: true }`.
- webpack: `devtool: 'source-map'`.

## PR052

**The same commit gave different counts** (warning). doctor ran the same code twice, and the two copies made different requests, errors or database queries. In real runs these would show up as findings that the PR didn't cause.

Usual causes: random or time-based content (ads, "recommended for you", A/B tests), a seed that inserts random data, or a background job that runs at different moments. Make them fixed, or keep the flows away from them.

## PR053

**Third-party sites are blocked** (info). pairrun blocks every site other than your app, so a slow ad or analytics script can't make one side look slower. doctor lists the sites the pages asked for. If a page needs one to work (a font, a payment widget), add it to `network.allow` in `pairrun.yml`.

## PR054

**No OpenTelemetry spans arrived** (warning). pairrun listens for the app's spans (traces) to count queries in databases other than Postgres and the server's own calls to other services. It gives the app `OTEL_EXPORTER_OTLP_ENDPOINT` and the other standard `OTEL_*` variables, and for Node apps its preload makes the spans itself. doctor warns when the flows passed but no span arrived from an app that should send them: one that depends on `@opentelemetry/` packages, or uses a database driver the preload wraps (`mysql2`, `mysql`, `better-sqlite3`, `sqlite3`, `pg`). If the app sets up OpenTelemetry itself, let `OTEL_EXPORTER_OTLP_ENDPOINT` choose where spans go (no address written in the code) and keep the traces exporter on. If the start command replaces `NODE_OPTIONS`, keep what's already in it. `app.otel: false` turns the receiver off and stops the warning.
