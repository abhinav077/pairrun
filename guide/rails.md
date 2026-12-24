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
- **HTTPS:** many Rails apps send every visitor to `https://` in production (`config.force_ssl`), some answer only to certain host names (`config.hosts`), and some mark the session cookie `secure`, which Rails then doesn't send over `http://`, so a login never works. pairrun opens the app on `http://localhost`. When your settings mention any of these, `init` adds this to `app.build`, which turns them off in pairrun's own copy of the app and nowhere else:

  ```bash
  echo 'Rails.application.config.tap { |c| c.force_ssl = c.assume_ssl = false; c.hosts.clear; c.session_options = c.session_options.to_h.merge(:secure => false) }' > config/initializers/zz_pairrun.rb
  ```

- **`db:prepare`** makes the tables and, in an empty database, runs `db/seeds.rb`. Before Rails 7.1 it leaves the seeds out, so `init` writes `db:schema:load db:seed` for those.
- **No `seed`?** `init` leaves it out when it can't be sure your app uses the database pairrun starts: the command would then change another one, like your own. The usual reason is a `url:` in `config/database.yml` that is written out or comes from your credentials: Rails then ignores the address pairrun gives it. Put the variable first, and add the command `init` printed:

  ```yaml
  url: <%= ENV["DATABASE_URL"] || Rails.application.credentials.dig(:database, :url) %>
  ```

  A fixed `host:` or `username:` without a `url:` is fine, because `DATABASE_URL` wins over those. Don't add `DISABLE_DATABASE_ENVIRONMENT_CHECK`: a new database doesn't need it, and without it Rails refuses to empty one that is in use.

- **An app that makes tables itself** when its server starts (some job libraries do) can collide with migrations in `app.seed`, which runs once the server answers. Migrate first instead, as in production: put `bin/rails db:migrate &&` at the front of `app.start` and leave only the seeds in `app.seed`.
- **The seeds** should make the same rows every time. With random data, put `srand(1)` at the top of `db/seeds.rb`, and with Faker also `Faker::Config.random = Random.new(1)`.
- **`ready`** should be a route that doesn't touch the database, because pairrun makes the tables after the app answers. Rails' own `/up` is one. Without a health route, a file such as `/robots.txt` works.
- **Several databases** (Solid Cache, Solid Queue, Solid Cable): `init` gives each its own, next to the main one, like `CACHE_DATABASE_URL="${DATABASE_URL}_cache"`. pairrun puts only the main one back between runs. Rows a flow writes to the others stay.
- **Ruby's version:** GitHub's machines have no Bundler on their `PATH`. If your workflow doesn't set up a Ruby that fits, pairrun's Action puts one there: what `.ruby-version`, `.tool-versions` or `mise.toml` say (also in a folder above the app's), the `Gemfile`, also with a range like `~> 3.4.0`, or `Gemfile.lock`; else 3.4. If no file says it and a gem refuses 3.4, add a `.ruby-version`. JRuby needs a step of your own, or Docker Compose.
- **A PR that changes Ruby's version:** base and the PR run on the same Ruby, the PR's. If base's `Gemfile` asks for another one, Bundler stops there ("Your Ruby version is 3.4.13, but your Gemfile specified 3.3.14"), and pairrun can't compare that PR. The Action's log and the run's summary page warn about it. Change the version in a PR of its own.
- **Redis or Memcached:** if your pages need one, the Compose file in `services` has to start it too.
- **Postgres extensions** such as `vector` or `postgis` aren't in the `postgres` image. Use one that has them, like `pgvector/pgvector:pg17`.

## The line behind a finding

Without any setup, pairrun counts the queries in Postgres's log and finds an N+1. It can't tell which line of Ruby sent them, so the cause is a guess from the words a query shares with your diff.

For the exact line:

1. copy one file, [`tracing.rb`](../examples/rails-events/config/initializers/tracing.rb), into `config/initializers`;
2. in `pairrun.yml`, set `app.database.queries: false`, so the queries are counted from its spans.

It sends OpenTelemetry spans and needs no gem, only Rails 6.1 and Ruby 3.1 or later. OpenTelemetry's own gems don't say which line sent a query. If the app has them, `init` adds `OTEL_TRACES_EXPORTER=none` to `start`, so queries aren't counted twice.

**In production it does nothing**, also when your app sends its own traces: it listens only to `PAIRRUN_OTEL_URL`, which only pairrun sets, and not to `OTEL_EXPORTER_OTLP_ENDPOINT`. If you change that, know what it would send: every query's text and the line behind it, for every request. `OTEL_SDK_DISABLED=true` turns it off too.

With it:

- an **N+1 query** names the line that sent it. Most come from a view (`<%= event.venue.name %>`) after an `includes(:venue)` went missing in the controller, so pairrun looks at both: the view's line, and the controller's line that started the list;
- a **slower page** names the code that got slower: "🐢 **list** · slower on the server: `GET /` (`EventsController#index`, `app/controllers/events_controller.rb:2`) 33 ms → 47 ms", and the changed line nearest to it.

Two things have no line: what a gem's own middleware asks the database, and answers from Rails' query cache, which never reach the database, so they aren't counted either.

Query plans and slower queries (`EXPLAIN`) come from Postgres's log, so they're off with `queries: false`.

## Docker Compose

The `Dockerfile` that `rails new` writes works with pairrun: use a Compose file that builds it, with Postgres as a second service. It sets `RAILS_ENV=production` and listens on port 80. Make `force_ssl`, `config.hosts` and a `secure` session cookie depend on a variable you set there, since `app.build` isn't used with Compose:

```ruby
config.force_ssl = ENV["PLAIN_HTTP"].blank?
```

A Compose file for development (`bin/rails server` without production mode, the code mounted into the container) isn't a fair thing to measure, so `init` leaves it alone.

## MySQL and SQLite

Both work like Postgres, and `init` sets them up ([how](real-apps.md#mysql-mariadb-and-sqlite)).

- **MySQL or MariaDB:** Rails picks the adapter by the first word of the address, and pairrun's says `mysql`. So `init` puts `DATABASE_URL="mysql2${DATABASE_URL#mysql}"` in front of the commands (`trilogy` for that adapter). If you write others there too, like `CACHE_DATABASE_URL`, put this one last, since they are made from it.
- **SQLite:** `init` writes every file of production's settings in `app.sqlite`, Solid Cache's and Solid Queue's too. It adds `env -u DATABASE_URL`, since Rails would use that address instead of the file if your shell has one. If the server needs its tables as soon as it starts (Solid Queue inside Puma does), it stops before `app.seed` can make them: put `bin/rails db:prepare` in `app.build`.

For both, the queries are counted only from spans, so add the file above.
