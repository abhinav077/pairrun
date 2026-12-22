# Rails apps

pairrun works with Ruby on Rails the same way as with Node: it builds and starts base and the PR, runs your flows on both, and compares. This page is what's different.

`npx pairrun init` recognises a Rails app (a `Gemfile`, and a `Rails::Application` in `config/application.rb`), also when it has a `package.json`, and fills in `pairrun.yml`: the gems, the assets, the tables and your seeds, and the health route `/up`. A complete example is in [`examples/rails-events`](../examples/rails-events).

```yaml
app:
  build: >-
    bundle config set --local path vendor/bundle
    && bundle config set --local without 'development test'
    && bundle install
    && RAILS_ENV=production SECRET_KEY_BASE=pairrun-test-key-only-not-secret bin/rails assets:precompile
  start: RAILS_ENV=production SECRET_KEY_BASE=pairrun-test-key-only-not-secret bin/rails server -b 127.0.0.1 -p $PORT
  ready: /up
  services: docker-compose.db.yml
  seed: RAILS_ENV=production SECRET_KEY_BASE=pairrun-test-key-only-not-secret bin/rails db:prepare
  database:
    service: db
    url_env: DATABASE_URL
    queries: false # count them from the app's spans, which know the line (below)
```

- **`RAILS_ENV=production`**: in development mode Rails reloads code and checks files on every request, which your users never get.
- **`SECRET_KEY_BASE`** is a test value, the same on both sides. If the app reads its credentials to start, add a secret `RAILS_MASTER_KEY` on GitHub and put its name under `app.secrets`.
- **`vendor/bundle`** keeps each side's gems in its own copy of the app. Add `/vendor/bundle` and `/.bundle` to `.gitignore`.
- **HTTPS:** many Rails apps send every visitor to `https://` in production (`config.force_ssl`), and some answer only to certain host names (`config.hosts`). pairrun opens the app on `http://localhost`. When your settings mention either, `init` adds this to `app.build`, which turns them off in pairrun's own copy of the app and nowhere else:

  ```bash
  echo 'Rails.application.config.tap { |c| c.force_ssl = c.assume_ssl = false; c.hosts.clear }' > config/initializers/zz_pairrun.rb
  ```

- **`db:prepare`** makes the tables and, in an empty database, runs `db/seeds.rb`. Before Rails 7.1 it leaves the seeds out, so `init` writes `db:schema:load db:seed` for those.
- **The seeds** should make the same rows every time. With random data, put `srand(1)` at the top of `db/seeds.rb`, and with Faker also `Faker::Config.random = Random.new(1)`.
- **`ready`** should be a route that doesn't touch the database, because pairrun makes the tables after the app answers. Rails' own `/up` is one. Without a health route, a file such as `/robots.txt` works.
- **Several databases** (Solid Cache, Solid Queue, Solid Cable): `init` gives each its own, next to the main one, like `CACHE_DATABASE_URL="${DATABASE_URL}_cache"`. pairrun puts only the main one back between runs. Rows a flow writes to the others stay.
- **Ruby's version:** GitHub's machines have no Bundler on their `PATH`. pairrun's Action puts the app's Ruby there: the version from `.ruby-version`, `.tool-versions`, `mise.toml`, the `Gemfile` or `Gemfile.lock`, or 3.4. Base and the PR run on the same one, the PR's, so a PR that changes Ruby's version doesn't show what that change costs.
- **Redis or Memcached:** if your pages need one, the Compose file in `services` has to start it too.
- **Postgres extensions** such as `vector` or `postgis` aren't in the `postgres` image. Use one that has them, like `pgvector/pgvector:pg17`.

## The line behind a finding

Without any setup, pairrun counts the queries in Postgres's log and finds an N+1. It can't tell which line of Ruby sent them, so the cause is a guess from the words a query shares with your diff.

For the exact line:

1. copy one file, [`tracing.rb`](../examples/rails-events/config/initializers/tracing.rb), into `config/initializers`;
2. in `pairrun.yml`, set `app.database.queries: false`, so the queries are counted from its spans.

It sends OpenTelemetry spans and needs no gem, only Rails 6.1 and Ruby 3.1 or later. (OpenTelemetry's own gems don't say which line sent a query. If the app has them, `init` adds `OTEL_SDK_DISABLED=true` to `start`, so queries aren't counted twice.) It does nothing when `OTEL_EXPORTER_OTLP_ENDPOINT` isn't set; pairrun sets it for its own runs. With it:

- an **N+1 query** names the line that sent it. Most come from a view (`<%= event.venue.name %>`) after an `includes(:venue)` went missing in the controller, so pairrun looks at both: the view's line, and the controller's line that started the list;
- a **slower page** names the code that got slower: "🐢 **list** · slower on the server: `GET /` (`EventsController#index`, `app/controllers/events_controller.rb:2`) 33 ms → 47 ms", and the changed line nearest to it.

Two things have no line: what a gem's own middleware asks the database, and answers from Rails' query cache, which never reach the database, so they aren't counted either.

Query plans and slower queries (`EXPLAIN`) come from Postgres's log, so they're off with `queries: false`.

## Docker Compose

The `Dockerfile` that `rails new` writes works with pairrun: use a Compose file that builds it, with Postgres as a second service. It sets `RAILS_ENV=production` and listens on port 80. Make `force_ssl` and `config.hosts` depend on a variable you set there, since `app.build` isn't used with Compose:

```ruby
config.force_ssl = ENV["PLAIN_HTTP"].blank?
```

A Compose file for development (`bin/rails server` without production mode, the code mounted into the container) isn't a fair thing to measure, so `init` leaves it alone.

## MySQL and SQLite

With plain commands, pairrun starts and resets only Postgres.

- **MySQL or MariaDB:** use Docker Compose with the database as a service, so each side gets its own.
- **SQLite:** works, but the file isn't put back between runs: what a flow writes is still there for the next one.

For both, the queries are counted only from spans, so add the file above.
