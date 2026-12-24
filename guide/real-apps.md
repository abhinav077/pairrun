# Settings for real apps

Most apps need only what `pairrun init` writes. These settings are for apps with more moving parts: a seed that talks to the running app, services besides the database, a login that keeps data in the browser, or test ids on another attribute. The [README](../README.md#pairrunyml) shows a whole `pairrun.yml`; editors autocomplete every key from [the JSON Schema](../schema/pairrun.schema.json).

## The seed and `$PORT`

`app.start` must listen on the port pairrun gives it in `$PORT`. `app.seed` runs once the app answers `app.ready`, with the same `$PORT`, so it can fill the app through its own API:

```yaml
app:
  start: npm start
  seed: curl --fail -X POST "localhost:$PORT/api/demo-data"
```

The seed runs once per side, before the first run. The database is then saved and put back before every run (see below), so the seed's data is there for each run without seeding again.

If something in the app still works in the background after the seed's requests (a job, or one service telling another), let the seed wait until the result is there, not for a fixed number of seconds. A wait that is long enough most of the time fails once in a while, and then the run stops, on base or on the PR.

## MySQL, MariaDB and SQLite

They work like Postgres: each side has its own, and the data is put back before every run. `init` sets this up for Laravel, Rails, Django and Node apps.

**MySQL and MariaDB** are a service in the Compose file, named in `app.database`, both with plain commands and with `app.compose`:

```yaml
# docker-compose.db.yml
services:
  db:
    image: mysql:8.4
    environment:
      MYSQL_ROOT_PASSWORD: app
      MYSQL_DATABASE: app
    healthcheck:
      test: ['CMD', 'mysqladmin', 'ping', '-h', '127.0.0.1', '-uroot', '-papp']
      interval: 2s
      retries: 60
```

```yaml
# pairrun.yml
app:
  services: docker-compose.db.yml
  database:
    service: db
    url_env: DATABASE_URL # mysql://root:app@127.0.0.1:<port>/app
```

- **pairrun needs the root password** (`MYSQL_ROOT_PASSWORD`, or `MARIADB_ROOT_PASSWORD`) and the database's name in the service's `environment`. The app gets `MYSQL_USER`'s login if you set one, and root's if not.
- **How it's put back:** after the seed pairrun keeps a copy of every table. Before each run it asks the server for each table's checksum and refills only the ones that changed, so it takes a few hundredths of a second. A table with 100,000 rows that a flow writes to takes about half a second. This is outside the timed part.
- **Only this one database** is put back. If the app has a second one on the same server, what a flow writes there stays, as with Postgres.
- **The older `mysql` package for Node** can't log in to MySQL 8.4. Use `mysql2`, or a `mariadb` image, which `init` chooses for such an app.

**SQLite** needs the path of its file, or files, from the app's folder. It works with plain commands only:

```yaml
app:
  seed: bin/rails db:prepare
  sqlite: storage/production.sqlite3 # or a list: [a.sqlite3, b.sqlite3]
```

The file has to exist after the seed, inside the app's folder. pairrun saves it then and puts it back before every run, also while the app has it open. `init` writes the path when it's certain of it, and a note when it isn't. Without `app.sqlite`, what a flow writes stays for the next run.

**Queries** of both are counted from the app's OpenTelemetry spans, and pairrun doesn't read a log or query plans as it does for Postgres. Node apps need no setup for that; for the others, copy the guide's tracing file ([Django](django.md#the-line-behind-a-finding), [Laravel](laravel.md#the-line-behind-a-finding), [Rails](rails.md#the-line-behind-a-finding)).

## Other databases

With plain commands, pairrun starts and resets only Postgres, MySQL and MariaDB. For MongoDB and others, run the app with Docker Compose (`app.compose`) and the database as a service next to it, so each side gets its own. What a flow writes there stays for the next run, unless [`app.reset`](#resetting-services-between-runs-appreset) puts it back.

In a Node app, pairrun counts the queries to MySQL and SQLite by itself. It doesn't see **MongoDB**: for that, start the app with OpenTelemetry's own packages (`@opentelemetry/sdk-node` and `@opentelemetry/instrumentation-mongodb`, sending to `OTEL_EXPORTER_OTLP_ENDPOINT`, which pairrun sets). The queries are then counted, but with two limits:

- No line: MongoDB's driver sends a query when the caller is no longer on the stack.
- Its traces name only the operation and the collection (`find clients`), so all lookups in one collection look the same. If the page already did a few, an N+1 shows as "more queries", which warns and doesn't block.

## Another version of Node

pairrun's Action runs on Node 24, and with plain commands so does your app. GitHub's machines also have the versions still in support. If the app needs one of those, put this at the front of `app.build` and `app.start`:

```bash
export PATH="$(ls -d /opt/hostedtoolcache/node/22.*/x64/bin | tail -1):$PATH" &&
```

## A build that needs more than `build`

`init` takes the build script it finds in `package.json` or `composer.json`. When a project builds another way in its own CI, or commits the built files, that script may be out of date. If `doctor` says the build fails, compare `app.build` with the build step in your workflow or `Dockerfile`.

Two more reasons a build that works for you fails here:

- **A folder that isn't in git.** pairrun builds a fresh checkout. If the app expects a folder you once made by hand, such as `data/` for a SQLite file, make it in `app.build`: `mkdir -p data && …`.
- **A package that downloads from GitHub while it installs.** Without a login, GitHub allows only so many of these calls per address, and its own machines share addresses. The build then stops with `403` now and then, on either side. Run the job again.

## More rows, so slow queries show (`app.seed_scale`)

A seed with a few dozen rows makes every query fast, with or without an index. `app.seed_scale: 200` runs the seed with `PAIRRUN_SEED_SCALE=200` in its environment (plain commands and Compose alike); pairrun makes no rows itself, so the seed decides what the number means. A pattern that works:

- add the extra rows to the big tables (orders, events, reviews), owned by records no flow opens, so the pages look the same and only the tables grow;
- make them the same every time: SQL `generate_series`, or a generator with a fixed seed, never the clock;
- insert them in bulk (`INSERT … SELECT … FROM generate_series(1, n)`): 100,000 rows take seconds.

The example shop does this in `scripts/seed.ts` (other shoppers' orders) and `pairrun.scaled.yml` sets `seed_scale: 200`. The seed has 10 minutes, and the database's copy is reset before every run (a file copy, outside the timed part), so a bigger database makes each run start a little later, not slower. After the seed, pairrun runs `ANALYZE`, so both sides plan with fresh statistics; Postgres reads a sample of up to 30,000 rows per table for them, so on big tables the two sides' statistics differ a little, and a query that sits right on the edge between two plans could get a different one on each side. That's rare, and the A/A batch checks it.

## Resetting services between runs (`app.reset`)

pairrun puts Postgres back to the seeded state before every run, so a run that adds rows can't slow down the next one. Other services in `app.services` (or `app.compose`) keep their state unless you give them a command:

```yaml
app:
  services: docker-compose.db.yml
  reset:
    redis: redis-cli FLUSHALL
```

- The key is the service's name in the Compose file; the value is a shell command run inside that service's container (`sh -c`), for the side being measured.
- It runs before every run (warm-up, timing, diagnostic and memory runs), while the app is paused, right after the database reset. It has 30 seconds.
- A command that fails stops that side with "the reset of redis failed" and the command's last output lines. It's never reported as a slowdown.
- It can't name the app's own service or the database service (`app.database.service`), which is already reset. With plain commands it needs `app.services`.
- **Keep the login sessions.** If the app keeps login sessions in that service (common with Redis), `FLUSHALL` also deletes the saved login, and every flow after the first lands on the login page. Delete only what a run changes instead, for example cache keys: `redis-cli --scan --pattern 'cache:*' | xargs -r redis-cli DEL`.
- `pairrun doctor` warns (PR016) about a stateful service with no reset.

## Saved login (`auth.setup`)

`auth.setup` names a Playwright file that logs in. pairrun runs it once per side and saves the browser's state; every run of every flow starts from it.

- Saved: cookies, localStorage and **IndexedDB** (apps that keep their session or data there, like many offline-first apps, stay logged in).
- Not saved: the browser's private file system (OPFS). Playwright can't save it. pairrun says so after logging in when the app used it; flows that need that data must set it up themselves.
- sessionStorage isn't saved either: it belongs to one tab.

## Test ids (`test_id_attribute`)

If your Playwright config sets `testIdAttribute`, say the same in `pairrun.yml`, so `getByTestId` finds the same elements in flows and in `auth.setup`:

```yaml
test_id_attribute: data-test
```

The default is Playwright's `data-testid`. `pairrun init` copies the value from `playwright.config.*` when it's set there. A flow file's own `test.use({ testIdAttribute })` wins for that file.

## Which `pairrun.yml` a pull request uses

A PR's run reads `pairrun.yml` from the commit the PR branched from (its merge base), not from the PR, so a PR can't change what it's measured against or switch blocking off. Two parts come from the target branch's newest commit instead:

- **`noise:` and `calibration:`**, so a calibration merged after a PR branched applies to that PR straight away. The log says "noise: from main's tip (calibrated after this PR branched)". If that commit's `pairrun.yml` is missing or doesn't parse, the merge base's `noise:` stays, with a note.
- Nothing else moves: `blocking`, thresholds, flows and the app setup stay from the merge base, because they change what runs or what can fail the check.

The first PR that adds `pairrun.yml` uses the PR's own file (there's nothing on the target branch yet).

With no `pairrun.yml` in either commit, pairrun [works a setup out](getting-started.md#trying-it-without-a-config-file) from the merge base's files, so a PR can't change that either. If the target branch got its `pairrun.yml` after the PR branched, pairrun asks you to update the branch instead of guessing.

## When the calibration counts as out of date

The `calibration:` block has a fingerprint of the setup it measured: `pairrun.yml`'s `app`, `flows`, `auth`, `network`, `test_id_attribute` and `run.profile`, plus the contents of every flow file and of `auth.setup`. When those change, the comment adds a ⚠️ line saying the calibration may no longer fit, and the calibrate workflow's next run (on that change, or Mondays) calibrates again.

Files the flows **import** (helpers, page objects, fixtures in other files) aren't in the fingerprint. If you change one of those a lot, run the calibrate workflow by hand (Actions → pairrun calibrate → Run workflow, tick "force").
